/**
 * End-to-end escalation tests for indexer gap detection and RPC recovery (#1716).
 *
 * Exercises the full path from `indexer.ts` polling with an in-memory SQLite
 * checkpoint and mocked Stellar RPC server through `indexerMonitor.ts`
 * (`refreshIndexerMetrics` / `classifyIndexerOutcome`) without live funds or
 * network access.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

const {
  mockLastIndexedLedger,
  mockIndexerLatestLedger,
  mockIndexerLedgerLag,
  mockIndexerOutcome,
} = vi.hoisted(() => ({
  mockLastIndexedLedger: { set: vi.fn() },
  mockIndexerLatestLedger: { set: vi.fn() },
  mockIndexerLedgerLag: { set: vi.fn() },
  mockIndexerOutcome: { set: vi.fn() },
}));

vi.mock("./metrics", () => ({
  eventsIndexedTotal: { inc: vi.fn() },
  ledgersScannedTotal: { inc: vi.fn() },
  lastIndexedLedger: mockLastIndexedLedger,
  indexerLatestLedger: mockIndexerLatestLedger,
  indexerLedgerLag: mockIndexerLedgerLag,
  indexerErrorsTotal: { inc: vi.fn() },
  indexerCircuitState: { set: vi.fn() },
  indexerOutcome: mockIndexerOutcome,
  indexerEventsDedupedTotal: { inc: vi.fn() },
  indexerPollDurationMs: { set: vi.fn() },
}));

let db: InstanceType<typeof Database>;
vi.mock("./db", () => ({ getDb: () => db }));
vi.mock("./eventHistory", () => ({ recordEventWithDb: vi.fn() }));

const { mockGetLatestLedger, mockGetEvents } = vi.hoisted(() => ({
  mockGetLatestLedger: vi.fn(),
  mockGetEvents: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    scValToNative: (v: unknown) => v,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(function () {
        return {
          getLatestLedger: mockGetLatestLedger,
          getEvents: mockGetEvents,
        };
      }),
    },
  };
});

import {
  CircuitState,
  getIndexerMonitoringSnapshot,
  initIndexer,
  resetIndexerState,
  startIndexer,
  stopIndexer,
} from "./indexer";
import {
  INDEXER_OUTCOME_CODES,
  classifyIndexerOutcome,
  refreshIndexerMetrics,
} from "./indexerMonitor";

let contractCounter = 0;
function nextContractId(): string {
  return `ESCAL${String(++contractCounter).padStart(4, "0")}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(
    0,
    56,
  );
}

function setupDb(lastLedger: number): void {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE stream_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stream_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      ledger_sequence INTEGER,
      timestamp INTEGER NOT NULL,
      actor TEXT,
      amount REAL,
      metadata TEXT
    );
    CREATE TABLE indexer_cursor (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_ledger_sequence INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT INTO indexer_cursor (id, last_ledger_sequence) VALUES (1, ?)").run(
    lastLedger,
  );
}

async function runPollWindow(durationMs: number, intervalMs = 40): Promise<void> {
  return new Promise((resolve) => {
    startIndexer(intervalMs);
    setTimeout(() => {
      stopIndexer();
      resolve();
    }, durationMs);
  });
}

describe("Indexer gap escalation end to end (#1716)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIndexerState();
  });

  afterEach(() => {
    stopIndexer();
  });

  it("escalates to blocked when a missing ledger gap hits the failure threshold", async () => {
    const initialIndexedLedger = 1000;
    const rpcHeadLedger = 1100; // gap = 100 (INDEXER_MONITOR_MAX_LEDGER_LAG)
    setupDb(initialIndexedLedger);
    initIndexer("https://rpc.example.com", nextContractId(), "Test SDF Network ; September 2015");

    mockGetLatestLedger.mockResolvedValue({ sequence: rpcHeadLedger });
    mockGetEvents.mockRejectedValue(new Error("RPC 429 rate limit exceeded"));

    // Drive 5+ polls to reach failureThreshold (5) and open the circuit
    await runPollWindow(260, 40);

    const snapshot = getIndexerMonitoringSnapshot();
    expect(snapshot.circuitState).toBe(CircuitState.OPEN);
    expect(snapshot.consecutiveFailures).toBeGreaterThanOrEqual(5);
    expect(snapshot.indexedLedger).toBe(initialIndexedLedger);
    expect(snapshot.latestLedger).toBe(rpcHeadLedger);
    expect(snapshot.ledgerLag).toBe(100);

    const signal = refreshIndexerMetrics(snapshot);
    expect(signal.outcome).toBe("blocked");
    expect(signal.outcomeCode).toBe(INDEXER_OUTCOME_CODES.blocked);
    expect(signal.state.ledgerLag).toBe(100);
    expect(signal.state.indexedLedger).toBe(initialIndexedLedger);
    expect(mockIndexerOutcome.set).toHaveBeenCalledWith(INDEXER_OUTCOME_CODES.blocked);
  });

  it("clears the gap without escalating when RPC recovers before the alert threshold", async () => {
    const initialIndexedLedger = 1000;
    const rpcHeadLedger = 1100;
    setupDb(initialIndexedLedger);
    initIndexer("https://rpc.example.com", nextContractId(), "Test SDF Network ; September 2015");

    mockGetLatestLedger.mockResolvedValue({ sequence: rpcHeadLedger });
    let pollAttempt = 0;
    mockGetEvents.mockImplementation(async () => {
      pollAttempt += 1;
      if (pollAttempt <= 3) {
        throw new Error("ECONNRESET");
      }
      return { events: [], latestLedger: rpcHeadLedger };
    });

    // Run 3 failing polls (< 5 threshold)
    await runPollWindow(110, 40);

    const preRecoverySnapshot = getIndexerMonitoringSnapshot();
    expect(preRecoverySnapshot.circuitState).toBe(CircuitState.CLOSED);
    expect(preRecoverySnapshot.consecutiveFailures).toBeGreaterThan(0);
    expect(preRecoverySnapshot.consecutiveFailures).toBeLessThan(5);
    expect(preRecoverySnapshot.indexedLedger).toBe(initialIndexedLedger);
    expect(preRecoverySnapshot.ledgerLag).toBe(100);

    const preRecoverySignal = refreshIndexerMetrics(preRecoverySnapshot);
    expect(preRecoverySignal.outcome).toBe("transient_delay");
    expect(preRecoverySignal.outcomeCode).toBe(INDEXER_OUTCOME_CODES.transient_delay);
    expect(mockIndexerOutcome.set).not.toHaveBeenCalledWith(INDEXER_OUTCOME_CODES.blocked);

    // Next poll succeeds and catches up to rpcHeadLedger
    await runPollWindow(60, 40);

    const recoveredSnapshot = getIndexerMonitoringSnapshot();
    expect(recoveredSnapshot.circuitState).toBe(CircuitState.CLOSED);
    expect(recoveredSnapshot.consecutiveFailures).toBe(0);
    expect(recoveredSnapshot.indexedLedger).toBe(rpcHeadLedger);
    expect(recoveredSnapshot.ledgerLag).toBe(0);

    const recoveredSignal = refreshIndexerMetrics(recoveredSnapshot);
    expect(recoveredSignal.outcome).toBe("success");
    expect(recoveredSignal.outcomeCode).toBe(INDEXER_OUTCOME_CODES.success);
    expect(mockLastIndexedLedger.set).toHaveBeenLastCalledWith(rpcHeadLedger);
    expect(mockIndexerLedgerLag.set).toHaveBeenLastCalledWith(0);
    expect(mockIndexerOutcome.set).toHaveBeenLastCalledWith(INDEXER_OUTCOME_CODES.success);
  });

  it("classifies deterministic gap-threshold fixtures consistently", () => {
    const preThreshold = classifyIndexerOutcome({
      rpcConfigured: true,
      latestLedger: 1100,
      indexedLedger: 1000,
      ledgerLag: 100,
      consecutiveFailures: 4,
      failureThreshold: 5,
      circuitState: CircuitState.CLOSED,
      lastFailureKind: "disconnected",
      pollInFlight: false,
      lastPollOutcome: "error",
      lastPollDurationMs: 25,
      pollCycleId: 4,
    });
    expect(preThreshold.outcome).toBe("transient_delay");
    expect(preThreshold.state.ledgerLag).toBe(100);
    expect(preThreshold.state.indexedLedger).toBe(1000);

    const atThreshold = classifyIndexerOutcome({
      ...preThreshold.state,
      consecutiveFailures: 5,
      circuitState: CircuitState.OPEN,
      pollCycleId: 5,
    });
    expect(atThreshold.outcome).toBe("blocked");
    expect(atThreshold.state.ledgerLag).toBe(100);
    expect(atThreshold.state.indexedLedger).toBe(1000);
  });
});
