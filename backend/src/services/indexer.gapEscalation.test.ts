/**
 * Durable indexer gap escalation tests.
 *
 * Covers the state machine in indexerGapEscalation.ts and its wiring into the
 * polling loop: a failed poll that leaves a gap above the threshold records a
 * pending escalation; the alert is delivered once on the next poll or after a
 * restart, even if RPC has already recovered; committed events/checkpoints are
 * neither skipped nor applied twice.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

const { mockLoggerWarn, mockGetLatestLedger, mockGetEvents, mockRecordEventWithDb } =
  vi.hoisted(() => ({
    mockLoggerWarn: vi.fn(),
    mockGetLatestLedger: vi.fn(),
    mockGetEvents: vi.fn(),
    mockRecordEventWithDb: vi.fn(),
  }));

vi.mock("../logger", () => ({
  logger: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("./metrics", () => ({
  eventsIndexedTotal: { inc: vi.fn() },
  ledgersScannedTotal: { inc: vi.fn() },
  lastIndexedLedger: { set: vi.fn() },
  indexerLatestLedger: { set: vi.fn() },
  indexerLedgerLag: { set: vi.fn() },
  indexerErrorsTotal: { inc: vi.fn() },
  indexerCircuitState: { set: vi.fn() },
  indexerOutcome: { set: vi.fn() },
  indexerEventsDedupedTotal: { inc: vi.fn() },
  indexerPollDurationMs: { set: vi.fn() },
}));

let db: InstanceType<typeof Database>;
vi.mock("./db", () => ({ getDb: () => db }));
vi.mock("./eventHistory", () => ({ recordEventWithDb: mockRecordEventWithDb }));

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
  initIndexer,
  startIndexer,
  stopIndexer,
  resetIndexerState,
} from "./indexer";
import type { IndexerMonitoringSnapshot } from "./indexer";
import {
  classifyIndexerOutcome,
  deliverPendingGapEscalations,
  getActiveGapEscalation,
  getIndexerOutcomeSignal,
  observeIndexerGapEscalation,
} from "./indexerMonitor";

function setupDb(lastLedger = 100): void {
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
  db.prepare(
    "INSERT INTO indexer_cursor (id, last_ledger_sequence) VALUES (1, ?)",
  ).run(lastLedger);
}

function makeSnapshot(
  overrides: Record<string, unknown> = {},
): IndexerMonitoringSnapshot {
  return {
    rpcConfigured: true,
    latestLedger: 1000,
    indexedLedger: 800,
    ledgerLag: 200,
    consecutiveFailures: 0,
    failureThreshold: 5,
    circuitState: "CLOSED",
    lastFailureKind: null,
    pollInFlight: false,
    lastPollOutcome: null,
    lastPollDurationMs: null,
    pollCycleId: 1,
    ...overrides,
  } as unknown as IndexerMonitoringSnapshot;
}

function readCursor(): number | null {
  const row = db
    .prepare("SELECT last_ledger_sequence FROM indexer_cursor WHERE id = 1")
    .get() as { last_ledger_sequence: number } | undefined;
  return row ? row.last_ledger_sequence : null;
}

let contractCounter = 0;
function nextContractId(): string {
  return `GAPESC${String(++contractCounter).padStart(4, "0")}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);
}

function startOnce(contractId: string): void {
  initIndexer("https://rpc.example.com", contractId, "Test SDF Network ; September 2015");
  startIndexer(10000);
}

async function wait(ms = 100): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function makeCreatedEvent(ledgerSeq: number): object {
  return {
    topic: ["Stream", "Created"],
    value: {
      stream_id: BigInt(11),
      sender: "GSENDER1234567890123456789012345678901234567890123456",
      recipient: "GRECIPI1234567890123456789012345678901234567890123456",
      token: "GTOKEN12345678901234567890123456789012345678901234567",
      total_amount: BigInt(1000),
      start_time: BigInt(0),
      end_time: BigInt(1000),
    },
    ledgerClosedAt: new Date(1_700_000_000_000).toISOString(),
    ledger: ledgerSeq,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetIndexerState();
  delete process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
  mockRecordEventWithDb.mockReturnValue("inserted");
});

afterEach(() => {
  stopIndexer();
  resetIndexerState();
  delete process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
});

describe("gap escalation state machine", () => {
  it("escalates only when the lag is above the threshold", () => {
    setupDb();

    expect(
      observeIndexerGapEscalation(
        db,
        makeSnapshot({ indexedLedger: 900, ledgerLag: 100 }),
        100,
      ),
    ).toBeNull();

    const escalation = observeIndexerGapEscalation(
      db,
      makeSnapshot({ indexedLedger: 899, latestLedger: 1000, ledgerLag: 101 }),
      100,
    );
    expect(escalation).toMatchObject({
      status: "pending",
      indexedLedger: 899,
      latestLedger: 1000,
      ledgerLag: 101,
      threshold: 100,
    });
    expect(escalation?.escalationRef).toBe("indexer-gap:899-1000");
  });

  it("keeps a pending escalation across healthy observations and delivers it once", () => {
    setupDb();
    observeIndexerGapEscalation(db, makeSnapshot(), 100);

    const healthy = observeIndexerGapEscalation(
      db,
      makeSnapshot({ indexedLedger: 1000, latestLedger: 1000, ledgerLag: 0 }),
      100,
    );
    expect(healthy?.status).toBe("pending");

    const alerts: unknown[] = [];
    const delivered = deliverPendingGapEscalations(db, (e) => alerts.push(e));
    expect(delivered).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(getActiveGapEscalation(db)?.status).toBe("delivered");

    expect(deliverPendingGapEscalations(db, (e) => alerts.push(e))).toEqual([]);
    expect(alerts).toHaveLength(1);

    expect(
      observeIndexerGapEscalation(
        db,
        makeSnapshot({ indexedLedger: 1000, latestLedger: 1000, ledgerLag: 0 }),
        100,
      ),
    ).toBeNull();
    expect(getActiveGapEscalation(db)).toBeNull();
  });

  it("does not re-escalate or re-deliver while the delivered gap persists", () => {
    setupDb();
    observeIndexerGapEscalation(db, makeSnapshot(), 100);
    const calls = vi.fn();
    deliverPendingGapEscalations(db, calls);
    expect(calls).toHaveBeenCalledTimes(1);

    const again = observeIndexerGapEscalation(
      db,
      makeSnapshot({ latestLedger: 1100, ledgerLag: 300 }),
      100,
    );
    expect(again?.status).toBe("delivered");
    expect(again?.escalationRef).toBe("indexer-gap:800-1000");

    deliverPendingGapEscalations(db, calls);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("leaves the escalation pending when alert delivery fails", () => {
    setupDb();
    observeIndexerGapEscalation(db, makeSnapshot(), 100);

    expect(() =>
      deliverPendingGapEscalations(db, () => {
        throw new Error("alert sink unavailable");
      }),
    ).toThrow("alert sink unavailable");
    expect(getActiveGapEscalation(db)?.status).toBe("pending");

    const alert = vi.fn();
    expect(deliverPendingGapEscalations(db, alert)).toHaveLength(1);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(getActiveGapEscalation(db)?.status).toBe("delivered");
  });

  it("never leaks RPC URLs or raw provider errors into the escalation or alert", () => {
    setupDb();
    const hostile = makeSnapshot({
      rpcUrl: "https://rpc.internal.example/v1/SECRET-KEY",
      contractId: "CCONTRACTSECRET",
      lastErrorMessage: "ECONNREFUSED 10.0.0.1:443",
    });
    observeIndexerGapEscalation(db, hostile, 100);
    deliverPendingGapEscalations(db);

    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(mockLoggerWarn.mock.calls[0]);
    expect(logged).not.toMatch(/https?:\/\/|secret|econnrefused|10\.0\.0\.1/i);
    expect(JSON.stringify(getActiveGapEscalation(db))).not.toMatch(
      /https?:\/\/|secret|econnrefused|10\.0\.0\.1/i,
    );
  });
});

describe("indexer polling integration", () => {
  it("delivers a pending escalation once RPC recovers before the next poll, then resolves it", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 400 });
    mockGetEvents.mockRejectedValue({ status: 429, message: "rate limit" });

    const cid = nextContractId();
    startOnce(cid);
    await wait();
    stopIndexer();

    expect(getActiveGapEscalation(db)).toMatchObject({
      status: "pending",
      indexedLedger: 100,
      latestLedger: 400,
      ledgerLag: 300,
    });
    expect(mockLoggerWarn).not.toHaveBeenCalled();
    expect(readCursor()).toBe(100);

    // RPC recovers and catches up on the next poll.
    mockGetEvents.mockResolvedValue({ events: [] });
    startIndexer(10000);
    await wait();
    stopIndexer();

    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn.mock.calls[0][1]).toBe("indexer gap escalation alert");
    expect(getActiveGapEscalation(db)).toBeNull();
    expect(readCursor()).toBe(400);
    expect(getIndexerOutcomeSignal().gapEscalation).toBeNull();
    expect(classifyIndexerOutcome(getIndexerOutcomeSignal().state).outcome).toBe(
      "success",
    );
  });

  it("recovers a pending escalation across a restart without duplicating the alert", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 400 });
    mockGetEvents.mockRejectedValueOnce({ status: 503, message: "service unavailable" });

    const cid = nextContractId();
    startOnce(cid);
    await wait();
    stopIndexer();
    expect(getActiveGapEscalation(db)?.status).toBe("pending");

    // Simulate process restart against the same persisted database.
    resetIndexerState();
    initIndexer(
      "https://rpc.example.com",
      cid,
      "Test SDF Network ; September 2015",
    );
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(getActiveGapEscalation(db)?.status).toBe("delivered");

    // Another restart must not re-deliver a committed alert.
    resetIndexerState();
    initIndexer(
      "https://rpc.example.com",
      cid,
      "Test SDF Network ; September 2015",
    );
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);

    // Catch-up poll commits the event once and closes the delivered escalation.
    mockGetEvents.mockResolvedValue({
      events: [makeCreatedEvent(350)],
      cursor: "",
    });
    startIndexer(10000);
    await wait();
    stopIndexer();

    expect(mockRecordEventWithDb).toHaveBeenCalledTimes(1);
    expect(readCursor()).toBe(400);
    expect(getActiveGapEscalation(db)).toBeNull();
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
  });

  it("delivers a pending escalation while the next RPC response is still delayed", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValueOnce({ sequence: 400 });
    mockGetEvents.mockRejectedValueOnce({ status: 429, message: "rate limit" });

    const cid = nextContractId();
    startOnce(cid);
    await wait();
    stopIndexer();
    expect(getActiveGapEscalation(db)?.status).toBe("pending");

    let resolveHead!: (value: { sequence: number }) => void;
    mockGetLatestLedger.mockReturnValueOnce(
      new Promise<{ sequence: number }>((resolve) => {
        resolveHead = resolve;
      }),
    );
    startIndexer(10000);
    await wait();

    // The alert was emitted before the delayed RPC response arrived.
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(getActiveGapEscalation(db)?.status).toBe("delivered");

    mockGetEvents.mockResolvedValue({ events: [] });
    resolveHead({ sequence: 400 });
    await wait();
    stopIndexer();

    expect(getActiveGapEscalation(db)).toBeNull();
    expect(readCursor()).toBe(400);
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
  });
});
