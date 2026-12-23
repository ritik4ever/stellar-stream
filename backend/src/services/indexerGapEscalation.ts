import { getDb } from "./db";
import { logger } from "../logger";
import type { IndexerMonitoringSnapshot } from "./indexer";

export type GapEscalationStatus = "pending" | "delivered";

/**
 * Durable record of a ledger gap above the configured monitoring threshold.
 * `pending` means the alert has been committed to storage but not emitted yet;
 * `delivered` means the alert was emitted and the row is kept until the gap
 * closes, so a restart cannot emit it twice or drop it before delivery.
 */
export interface IndexerGapEscalation {
  /** Stable, secret-free reference operators and alert dedupe keys can use. */
  escalationRef: string;
  status: GapEscalationStatus;
  indexedLedger: number;
  latestLedger: number;
  ledgerLag: number;
  threshold: number;
  detectedAt: number;
  deliveredAt: number | null;
}

export function getGapEscalationThreshold(): number {
  const raw = process.env.INDEXER_MONITOR_MAX_LEDGER_LAG;
  if (raw === undefined || raw.trim() === "") return 100;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 100;
}

const GAP_ESCALATION_TABLE = "indexer_gap_escalations";
const GAP_ESCALATION_ROW_ID = 1;

interface GapEscalationDb {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(params?: Record<string, unknown>): unknown;
    all(params?: Record<string, unknown>): unknown[];
    run(params?: Record<string, unknown>): unknown;
  };
  transaction<T>(fn: () => T): () => T;
}

interface GapEscalationRow {
  escalation_ref: string;
  status: GapEscalationStatus;
  indexed_ledger: number;
  latest_ledger: number;
  ledger_lag: number;
  threshold: number;
  detected_at: number;
  delivered_at: number | null;
}

function toGapEscalation(row: GapEscalationRow): IndexerGapEscalation {
  return {
    escalationRef: row.escalation_ref,
    status: row.status,
    indexedLedger: row.indexed_ledger,
    latestLedger: row.latest_ledger,
    ledgerLag: row.ledger_lag,
    threshold: row.threshold,
    detectedAt: row.detected_at,
    deliveredAt: row.delivered_at,
  };
}

export function ensureGapEscalationTable(db: GapEscalationDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${GAP_ESCALATION_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      escalation_ref TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')),
      indexed_ledger INTEGER NOT NULL,
      latest_ledger INTEGER NOT NULL,
      ledger_lag INTEGER NOT NULL,
      threshold INTEGER NOT NULL,
      detected_at INTEGER NOT NULL,
      delivered_at INTEGER
    );
  `);
}

/**
 * Records the gap state left by a poll. A lag above the threshold creates a
 * pending escalation once; a healthy observation closes only a delivered
 * escalation, so a pending alert survives RPC recovery and process restarts.
 */
export function observeIndexerGapEscalation(
  db: GapEscalationDb,
  snapshot: IndexerMonitoringSnapshot,
  threshold: number = getGapEscalationThreshold(),
): IndexerGapEscalation | null {
  ensureGapEscalationTable(db);
  const lag = snapshot.latestLedger === null ? 0 : Math.max(0, snapshot.ledgerLag);

  return db.transaction(() => {
    const existing = db
      .prepare(`SELECT * FROM ${GAP_ESCALATION_TABLE} WHERE id = @id`)
      .get({ id: GAP_ESCALATION_ROW_ID }) as GapEscalationRow | undefined;

    if (lag > threshold) {
      if (existing) {
        db.prepare(
          `UPDATE ${GAP_ESCALATION_TABLE}
             SET indexed_ledger = @indexed, latest_ledger = @latest,
                 ledger_lag = @lag, threshold = @threshold
           WHERE id = @id`,
        ).run({
          indexed: snapshot.indexedLedger,
          latest: snapshot.latestLedger,
          lag,
          threshold,
          id: GAP_ESCALATION_ROW_ID,
        });
        return toGapEscalation({
          ...existing,
          indexed_ledger: snapshot.indexedLedger,
          latest_ledger: snapshot.latestLedger ?? 0,
          ledger_lag: lag,
          threshold,
        });
      }

      const escalation: IndexerGapEscalation = {
        escalationRef: `indexer-gap:${snapshot.indexedLedger}-${snapshot.latestLedger}`,
        status: "pending",
        indexedLedger: snapshot.indexedLedger,
        latestLedger: snapshot.latestLedger ?? 0,
        ledgerLag: lag,
        threshold,
        detectedAt: Date.now(),
        deliveredAt: null,
      };
      db.prepare(
        `INSERT INTO ${GAP_ESCALATION_TABLE}
           (id, escalation_ref, status, indexed_ledger, latest_ledger,
            ledger_lag, threshold, detected_at, delivered_at)
         VALUES
           (@id, @ref, 'pending', @indexed, @latest, @lag, @threshold, @detectedAt, NULL)`,
      ).run({
        id: GAP_ESCALATION_ROW_ID,
        ref: escalation.escalationRef,
        indexed: escalation.indexedLedger,
        latest: escalation.latestLedger,
        lag: escalation.ledgerLag,
        threshold: escalation.threshold,
        detectedAt: escalation.detectedAt,
      });
      return escalation;
    }

    if (existing?.status === "delivered") {
      db.prepare(`DELETE FROM ${GAP_ESCALATION_TABLE} WHERE id = @id`).run({
        id: GAP_ESCALATION_ROW_ID,
      });
      return null;
    }
    return existing ? toGapEscalation(existing) : null;
  })();
}

export type GapEscalationAlert = (escalation: IndexerGapEscalation) => void;

function logGapEscalation(escalation: IndexerGapEscalation): void {
  logger.warn(
    {
      escalationRef: escalation.escalationRef,
      indexedLedger: escalation.indexedLedger,
      latestLedger: escalation.latestLedger,
      ledgerLag: escalation.ledgerLag,
      threshold: escalation.threshold,
      detectedAt: escalation.detectedAt,
    },
    "indexer gap escalation alert",
  );
}

/**
 * Emits every pending escalation alert once, then marks it delivered. The row
 * stays until the gap closes; a failure in the alert callback leaves it pending
 * for the next poll or restart to retry.
 */
export function deliverPendingGapEscalations(
  db: GapEscalationDb,
  alert: GapEscalationAlert = logGapEscalation,
): IndexerGapEscalation[] {
  ensureGapEscalationTable(db);
  const pending = db
    .prepare(
      `SELECT * FROM ${GAP_ESCALATION_TABLE} WHERE status = 'pending' ORDER BY id`,
    )
    .all() as GapEscalationRow[];
  const delivered: IndexerGapEscalation[] = [];

  for (const row of pending) {
    const escalation = toGapEscalation(row);
    // shortcut: alert emission and the delivered mark are not atomic across an
    // external sink; a crash in between can re-emit once with the same stable
    // escalationRef. Upgrade to an idempotent sink or outbox worker if alerts
    // leave the process.
    alert(escalation);
    const deliveredAt = Date.now();
    db.prepare(
      `UPDATE ${GAP_ESCALATION_TABLE}
         SET status = 'delivered', delivered_at = @deliveredAt
       WHERE id = @id AND status = 'pending'`,
    ).run({ deliveredAt, id: GAP_ESCALATION_ROW_ID });
    delivered.push({ ...escalation, status: "delivered", deliveredAt });
  }
  return delivered;
}

export function getActiveGapEscalation(db?: GapEscalationDb): IndexerGapEscalation | null {
  try {
    const database = db ?? getDb();
    ensureGapEscalationTable(database);
    const row = database
      .prepare(`SELECT * FROM ${GAP_ESCALATION_TABLE} WHERE id = @id`)
      .get({ id: GAP_ESCALATION_ROW_ID }) as GapEscalationRow | undefined;
    return row ? toGapEscalation(row) : null;
  } catch {
    // Monitoring must stay available before the DB or table is initialized.
    return null;
  }
}
