import { indexerOutcome as indexerOutcomeGauge } from "./metrics";
import {
  CircuitState,
  getIndexerMonitoringSnapshot,
  getPersistedIndexedLedger,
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
  return signal;
}

/**
 * Default ledger lag alert threshold, matching `INDEXER_MONITOR_MAX_LEDGER_LAG`
 * in `backend/src/config/validateEnv.ts`.
 */
export const DEFAULT_INDEXER_GAP_ALERT_THRESHOLD = 100;

/**
 * Whether the in-memory monitoring snapshot and the persisted SQLite checkpoint
 * agree on the last indexed ledger.
 */
export type PersistedStateAgreement = "agreed" | "disagreed" | "unavailable";

/**
 * Observable result of evaluating or dispatching an indexer gap escalation.
 *
 * - `ok` — gap is below the alert threshold and persisted state agrees.
 * - `escalated` — gap is at or above the alert threshold and persisted state agrees.
 * - `recovered_before_alert` — gap crossed the threshold, but RPC recovered and
 *   closed the gap below the threshold before the alert was sent.
 * - `uncertain` — persisted checkpoint could not be read or disagreed with the
 *   in-memory snapshot; uncertainty is explicitly reported instead of emitting
 *   a false-certainty alert.
 */
export type IndexerGapEscalationStatus =
  | "ok"
  | "escalated"
  | "recovered_before_alert"
  | "uncertain";

export interface IndexerGapEscalationResult {
  status: IndexerGapEscalationStatus;
  shouldAlert: boolean;
  alertSent: boolean;
  currentGap: number;
  alertThreshold: number;
  lastIndexedLedger: number;
  persistedIndexedLedger: number | null;
  latestLedger: number | null;
  persistedStateAgreement: PersistedStateAgreement;
  uncertain: boolean;
  /**
   * Secret-free explanation carrying only ledgers, counts, and enumerated state.
   */
  detail: string;
  state: IndexerMonitoringSnapshot;
}

export interface EvaluateIndexerGapEscalationOptions {
  snapshot?: IndexerMonitoringSnapshot;
  persistedIndexedLedger?: number | null;
  alertThreshold?: number;
}

export interface DispatchIndexerGapAlertOptions {
  alertThreshold?: number;
  getSnapshot?: () => IndexerMonitoringSnapshot;
  getPersistedLedger?: () => number | null;
  sendAlert: (result: IndexerGapEscalationResult) => Promise<void> | void;
}

function resolveGapAlertThreshold(override?: number): number {
  if (override !== undefined && Number.isFinite(override)) {
    return Math.max(0, Math.floor(override));
  }
  const raw = process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_INDEXER_GAP_ALERT_THRESHOLD;
}

function computeGap(latestLedger: number | null, indexedLedger: number, fallbackLag: number): number {
  if (latestLedger === null) {
    return Math.max(0, fallbackLag);
  }
  return Math.max(0, latestLedger - indexedLedger);
}

/**
 * Evaluates whether the current indexer ledger gap meets the alert threshold
 * while verifying that persisted checkpoint state and the in-memory monitoring
 * snapshot agree. If persisted state is unavailable or disagrees, uncertainty
 * is explicitly reported.
 */
export function evaluateIndexerGapEscalation(
  options: EvaluateIndexerGapEscalationOptions = {},
): IndexerGapEscalationResult {
  const snapshot = options.snapshot ?? getIndexerMonitoringSnapshot();
  const persistedIndexedLedger =
    options.persistedIndexedLedger !== undefined
      ? options.persistedIndexedLedger
      : getPersistedIndexedLedger();
  const alertThreshold = resolveGapAlertThreshold(options.alertThreshold);

  if (persistedIndexedLedger === null) {
    const currentGap = computeGap(
      snapshot.latestLedger,
      snapshot.indexedLedger,
      snapshot.ledgerLag,
    );
    return {
      status: "uncertain",
      shouldAlert: false,
      alertSent: false,
      currentGap,
      alertThreshold,
      lastIndexedLedger: snapshot.indexedLedger,
      persistedIndexedLedger: null,
      latestLedger: snapshot.latestLedger,
      persistedStateAgreement: "unavailable",
      uncertain: true,
      detail:
        `Indexer gap escalation is uncertain: persisted checkpoint could not be ` +
        `read while in-memory last indexed ledger is ${snapshot.indexedLedger} ` +
        `(observed gap ${currentGap}, alert threshold ${alertThreshold}).`,
      state: snapshot,
    };
  }

  if (persistedIndexedLedger !== snapshot.indexedLedger) {
    const conservativeIndexed = Math.min(persistedIndexedLedger, snapshot.indexedLedger);
    const currentGap = computeGap(
      snapshot.latestLedger,
      conservativeIndexed,
      snapshot.ledgerLag,
    );
    return {
      status: "uncertain",
      shouldAlert: false,
      alertSent: false,
      currentGap,
      alertThreshold,
      lastIndexedLedger: persistedIndexedLedger,
      persistedIndexedLedger,
      latestLedger: snapshot.latestLedger,
      persistedStateAgreement: "disagreed",
      uncertain: true,
      detail:
        `Indexer gap escalation is uncertain: persisted checkpoint ledger ` +
        `${persistedIndexedLedger} disagrees with in-memory indexed ledger ` +
        `${snapshot.indexedLedger} (gap ${currentGap}, alert threshold ${alertThreshold}).`,
      state: snapshot,
    };
  }

  const currentGap = computeGap(
    snapshot.latestLedger,
    persistedIndexedLedger,
    snapshot.ledgerLag,
  );
  const thresholdReached =
    snapshot.latestLedger !== null && currentGap > 0 && currentGap >= alertThreshold;

  if (thresholdReached) {
    return {
      status: "escalated",
      shouldAlert: true,
      alertSent: false,
      currentGap,
      alertThreshold,
      lastIndexedLedger: persistedIndexedLedger,
      persistedIndexedLedger,
      latestLedger: snapshot.latestLedger,
      persistedStateAgreement: "agreed",
      uncertain: false,
      detail:
        `Indexer gap reached alert threshold: current gap is ${currentGap} ledger(s) ` +
        `(threshold ${alertThreshold}) at last indexed ledger ${persistedIndexedLedger} ` +
        `with latest observed ledger ${snapshot.latestLedger}.`,
      state: snapshot,
    };
  }

  return {
    status: "ok",
    shouldAlert: false,
    alertSent: false,
    currentGap,
    alertThreshold,
    lastIndexedLedger: persistedIndexedLedger,
    persistedIndexedLedger,
    latestLedger: snapshot.latestLedger,
    persistedStateAgreement: "agreed",
    uncertain: false,
    detail:
      `Indexer gap is within threshold: current gap is ${currentGap} ledger(s) ` +
      `(threshold ${alertThreshold}) at last indexed ledger ${persistedIndexedLedger}.`,
    state: snapshot,
  };
}

/**
 * Evaluates indexer gap escalation and re-checks the live snapshot and persisted
 * checkpoint immediately before sending an alert. If RPC recovers and closes the
 * gap below the alert threshold before dispatch, the alert is suppressed and
 * `recovered_before_alert` is returned.
 */
export async function dispatchIndexerGapAlert(
  options: DispatchIndexerGapAlertOptions,
): Promise<IndexerGapEscalationResult> {
  const getSnapshot = options.getSnapshot ?? getIndexerMonitoringSnapshot;
  const getPersistedLedger = options.getPersistedLedger ?? getPersistedIndexedLedger;

  const initial = evaluateIndexerGapEscalation({
    snapshot: getSnapshot(),
    persistedIndexedLedger: getPersistedLedger(),
    alertThreshold: options.alertThreshold,
  });

  if (!initial.shouldAlert) {
    return initial;
  }

  const preSend = evaluateIndexerGapEscalation({
    snapshot: getSnapshot(),
    persistedIndexedLedger: getPersistedLedger(),
    alertThreshold: options.alertThreshold,
  });

  if (preSend.uncertain) {
    return {
      ...preSend,
      alertSent: false,
    };
  }

  if (!preSend.shouldAlert) {
    return {
      ...preSend,
      status: "recovered_before_alert",
      shouldAlert: false,
      alertSent: false,
      detail:
        `RPC recovered before alert dispatch: gap dropped from ${initial.currentGap} ` +
        `to ${preSend.currentGap} ledger(s) (threshold ${preSend.alertThreshold}) at ` +
        `last indexed ledger ${preSend.lastIndexedLedger}. Alert suppressed.`,
    };
  }

  await options.sendAlert(preSend);
  return {
    ...preSend,
    alertSent: true,
  };
}
