/**
 * indexer.countedEvents.test.ts
 *
 * Counted-event references and pending/committed outcomes through the real
 * indexer path (SSB-2026-495, SSB-2026-491). RPC and database are doubles.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

const { mockEventsIndexedTotal, mockDedupedTotal } = vi.hoisted(() => ({
  mockEventsIndexedTotal: { inc: vi.fn() },
  mockDedupedTotal: { inc: vi.fn() },
}));

vi.mock("./metrics", () => ({
  eventsIndexedTotal: mockEventsIndexedTotal,
  ledgersScannedTotal: { inc: vi.fn() },
  lastIndexedLedger: { set: vi.fn() },
  indexerLatestLedger: { set: vi.fn() },
  indexerLedgerLag: { set: vi.fn() },
  indexerErrorsTotal: { inc: vi.fn() },
  indexerCircuitState: { set: vi.fn() },
  indexerEventsDedupedTotal: mockDedupedTotal,
  indexerPollDurationMs: { set: vi.fn() },
}));

let db: InstanceType<typeof Database>;
vi.mock("./db", () => ({ getDb: () => db }));

const { mockGetLatestLedger, mockGetEvents } = vi.hoisted(() => ({
  mockGetLatestLedger: vi.fn(),
  mockGetEvents: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    scValToNative: (v: any) => v,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(function () {
        return { getLatestLedger: mockGetLatestLedger, getEvents: mockGetEvents };
      }),
    },
  };
});

import { initIndexer, startIndexer, stopIndexer, resetIndexerState } from "./indexer";
import { countedEvents, redactEventRef } from "./counterSource";
import { logger } from "../logger";

let contractCounter = 0;
const nextContractId = () => `COUNTEDEVT${String(++contractCounter).padStart(4, "0")}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);

function setupDb(lastLedger: number): void {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE stream_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL, event_type TEXT NOT NULL,
      ledger_sequence INTEGER, timestamp INTEGER NOT NULL, actor TEXT, amount REAL, metadata TEXT
    );
    CREATE UNIQUE INDEX idx_stream_events_dedup ON stream_events(stream_id, event_type, ledger_sequence) WHERE ledger_sequence IS NOT NULL;
    CREATE TABLE indexer_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), last_ledger_sequence INTEGER NOT NULL);
  `);
  db.prepare("INSERT INTO indexer_cursor (id, last_ledger_sequence) VALUES (1, ?)").run(lastLedger);
}

const rowCount = () => (db.prepare("SELECT COUNT(*) AS n FROM stream_events").get() as { n: number }).n;

function created(streamId: number, ledger: number, id: string): object {
  return {
    id,
    topic: ["Stream", "Created"],
    value: {
      stream_id: BigInt(streamId),
      sender: "GSENDER",
      recipient: "GRECIPIENT",
      token: "GTOKEN",
      total_amount: BigInt(10_000),
      start_time: BigInt(1_700_000_000),
      end_time: BigInt(1_700_100_000),
    },
    ledgerClosedAt: new Date(1_700_000_000_000).toISOString(),
    ledger,
  };
}

async function poll(contractId: string, durationMs = 80): Promise<void> {
  initIndexer("https://rpc.example.com", contractId, "Test SDF Network ; September 2015");
  await new Promise<void>((resolve) => {
    startIndexer(5000);
    setTimeout(() => {
      stopIndexer();
      resolve();
    }, durationMs);
  });
}

const RAW_A = "0000000000000000105-0000000001";
const RAW_B = "0000000000000000110-0000000002";

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.INDEXER_START_LEDGER;
  delete process.env.INDEXER_FALLBACK_POLLING_ENABLED;
  resetIndexerState();
  countedEvents.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  stopIndexer();
  delete process.env.INDEXER_FALLBACK_POLLING_ENABLED;
  resetIndexerState();
  countedEvents.clear();
});

describe.each([
  ["cursor pagination", false],
  ["fallback polling", true],
])("counted events (%s)", (_mode, fallback) => {
  beforeEach(() => {
    if (fallback) process.env.INDEXER_FALLBACK_POLLING_ENABLED = "true";
  });

  const serve = (events: object[]) => {
    mockGetEvents.mockReset();
    mockGetEvents.mockResolvedValue(fallback ? { events } : { events, cursor: undefined });
  };

  it("marks newly indexed events committed, under redacted references", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    serve([created(1, 105, RAW_A), created(2, 110, RAW_B)]);

    await poll(nextContractId());

    expect(rowCount()).toBe(2);
    expect(mockEventsIndexedTotal.inc).toHaveBeenCalledWith(2);
    expect(countedEvents.outcomeOf(redactEventRef(RAW_A))).toEqual({
      ref: redactEventRef(RAW_A),
      state: "committed",
      replays: 0,
      ledger: 105,
    });
    expect(countedEvents.outcomeOf(redactEventRef(RAW_B)).state).toBe("committed");
    // Only references are stored, never the raw ids.
    expect(JSON.stringify(countedEvents.recent())).not.toContain("0000000000000000105");
  });

  it("is still pending when the transaction has committed but the outcome is not yet settled", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    serve([created(1, 105, RAW_A)]);
    const seenAtSettle: string[] = [];
    const settle = countedEvents.settle.bind(countedEvents);
    vi.spyOn(countedEvents, "settle").mockImplementation((ref, result, ledger) => {
      seenAtSettle.push(countedEvents.outcomeOf(ref).state);
      settle(ref, result, ledger);
    });

    await poll(nextContractId());

    expect(seenAtSettle).toEqual(["pending"]);
    expect(countedEvents.outcomeOf(redactEventRef(RAW_A)).state).toBe("committed");
  });

  it("reports a replayed page as committed with a replay count, and logs only references", async () => {
    setupDb(100);
    const cid = nextContractId();
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    serve([created(1, 105, RAW_A), created(2, 110, RAW_B)]);
    await poll(cid);

    const info = vi.spyOn(logger, "info");
    mockGetLatestLedger.mockResolvedValue({ sequence: 130 });
    serve([created(1, 105, RAW_A), created(2, 110, RAW_B)]);
    await poll(cid);

    expect(rowCount()).toBe(2);
    expect(mockDedupedTotal.inc).toHaveBeenCalledWith(2);
    expect(countedEvents.outcomeOf(redactEventRef(RAW_A))).toMatchObject({ state: "committed", replays: 1 });

    const replayLog = info.mock.calls.map((c) => c[0] as any).find((o) => Array.isArray(o?.replayedEventRefs));
    expect(replayLog.replayedEventRefs.sort()).toEqual([redactEventRef(RAW_A), redactEventRef(RAW_B)].sort());
    expect(JSON.stringify(info.mock.calls)).not.toContain("0000000000000000105");
  });

  it("reports an event replayed after a restart as committed, because its row already exists", async () => {
    setupDb(100);
    const cid = nextContractId();
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    serve([created(1, 105, RAW_A)]);
    await poll(cid);

    countedEvents.clear(); // a restart empties the in-memory record; the database remains
    mockGetLatestLedger.mockResolvedValue({ sequence: 130 });
    serve([created(1, 105, RAW_A)]);
    await poll(cid);

    expect(rowCount()).toBe(1);
    expect(countedEvents.outcomeOf(redactEventRef(RAW_A))).toMatchObject({ state: "committed", replays: 1 });
  });

  it("claims nothing for a batch whose transaction rolled back", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    const broken = { ...created(2, 110, RAW_B), value: {} }; // no stream_id: processing throws
    serve([created(1, 105, RAW_A), broken]);

    await poll(nextContractId());

    expect(rowCount()).toBe(0);
    expect(mockEventsIndexedTotal.inc).not.toHaveBeenCalled();
    expect(countedEvents.outcomeOf(redactEventRef(RAW_A)).state).toBe("unknown");
    expect(countedEvents.size).toBe(0);
  });

  it("ignores events the indexer does not count", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    serve([{ ...created(1, 105, RAW_A), topic: ["Other", "Thing"] }]);
    await poll(nextContractId());
    expect(countedEvents.size).toBe(0);
  });

  it("falls back to ledger and transaction when the RPC event has no id", async () => {
    setupDb(100);
    mockGetLatestLedger.mockResolvedValue({ sequence: 120 });
    const noId = { ...created(1, 105, ""), txHash: "abc" };
    serve([noId]);
    await poll(nextContractId());
    expect(countedEvents.outcomeOf(redactEventRef("105:abc")).state).toBe("committed");
  });
});
