import {
  CounterRateTracker,
  countedEvents,
  getCounterSource,
  type CounterRate,
  type CounterSource,
  type CountedEventRecord,
} from "./counterSource";
import { eventsIndexedTotal, indexerEventsDedupedTotal } from "./metrics";

/**
 * What every consumer of the indexer counters sees (SSB-2026-491, SSB-2026-495):
 * where the counters live, each counter's value with a rate that is only given
 * when it can be trusted, and the most recent counted events by redacted
 * reference with their pending/committed state.
 */
export interface IndexerCounterReport {
  counterSource: CounterSource;
  eventsIndexed: { total: number; rate: CounterRate };
  eventsDeduped: { total: number; rate: CounterRate };
  recentEvents: CountedEventRecord[];
}

/** Shared so that successive monitoring requests are each other's previous sample. */
const sharedTracker = new CounterRateTracker();

export const RECENT_EVENT_LIMIT = 20;

async function totalOf(counter: { get(): Promise<{ values: Array<{ value: number }> }> }): Promise<number> {
  const metric = await counter.get();
  return metric.values.reduce((sum, v) => sum + v.value, 0);
}

export async function describeIndexerCounters(
  nowMs: number = Date.now(),
  tracker: CounterRateTracker = sharedTracker,
): Promise<IndexerCounterReport> {
  const [indexed, deduped] = await Promise.all([totalOf(eventsIndexedTotal), totalOf(indexerEventsDedupedTotal)]);
  return {
    counterSource: getCounterSource(nowMs),
    eventsIndexed: { total: indexed, rate: tracker.observe("events_indexed_total", indexed, nowMs) },
    eventsDeduped: { total: deduped, rate: tracker.observe("indexer_events_deduped_total", deduped, nowMs) },
    recentEvents: countedEvents.recent(RECENT_EVENT_LIMIT),
  };
}
