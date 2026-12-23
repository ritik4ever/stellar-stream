import {
  indexerGapEscalation as indexerGapEscalationGauge,
  indexerOutcome as indexerOutcomeGauge,
} from "./metrics";
import { redactRequestRef } from "./counterSource";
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

/**
 * Progress of a ledger-gap escalation. `pending` means the gap was observed but
 * the indexer may still recover before an alert commits; `committed` means the
 * outcome is blocked and an owner is needed. `none` means no escalation.
 */
export type IndexerGapEscalationState = "none" | "pending" | "committed";

export const INDEXER_GAP_ESCALATION_CODES: Record<
  IndexerGapEscalationState,
  number
> = {
  none: 0,
  pending: 1,
  committed: 2,
};

export const DEFAULT_INDEXER_GAP_THRESHOLD = 100;

export interface IndexerGapEscalation {
  state: IndexerGapEscalationState;
  /**
   * Redacted reference to the poll that observed the gap, or null when no poll
   * cycle has run yet. Safe to paste into an incident channel.
   */
  ref: string | null;
  ledgerLag: number;
  threshold: number;
  detail: string;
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
  /** Pending vs committed state of any ledger-gap escalation. */
  escalation: IndexerGapEscalation;
  state: IndexerMonitoringSnapshot;
}

/** Current `INDEXER_MONITOR_MAX_LEDGER_LAG`, falling back to the documented default. */
export function getIndexerGapThreshold(): number {
  const raw = process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
  const parsed = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_INDEXER_GAP_THRESHOLD;
}

/**
 * Classifies the escalation state for a snapshot. The outcome classification is
 * untouched: a large gap while RPC is healthy still reports `success`, but the
 * escalation surfaces as `pending` (recoverable, alert not yet committed) so an
 * operator can tell it apart from the `committed` state of a blocked indexer.
 */
export function classifyGapEscalation(
  outcome: IndexerMonitoringOutcome,
  snapshot: IndexerMonitoringSnapshot,
  threshold: number = getIndexerGapThreshold(),
): IndexerGapEscalation {
  const ledgerLag = snapshot.ledgerLag;
  const ref =
    typeof snapshot.pollCycleId === "number" && snapshot.pollCycleId > 0
      ? redactRequestRef(snapshot.pollCycleId)
      : null;

  if (outcome === "blocked") {
    return {
      state: "committed",
      ref,
      ledgerLag,
      threshold,
      detail:
        `Ledger gap escalation committed (reference ${ref ?? "unavailable"}): ` +
        `the indexer outcome is blocked, so this gap requires owner action.`,
    };
  }

  if (ledgerLag > threshold) {
    const recovering =
      snapshot.circuitState === CircuitState.HALF_OPEN ||
      snapshot.consecutiveFailures > 0;
    return {
      state: "pending",
      ref,
      ledgerLag,
      threshold,
      detail: recovering
        ? `Ledger gap escalation pending (reference ${ref ?? "unavailable"}): ` +
          `RPC is recovering with ${ledgerLag} ledger(s) behind, above the ` +
          `${threshold}-ledger threshold. It clears without an alert if the ` +
          `next probe succeeds before the escalation is sent.`
        : `Ledger gap escalation pending (reference ${ref ?? "unavailable"}): ` +
          `${ledgerLag} ledger(s) behind, above the ${threshold}-ledger threshold. ` +
          `It clears without an alert if the checkpoint catches up before the ` +
          `escalation is sent.`,
    };
  }

  return {
    state: "none",
    ref: null,
    ledgerLag,
    threshold,
    detail:
      `No ledger gap escalation: ${ledgerLag} ledger(s) behind is within the ` +
      `${threshold}-ledger threshold.`,
  };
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
  gapThreshold: number = getIndexerGapThreshold(),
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

  return {
    outcome,
    outcomeCode: INDEXER_OUTCOME_CODES[outcome],
    detail,
    escalation: classifyGapEscalation(outcome, snapshot, gapThreshold),
    state: snapshot,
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
 */
export function refreshIndexerMetrics(
  snapshot: IndexerMonitoringSnapshot = getIndexerMonitoringSnapshot(),
): IndexerOutcomeSignal {
  const signal = getIndexerOutcomeSignal(snapshot);
  indexerOutcomeGauge.set(signal.outcomeCode);
  indexerGapEscalationGauge.set(
    INDEXER_GAP_ESCALATION_CODES[signal.escalation.state],
  );
  return signal;
}
