/**
 * indexer.gapEscalation.test.ts — SSB-2026-476
 *
 * Every consumer of the indexer gap (the monitoring snapshot, the outcome
 * signal and its `gap` block, and the Prometheus gauges) must observe the same
 * current gap and last indexed ledger, and the alert threshold must behave the
 * same way everywhere at its boundary.
 *
 * Threshold interaction: `INDEXER_MONITOR_MAX_LEDGER_LAG` is the largest
 * tolerated gap. A gap equal to it does not escalate; one more missing ledger
 * does. Escalation never changes `outcome` (lag with healthy RPC is `success`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

const gauges = vi.hoisted(() => ({
  lastIndexedLedger: { set: vi.fn() },
  indexerLatestLedger: { set: vi.fn() },
  indexerLedgerLag: { set: vi.fn() },
  indexerOutcome: { set: vi.fn() },
  indexerGapEscalated: { set: vi.fn() },
  indexerGapAlertThreshold: { set: vi.fn() },
}));

vi.mock("./metrics", () => ({
  eventsIndexedTotal: { inc: vi.fn() },
  ledgersScannedTotal: { inc: vi.fn() },
  indexerErrorsTotal: { inc: vi.fn() },
  indexerCircuitState: { set: vi.fn() },
  indexerEventsDedupedTotal: { inc: vi.fn() },
  indexerPollDurationMs: { set: vi.fn() },
  ...gauges,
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
        return { getLatestLedger: mockGetLatestLedger, getEvents: mockGetEvents };
      }),
    },
  };
});

import {
  initIndexer,
  startIndexer,
  stopIndexer,
  resetIndexerState,
  getIndexerMonitoringSnapshot,
  CircuitState,
  type IndexerMonitoringSnapshot,
} from "./indexer";
import {
  DEFAULT_INDEXER_MONITOR_MAX_LEDGER_LAG,
  classifyIndexerOutcome,
  describeIndexerGap,
  getIndexerGapAlertThreshold,
  refreshIndexerMetrics,
} from "./indexerMonitor";

let contractCounter = 0;
function nextContractId(): string {
  return `GAPTEST${String(++contractCounter).padStart(3, "0")}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);
}

function setupDb(lastLedger?: number): void {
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
  if (lastLedger !== undefined) {
    db.prepare("INSERT INTO indexer_cursor (id, last_ledger_sequence) VALUES (1, ?)").run(lastLedger);
  }
}

async function runOnePoll(contractId: string): Promise<void> {
  initIndexer("https://rpc.example.com", contractId, "Test SDF Network ; September 2015");
  return new Promise<void>((resolve) => {
    startIndexer(50);
    setTimeout(() => {
      stopIndexer();
      resolve();
    }, 150);
  });
}

function snapshot(overrides: Partial<IndexerMonitoringSnapshot> = {}): IndexerMonitoringSnapshot {
  return {
    rpcConfigured: true,
    latestLedger: 1_000,
    indexedLedger: 1_000,
    ledgerLag: 0,
    consecutiveFailures: 0,
    failureThreshold: 5,
    circuitState: CircuitState.CLOSED,
    lastFailureKind: null,
    pollInFlight: false,
    ...overrides,
  };
}

function lagSnapshot(lag: number, head = 10_000): IndexerMonitoringSnapshot {
  return snapshot({ latestLedger: head, indexedLedger: head - lag, ledgerLag: lag });
}

const lastSet = (g: { set: ReturnType<typeof vi.fn> }) => {
  const calls = g.set.mock.calls;
  return calls.length ? calls[calls.length - 1][0] : undefined;
};

const savedEnv = process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;

beforeEach(() => {
  vi.clearAllMocks();
  resetIndexerState();
  delete process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
});

afterEach(() => {
  stopIndexer();
  if (savedEnv === undefined) delete process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
  else process.env.INDEXER_MONITOR_MAX_LEDGER_LAG = savedEnv;
});

describe("alert threshold configuration", () => {
  it("defaults to the validateEnv default of 100", () => {
    expect(getIndexerGapAlertThreshold({})).toBe(100);
    expect(DEFAULT_INDEXER_MONITOR_MAX_LEDGER_LAG).toBe(100);
  });

  it("reads INDEXER_MONITOR_MAX_LEDGER_LAG, accepting 0", () => {
    expect(getIndexerGapAlertThreshold({ INDEXER_MONITOR_MAX_LEDGER_LAG: "250" })).toBe(250);
    expect(getIndexerGapAlertThreshold({ INDEXER_MONITOR_MAX_LEDGER_LAG: "0" })).toBe(0);
  });

  it("falls back to the default for invalid values instead of throwing", () => {
    for (const bad of ["", "  ", "-1", "1.5", "lots"]) {
      expect(getIndexerGapAlertThreshold({ INDEXER_MONITOR_MAX_LEDGER_LAG: bad })).toBe(100);
    }
  });
});

describe("missing ledger at the alert threshold", () => {
  it("does not escalate at exactly the threshold, escalates one ledger past it", () => {
    expect(describeIndexerGap(lagSnapshot(99), 100).escalated).toBe(false);
    expect(describeIndexerGap(lagSnapshot(100), 100).escalated).toBe(false);
    expect(describeIndexerGap(lagSnapshot(101), 100).escalated).toBe(true);
  });

  it("escalates on any gap with a threshold of 0, but not on a zero gap", () => {
    expect(describeIndexerGap(lagSnapshot(0), 0).escalated).toBe(false);
    expect(describeIndexerGap(lagSnapshot(1), 0).escalated).toBe(true);
  });

  it("never escalates before an RPC head has been observed", () => {
    const gap = describeIndexerGap(snapshot({ latestLedger: null, indexedLedger: 50, ledgerLag: 0 }), 0);
    expect(gap).toEqual({ lastIndexedLedger: 50, latestLedger: null, currentGap: 0, alertThreshold: 0, escalated: false });
  });

  it("uses INDEXER_MONITOR_MAX_LEDGER_LAG when no threshold is passed", () => {
    process.env.INDEXER_MONITOR_MAX_LEDGER_LAG = "10";
    expect(classifyIndexerOutcome(lagSnapshot(10)).gap.escalated).toBe(false);
    expect(classifyIndexerOutcome(lagSnapshot(11)).gap.escalated).toBe(true);
  });
});

describe("outcome signal carries one consistent gap", () => {
  it("gap block mirrors the snapshot's checkpoint, head and lag", () => {
    const s = lagSnapshot(150, 5_000);
    const signal = classifyIndexerOutcome(s, 100);
    expect(signal.gap).toEqual({
      lastIndexedLedger: s.indexedLedger,
      latestLedger: s.latestLedger,
      currentGap: s.ledgerLag,
      alertThreshold: 100,
      escalated: true,
    });
  });

  it("escalation adds a detail sentence but keeps outcome success with healthy RPC", () => {
    const quiet = classifyIndexerOutcome(lagSnapshot(100), 100);
    const loud = classifyIndexerOutcome(lagSnapshot(101), 100);
    expect(quiet.outcome).toBe("success");
    expect(loud.outcome).toBe("success");
    expect(quiet.detail).not.toMatch(/Gap escalation/);
    expect(loud.detail).toContain(
      "Gap escalation: 101 unindexed ledger(s) exceed the 100-ledger alert threshold (last indexed ledger 9899, RPC head 10000).",
    );
  });

  it("escalation does not mask a blocked circuit", () => {
    const signal = classifyIndexerOutcome(
      snapshot({ latestLedger: 2_000, indexedLedger: 1_000, ledgerLag: 1_000, circuitState: CircuitState.OPEN, consecutiveFailures: 5 }),
      100,
    );
    expect(signal.outcome).toBe("blocked");
    expect(signal.gap.escalated).toBe(true);
    expect(signal.detail).toMatch(/^RPC polling is blocked/);
  });
});

describe("Prometheus gauges agree with the outcome signal", () => {
  it("refreshIndexerMetrics publishes checkpoint, head, gap, threshold and escalation from one snapshot", () => {
    process.env.INDEXER_MONITOR_MAX_LEDGER_LAG = "100";
    const s = lagSnapshot(101, 7_000);
    const signal = refreshIndexerMetrics(s);

    expect(lastSet(gauges.lastIndexedLedger)).toBe(signal.gap.lastIndexedLedger);
    expect(lastSet(gauges.indexerLatestLedger)).toBe(signal.gap.latestLedger);
    expect(lastSet(gauges.indexerLedgerLag)).toBe(signal.gap.currentGap);
    expect(lastSet(gauges.indexerGapAlertThreshold)).toBe(100);
    expect(lastSet(gauges.indexerGapEscalated)).toBe(1);
    expect(lastSet(gauges.indexerOutcome)).toBe(0);
  });

  it("publishes escalated=0 at exactly the threshold", () => {
    process.env.INDEXER_MONITOR_MAX_LEDGER_LAG = "100";
    refreshIndexerMetrics(lagSnapshot(100));
    expect(lastSet(gauges.indexerGapEscalated)).toBe(0);
  });

  it("does not publish a head before one has been observed", () => {
    refreshIndexerMetrics(snapshot({ latestLedger: null, indexedLedger: 10, ledgerLag: 0 }));
    expect(gauges.indexerLatestLedger.set).not.toHaveBeenCalled();
    expect(lastSet(gauges.indexerLedgerLag)).toBe(0);
    expect(lastSet(gauges.indexerGapEscalated)).toBe(0);
  });
});

describe("indexer keeps snapshot and gauges aligned", () => {
  it("after a poll, the gauges equal the snapshot's checkpoint, head and gap", async () => {
    setupDb(500);
    mockGetLatestLedger.mockResolvedValue({ sequence: 650 });
    mockGetEvents.mockResolvedValue({ events: [] });

    await runOnePoll(nextContractId());

    const s = getIndexerMonitoringSnapshot();
    expect(lastSet(gauges.lastIndexedLedger)).toBe(s.indexedLedger);
    expect(lastSet(gauges.indexerLatestLedger)).toBe(s.latestLedger);
    expect(lastSet(gauges.indexerLedgerLag)).toBe(s.ledgerLag);
  });

  it("init publishes the loaded checkpoint and a zero gap (no head yet) together", () => {
    setupDb(800);
    initIndexer("https://rpc.example.com", nextContractId(), "Test SDF Network ; September 2015");

    const s = getIndexerMonitoringSnapshot();
    expect(s.latestLedger).toBeNull();
    expect(lastSet(gauges.lastIndexedLedger)).toBe(800);
    expect(lastSet(gauges.indexerLedgerLag)).toBe(0);
    expect(describeIndexerGap(s, 0).escalated).toBe(false);
  });

  it("the checkpoint is never reported ahead of the RPC head", async () => {
    setupDb(990);
    mockGetLatestLedger.mockResolvedValue({ sequence: 1_000 });
    // An event at a ledger past the polled head (the head moved during the poll).
    mockGetEvents.mockResolvedValue({
      events: [
        {
          topic: ["Stream", "Claimed"],
          value: { stream_id: BigInt(1), recipient: "GRECIPIENT", amount: BigInt(5) },
          ledgerClosedAt: new Date(1_700_000_000_000).toISOString(),
          ledger: 1_005,
          id: "evt-1005",
          pagingToken: "evt-1005",
        },
      ],
    });

    await runOnePoll(nextContractId());

    const s = getIndexerMonitoringSnapshot();
    expect(s.latestLedger).not.toBeNull();
    expect(s.latestLedger!).toBeGreaterThanOrEqual(s.indexedLedger);
    expect(s.ledgerLag).toBe(Math.max(0, s.latestLedger! - s.indexedLedger));
    expect(lastSet(gauges.indexerLatestLedger)).toBe(s.latestLedger);
    expect(lastSet(gauges.lastIndexedLedger)).toBe(s.indexedLedger);
  });
});
