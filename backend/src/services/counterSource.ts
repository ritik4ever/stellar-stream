import { createHash, randomBytes } from "crypto";

/**
 * Counter source, reset-aware rates and counted-event references
 * (SSB-2026-491, SSB-2026-495).
 *
 * Prometheus counters in `metrics.ts` live in process memory. A restart starts
 * them again from zero, so a consumer that only sees "value went down" cannot
 * tell a restart from a bug, and a naive `(now - before) / seconds` goes
 * negative. This module gives every consumer the same three facts:
 *
 * 1. **Counter source** — where the numbers live and when they started
 *    (`getCounterSource`). Counters are NOT persisted; a restart resets them.
 * 2. **Reliable rate** — `computeCounterRate` returns a rate only when two
 *    samples come from the same process, the value did not fall, and the
 *    interval is sane. Otherwise `reliable` is false with a reason, never a
 *    negative or invented number.
 * 3. **Counted-event outcome** — for an indexer event, whether its count is
 *    `pending` (seen inside an open database transaction, not yet counted) or
 *    `committed` (the transaction succeeded and the counter moved), plus how
 *    many times it was replayed. Events are identified by a redacted reference,
 *    never by the raw RPC event id.
 *
 * Nothing here carries RPC URLs, contract IDs, wallet addresses or payloads.
 */

// ─── Counter source ──────────────────────────────────────────────────────────

export interface CounterSource {
  /** Always `process_memory`: counters reset when the process restarts. */
  source: "process_memory";
  /** Random per-process identifier. A different value means the counters restarted. */
  instanceId: string;
  /** ISO time the counters started from zero. */
  startedAt: string;
  startedAtSeconds: number;
  uptimeSeconds: number;
  resetsOnRestart: true;
  persisted: false;
}

export interface CounterSourceHandle {
  readonly instanceId: string;
  readonly startedAtMs: number;
  describe(nowMs?: number): CounterSource;
}

export function createCounterSource(
  startedAtMs: number = Date.now(),
  instanceId: string = randomBytes(6).toString("hex"),
): CounterSourceHandle {
  return {
    instanceId,
    startedAtMs,
    describe(nowMs: number = Date.now()): CounterSource {
      return {
        source: "process_memory",
        instanceId,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtSeconds: Math.floor(startedAtMs / 1000),
        uptimeSeconds: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
        resetsOnRestart: true,
        persisted: false,
      };
    },
  };
}

/** The counter source of this process. */
export const processCounterSource = createCounterSource();

export function getCounterSource(nowMs?: number): CounterSource {
  return processCounterSource.describe(nowMs);
}

// ─── Reliable rate ───────────────────────────────────────────────────────────

export interface CounterSample {
  value: number;
  atMs: number;
  instanceId: string;
}

export type CounterRateReason =
  | "ok"
  | "no_previous_sample"
  | "invalid_sample"
  | "process_restarted"
  | "counter_reset"
  | "clock_went_backwards"
  | "interval_too_short"
  | "interval_too_long";

export interface CounterRate {
  /** Increase per second over the window. Null whenever `reliable` is false. */
  ratePerSecond: number | null;
  reliable: boolean;
  reason: CounterRateReason;
  windowSeconds: number | null;
}

export interface CounterRateOptions {
  /** Shorter windows are too noisy to call a rate. Default 1s. */
  minIntervalMs?: number;
  /** Longer windows are too stale to call current. Default 15 minutes. */
  maxIntervalMs?: number;
}

export const DEFAULT_MIN_RATE_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_RATE_INTERVAL_MS = 15 * 60 * 1_000;

function unreliable(reason: CounterRateReason, windowSeconds: number | null = null): CounterRate {
  return { ratePerSecond: null, reliable: false, reason, windowSeconds };
}

function validSample(sample: CounterSample | null | undefined): sample is CounterSample {
  return (
    !!sample &&
    Number.isFinite(sample.value) &&
    sample.value >= 0 &&
    Number.isFinite(sample.atMs) &&
    typeof sample.instanceId === "string" &&
    sample.instanceId.length > 0
  );
}

/**
 * Rate of a counter between two samples. Only ever returns a number when the
 * two samples really are comparable.
 */
export function computeCounterRate(
  previous: CounterSample | null | undefined,
  current: CounterSample,
  options: CounterRateOptions = {},
): CounterRate {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_RATE_INTERVAL_MS;
  const maxIntervalMs = options.maxIntervalMs ?? DEFAULT_MAX_RATE_INTERVAL_MS;

  if (!validSample(current)) return unreliable("invalid_sample");
  if (previous === null || previous === undefined) return unreliable("no_previous_sample");
  if (!validSample(previous)) return unreliable("invalid_sample");

  if (previous.instanceId !== current.instanceId) return unreliable("process_restarted");
  if (current.value < previous.value) return unreliable("counter_reset");

  const intervalMs = current.atMs - previous.atMs;
  if (intervalMs < 0) return unreliable("clock_went_backwards");
  const windowSeconds = intervalMs / 1000;
  if (intervalMs < minIntervalMs) return unreliable("interval_too_short", windowSeconds);
  if (intervalMs > maxIntervalMs) return unreliable("interval_too_long", windowSeconds);

  return {
    ratePerSecond: (current.value - previous.value) / windowSeconds,
    reliable: true,
    reason: "ok",
    windowSeconds,
  };
}

/** Remembers the last sample of each named counter and turns each new one into a rate. */
export class CounterRateTracker {
  private readonly last = new Map<string, CounterSample>();

  constructor(
    private readonly instanceId: string = processCounterSource.instanceId,
    private readonly options: CounterRateOptions = {},
  ) {}

  observe(name: string, value: number, nowMs: number = Date.now()): CounterRate {
    const current: CounterSample = { value, atMs: nowMs, instanceId: this.instanceId };
    const rate = computeCounterRate(this.last.get(name), current, this.options);
    // Always advance, so one bad sample does not poison every later rate.
    if (validSample(current)) this.last.set(name, current);
    return rate;
  }
}

// ─── Redacted event reference ────────────────────────────────────────────────

/**
 * Stable, non-reversible reference for an indexer event. It lets an operator
 * match a replay in the logs to a row in the monitoring output without the raw
 * RPC event id (which encodes ledger and transaction ordering) being published.
 */
export function redactEventRef(rawEventId: string): string {
  return `evt_${createHash("sha256").update(rawEventId).digest("hex").slice(0, 12)}`;
}

/**
 * Stable, non-reversible reference for an indexer poll request. Lets an
 * operator cite the poll that raised an alert without publishing its internal
 * cycle id.
 */
export function redactRequestRef(rawRequestId: string | number): string {
  return `req_${createHash("sha256").update(String(rawRequestId)).digest("hex").slice(0, 12)}`;
}

// ─── Counted-event ledger ────────────────────────────────────────────────────

export type CountedEventState = "pending" | "committed";

export interface CountedEventRecord {
  ref: string;
  state: CountedEventState;
  /** How many times the same event was seen again after it was committed. */
  replays: number;
  ledger: number | null;
}

export type CountedEventLookup = CountedEventRecord | { ref: string; state: "unknown" };

export const DEFAULT_COUNTED_EVENT_CAPACITY = 500;

/**
 * Bounded, in-memory record of recent counted events. A restart empties it;
 * the database remains the durable record, so an event replayed after a restart
 * is reported as `committed` (the insert was ignored because the row exists).
 */
export class CountedEventLedger {
  private readonly records = new Map<string, CountedEventRecord>();

  constructor(private readonly capacity: number = DEFAULT_COUNTED_EVENT_CAPACITY) {}

  /** The event was handled inside a database transaction that has not committed. */
  begin(ref: string, ledger: number | null = null): void {
    const existing = this.records.get(ref);
    if (existing) return;
    this.remember({ ref, state: "pending", replays: 0, ledger });
  }

  /**
   * The transaction committed.
   * @param result `inserted` — newly counted. `deduped` — the row already existed (a replay).
   */
  settle(ref: string, result: "inserted" | "deduped", ledger: number | null = null): void {
    const existing = this.records.get(ref);
    if (result === "inserted") {
      this.remember({ ref, state: "committed", replays: existing?.replays ?? 0, ledger: ledger ?? existing?.ledger ?? null });
      return;
    }
    // Deduped: the row was already committed, either earlier in this process or before a restart.
    this.remember({
      ref,
      state: "committed",
      replays: (existing?.state === "committed" ? existing.replays : 0) + 1,
      ledger: ledger ?? existing?.ledger ?? null,
    });
  }

  /** The transaction rolled back: nothing was counted, so forget the pending marks. */
  rollback(refs: Iterable<string>): void {
    for (const ref of refs) {
      if (this.records.get(ref)?.state === "pending") this.records.delete(ref);
    }
  }

  outcomeOf(ref: string): CountedEventLookup {
    const record = this.records.get(ref);
    return record ? { ...record } : { ref, state: "unknown" };
  }

  /** Most recent first. */
  recent(limit = 20): CountedEventRecord[] {
    const all = [...this.records.values()].reverse();
    return all.slice(0, Math.max(0, limit)).map((r) => ({ ...r }));
  }

  get size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }

  private remember(record: CountedEventRecord): void {
    // Re-insert so the map stays ordered by most recent activity.
    this.records.delete(record.ref);
    this.records.set(record.ref, record);
    while (this.records.size > this.capacity) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }
}

/** Shared by the indexer and the monitoring endpoint. */
export const countedEvents = new CountedEventLedger();
