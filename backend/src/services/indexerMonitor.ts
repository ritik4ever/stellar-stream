import {
  indexerOutcome as indexerOutcomeGauge,
  indexerGapEscalated as indexerGapEscalatedGauge,
  indexerGapAlertThreshold as indexerGapAlertThresholdGauge,
  lastIndexedLedger as lastIndexedLedgerGauge,
  indexerLatestLedger as indexerLatestLedgerGauge,
  indexerLedgerLag as indexerLedgerLagGauge,
} from "./metrics";
import {
  CircuitState,
  getIndexerMonitoringSnapshot,
  type IndexerMonitoringSnapshot,
  type IndexerRpcFailureKind,
} from "./indexer";

/**
 * Coarse, secret-free monitoring outcome for the event indexer.
 *
 * Mirrors the webhook delivery outcome signal (`WebhookDeliveryOutcome`) so both
 * operational pipelines share the same three-way vocabulary:
 *
 * - `success` — the circuit is CLOSED, the last poll completed, and the
 *   checkpoint is current.
 * - `transient_delay` — a poll hit a retryable RPC condition (rate limit or
 *   disconnection) but the retry budget is intact, or the breaker is HALF_OPEN
 *   probing recovery; the next scheduled poll resolves it without an owner.
 * - `blocked` — the retry budget is exhausted (circuit OPEN) or work is
 *   outstanding with no RPC endpoint/contract configured; an owner must act.
 */
export type IndexerMonitoringOutcome = "success" | "transient_delay" | "blocked";

/**
 * Stable numeric encoding for the Prometheus gauge and for alert rules.
 * Do not renumber: dashboards and alerts key off these values.
 */
export const INDEXER_OUTCOME_CODES: Record<IndexerMonitoringOutcome, number> = {
  success: 0,
  transient_delay: 1,
  blocked: 2,
};

/** Default for `INDEXER_MONITOR_MAX_LEDGER_LAG` (matches `validateEnv`). */
export const DEFAULT_INDEXER_MONITOR_MAX_LEDGER_LAG = 100;

/**
 * Largest unindexed-ledger gap tolerated before escalation, from
 * `INDEXER_MONITOR_MAX_LEDGER_LAG` (a non-negative integer, validated at
 * startup by `validateEnv`). Falls back to the default for a missing or invalid
 * value so a monitoring read never throws.
 */
export function getIndexerGapAlertThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INDEXER_MONITOR_MAX_LEDGER_LAG;
  if (raw === undefined || raw.trim() === "") return DEFAULT_INDEXER_MONITOR_MAX_LEDGER_LAG;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_INDEXER_MONITOR_MAX_LEDGER_LAG;
}

/**
 * Gap escalation state (SSB-2026-476). Every consumer — the REST endpoint, the
 * Prometheus gauges and the outcome `detail` — reads it from one snapshot, so
 * they always agree on the current gap and the last indexed ledger.
 *
 * Interaction at the threshold: `alertThreshold` is the largest tolerated gap
 * (`INDEXER_MONITOR_MAX_LEDGER_LAG`). A gap of exactly `alertThreshold`
 * missing ledgers does not escalate; one more missing ledger does
 * (`currentGap > alertThreshold`). With a threshold of 0 any gap escalates.
 * Before any RPC head is observed the gap is unknown, reported as 0, and never
 * escalates. Escalation is an alerting signal on top of the outcome: it does
 * not change `outcome`, because lag alone with healthy RPC is still `success`.
 */
export interface IndexerGapState {
  /** Persisted checkpoint (same value as `state.indexedLedger`). */
  lastIndexedLedger: number;
  /** Last RPC head observed, or null before the first successful poll. */
  latestLedger: number | null;
  /** Unindexed ledgers: `max(0, latestLedger - lastIndexedLedger)` (same as `state.ledgerLag`). */
  currentGap: number;
  /** Largest tolerated gap (`INDEXER_MONITOR_MAX_LEDGER_LAG`). */
  alertThreshold: number;
  /** `true` once `currentGap > alertThreshold` with a known head. */
  escalated: boolean;
}

/** Derives the gap escalation state from a snapshot. */
export function describeIndexerGap(
  snapshot: IndexerMonitoringSnapshot,
  alertThreshold: number = getIndexerGapAlertThreshold(),
): IndexerGapState {
  const currentGap = snapshot.latestLedger === null ? 0 : snapshot.ledgerLag;
  return {
    lastIndexedLedger: snapshot.indexedLedger,
    latestLedger: snapshot.latestLedger,
    currentGap,
    alertThreshold,
    escalated: snapshot.latestLedger !== null && currentGap > alertThreshold,
  };
}

export interface IndexerOutcomeSignal {
  outcome: IndexerMonitoringOutcome;
  outcomeCode: number;
  /**
   * Owner-actionable explanation. Deliberately carries only ledgers, counts and
   * enumerated state: never the RPC URL, contract ID, credentials, or a raw
   * provider message, so it is safe to log, scrape, and paste into an incident
   * channel.
   */
  detail: string;
  state: IndexerMonitoringSnapshot;
  /** Gap escalation state derived from `state`. */
  gap: IndexerGapState;
}

/**
 * Turns an enumerated failure kind into prose. The raw provider error is never
 * replayed here: messages can embed a URL or credential.
 */
function describeFailureKind(kind: IndexerRpcFailureKind | null): string {
  switch (kind) {
    case "rate_limited":
      return "the provider reported a rate limit";
    case "disconnected":
      return "the RPC connection failed or timed out";
    case "provider_error":
      return "the provider returned an error response";
    default:
      return "the poll failed";
  }
}

/**
 * Classifies an indexer snapshot into the three operational outcomes.
 *
 * Precedence matters: an exhausted retry budget (`blocked`) outranks any
 * backlog, because a provider that keeps failing needs a human before more
 * polls are worth spending. A circuit still closed with failures recorded — or
 * a HALF_OPEN probe in flight — is `transient_delay`: normal, self-healing
 * behaviour that must not page anyone.
 */
export function classifyIndexerOutcome(
  snapshot: IndexerMonitoringSnapshot,
  alertThreshold: number = getIndexerGapAlertThreshold(),
): IndexerOutcomeSignal {
  let outcome: IndexerMonitoringOutcome;
  let detail: string;

  if (snapshot.circuitState === CircuitState.OPEN) {
    outcome = "blocked";
    detail =
      `RPC polling is blocked: ${snapshot.consecutiveFailures} consecutive poll ` +
      `failure(s) reached the ${snapshot.failureThreshold}-failure threshold and ` +
      `opened the circuit (${describeFailureKind(snapshot.lastFailureKind)}). ` +
      `Owner action: verify RPC availability and provider rate-limit status, ` +
      `restore network access or reduce competing RPC traffic, and let the ` +
      `scheduled half-open probe recover the circuit. Do not restart in a loop.`;
  } else if (
    !snapshot.rpcConfigured &&
    (snapshot.ledgerLag > 0 || snapshot.consecutiveFailures > 0)
  ) {
    outcome = "blocked";
    detail =
      `${snapshot.ledgerLag} ledger(s) remain unindexed but no RPC endpoint or ` +
      `contract is configured. Owner action: set the Stellar RPC URL and contract ` +
      `ID, then restart the service once.`;
  } else if (snapshot.circuitState === CircuitState.HALF_OPEN) {
    outcome = "transient_delay";
    detail =
      `Recovery probe in progress after ${snapshot.consecutiveFailures} consecutive ` +
      `poll failure(s) (${describeFailureKind(snapshot.lastFailureKind)}). The retry ` +
      `budget is spent but the single half-open probe is allowed. Owner action: none ` +
      `while the probe succeeds; act only if the circuit reopens.`;
  } else if (snapshot.consecutiveFailures > 0) {
    outcome = "transient_delay";
    detail =
      `${snapshot.consecutiveFailures} consecutive poll failure(s) ` +
      `(${describeFailureKind(snapshot.lastFailureKind)}); the retry budget is ` +
      `intact (${snapshot.consecutiveFailures}/${snapshot.failureThreshold}). The ` +
      `next scheduled poll retries automatically. Owner action: none while failures ` +
      `stay below the threshold.`;
  } else if (snapshot.latestLedger === null) {
    outcome = "success";
    detail =
      `No RPC head has been observed yet and ${snapshot.ledgerLag} ledger(s) are ` +
      `outstanding. Nothing is blocked.`;
  } else {
    outcome = "success";
    detail =
      `RPC reached at ledger ${snapshot.latestLedger}; the checkpoint is ` +
      `${snapshot.ledgerLag} ledger(s) behind. Polls are completing normally and no ` +
      `owner action is required.`;
  }

  const gap = describeIndexerGap(snapshot, alertThreshold);
  if (gap.escalated) {
    detail +=
      ` Gap escalation: ${gap.currentGap} unindexed ledger(s) exceed the ` +
      `${gap.alertThreshold}-ledger alert threshold (last indexed ledger ` +
      `${gap.lastIndexedLedger}, RPC head ${gap.latestLedger}).`;
  }

  return {
    outcome,
    outcomeCode: INDEXER_OUTCOME_CODES[outcome],
    detail,
    state: snapshot,
    gap,
  };
}

/** Current outcome signal for the indexer. */
export function getIndexerOutcomeSignal(
  snapshot: IndexerMonitoringSnapshot = getIndexerMonitoringSnapshot(),
): IndexerOutcomeSignal {
  return classifyIndexerOutcome(snapshot);
}

/**
 * Publishes the current outcome to Prometheus so alerting does not have to
 * re-derive it from `indexer_circuit_state` and `indexer_errors_total`.
 *
 * The checkpoint, head, gap and escalation gauges are republished from the
 * same snapshot as the outcome, so one scrape (and GET /api/indexer/monitoring)
 * never mixes a gap from one moment with a checkpoint from another.
 */
export function refreshIndexerMetrics(
  snapshot: IndexerMonitoringSnapshot = getIndexerMonitoringSnapshot(),
): IndexerOutcomeSignal {
  const signal = getIndexerOutcomeSignal(snapshot);
  indexerOutcomeGauge.set(signal.outcomeCode);
  lastIndexedLedgerGauge.set(signal.gap.lastIndexedLedger);
  if (signal.gap.latestLedger !== null) {
    indexerLatestLedgerGauge.set(signal.gap.latestLedger);
  }
  indexerLedgerLagGauge.set(signal.gap.currentGap);
  indexerGapAlertThresholdGauge.set(signal.gap.alertThreshold);
  indexerGapEscalatedGauge.set(signal.gap.escalated ? 1 : 0);
  return signal;
}
