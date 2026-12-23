import { describe, it, expect } from "vitest";
import {
  CounterRateTracker,
  CountedEventLedger,
  DEFAULT_MAX_RATE_INTERVAL_MS,
  DEFAULT_MIN_RATE_INTERVAL_MS,
  computeCounterRate,
  createCounterSource,
  getCounterSource,
  processCounterSource,
  redactEventRef,
  redactRequestRef,
  type CounterSample,
} from "./counterSource";

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const sample = (value: number, atMs: number, instanceId = "a1"): CounterSample => ({ value, atMs, instanceId });

describe("counter source", () => {
  it("describes counters as process memory that resets on restart", () => {
    const source = createCounterSource(T0, "abc123").describe(T0 + 90_000);
    expect(source).toEqual({
      source: "process_memory",
      instanceId: "abc123",
      startedAt: "2026-01-01T12:00:00.000Z",
      startedAtSeconds: Math.floor(T0 / 1000),
      uptimeSeconds: 90,
      resetsOnRestart: true,
      persisted: false,
    });
  });

  it("never reports negative uptime if the clock moves backwards", () => {
    expect(createCounterSource(T0, "x").describe(T0 - 5_000).uptimeSeconds).toBe(0);
  });

  it("gives each process instance a distinct random id, and the shared handle is stable", () => {
    const a = createCounterSource();
    const b = createCounterSource();
    expect(a.instanceId).toMatch(/^[0-9a-f]{12}$/);
    expect(a.instanceId).not.toBe(b.instanceId);
    expect(getCounterSource().instanceId).toBe(processCounterSource.instanceId);
    expect(getCounterSource().instanceId).toBe(getCounterSource().instanceId);
  });
});

describe("computeCounterRate", () => {
  it("computes a rate over a normal window", () => {
    expect(computeCounterRate(sample(10, T0), sample(70, T0 + 30_000))).toEqual({
      ratePerSecond: 2,
      reliable: true,
      reason: "ok",
      windowSeconds: 30,
    });
  });

  it("reports zero, not unreliable, when nothing was counted", () => {
    expect(computeCounterRate(sample(5, T0), sample(5, T0 + 10_000))).toMatchObject({ ratePerSecond: 0, reliable: true });
  });

  it("has no rate without a previous sample", () => {
    for (const previous of [null, undefined]) {
      expect(computeCounterRate(previous, sample(5, T0))).toEqual({
        ratePerSecond: null,
        reliable: false,
        reason: "no_previous_sample",
        windowSeconds: null,
      });
    }
  });

  it("flags a restart by instance id, even when the value happens to be higher", () => {
    const rate = computeCounterRate(sample(10, T0, "old"), sample(500, T0 + 10_000, "new"));
    expect(rate).toMatchObject({ ratePerSecond: null, reliable: false, reason: "process_restarted" });
  });

  it("flags a value that fell as a counter reset, never a negative rate", () => {
    const rate = computeCounterRate(sample(100, T0), sample(3, T0 + 10_000));
    expect(rate).toMatchObject({ ratePerSecond: null, reliable: false, reason: "counter_reset" });
  });

  it("flags a clock that went backwards", () => {
    expect(computeCounterRate(sample(1, T0), sample(2, T0 - 1_000)).reason).toBe("clock_went_backwards");
  });

  it("rejects a window shorter than the minimum and accepts exactly the minimum", () => {
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + DEFAULT_MIN_RATE_INTERVAL_MS - 1))).toMatchObject({
      reliable: false,
      reason: "interval_too_short",
    });
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + DEFAULT_MIN_RATE_INTERVAL_MS))).toMatchObject({
      reliable: true,
      ratePerSecond: 1,
    });
  });

  it("rejects a window longer than the maximum and accepts exactly the maximum", () => {
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + DEFAULT_MAX_RATE_INTERVAL_MS + 1))).toMatchObject({
      reliable: false,
      reason: "interval_too_long",
    });
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + DEFAULT_MAX_RATE_INTERVAL_MS)).reliable).toBe(true);
  });

  it("honours custom window limits", () => {
    const options = { minIntervalMs: 10_000, maxIntervalMs: 20_000 };
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + 5_000), options).reason).toBe("interval_too_short");
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + 25_000), options).reason).toBe("interval_too_long");
    expect(computeCounterRate(sample(1, T0), sample(2, T0 + 15_000), options).reliable).toBe(true);
  });

  it.each([
    ["NaN value", sample(NaN, T0)],
    ["negative value", sample(-1, T0)],
    ["infinite value", sample(Infinity, T0)],
    ["NaN time", sample(1, NaN)],
    ["empty instance", sample(1, T0, "")],
  ])("treats %s as an invalid sample", (_name, bad) => {
    expect(computeCounterRate(sample(1, T0 - 10_000), bad).reason).toBe("invalid_sample");
    expect(computeCounterRate(bad, sample(1, T0)).reason).toBe("invalid_sample");
  });

  it("never returns a rate when unreliable", () => {
    const cases = [
      computeCounterRate(null, sample(1, T0)),
      computeCounterRate(sample(9, T0), sample(1, T0 + 5_000)),
      computeCounterRate(sample(1, T0, "a"), sample(9, T0 + 5_000, "b")),
    ];
    for (const rate of cases) {
      expect(rate.reliable).toBe(false);
      expect(rate.ratePerSecond).toBeNull();
    }
  });
});

describe("CounterRateTracker", () => {
  it("is unreliable on the first sample, then reliable", () => {
    const tracker = new CounterRateTracker("p1");
    expect(tracker.observe("events", 10, T0).reason).toBe("no_previous_sample");
    expect(tracker.observe("events", 40, T0 + 10_000)).toMatchObject({ ratePerSecond: 3, reliable: true });
  });

  it("tracks counters independently", () => {
    const tracker = new CounterRateTracker("p1");
    tracker.observe("a", 0, T0);
    tracker.observe("b", 0, T0);
    expect(tracker.observe("a", 10, T0 + 10_000).ratePerSecond).toBe(1);
    expect(tracker.observe("b", 50, T0 + 10_000).ratePerSecond).toBe(5);
  });

  it("recovers after a reset instead of staying poisoned", () => {
    const tracker = new CounterRateTracker("p1");
    tracker.observe("events", 100, T0);
    expect(tracker.observe("events", 2, T0 + 10_000).reason).toBe("counter_reset");
    expect(tracker.observe("events", 22, T0 + 20_000)).toMatchObject({ ratePerSecond: 2, reliable: true });
  });
});

describe("redactEventRef", () => {
  it("is stable, short and prefixed", () => {
    const ref = redactEventRef("0000000123456-0000000001");
    expect(ref).toMatch(/^evt_[0-9a-f]{12}$/);
    expect(redactEventRef("0000000123456-0000000001")).toBe(ref);
  });

  it("differs for different events", () => {
    expect(redactEventRef("a")).not.toBe(redactEventRef("b"));
  });

  it("does not contain the raw id", () => {
    const raw = "0000000123456-0000000001";
    expect(redactEventRef(raw)).not.toContain("123456");
  });
});

describe("redactRequestRef", () => {
  it("is stable, short and prefixed for numeric and string request ids", () => {
    expect(redactRequestRef(42)).toMatch(/^req_[0-9a-f]{12}$/);
    expect(redactRequestRef(42)).toBe(redactRequestRef("42"));
    expect(redactRequestRef(42)).not.toBe(redactRequestRef(43));
  });

  it("does not contain the raw request id", () => {
    expect(redactRequestRef(123456)).not.toContain("123456");
  });
});

describe("CountedEventLedger", () => {
  it("shows an event as pending until its transaction commits, then committed", () => {
    const ledger = new CountedEventLedger();
    ledger.begin("evt_a", 10);
    expect(ledger.outcomeOf("evt_a")).toEqual({ ref: "evt_a", state: "pending", replays: 0, ledger: 10 });
    ledger.settle("evt_a", "inserted", 10);
    expect(ledger.outcomeOf("evt_a")).toEqual({ ref: "evt_a", state: "committed", replays: 0, ledger: 10 });
  });

  it("forgets pending events when the transaction rolls back, so nothing claims a count", () => {
    const ledger = new CountedEventLedger();
    ledger.begin("evt_a");
    ledger.begin("evt_b");
    ledger.rollback(["evt_a", "evt_b"]);
    expect(ledger.outcomeOf("evt_a").state).toBe("unknown");
    expect(ledger.size).toBe(0);
  });

  it("does not roll back an event that is already committed", () => {
    const ledger = new CountedEventLedger();
    ledger.begin("evt_a");
    ledger.settle("evt_a", "inserted");
    ledger.rollback(["evt_a"]);
    expect(ledger.outcomeOf("evt_a").state).toBe("committed");
  });

  it("counts a replay of a committed event without changing its state", () => {
    const ledger = new CountedEventLedger();
    ledger.begin("evt_a");
    ledger.settle("evt_a", "inserted");
    ledger.begin("evt_a");
    ledger.settle("evt_a", "deduped");
    ledger.settle("evt_a", "deduped");
    expect(ledger.outcomeOf("evt_a")).toMatchObject({ state: "committed", replays: 2 });
  });

  it("reports an event replayed after a restart as committed, since the row already exists", () => {
    const ledger = new CountedEventLedger(); // empty, as after a restart
    ledger.begin("evt_a", 5);
    ledger.settle("evt_a", "deduped", 5);
    expect(ledger.outcomeOf("evt_a")).toEqual({ ref: "evt_a", state: "committed", replays: 1, ledger: 5 });
  });

  it("reports an event it never saw as unknown", () => {
    expect(new CountedEventLedger().outcomeOf("evt_zzz")).toEqual({ ref: "evt_zzz", state: "unknown" });
  });

  it("lists the most recent first and honours the limit", () => {
    const ledger = new CountedEventLedger();
    for (const ref of ["evt_1", "evt_2", "evt_3"]) {
      ledger.begin(ref);
      ledger.settle(ref, "inserted");
    }
    expect(ledger.recent().map((r) => r.ref)).toEqual(["evt_3", "evt_2", "evt_1"]);
    expect(ledger.recent(2).map((r) => r.ref)).toEqual(["evt_3", "evt_2"]);
    expect(ledger.recent(0)).toEqual([]);
  });

  it("moves a replayed event to the front", () => {
    const ledger = new CountedEventLedger();
    for (const ref of ["evt_1", "evt_2"]) {
      ledger.begin(ref);
      ledger.settle(ref, "inserted");
    }
    ledger.settle("evt_1", "deduped");
    expect(ledger.recent().map((r) => r.ref)).toEqual(["evt_1", "evt_2"]);
  });

  it("evicts the oldest event beyond its capacity", () => {
    const ledger = new CountedEventLedger(3);
    for (const ref of ["evt_1", "evt_2", "evt_3", "evt_4"]) {
      ledger.begin(ref);
      ledger.settle(ref, "inserted");
    }
    expect(ledger.size).toBe(3);
    expect(ledger.outcomeOf("evt_1").state).toBe("unknown");
    expect(ledger.outcomeOf("evt_4").state).toBe("committed");
  });

  it("returns copies, so callers cannot change the ledger", () => {
    const ledger = new CountedEventLedger();
    ledger.begin("evt_a");
    ledger.settle("evt_a", "inserted");
    (ledger.outcomeOf("evt_a") as { replays: number }).replays = 99;
    ledger.recent()[0].replays = 99;
    expect(ledger.outcomeOf("evt_a")).toMatchObject({ replays: 0 });
  });

  it("clears", () => {
    const ledger = new CountedEventLedger();
    ledger.begin("evt_a");
    ledger.clear();
    expect(ledger.size).toBe(0);
  });
});
