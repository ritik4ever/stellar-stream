import { randomUUID } from "node:crypto";
import type { rpc, Transaction } from "@stellar/stellar-sdk";
import { logger } from "../logger";
import { retryWithBackoff } from "../utils/sorobanRetry";
import { getDb } from "./db";

const LEASE_MS = 60_000;
const POLL_RETRY_MS = 60_000;
const POLL_BATCH_SIZE = 5;

type TransactionRpc = Pick<rpc.Server, "sendTransaction" | "getTransaction">;
type TransactionLookup = TransactionRpc["getTransaction"];
type TerminalStatus = "succeeded" | "failed";

interface PendingTransaction {
  hash: string;
  reference: string;
  lease_token: string | null;
}

interface Lease {
  hash: string;
  reference: string;
  token: string;
  expiresAt: number;
}

export class ReconciliationPendingError extends Error {
  readonly statusCode = 503;
  readonly code = "TRANSACTION_PENDING";

  constructor(reference: string) {
    super(`Transaction outcome is pending. Reference: ${reference}`);
    this.name = "ReconciliationPendingError";
  }
}

export class ReconciliationFailedError extends Error {
  constructor(reference: string) {
    super(`Transaction failed on-chain. Reference: ${reference}`);
    this.name = "ReconciliationFailedError";
  }
}

async function beforeLeaseExpiry<T>(lease: Lease, operation: () => Promise<T>): Promise<T> {
  const remaining = lease.expiresAt - Date.now();
  if (remaining <= 0) throw new ReconciliationPendingError(lease.reference);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ReconciliationPendingError(lease.reference)), remaining);
    });
    return await Promise.race([deadline, operation()]);
  } finally {
    clearTimeout(timer);
  }
}

function pending(reference: string, reason: "awaiting_confirmation" | "lease_expired"): void {
  logger.warn(
    { event: "reconciliation_transaction_pending", reference, outcome: "pending", reason },
    "Soroban transaction outcome is pending",
  );
}

function defer(db: ReturnType<typeof getDb>, lease: Lease): boolean {
  const now = Date.now();
  const result = db.prepare(`
    UPDATE reconciliation_transactions
    SET lease_token = NULL, lease_expires_at = 0, next_poll_at = ?
    WHERE hash = ? AND status = 'pending' AND lease_token = ? AND lease_expires_at > ?
  `).run(now + POLL_RETRY_MS, lease.hash, lease.token, now);
  return result.changes === 1;
}

function finalize(db: ReturnType<typeof getDb>, lease: Lease, status: TerminalStatus): boolean {
  const now = Date.now();
  const result = db.prepare(`
    UPDATE reconciliation_transactions
    SET status = ?, finalized_at = ?, lease_token = NULL, lease_expires_at = 0
    WHERE hash = ? AND status = 'pending' AND lease_token = ? AND lease_expires_at > ?
  `).run(status, now, lease.hash, lease.token, now);
  if (result.changes !== 1) return false;

  logger.info(
    { event: "reconciliation_transaction_finalized", reference: lease.reference, outcome: status },
    "Soroban transaction outcome committed",
  );
  return true;
}

function terminalStatus(
  result: Awaited<ReturnType<TransactionLookup>>,
): TerminalStatus | undefined {
  if (result.status === "SUCCESS") return "succeeded";
  if (result.status === "FAILED") return "failed";
  return undefined;
}

export async function submitTrackedTransaction(server: TransactionRpc, transaction: Transaction) {
  const db = getDb();
  const hash = Buffer.from(transaction.hash()).toString("hex");
  const now = Date.now();
  const lease: Lease = {
    hash,
    reference: randomUUID(),
    token: randomUUID(),
    expiresAt: now + LEASE_MS,
  };
  const inserted = db.prepare(`
    INSERT INTO reconciliation_transactions (hash, reference, lease_token, lease_expires_at, next_poll_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (hash) DO NOTHING
  `).run(hash, lease.reference, lease.token, lease.expiresAt, now);

  if (inserted.changes !== 1) {
    const existing = db.prepare(
      "SELECT reference, status FROM reconciliation_transactions WHERE hash = ?",
    ).get(hash) as { reference: string; status: string };
    if (existing.status === "pending") throw new ReconciliationPendingError(existing.reference);
    if (existing.status === "failed") throw new ReconciliationFailedError(existing.reference);
    throw new Error(`Transaction already committed. Reference: ${existing.reference}`);
  }

  let result: Awaited<ReturnType<TransactionLookup>> | undefined;
  try {
    // Transport retries reuse this exact signed transaction and stop at lease expiry.
    const sent = await retryWithBackoff(() =>
      beforeLeaseExpiry(lease, () => server.sendTransaction(transaction)),
    );
    if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
      for (let attempt = 0; attempt < 10 && Date.now() < lease.expiresAt; attempt++) {
        result = await retryWithBackoff(() =>
          beforeLeaseExpiry(lease, () => server.getTransaction(hash)),
        );
        if (result.status !== "NOT_FOUND") break;
        if (attempt < 9) await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      }
    }
  } catch {
    // A send error can occur after the RPC server has accepted the envelope.
    // Only a definitive lookup result may finalize the durable record.
  }

  const status = result && terminalStatus(result);
  if (result && status && finalize(db, lease, status)) {
    if (status === "failed") throw new ReconciliationFailedError(lease.reference);
    return result;
  }
  if (defer(db, lease)) pending(lease.reference, "awaiting_confirmation");
  throw new ReconciliationPendingError(lease.reference);
}

export async function reconcilePendingTransactions(getTransaction: TransactionLookup): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const candidates = db.prepare(`
    SELECT hash, reference, lease_token FROM reconciliation_transactions
    WHERE status = 'pending' AND next_poll_at <= ? AND lease_expires_at <= ?
    ORDER BY next_poll_at, reference
    LIMIT ?
  `).all(now, now, POLL_BATCH_SIZE) as PendingTransaction[];

  await Promise.all(candidates.map(async (row) => {
    const startedAt = Date.now();
    const lease: Lease = {
      hash: row.hash,
      reference: row.reference,
      token: randomUUID(),
      expiresAt: startedAt + LEASE_MS,
    };
    const claimed = db.prepare(`
      UPDATE reconciliation_transactions
      SET lease_token = ?, lease_expires_at = ?
      WHERE hash = ? AND status = 'pending' AND next_poll_at <= ? AND lease_expires_at <= ?
    `).run(lease.token, lease.expiresAt, lease.hash, startedAt, startedAt);
    if (claimed.changes !== 1) return;

    if (row.lease_token) pending(lease.reference, "lease_expired");
    let status: TerminalStatus | undefined;
    try {
      status = terminalStatus(await beforeLeaseExpiry(lease, () => getTransaction(lease.hash)));
    } catch {
      // Leave the outcome pending when RPC cannot confirm it.
    }
    if (status && finalize(db, lease, status)) return;
    if (defer(db, lease)) pending(lease.reference, "awaiting_confirmation");
  }));
}
