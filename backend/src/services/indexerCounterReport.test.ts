import { describe, it, expect, beforeEach } from "vitest";
import { CounterRateTracker, countedEvents, getCounterSource, processCounterSource } from "./counterSource";
import { RECENT_EVENT_LIMIT, describeIndexerCounters } from "./indexerCounterReport";
import { eventsIndexedTotal, indexerEventsDedupedTotal, register, counterSourceInfo, countersStartedAtSeconds } from "./metrics";

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

beforeEach(() => {
  countedEvents.clear();
  eventsIndexedTotal.reset();
  indexerEventsDedupedTotal.reset();
});

describe("describeIndexerCounters (SSB-2026-491, SSB-2026-495)", () => {
  it("reports where the counters live", async () => {
    const report = await describeIndexerCounters(T0, new CounterRateTracker());
    expect(report.counterSource).toMatchObject({
      source: "process_memory",
      resetsOnRestart: true,
      persisted: false,
      instanceId: processCounterSource.instanceId,
    });
  });

  it("reads the live counter totals", async () => {
    eventsIndexedTotal.inc(7);
    indexerEventsDedupedTotal.inc(2);
    const report = await describeIndexerCounters(T0, new CounterRateTracker());
    expect(report.eventsIndexed.total).toBe(7);
    expect(report.eventsDeduped.total).toBe(2);
  });

  it("gives no rate on the first sample, a reliable one on the next, and none after a reset", async () => {
    const tracker = new CounterRateTracker();
    eventsIndexedTotal.inc(10);
    const first = await describeIndexerCounters(T0, tracker);
    expect(first.eventsIndexed.rate).toMatchObject({ ratePerSecond: null, reliable: false, reason: "no_previous_sample" });

    eventsIndexedTotal.inc(60);
    const second = await describeIndexerCounters(T0 + 30_000, tracker);
    expect(second.eventsIndexed.rate).toMatchObject({ ratePerSecond: 2, reliable: true, reason: "ok" });

    eventsIndexedTotal.reset(); // what a restart does to every counter
    const third = await describeIndexerCounters(T0 + 60_000, tracker);
    expect(third.eventsIndexed.rate).toMatchObject({ ratePerSecond: null, reliable: false, reason: "counter_reset" });
    expect(third.eventsIndexed.total).toBe(0);

    eventsIndexedTotal.inc(30);
    const fourth = await describeIndexerCounters(T0 + 90_000, tracker);
    expect(fourth.eventsIndexed.rate).toMatchObject({ ratePerSecond: 1, reliable: true });
  });

  it("rates each counter independently", async () => {
    const tracker = new CounterRateTracker();
    await describeIndexerCounters(T0, tracker);
    eventsIndexedTotal.inc(20);
    indexerEventsDedupedTotal.inc(5);
    const report = await describeIndexerCounters(T0 + 10_000, tracker);
    expect(report.eventsIndexed.rate.ratePerSecond).toBe(2);
    expect(report.eventsDeduped.rate.ratePerSecond).toBe(0.5);
  });

  it("lists recent counted events by redacted reference, newest first, within the limit", async () => {
    for (let i = 0; i < RECENT_EVENT_LIMIT + 5; i++) {
      countedEvents.begin(`evt_${i}`, i);
      countedEvents.settle(`evt_${i}`, "inserted", i);
    }
    countedEvents.begin("evt_open", 999);
    const report = await describeIndexerCounters(T0, new CounterRateTracker());
    expect(report.recentEvents).toHaveLength(RECENT_EVENT_LIMIT);
    expect(report.recentEvents[0]).toEqual({ ref: "evt_open", state: "pending", replays: 0, ledger: 999 });
    expect(report.recentEvents[1].state).toBe("committed");
  });

  it("is plain JSON, with no functions or raw identifiers", async () => {
    countedEvents.begin("evt_a", 1);
    const report = await describeIndexerCounters(T0, new CounterRateTracker());
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });
});

describe("Prometheus counter source metrics", () => {
  it("publishes when the counters started and which process owns them", async () => {
    const text = await register.metrics();
    const started = getCounterSource().startedAtSeconds;
    expect(text).toContain(`counters_started_at_seconds ${started}`);
    expect(text).toContain(`counter_source_info{source="process_memory",instance="${processCounterSource.instanceId}"} 1`);
    expect(countersStartedAtSeconds).toBeDefined();
    expect(counterSourceInfo).toBeDefined();
  });
});
