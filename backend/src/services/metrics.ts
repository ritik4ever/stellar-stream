import { Counter, Gauge, Registry } from "prom-client";
import { processCounterSource } from "./counterSource";

export const register = new Registry();

/**
 * Where the counters below live (SSB-2026-491). They are held in process
 * memory and start again from zero on every restart; nothing is persisted.
 * `counters_started_at_seconds` moving forward is therefore the signal that
 * every counter reset, and `counter_source_info` carries the per-process
 * instance id that the JSON monitoring output also reports.
 */
export const countersStartedAtSeconds = new Gauge({
  name: "counters_started_at_seconds",
  help: "Unix time the in-memory counters last started from zero; a later value than before means the process restarted and every counter reset",
  registers: [register],
});
countersStartedAtSeconds.set(processCounterSource.describe().startedAtSeconds);

export const counterSourceInfo = new Gauge({
  name: "counter_source_info",
  help: "Always 1. Labels name the counter source (process_memory) and the per-process instance id",
  labelNames: ["source", "instance"],
  registers: [register],
});
counterSourceInfo.set({ source: "process_memory", instance: processCounterSource.instanceId }, 1);

export const eventsIndexedTotal = new Counter({
  name: "events_indexed_total",
  help: "Total number of contract events successfully indexed",
  registers: [register],
});

export const ledgersScannedTotal = new Counter({
  name: "ledgers_scanned_total",
  help: "Total number of ledgers scanned by the indexer",
  registers: [register],
});

export const lastIndexedLedger = new Gauge({
  name: "last_indexed_ledger",
  help: "Sequence number of the last ledger processed by the indexer",
  registers: [register],
});

export const indexerLatestLedger = new Gauge({
  name: "indexer_latest_ledger",
  help: "Sequence number of the latest ledger observed from Stellar RPC",
  registers: [register],
});

export const indexerLedgerLag = new Gauge({
  name: "indexer_ledger_lag",
  help: "Difference between the latest RPC ledger and the persisted indexer checkpoint",
  registers: [register],
});

export const indexerErrorsTotal = new Counter({
  name: "indexer_errors_total",
  help: "Total number of errors encountered during indexer polls",
  registers: [register],
});

export const indexerCircuitState = new Gauge({
  name: "indexer_circuit_state",
  help: "Current circuit breaker state: 0=CLOSED, 1=HALF_OPEN, 2=OPEN",
  registers: [register],
});

export const webhookQueuePending = new Gauge({
  name: "webhook_queue_pending",
  help: "Webhook deliveries currently queued (not yet successful or dead-lettered)",
  registers: [register],
});

export const webhookQueueDueNow = new Gauge({
  name: "webhook_queue_due_now",
  help: "Queued webhook deliveries whose retry window has elapsed",
  registers: [register],
});

export const webhookQueueScheduledRetries = new Gauge({
  name: "webhook_queue_scheduled_retries",
  help: "Queued webhook deliveries still waiting out their backoff window",
  registers: [register],
});

export const webhookDeadLetters = new Gauge({
  name: "webhook_dead_letters",
  help: "Webhook deliveries that exhausted their retry budget",
  registers: [register],
});

export const webhookOutcome = new Gauge({
  name: "webhook_outcome",
  help: "Webhook delivery health: 0=success, 1=transient_delay, 2=blocked",
  registers: [register],
});

export const indexerOutcome = new Gauge({
  name: "indexer_outcome",
  help: "Indexer monitoring health: 0=success, 1=transient_delay, 2=blocked",
  registers: [register],
});

export const indexerGapEscalated = new Gauge({
  name: "indexer_gap_escalated",
  help: "1 when the unindexed ledger gap exceeds the alert threshold (indexer_gap_alert_threshold), else 0",
  registers: [register],
});

export const indexerGapAlertThreshold = new Gauge({
  name: "indexer_gap_alert_threshold",
  help: "Largest unindexed ledger gap tolerated before indexer_gap_escalated becomes 1 (INDEXER_MONITOR_MAX_LEDGER_LAG)",
  registers: [register],
});

export const indexerEventsDedupedTotal = new Counter({
  name: "indexer_events_deduped_total",
  help: "Total number of contract events skipped by INSERT OR IGNORE because they were already present (replayed pages or restart recovery)",
  registers: [register],
});

export const indexerPollDurationMs = new Gauge({
  name: "indexer_poll_duration_ms",
  help: "Wall-clock duration of the most recent completed indexer poll in milliseconds",
  registers: [register],
});

/**
 * Coarse outcome for a single indexer poll cycle.
 *
 * - `normal_empty`        — current ledger == checkpoint, no new ledgers to fetch.
 * - `events_processed`    — one or more new events were written to the DB.
 * - `empty_range`         — ledger range was new but RPC returned zero events.
 * - `restart_recovery`    — the checkpoint was behind existing DB rows (row-before-
 *                           cursor crash window); events were re-fetched and
 *                           deduped by INSERT OR IGNORE.
 * - `rpc_error`           — the poll failed with an RPC error (circuit breaker updated).
 */
export type IndexerPollOutcome =
  | "normal_empty"
  | "events_processed"
  | "empty_range"
  | "restart_recovery"
  | "rpc_error";

export const sqliteRestoreOutcome = new Gauge({
  name: "sqlite_restore_outcome",
  help: "SQLite restore schema check outcome at startup: 0=success, 1=transient_delay, 2=blocked, 3=interrupted",
  registers: [register],
});

export const secretsRotationOutcome = new Gauge({
  name: "secrets_rotation_outcome",
  help: "Secrets rotation (JWT_SECRET / SERVER_SIGNING_KEY) rollout outcome: 0=success, 1=transient_delay, 2=blocked",
  registers: [register],
});

export const streamProgressOutcome = new Gauge({
  name: "stream_progress_outcome",
  help: "Stream progress calculation outcome: 0=success, 1=transient_delay, 2=blocked",
  registers: [register],
});

export const streamProgressClockSkewSeconds = new Gauge({
  name: "stream_progress_clock_skew_seconds",
  help: "System clock backwards skew delta in seconds during stream progress math",
  registers: [register],
});

export const streamProgressClockSkewTotal = new Counter({
  name: "stream_progress_clock_skew_total",
  help: "Total number of system clock backwards events observed during stream progress math",
  registers: [register],
});

export const authChallengeOutcome = new Gauge({
  name: "auth_challenge_outcome",
  help: "Authentication challenge verification outcome: 0=success, 1=transient_delay, 2=blocked",
  registers: [register],
});

export const authChallengeDurationSeconds = new Gauge({
  name: "auth_challenge_duration_seconds",
  help: "Latency of the most recent authentication challenge verification in seconds",
  registers: [register],
});

export const authChallengeWrongNetworkTotal = new Counter({
  name: "auth_challenge_wrong_network_total",
  help: "Total number of challenge verification failures caused by wallet signing for the wrong network",
  registers: [register],
});

export const authChallengeReplayTotal = new Counter({
  name: "auth_challenge_replay_total",
  help: "Total number of challenge verification failures caused by reused nonces (replay attacks)",
  registers: [register],
});

export const assetAllowlistOutcome = new Gauge({
  name: "asset_allowlist_outcome",
  help: "Asset allowlist configuration outcome: 0=success, 1=transient_delay, 2=blocked",
  registers: [register],
});

export const assetAllowlistLatencyMs = new Gauge({
  name: "asset_allowlist_latency_ms",
  help: "Asset allowlist evaluation latency in milliseconds",
  registers: [register],
});

export const assetAllowlistDuplicatesTotal = new Counter({
  name: "asset_allowlist_duplicates_total",
  help: "Total duplicate asset codes stripped from configuration",
  registers: [register],
});

export const reconciliationOutcome = new Gauge({
  name: "reconciliation_outcome",
  help: "Reconciliation worker outcome: 0=success, 1=rpc_outage, 2=failure",
  registers: [register],
});

export const reconciliationLatencyMs = new Gauge({
  name: "reconciliation_latency_ms",
  help: "Wall-clock duration of the most recent reconciliation in milliseconds",
  registers: [register],
});

export const reconciliationRpcOutagesTotal = new Counter({
  name: "reconciliation_rpc_outages_total",
  help: "Total reconciliation runs interrupted by an RPC outage",
  registers: [register],
});

