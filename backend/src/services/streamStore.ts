import {
  Keypair,
  rpc,
  Contract,
  nativeToScVal,
  scValToNative,
  Address,
  TimeoutInfinite,
  TransactionBuilder,
  Networks,
  Account,
  xdr,
} from "@stellar/stellar-sdk";
import pLimit from "p-limit";
import { initDb, getDb, syncFtsIndex } from "./db";
import {
  recordEventWithDb,
  getClaimedTotal,
  streamHasEvent,
  type StreamEventType,
} from "./eventHistory";
import { triggerWebhook } from "./webhook";
import { initCache, getCache, invalidateCacheSync } from "./cache";
import { resetStatsCache } from "./stats";
import { resetStreamMetricsCache } from "./streamMetrics";
import { logger } from "../logger";
import { retryWithBackoff, SorobanSubmitError } from "../utils/sorobanRetry";
import {
  evaluateStreamProgressClockSkew,
  classifyStreamProgressOutcome,
  getLastStreamProgressSignal,
  resetStreamProgressOutcome,
  STREAM_PROGRESS_OUTCOME_CODES,
  type StreamProgressOutcome,
  type StreamProgressOutcomeSignal,
} from "./streamProgressOutcome";
import {
  buildReconciliationRpcOutageDetail,
  classifyReconciliationErrorKind,
  describeReconciliationErrorKind,
  emitReconciliationSignal,
  isReconciliationRpcOutage,
  type ReconciliationErrorKind,
  type ReconciliationSignalContext,
} from "./reconciliationOutcome";

export {
  SorobanSubmitError,
  evaluateStreamProgressClockSkew,
  classifyStreamProgressOutcome,
  getLastStreamProgressSignal,
  resetStreamProgressOutcome,
  STREAM_PROGRESS_OUTCOME_CODES,
  type StreamProgressOutcome,
  type StreamProgressOutcomeSignal,
};

export type StreamStatus = "scheduled" | "active" | "paused" | "completed" | "canceled";

export interface StreamInput {
  sender: string;
  recipient: string;
  assetCode: string;
  totalAmount: number;
  durationSeconds: number;
  startAt?: number;
  cliffSeconds?: number;
}

export interface StreamFeeEstimate {
  feeStroops: number;
  feeXlm: string;
}

export interface StreamRecord {
  id: string;
  sender: string;
  recipient: string;
  assetCode: string;
  totalAmount: number;
  durationSeconds: number;
  startAt: number;
  createdAt: number;
  canceledAt?: number;
  completedAt?: number;
  refundedAmount?: number;
  pausedAt?: number;
  pausedDuration: number;
  cliffSeconds: number;
  metadata?: Record<string, string> | null;
}

export interface StreamProgress {
  status: StreamStatus;
  ratePerSecond: number;
  elapsedSeconds: number;
  vestedAmount: number;
  remainingAmount: number;
  percentComplete: number;
}

export type StreamWithProgress = StreamRecord & StreamProgress & { archived_at?: number | null };

export type SortField = "totalAmount" | "startAt" | "createdAt" | "durationSeconds";
export type SortOrder = "asc" | "desc";

const SORT_COLUMNS: Record<SortField, string> = {
  totalAmount: "total_amount",
  startAt: "start_at",
  createdAt: "created_at",
  durationSeconds: "duration_seconds",
};

interface StreamRow {
  id: string;
  sender: string;
  recipient: string;
  asset_code: string;
  total_amount: number;
  duration_seconds: number;
  start_at: number;
  created_at: number;
  canceled_at: number | null;
  completed_at: number | null;
  refunded_amount: number | null;
  archived_at: number | null;
  paused_at: number | null;
  paused_duration: number;
  cliff_seconds: number;
  metadata: string | null;
}

function rowToRecord(row: StreamRow): StreamRecord {
  let metadata: Record<string, string> | null = null;
  if (row.metadata) {
    try {
      metadata = JSON.parse(row.metadata);
    } catch {
      metadata = null;
    }
  }
  return {
    id: row.id,
    sender: row.sender,
    recipient: row.recipient,
    assetCode: row.asset_code,
    totalAmount: row.total_amount,
    durationSeconds: row.duration_seconds,
    startAt: row.start_at,
    createdAt: row.created_at,
    canceledAt: row.canceled_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    refundedAmount: row.refunded_amount ?? undefined,
    pausedAt: row.paused_at ?? undefined,
    pausedDuration: row.paused_duration ?? 0,
    cliffSeconds: row.cliff_seconds ?? 0,
    metadata,
  };
}

function upsertStream(record: StreamRecord): void {
  const db = getDb();
  db.prepare(
    `
    INSERT INTO streams (id, sender, recipient, asset_code, total_amount, duration_seconds, start_at, created_at, canceled_at, completed_at, refunded_amount, archived_at, paused_at, paused_duration, cliff_seconds, metadata)
    VALUES (@id, @sender, @recipient, @assetCode, @totalAmount, @durationSeconds, @startAt, @createdAt, @canceledAt, @completedAt, @refundedAmount, @archivedAt, @pausedAt, @pausedDuration, @cliffSeconds, @metadata)
    ON CONFLICT(id) DO UPDATE SET
      sender = excluded.sender,
      recipient = excluded.recipient,
      asset_code = excluded.asset_code,
      total_amount = excluded.total_amount,
      duration_seconds = excluded.duration_seconds,
      start_at = excluded.start_at,
      created_at = excluded.created_at,
      canceled_at = excluded.canceled_at,
      completed_at = excluded.completed_at,
      refunded_amount = excluded.refunded_amount,
      archived_at = excluded.archived_at,
      paused_at = excluded.paused_at,
      paused_duration = excluded.paused_duration,
      cliff_seconds = excluded.cliff_seconds,
      metadata = excluded.metadata
  `,
  ).run({
    id: record.id,
    sender: record.sender,
    recipient: record.recipient,
    assetCode: record.assetCode,
    totalAmount: record.totalAmount,
    durationSeconds: record.durationSeconds,
    startAt: record.startAt,
    createdAt: record.createdAt,
    canceledAt: record.canceledAt ?? null,
    completedAt: record.completedAt ?? null,
    refundedAmount: record.refundedAmount ?? null,
    archivedAt: null,
    pausedAt: record.pausedAt ?? null,
    pausedDuration: record.pausedDuration ?? 0,
    cliffSeconds: record.cliffSeconds ?? 0,
    metadata: record.metadata ? JSON.stringify(record.metadata) : null,
  });
  syncFtsIndex(record.id, record.sender, record.recipient, record.assetCode);
}

function listLocalStreamIds(): Set<string> {
  const db = getDb();
  const rows = db.prepare("SELECT id FROM streams").all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

let rpcServer: rpc.Server | null = null;
let serverKeypair: Keypair | null = null;

/**
 * Initializes Soroban RPC connection and database.
 * Must be called before any stream operations.
 * Reads RPC_URL and SERVER_PRIVATE_KEY from environment variables.
 * @throws {Error} If database initialization fails
 */
export async function initSoroban() {
  initDb();
  initCache();

  const rpcUrl =
    process.env.RPC_URL || "https://soroban-testnet.stellar.org:443";
  rpcServer = new rpc.Server(rpcUrl);

  const secretKey = process.env.STELLAR_SECRET_KEY || process.env.SERVER_PRIVATE_KEY;
  if (secretKey) {
    serverKeypair = Keypair.fromSecret(secretKey);
  } else {
    logger.warn(
      "SERVER_PRIVATE_KEY / STELLAR_SECRET_KEY missing. Creating streams on-chain will fail.",
    );
  }
}

export function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function round(value: number): number {
  return Number(value.toFixed(6));
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

async function getCached<T>(key: string): Promise<T | null> {
  return getCache().get<T>(key);
}

async function setCached<T>(key: string, data: T, ttlSeconds = 5): Promise<void> {
  return getCache().set<T>(key, data, ttlSeconds);
}

async function invalidateCache(pattern?: string): Promise<void> {
  if (!pattern) {
    await getCache().clear();
  } else {
    await getCache().del(pattern);
  }
}

function getSorobanContext():
  | {
    contract: Contract;
    sourceAccountPromise: Promise<Account>;
  }
  | undefined {
  const contractId = process.env.CONTRACT_ID;
  if (!contractId || !rpcServer) {
    return undefined;
  }

  const pubKey = serverKeypair
    ? serverKeypair.publicKey()
    : "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

  return {
    contract: new Contract(contractId),
    sourceAccountPromise: rpcServer.getAccount(pubKey),
  };
}

async function simulateContractCall(
  contract: Contract,
  sourceAccount: Account,
  method: string,
  ...args: any[]
): Promise<rpc.Api.SimulateTransactionResponse> {
  if (!rpcServer) {
    throw new Error("Soroban RPC server is not initialized.");
  }

  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100",
    networkPassphrase: process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  return rpcServer.simulateTransaction(tx);
}

const STROOPS_PER_XLM = 10_000_000;

function formatStroopsAsXlm(stroops: number): string {
  return (stroops / STROOPS_PER_XLM).toFixed(7);
}

function createStreamOperation(contractId: string, input: StreamInput, startAt: number) {
  const endAt = startAt + input.durationSeconds;
  const fakeToken = contractId;

  return new Contract(contractId).call(
    "create_stream",
    new Address(input.sender).toScVal(),
    new Address(input.recipient).toScVal(),
    new Address(fakeToken).toScVal(),
    nativeToScVal(input.totalAmount, { type: "i128" }),
    nativeToScVal(startAt, { type: "u64" }),
    nativeToScVal(endAt, { type: "u64" }),
  );
}

function readSimulationFeeStroops(simRes: rpc.Api.SimulateTransactionResponse): number {
  const rawFee =
    (simRes as any).minResourceFee ??
    (simRes as any).feeCharged ??
    (simRes as any).result?.minResourceFee;
  const feeStroops = Number(rawFee);

  if (!Number.isFinite(feeStroops) || feeStroops < 0) {
    throw new Error("Soroban RPC simulation did not return a valid fee estimate.");
  }

  return feeStroops;
}

async function fetchNextOnChainStreamId(
  contract: Contract,
  sourceAccount: Account,
): Promise<number | null> {
  const simRes = await simulateContractCall(
    contract,
    sourceAccount,
    "get_next_stream_id",
  );

  if (!rpc.Api.isSimulationSuccess(simRes) || !simRes.result) {
    logger.warn({ simulation: simRes }, "failed to simulate get_next_stream_id");
    return null;
  }

  return Number(scValToNative(simRes.result.retval));
}

async function fetchOnChainStreamRecord(
  contract: Contract,
  sourceAccount: Account,
  id: number,
  bypassCache = false,
): Promise<StreamRecord | null> {
  const cacheKey = `stream:${id}`;
  if (!bypassCache) {
    const cached = await getCached<StreamRecord>(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const simRes = await simulateContractCall(
    contract,
    sourceAccount,
    "get_stream",
    nativeToScVal(id, { type: "u64" }),
  );

  if (!rpc.Api.isSimulationSuccess(simRes) || !simRes.result) {
    return null;
  }

  const streamData = scValToNative(simRes.result.retval);

  let metadata: Record<string, string> | null = null;
  if (streamData.metadata) {
    try {
      const rawMeta = streamData.metadata;
      if (rawMeta instanceof Map) {
        metadata = {};
        for (const [k, v] of rawMeta.entries()) {
          metadata[String(k)] = String(v);
        }
      } else if (typeof rawMeta === "object") {
        metadata = {};
        for (const [k, v] of Object.entries(rawMeta as Record<string, unknown>)) {
          metadata[String(k)] = String(v);
        }
      }
    } catch {
      metadata = null;
    }
  }

  const result: StreamRecord = {
    id: id.toString(),
    sender: streamData.sender,
    recipient: streamData.recipient,
    assetCode: streamData.token,
    totalAmount: Number(streamData.total_amount),
    durationSeconds: Number(streamData.end_time) - Number(streamData.start_time),
    startAt: Number(streamData.start_time),
    createdAt: Number(streamData.start_time),
    canceledAt: streamData.canceled ? nowInSeconds() : undefined,
    pausedAt: streamData.paused_at ? Number(streamData.paused_at) : undefined,
    pausedDuration: Number(streamData.paused_duration ?? 0),
    cliffSeconds: Number(streamData.cliff_seconds ?? 0),
    metadata,
  };

  await setCached(cacheKey, result, 5);
  return result;
}

function recordBackfilledCreatedEvent(stream: StreamRecord, dbHandle?: any): void {
  if (streamHasEvent(stream.id, "created")) {
    return;
  }

  const db = dbHandle ?? getDb();
  recordEventWithDb(
    db,
    stream.id,
    "created",
    stream.createdAt,
    stream.sender,
    stream.totalAmount,
    {
      recipient: stream.recipient,
      assetCode: stream.assetCode,
      durationSeconds: stream.durationSeconds,
      source: "reconciliation",
    },
  );
}

function computeStatus(stream: StreamRecord, at: number): StreamStatus {
  if (stream.canceledAt !== undefined) {
    return "canceled";
  }
  if (stream.completedAt !== undefined) {
    return "completed";
  }
  if (stream.pausedAt !== undefined) {
    return "paused";
  }
  if (at < stream.startAt) {
    return "scheduled";
  }
  if (at >= stream.startAt + stream.durationSeconds + stream.pausedDuration) {
    return "completed";
  }
  return "active";
}

/**
 * Calculates the current progress of a stream.
 * Accounts for paused duration and cancellation state.
 * @param {StreamRecord} stream - The stream to calculate progress for
 * @param {number} [at=nowInSeconds()] - Unix timestamp to calculate progress at (defaults to current time)
 * @returns {StreamProgress} Progress metrics including status, vested amount, and percentage complete
 */
export function calculateProgress(
  stream: StreamRecord,
  at = nowInSeconds(),
): StreamProgress {
  const startPerf = Date.now();
  evaluateStreamProgressClockSkew(stream, at, startPerf);

  const effectiveAt =
    stream.canceledAt !== undefined
      ? stream.canceledAt
      : stream.pausedAt !== undefined
      ? Math.min(at, stream.pausedAt)
      : at;

  const elapsed = Math.max(0, Math.max(0, effectiveAt - stream.startAt) - stream.pausedDuration);
  const ratio = stream.durationSeconds <= 0 ? 1 : Math.min(1, elapsed / stream.durationSeconds);
  const elapsedSeconds = stream.durationSeconds <= 0 ? 0 : Math.min(elapsed, stream.durationSeconds);
  const vestedAmount = round(stream.totalAmount * ratio);
  const remainingAmount = round(Math.max(0, stream.totalAmount - vestedAmount));

  return {
    status: computeStatus(stream, at),
    ratePerSecond: stream.durationSeconds <= 0 ? Infinity : round(stream.totalAmount / stream.durationSeconds),
    elapsedSeconds,
    vestedAmount,
    remainingAmount,
    percentComplete: round(ratio * 100),
  };
}

export async function getOnChainClaimableAmount(
  id: string,
): Promise<{ claimableAmount: number; at: number }> {
  const sorobanContext = getSorobanContext();
  if (!sorobanContext || !rpcServer) {
    throw new Error("Soroban RPC server is not initialized.");
  }

  const sourceAccount = await sorobanContext.sourceAccountPromise;
  const latestLedger = await rpcServer.getLatestLedger() as any;
  const at = latestLedger.timestamp ? parseInt(latestLedger.timestamp, 10) : Math.floor(Date.now() / 1000);

  const simRes = await simulateContractCall(
    sorobanContext.contract,
    sourceAccount,
    "claimable",
    nativeToScVal(parseInt(id), { type: "u64" }),
    nativeToScVal(at, { type: "u64" }),
  );

  if (!rpc.Api.isSimulationSuccess(simRes) || !simRes.result) {
    throw new Error("Simulation failed: " + JSON.stringify(simRes));
  }

  const claimableAmount = Number(scValToNative(simRes.result.retval));
  return { claimableAmount, at };
}

const MAX_CLAIMABLE_BATCH_SIZE = 50;

function parseClaimableBatchMap(native: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (native instanceof Map) {
    for (const [key, value] of native.entries()) {
      result[String(key)] = Number(value);
    }
    return result;
  }
  if (native && typeof native === "object") {
    for (const [key, value] of Object.entries(native as Record<string, unknown>)) {
      result[String(key)] = Number(value);
    }
  }
  return result;
}

async function getOnChainClaimableBatchChunk(
  ids: string[],
  at: number,
  contract: Contract,
  sourceAccount: Account,
): Promise<{ amounts: Record<string, number> }> {
  if (ids.length === 0) {
    return { amounts: {} };
  }

  const streamIdVec = xdr.ScVal.scvVec(
    ids.map((id) => nativeToScVal(parseInt(id, 10), { type: "u64" })),
  );

  const simRes = await simulateContractCall(
    contract,
    sourceAccount,
    "get_claimable_batch",
    streamIdVec,
    nativeToScVal(at, { type: "u64" }),
  );

  if (!rpc.Api.isSimulationSuccess(simRes) || !simRes.result) {
    throw new Error("Simulation failed: " + JSON.stringify(simRes));
  }

  const amounts = parseClaimableBatchMap(scValToNative(simRes.result.retval));
  return { amounts };
}

export async function getOnChainClaimableBatch(
  ids: string[],
): Promise<{ amounts: Record<string, number>; at: number }> {
  if (ids.length === 0) {
    const at = await getLatestLedgerTime();
    return { amounts: {}, at };
  }

  const sorobanContext = getSorobanContext();
  if (!sorobanContext || !rpcServer) {
    throw new Error("Soroban RPC server is not initialized.");
  }

  const sourceAccount = await sorobanContext.sourceAccountPromise;
  const latestLedger = await rpcServer.getLatestLedger() as any;
  const at = latestLedger.timestamp
    ? parseInt(latestLedger.timestamp, 10)
    : Math.floor(Date.now() / 1000);

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += MAX_CLAIMABLE_BATCH_SIZE) {
    chunks.push(ids.slice(i, i + MAX_CLAIMABLE_BATCH_SIZE));
  }

  const allAmounts: Record<string, number> = {};
  const limit = pLimit(5);
  await Promise.all(
    chunks.map((chunk) =>
      limit(async () => {
        const { amounts } = await getOnChainClaimableBatchChunk(
          chunk,
          at,
          sorobanContext.contract,
          sourceAccount,
        );
        Object.assign(allAmounts, amounts);
      }),
    ),
  );

  return { amounts: allAmounts, at };
}

export async function getLatestLedgerTime(): Promise<number> {
  if (!rpcServer) {
    return Math.floor(Date.now() / 1000);
  }
  try {
    const latestLedger = await rpcServer.getLatestLedger() as any;
    return latestLedger.timestamp ? parseInt(latestLedger.timestamp, 10) : Math.floor(Date.now() / 1000);
  } catch (e) {
    return Math.floor(Date.now() / 1000);
  }
}

export async function getOnChainStreamCount(): Promise<number | null> {
  const sorobanContext = getSorobanContext();
  if (!sorobanContext || !rpcServer) {
    return null;
  }
  try {
    const sourceAccount = await sorobanContext.sourceAccountPromise;
    const simRes = await simulateContractCall(
      sorobanContext.contract,
      sourceAccount,
      "get_stream_count",
    );
    if (!rpc.Api.isSimulationSuccess(simRes) || !simRes.result) {
      logger.warn({ simulation: simRes }, "failed to simulate get_stream_count");
      return null;
    }
    return Number(scValToNative(simRes.result.retval));
  } catch (err) {
    logger.warn({ err }, "get_stream_count RPC call failed");
    return null;
  }
}

export async function syncStreams() {
  const sorobanContext = getSorobanContext();
  if (!sorobanContext) return;

  const syncStart = Date.now();

  try {
    const sourceAccount = await sorobanContext.sourceAccountPromise;
    const nextId = await fetchNextOnChainStreamId(
      sorobanContext.contract,
      sourceAccount,
    );
    if (nextId === null) return;

    const ids = Array.from({ length: nextId - 1 }, (_, i) => i + 1);

    const limit = pLimit(5);
    let parallelFailed = false;

    try {
      await Promise.all(
        ids.map((id) =>
          limit(async () => {
            const stream = await fetchOnChainStreamRecord(
              sorobanContext.contract,
              sourceAccount,
              id,
            );
            if (stream) upsertStream(stream);
          }),
        ),
      );
    } catch (err) {
      logger.warn({ err }, "parallel stream sync failed, falling back to sequential");
      parallelFailed = true;
    }

    if (parallelFailed) {
      for (const id of ids) {
        try {
          const stream = await fetchOnChainStreamRecord(
            sorobanContext.contract,
            sourceAccount,
            id,
          );
          if (stream) upsertStream(stream);
        } catch (e) {
          logger.error({ err: e, streamId: id }, "failed to fetch stream sequentially");
        }
      }
    }

    const elapsed = Date.now() - syncStart;
    logger.info({ elapsedMs: elapsed, streamCount: ids.length }, "stream sync completed");
  } catch (err) {
    logger.error({ err }, "failed to sync streams");
  }
}

export async function reconcileStream(
  streamId: string,
  context: ReconciliationSignalContext = {},
): Promise<StreamRecord> {
  const startedAt = Date.now();
  const latencyMs = () => Math.max(0, Date.now() - startedAt);
  const sorobanContext = getSorobanContext();
  if (!sorobanContext) {
    emitReconciliationSignal({
      outcome: "failure",
      detail: "Stream reconciliation failed because Soroban RPC is not configured. Owner action: configure RPC_URL and CONTRACT_ID.",
      isNormalEmpty: false,
      latencyMs: latencyMs(),
      stage: "not_configured",
      repairedCount: 0,
      missingCount: 0,
      streamId,
      ...context,
    });
    throw new Error("Soroban not configured");
  }

  const id = Number(streamId);
  if (isNaN(id) || id <= 0) {
    emitReconciliationSignal({
      outcome: "failure",
      detail: `Stream reconciliation rejected an invalid stream ID. Owner action: verify the reconciled stream identifier.`,
      isNormalEmpty: false,
      latencyMs: latencyMs(),
      stage: "validation",
      repairedCount: 0,
      missingCount: 0,
      streamId,
      ...context,
    });
    throw new Error("Invalid stream ID");
  }

  try {
    const sourceAccount = await sorobanContext.sourceAccountPromise;
    const onChainStream = await retryWithBackoff(
      () =>
        fetchOnChainStreamRecord(
          sorobanContext.contract,
          sourceAccount,
          id,
          true,
        ),
      2,
    );

    if (!onChainStream) {
      throw new Error("Stream not found on-chain");
    }

    const db = getDb();
    db.transaction(() => {
      upsertStream(onChainStream);
      recordBackfilledCreatedEvent(onChainStream, db);
    })();

    emitReconciliationSignal({
      outcome: "success",
      detail: `Local state for stream ${streamId} synchronized with confirmed on-chain state without duplicate rows or events.`,
      isNormalEmpty: false,
      latencyMs: latencyMs(),
      stage: "stream_reconcile",
      repairedCount: 1,
      missingCount: 0,
      streamId,
      ...context,
    });
    logger.info({ streamId }, "stream reconciled with on-chain state");
    return onChainStream;
  } catch (err) {
    const errorKind = classifyReconciliationErrorKind(err);
    const isRpcOutage = isReconciliationRpcOutage(err);
    emitReconciliationSignal({
      outcome: isRpcOutage ? "rpc_outage" : "failure",
      detail: isRpcOutage
        ? buildReconciliationRpcOutageDetail("stream_reconcile", errorKind, streamId)
        : `Stream reconciliation failed while committing on-chain state for stream ${streamId} (${describeReconciliationErrorKind(errorKind)}). Owner action: inspect the service error log for this stream.`,
      isNormalEmpty: false,
      latencyMs: latencyMs(),
      stage: "stream_reconcile",
      repairedCount: 0,
      missingCount: 0,
      errorKind,
      streamId,
      ...context,
    });
    logger.error({ errorKind, isRpcOutage, streamId }, "failed to reconcile stream");
    throw err;
  }
}

export async function reconcileMissingStreams(): Promise<number> {
  const startedAt = Date.now();
  const latencyMs = () => Math.max(0, Date.now() - startedAt);
  const sorobanContext = getSorobanContext();
  if (!sorobanContext) {
    emitReconciliationSignal({
      outcome: "success",
      detail: "Normal empty reconciliation: Soroban RPC is not configured, so no local state was changed.",
      isNormalEmpty: true,
      latencyMs: latencyMs(),
      stage: "not_configured",
      repairedCount: 0,
      missingCount: 0,
    });
    return 0;
  }

  try {
    const sourceAccount = await sorobanContext.sourceAccountPromise;
    let nextId: number | null = null;
    try {
      nextId = await retryWithBackoff(
        () => fetchNextOnChainStreamId(sorobanContext.contract, sourceAccount),
        2,
      );
    } catch (err) {
      const errorKind = classifyReconciliationErrorKind(err);
      logger.error(
        { errorKind, stage: "next_stream_id" },
        "failed to fetch next on-chain stream ID due to RPC outage",
      );
      emitReconciliationSignal({
        outcome: "rpc_outage",
        detail: buildReconciliationRpcOutageDetail("next_stream_id", errorKind),
        isNormalEmpty: false,
        latencyMs: latencyMs(),
        stage: "next_stream_id",
        repairedCount: 0,
        missingCount: 0,
        errorKind,
      });
      return 0;
    }

    if (nextId === null || nextId <= 1) {
      logger.info("no on-chain streams available to reconcile");
      emitReconciliationSignal({
        outcome: "success",
        detail: "Normal empty reconciliation: no on-chain streams are available to reconcile.",
        isNormalEmpty: true,
        latencyMs: latencyMs(),
        stage: "next_stream_id",
        repairedCount: 0,
        missingCount: 0,
      });
      return 0;
    }

    const localStreamIds = listLocalStreamIds();
    const missingIds: number[] = [];

    for (let id = 1; id < nextId; id++) {
      if (!localStreamIds.has(id.toString())) {
        missingIds.push(id);
      }
    }

    if (missingIds.length === 0) {
      logger.info("no missing local streams detected");
      emitReconciliationSignal({
        outcome: "success",
        detail: "Normal empty reconciliation: local state is current and no missing streams were detected.",
        isNormalEmpty: true,
        latencyMs: latencyMs(),
        stage: "missing_streams",
        repairedCount: 0,
        missingCount: 0,
      });
      return 0;
    }

    logger.warn({ missingCount: missingIds.length, missingIds }, "missing local streams detected");

    let repairedCount = 0;
    let interrupted = false;
    const db = getDb();

    for (const missingId of missingIds) {
      try {
        const stream = await retryWithBackoff(
          () =>
            fetchOnChainStreamRecord(
              sorobanContext.contract,
              sourceAccount,
              missingId,
            ),
          2,
        );

        if (!stream) {
          logger.error({ streamId: missingId }, "missing stream could not be fetched from chain");
          continue;
        }

        db.transaction(() => {
          upsertStream(stream);
          recordBackfilledCreatedEvent(stream, db);
        })();

        repairedCount += 1;
      } catch (err) {
        const errorKind = classifyReconciliationErrorKind(err);
        const isRpcOutage = isReconciliationRpcOutage(err);
        logger.error(
          { errorKind, isRpcOutage, stage: "stream_backfill", streamId: missingId },
          "failed to backfill missing stream due to RPC outage or error",
        );
        emitReconciliationSignal({
          outcome: isRpcOutage ? "rpc_outage" : "failure",
          detail: isRpcOutage
            ? buildReconciliationRpcOutageDetail(
                "stream_backfill",
                errorKind,
                missingId.toString(),
                repairedCount,
                missingIds.length,
              )
            : `Reconciliation failed while backfilling stream ${missingId} (${describeReconciliationErrorKind(errorKind)}). Owner action: inspect the service error log for this stream.`,
          isNormalEmpty: false,
          latencyMs: latencyMs(),
          stage: "stream_backfill",
          repairedCount,
          missingCount: missingIds.length,
          errorKind,
          streamId: missingId.toString(),
        });
        interrupted = true;
        break;
      }
    }

    logger.info({ repairedCount, missingCount: missingIds.length }, "missing local streams repaired");
    if (!interrupted) {
      emitReconciliationSignal({
        outcome: "success",
        detail: `Reconciliation restored ${repairedCount} missing local stream(s) from confirmed on-chain state.`,
        isNormalEmpty: false,
        latencyMs: latencyMs(),
        stage: "missing_streams",
        repairedCount,
        missingCount: missingIds.length,
      });
    }
    return repairedCount;
  } catch (err) {
    const errorKind = classifyReconciliationErrorKind(err);
    logger.error({ errorKind, stage: "missing_streams" }, "reconciliation failed");
    emitReconciliationSignal({
      outcome: "failure",
      detail: `Reconciliation cycle failed before completion (${describeReconciliationErrorKind(errorKind)}). Owner action: inspect the service error log; no partial state changes were committed by this signal.`,
      isNormalEmpty: false,
      latencyMs: latencyMs(),
      stage: "missing_streams",
      repairedCount: 0,
      missingCount: 0,
      errorKind,
    });
    return 0;
  }
}

export async function createStream(input: StreamInput): Promise<StreamRecord> {
  const startAt = input.startAt ?? nowInSeconds();
  const sorobanDisabled =
    process.env.SOROBAN_DISABLED?.toLowerCase() === "true" ||
    process.env.SOROBAN_ENABLED?.toLowerCase() === "false";

  const contractId = process.env.CONTRACT_ID;
  const netPass =
    process.env.NETWORK_PASSPHRASE || "Test SDF Network ; September 2015";

  let streamIdStr: string;

  if (sorobanDisabled || !contractId || !rpcServer || !serverKeypair) {
    if (!sorobanDisabled && (!contractId || !rpcServer || !serverKeypair)) {
      logger.warn(
        "Soroban configuration incomplete or serverKeypair missing, falling back to local SQLite creation.",
      );
    }
    // Fallback SQLite-only path (e.g., local dev or SOROBAN_ENABLED=false)
    const db = getDb();
    const row = db
      .prepare("SELECT MAX(CAST(id AS INTEGER)) as maxId FROM streams")
      .get() as { maxId: number | null } | undefined;
    const nextNumericId = (row?.maxId ?? 0) + 1;
    streamIdStr = nextNumericId.toString();
  } else {
    // Soroban path: build, simulate, sign, and submit transaction
    const sourceAccount = await rpcServer.getAccount(serverKeypair.publicKey());
    const op = createStreamOperation(contractId, input, startAt);

    const txToSimulate = new TransactionBuilder(sourceAccount, {
      fee: "1000",
      networkPassphrase: netPass,
    })
      .addOperation(op)
      .setTimeout(30)
      .build();

    const simRes = await rpcServer.simulateTransaction(txToSimulate);
    if (!rpc.Api.isSimulationSuccess(simRes)) {
      throw new Error("Soroban RPC simulation failed: " + JSON.stringify(simRes));
    }

    const preparedTx = await rpcServer.prepareTransaction(txToSimulate);
    preparedTx.sign(serverKeypair);

    const sendRes = await retryWithBackoff(() => rpcServer!.sendTransaction(preparedTx));
    if (sendRes.status !== "PENDING") {
      throw new Error("Failed to send transaction: " + JSON.stringify(sendRes));
    }

    let txResult;
    let attempts = 0;
    while (attempts < 10) {
      txResult = await retryWithBackoff(() => rpcServer!.getTransaction(sendRes.hash));
      if (txResult.status !== "NOT_FOUND") break;
      await new Promise((r) => setTimeout(r, 1000));
      attempts++;
    }

    if (txResult?.status !== "SUCCESS" || !txResult.returnValue) {
      throw new Error("Tx failed on chain: " + JSON.stringify(txResult));
    }

    const streamIdVal = scValToNative(txResult.returnValue);
    streamIdStr = streamIdVal.toString();
  }

  const stream: StreamRecord = {
    id: streamIdStr,
    sender: input.sender,
    recipient: input.recipient,
    assetCode: input.assetCode.toUpperCase(),
    totalAmount: input.totalAmount,
    durationSeconds: input.durationSeconds,
    startAt,
    createdAt: nowInSeconds(),
    pausedDuration: 0,
    cliffSeconds: input.cliffSeconds ?? 0,
  };

  persistStreamAndEvent(stream, {
    eventType: "created",
    timestamp: stream.createdAt,
    actor: input.sender,
    amount: input.totalAmount,
    metadata: {
      recipient: input.recipient,
      assetCode: input.assetCode,
      durationSeconds: input.durationSeconds,
    },
  });

  await invalidateCache("stream:");
  await invalidateCache("streams:list:");
  await invalidateCache("streams:export:");
  resetStatsCache();
  resetStreamMetricsCache();

  // Webhook fires after the transaction commits — a webhook failure
  // must never roll back an already-persisted stream.
  triggerWebhook("created", stream);
  return stream;
}

export async function bulkCreateStreams(inputs: StreamInput[]): Promise<string[]> {
  if (inputs.length === 0) {
    throw new Error("At least one stream config is required");
  }

  if (inputs.length > 20) {
    throw new Error("Maximum 20 streams per request");
  }

  // Validate all inputs have the same sender
  const sender = inputs[0].sender;
  for (const input of inputs) {
    if (input.sender !== sender) {
      throw new Error("All streams must have the same sender");
    }
  }

  const sorobanDisabled =
    process.env.SOROBAN_DISABLED?.toLowerCase() === "true" ||
    process.env.SOROBAN_ENABLED?.toLowerCase() === "false";

  const contractId = process.env.CONTRACT_ID;
  const netPass =
    process.env.NETWORK_PASSPHRASE || "Test SDF Network ; September 2015";

  const streamIds: string[] = [];
  const streams: StreamRecord[] = [];

  // Create all streams
  for (const input of inputs) {
    const startAt = input.startAt ?? nowInSeconds();
    let streamIdStr: string;

    if (sorobanDisabled || !contractId || !rpcServer || !serverKeypair) {
      if (!sorobanDisabled && (!contractId || !rpcServer || !serverKeypair)) {
        logger.warn(
          "Soroban configuration incomplete or serverKeypair missing, falling back to local SQLite creation.",
        );
      }
      // Fallback SQLite-only path
      const db = getDb();
      const row = db
        .prepare("SELECT MAX(CAST(id AS INTEGER)) as maxId FROM streams")
        .get() as { maxId: number | null } | undefined;
      const nextNumericId = (row?.maxId ?? 0) + 1;
      streamIdStr = nextNumericId.toString();
    } else {
      // Soroban path
      const sourceAccount = await rpcServer.getAccount(serverKeypair.publicKey());
      const op = createStreamOperation(contractId, input, startAt);

      const txToSimulate = new TransactionBuilder(sourceAccount, {
        fee: "1000",
        networkPassphrase: netPass,
      })
        .addOperation(op)
        .setTimeout(30)
        .build();

      const simRes = await rpcServer.simulateTransaction(txToSimulate);
      if (!rpc.Api.isSimulationSuccess(simRes)) {
        throw new Error("Soroban RPC simulation failed: " + JSON.stringify(simRes));
      }

      const preparedTx = await rpcServer.prepareTransaction(txToSimulate);
      preparedTx.sign(serverKeypair);

      const sendRes = await retryWithBackoff(() => rpcServer!.sendTransaction(preparedTx));
      if (sendRes.status !== "PENDING") {
        throw new Error("Failed to send transaction: " + JSON.stringify(sendRes));
      }

      let txResult;
      let attempts = 0;
      while (attempts < 10) {
        txResult = await retryWithBackoff(() => rpcServer!.getTransaction(sendRes.hash));
        if (txResult.status !== "NOT_FOUND") break;
        await new Promise((r) => setTimeout(r, 1000));
        attempts++;
      }

      if (txResult?.status !== "SUCCESS" || !txResult.returnValue) {
        throw new Error("Tx failed on chain: " + JSON.stringify(txResult));
      }

      const streamIdVal = scValToNative(txResult.returnValue);
      streamIdStr = streamIdVal.toString();
    }

    const stream: StreamRecord = {
      id: streamIdStr,
      sender: input.sender,
      recipient: input.recipient,
      assetCode: input.assetCode.toUpperCase(),
      totalAmount: input.totalAmount,
      durationSeconds: input.durationSeconds,
      startAt,
      createdAt: nowInSeconds(),
      pausedDuration: 0,
      cliffSeconds: input.cliffSeconds ?? 0,
    };

    streamIds.push(streamIdStr);
    streams.push(stream);
  }

  // Store all streams atomically in database
  const db = getDb();
  db.transaction(() => {
    for (let i = 0; i < streams.length; i++) {
      const stream = streams[i];
      upsertStream(stream);
      recordEventWithDb(
        db,
        stream.id,
        "created",
        stream.createdAt,
        stream.sender,
        stream.totalAmount,
        {
          recipient: stream.recipient,
          assetCode: stream.assetCode,
          durationSeconds: stream.durationSeconds,
        },
      );
    }
  })();

  await invalidateCache("stream:");
  await invalidateCache("streams:list:");
  await invalidateCache("streams:export:");
  resetStatsCache();
  resetStreamMetricsCache();

  // Trigger webhooks for all streams (fire-and-forget, failures won't rollback)
  for (const stream of streams) {
    triggerWebhook("created", stream);
  }

  return streamIds;
}

export async function estimateCreateStreamFee(input: StreamInput): Promise<StreamFeeEstimate> {
  const startAt = input.startAt ?? nowInSeconds();
  const contractId = process.env.CONTRACT_ID;
  const netPass =
    process.env.NETWORK_PASSPHRASE || "Test SDF Network ; September 2015";

  if (!contractId || !rpcServer || !serverKeypair) {
    throw new Error("Backend not configured for Soroban.");
  }

  const sourceAccount = await rpcServer.getAccount(serverKeypair.publicKey());
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "1000",
    networkPassphrase: netPass,
  })
    .addOperation(createStreamOperation(contractId, input, startAt))
    .setTimeout(30)
    .build();

  const simRes = await rpcServer.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(simRes)) {
    throw new Error("Soroban RPC simulation failed.");
  }

  const feeStroops = readSimulationFeeStroops(simRes);
  return {
    feeStroops,
    feeXlm: formatStroopsAsXlm(feeStroops),
  };
}

export function refreshStreamStatuses(): number {
  const db = getDb();
  const now = nowInSeconds();
  const completedStreams: StreamRecord[] = [];
  let completedCount = 0;

  db.transaction(() => {
    const toComplete = db.prepare(`
      SELECT * FROM streams
      WHERE canceled_at IS NULL AND completed_at IS NULL AND paused_at IS NULL
        AND (start_at + duration_seconds) <= ?
    `).all(now) as StreamRow[];

    const result = db.prepare(`
      UPDATE streams SET completed_at = ?
      WHERE canceled_at IS NULL AND completed_at IS NULL AND paused_at IS NULL
        AND (start_at + duration_seconds) <= ?
    `).run(now, now);
    completedCount = result.changes;

    for (const row of toComplete) {
      const record = rowToRecord(row);
      record.completedAt = now;

      if (!streamHasEvent(record.id, "completed")) {
        recordEventWithDb(db, record.id, "completed", now);
      }

      completedStreams.push(record);
    }
  })();

  for (const stream of completedStreams) {
    triggerWebhook("completed", stream);
  }

  return completedCount;
}

export async function archiveOldStreams(): Promise<number> {
  const db = getDb();
  const thirtyDaysAgo = nowInSeconds() - 30 * 24 * 60 * 60;

  try {
    const streamsToArchive = db
      .prepare(
        `
      SELECT * FROM streams
      WHERE completed_at IS NOT NULL
        AND completed_at < ?
        AND archived_at IS NULL
    `,
      )
      .all(thirtyDaysAgo) as StreamRow[];

    if (streamsToArchive.length === 0) {
      return 0;
    }

    const now = nowInSeconds();
    let archived = 0;

    db.transaction(() => {
      for (const row of streamsToArchive) {
        const record = rowToRecord(row);
        record.refundedAmount = row.refunded_amount ?? undefined;

        db.prepare(
          `
        INSERT INTO stream_archive (id, sender, recipient, asset_code, total_amount, duration_seconds, start_at, created_at, canceled_at, completed_at, refunded_amount, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ).run(
          record.id,
          record.sender,
          record.recipient,
          record.assetCode,
          record.totalAmount,
          record.durationSeconds,
          record.startAt,
          record.createdAt,
          record.canceledAt ?? null,
          record.completedAt ?? null,
          record.refundedAmount ?? null,
          now,
        );

        db.prepare("UPDATE streams SET archived_at = ? WHERE id = ?").run(now, record.id);
        archived++;
      }
    })();

    logger.info({ archived }, "completed streams archived");
    return archived;
  } catch (err) {
    logger.error({ err }, "failed to archive old streams");
    return 0;
  }
}

function buildOrderClause(sort: SortField, order: SortOrder): string {
  const column = SORT_COLUMNS[sort];
  const dir = order === "asc" ? "ASC" : "DESC";
  return `ORDER BY ${column} ${dir}, id ASC`;
}

export function listStreams(includeArchived = false, sort: SortField = "createdAt", order: SortOrder = "desc"): StreamRecord[] {
  const db = getDb();
  const orderClause = buildOrderClause(sort, order);
  const query = includeArchived
    ? `SELECT * FROM streams ${orderClause}`
    : `SELECT * FROM streams WHERE archived_at IS NULL ${orderClause}`;
  const rows = db.prepare(query).all() as StreamRow[];
  return rows.map(rowToRecord);
}

export function listStreamsByRecipient(recipientAddress: string, sort: SortField = "createdAt", order: SortOrder = "desc"): StreamRecord[] {
  const db = getDb();
  const orderClause = buildOrderClause(sort, order);
  const rows = db
    .prepare(`SELECT * FROM streams WHERE recipient = ? ${orderClause}`)
    .all(recipientAddress) as StreamRow[];
  return rows.map(rowToRecord);
}

export function listStreamsBySender(senderAddress: string, sort: SortField = "createdAt", order: SortOrder = "desc"): StreamRecord[] {
  const db = getDb();
  const orderClause = buildOrderClause(sort, order);
  const rows = db
    .prepare(`SELECT * FROM streams WHERE sender = ? ${orderClause}`)
    .all(senderAddress) as StreamRow[];
  return rows.map(rowToRecord);
}

/**
 * Retrieves a single stream by ID.
 * @param {string} id - Stream ID
 * @returns {StreamRecord | undefined} The stream record, or undefined if not found
 */
export function getStream(id: string): StreamRecord | undefined {
  const db = getDb();
  const row = db.prepare("SELECT * FROM streams WHERE id = ?").get(id) as
    | StreamRow
    | undefined;
  return row ? rowToRecord(row) : undefined;
}

/**
 * Retrieves a single stream by ID with computed progress metrics.
 * Returns null if the stream is not found.
 * @param {string} id - Stream ID
 * @returns {StreamWithProgress | null}
 */
export function getStreamById(id: string): StreamWithProgress | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM streams WHERE id = ?").get(id) as StreamRow | undefined;

  if (!row) {
    return null;
  }

  const record = rowToRecord(row);
  const progress = calculateProgress(record);

  return {
    ...record,
    ...progress,
    archived_at: row.archived_at,
  };
}

export const MIN_COMPARE_STREAMS = 2;
export const MAX_COMPARE_STREAMS = 5;

export interface StreamComparison {
  id: string;
  sender: string;
  recipient: string;
  assetCode: string;
  totalAmount: number;
  vested: number;
  claimed: number;
  claimable: number;
  status: StreamStatus;
  elapsed_pct: number;
  days_remaining: number;
  startAt: number;
  endAt: number;
}

const SECONDS_PER_DAY = 86_400;

/**
 * Builds a single side-by-side comparison entry for a stream.
 *
 * `vested`, `status` and `elapsed_pct` come from the same time-based progress
 * calculation used by the rest of the API, `claimed` is the sum of recorded
 * claim events, and `claimable` is the still-unclaimed part of `vested`.
 * Passing an explicit `at` keeps every entry in a comparison consistent.
 */
export function buildStreamComparison(
  stream: StreamRecord,
  at = nowInSeconds(),
): StreamComparison {
  const progress = calculateProgress(stream, at);
  const claimed = getClaimedTotal(stream.id);
  const vested = progress.vestedAmount;
  const claimable = Math.max(0, round(vested - claimed));
  const endAt = stream.startAt + stream.durationSeconds + stream.pausedDuration;
  const terminal = progress.status === "completed" || progress.status === "canceled";
  const daysRemaining = terminal
    ? 0
    : Math.max(0, round((endAt - at) / SECONDS_PER_DAY));

  return {
    id: stream.id,
    sender: stream.sender,
    recipient: stream.recipient,
    assetCode: stream.assetCode,
    totalAmount: stream.totalAmount,
    vested,
    claimed,
    claimable,
    status: progress.status,
    elapsed_pct: progress.percentComplete,
    days_remaining: daysRemaining,
    startAt: stream.startAt,
    endAt,
  };
}

/**
 * Compares 2-5 streams at a single point in time so every entry is consistent.
 * Throws a 404-tagged error naming the first unknown stream ID.
 */
export function compareStreams(
  ids: string[],
  at = nowInSeconds(),
): StreamComparison[] {
  return ids.map((id) => {
    const stream = getStream(id);
    if (!stream) {
      const err: any = new Error(`Stream ${id} not found.`);
      err.statusCode = 404;
      err.code = "NOT_FOUND";
      throw err;
    }
    return buildStreamComparison(stream, at);
  });
}

interface StreamEventWrite {
  eventType: StreamEventType;
  timestamp: number;
  actor?: string;
  amount?: number;
  metadata?: Record<string, any>;
}

interface StreamMutationResult {
  stream: StreamRecord;
  changed: boolean;
}

function streamError(message: string, statusCode: number, code?: string): Error {
  return Object.assign(new Error(message), { statusCode, code });
}

function persistStreamAndEvent(
  stream: StreamRecord,
  event: StreamEventWrite,
): void {
  const db = getDb();
  try {
    db.transaction(() => {
      upsertStream(stream);
      recordEventWithDb(
        db,
        stream.id,
        event.eventType,
        event.timestamp,
        event.actor,
        event.amount,
        event.metadata,
      );
    })();
  } catch (err) {
    logger.error({ err, streamId: stream.id }, "stream and event write rolled back");
    throw streamError(
      "Failed to persist stream and event.",
      500,
      "STREAM_WRITE_FAILED",
    );
  }
}

function mutateStreamAndEvent(
  id: string,
  mutate: (stream: StreamRecord) => StreamEventWrite | undefined,
): StreamMutationResult {
  const db = getDb();
  try {
    return db.transaction(() => {
      // Acquire the writer lock before reading so a competing writer sees the
      // latest committed state instead of overwriting it with a stale record.
      db.prepare("UPDATE streams SET id = id WHERE id = @id").run({ id });
      const row = db.prepare("SELECT * FROM streams WHERE id = @id").get({ id }) as
        | StreamRow
        | undefined;
      if (!row) {
        throw streamError("Stream not found.", 404, "NOT_FOUND");
      }

      const stream = rowToRecord(row);
      const event = mutate(stream);
      if (!event) {
        return { stream, changed: false };
      }

      upsertStream(stream);
      recordEventWithDb(
        db,
        stream.id,
        event.eventType,
        event.timestamp,
        event.actor,
        event.amount,
        event.metadata,
      );
      return { stream, changed: true };
    })();
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "statusCode" in err &&
      typeof err.statusCode === "number"
    ) {
      throw err;
    }
    logger.error({ err, streamId: id }, "stream and event write rolled back");
    throw streamError(
      "Failed to persist stream and event.",
      500,
      "STREAM_WRITE_FAILED",
    );
  }
}

export interface CancelStreamResult {
  /** Committed record after the call. Always reflects stored state. */
  stream: StreamRecord;
  /** True only when this call wrote `canceled_at`. False for idempotent replays. */
  changed: boolean;
  /** The committed record was already canceled before this call. */
  wasAlreadyCanceled: boolean;
  /** The stream was already final (completed or fully claimed) when cancel committed. */
  wasCompleted: boolean;
  /** Claimed total derived from the event log before the cancel flow started. */
  claimedAmountBefore: number;
  /** Claimed total derived from the event log when cancel committed. */
  claimedAmountAfter: number;
}

/**
 * Completion is a property of the stream itself, not of the cancel flag.
 * `completed_at`, a fully claimed balance, or an elapsed duration all make a
 * stream final, matching the status returned by `calculateProgress`.
 */
function wasCompletedAt(
  stream: StreamRecord,
  at: number,
  claimedAmount: number,
): boolean {
  if (stream.completedAt !== undefined) {
    return true;
  }
  if (claimedAmount >= stream.totalAmount) {
    return true;
  }
  // Ignore the cancel flag so an already-canceled replay can still be
  // classified as having been completed when it was canceled.
  return computeStatus({ ...stream, canceledAt: undefined }, at) === "completed";
}

export async function cancelStream(
  id: string,
): Promise<CancelStreamResult | undefined> {
  const existingStream = getStream(id);
  if (!existingStream) {
    return undefined;
  }

  const claimedAmountBefore = getClaimedTotal(id);
  if (existingStream.canceledAt !== undefined) {
    return {
      stream: existingStream,
      changed: false,
      wasAlreadyCanceled: true,
      wasCompleted: wasCompletedAt(
        existingStream,
        existingStream.canceledAt,
        claimedAmountBefore,
      ),
      claimedAmountBefore,
      claimedAmountAfter: claimedAmountBefore,
    };
  }

  let refundedAmount: number | undefined;

  try {
    const sorobanContext = getSorobanContext();
    if (sorobanContext && rpcServer && serverKeypair) {
      const contractId = process.env.CONTRACT_ID;
      if (contractId) {
        const sourceAccount = await rpcServer.getAccount(serverKeypair.publicKey());
        const contract = new Contract(contractId);
        const tx = contract.call(
          "cancel_stream",
          nativeToScVal(parseInt(id), { type: "u64" }),
        );

        const built = await rpcServer.prepareTransaction(
          new TransactionBuilder(sourceAccount, {
            fee: "1000",
            networkPassphrase: process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
          })
            .addOperation(tx)
            .setTimeout(30)
            .build(),
        );

        built.sign(serverKeypair);
        const sendRes = await retryWithBackoff(() => rpcServer!.sendTransaction(built));
        if (sendRes.status === "PENDING") {
          let txResult;
          let attempts = 0;
          while (attempts < 10) {
            txResult = await retryWithBackoff(() =>
              rpcServer!.getTransaction(sendRes.hash),
            );
            if (txResult.status !== "NOT_FOUND") break;
            await new Promise((r) => setTimeout(r, 1000));
            attempts++;
          }

          if (txResult?.status === "SUCCESS" && txResult.returnValue) {
            refundedAmount = Number(scValToNative(txResult.returnValue));
          }
        }
      }
    }
  } catch (err) {
    logger.warn({ err, streamId: id }, "failed to get refund amount from chain");
  }

  const canceledAt = nowInSeconds();
  let claimedAmountAfter = claimedAmountBefore;
  let wasCompleted = false;

  const result = mutateStreamAndEvent(id, (stream) => {
    // Re-read committed state under the writer lock so a concurrent cancel
    // cannot be reported as a change this request made.
    if (stream.canceledAt !== undefined) {
      claimedAmountAfter = getClaimedTotal(id);
      return undefined;
    }
    claimedAmountAfter = getClaimedTotal(id);
    wasCompleted = wasCompletedAt(stream, canceledAt, claimedAmountAfter);
    stream.canceledAt = canceledAt;
    // SSB-2026-098 / #1040: persist the same refund the contract settles —
    // everything not vested at the cancel timestamp. The on-chain return value
    // is authoritative when a contract cancellation actually settled.
    stream.refundedAmount =
      refundedAmount ??
      round(
        Math.max(
          0,
          stream.totalAmount - calculateProgress(stream, canceledAt).vestedAmount,
        ),
      );
    return {
      eventType: "canceled",
      timestamp: canceledAt,
      actor: stream.sender,
    };
  });
  if (!result.changed) {
    return {
      stream: result.stream,
      changed: false,
      wasAlreadyCanceled: true,
      wasCompleted: wasCompletedAt(
        result.stream,
        result.stream.canceledAt ?? canceledAt,
        claimedAmountAfter,
      ),
      claimedAmountBefore,
      claimedAmountAfter,
    };
  }

  const stream = result.stream;
  await invalidateCache(`stream:${id}`);
  await invalidateCache("streams:list:");
  await invalidateCache("streams:export:");
  resetStatsCache();
  resetStreamMetricsCache();

  triggerWebhook("canceled", stream);
  return {
    stream,
    changed: true,
    wasAlreadyCanceled: false,
    wasCompleted,
    claimedAmountBefore,
    claimedAmountAfter,
  };
}

export async function pauseStream(id: string): Promise<StreamRecord> {
  const pausedAt = nowInSeconds();
  const { stream } = mutateStreamAndEvent(id, (current) => {
    // Re-read committed state under the writer lock so a concurrent writer
    // (e.g. cancel) cannot be overwritten with a stale record.
    const status = computeStatus(current, pausedAt);
    if (status !== "active") {
      throw streamError("Only active streams can be paused.", 400);
    }
    current.pausedAt = pausedAt;
    return { eventType: "paused", timestamp: pausedAt, actor: current.sender };
  });

  await invalidateCache(`stream:${id}`);
  await invalidateCache("streams:list:");
  await invalidateCache("streams:export:");
  resetStatsCache();
  resetStreamMetricsCache();

  triggerWebhook("paused", stream);
  return stream;
}

export async function resumeStream(id: string): Promise<StreamRecord> {
  const now = nowInSeconds();
  const { stream } = mutateStreamAndEvent(id, (current) => {
    // Re-read committed state under the writer lock so a concurrent writer
    // (e.g. cancel) cannot be overwritten with a stale record.
    if (current.pausedAt === undefined) {
      throw streamError("Stream is not paused.", 400);
    }
    const elapsed = now - current.pausedAt;
    current.pausedDuration = (current.pausedDuration ?? 0) + elapsed;
    current.durationSeconds += elapsed;
    current.pausedAt = undefined;
    return {
      eventType: "resumed",
      timestamp: now,
      actor: current.sender,
      metadata: { pausedDuration: current.pausedDuration },
    };
  });

  await invalidateCache(`stream:${id}`);
  await invalidateCache("streams:list:");
  await invalidateCache("streams:export:");
  resetStatsCache();
  resetStreamMetricsCache();

  triggerWebhook("resumed", stream);
  return stream;
}

export async function updateStreamStartAt(id: string,
  newStartAt: number,
): Promise<StreamRecord> {
  const updatedAt = nowInSeconds();
  const { stream } = mutateStreamAndEvent(id, (current) => {
    // Re-read committed state under the writer lock so a concurrent writer
    // (e.g. cancel) cannot be overwritten with a stale record.
    const status = computeStatus(current, updatedAt);
    if (status !== "scheduled") {
      throw streamError(
        "Can only update start time for scheduled streams.",
        400,
      );
    }
    const oldStartAt = current.startAt;
    current.startAt = newStartAt;
    return {
      eventType: "start_time_updated",
      timestamp: updatedAt,
      actor: current.sender,
      metadata: { oldStartAt, newStartAt },
    };
  });

  await invalidateCache(`stream:${id}`);
  await invalidateCache("streams:list:");
  await invalidateCache("streams:export:");
  resetStatsCache();
  resetStreamMetricsCache();

  return stream;
}

export function markStreamComplete(id: string, at: number = nowInSeconds()): StreamRecord {
  const { stream } = mutateStreamAndEvent(id, (current) => {
    // Re-read committed state under the writer lock so a concurrent writer
    // (e.g. cancel) cannot be overwritten with a stale record.
    const status = computeStatus(current, at);
    if (status === "completed") {
      throw streamError("Stream is already completed.", 400);
    }
    if (status === "canceled") {
      throw streamError("Stream is already canceled.", 400);
    }

    const progress = calculateProgress(current, at);
    if (progress.vestedAmount < current.totalAmount) {
      throw streamError("Stream is not fully vested.", 400);
    }

    current.completedAt = at;
    return { eventType: "completed", timestamp: at, actor: current.sender };
  });

  triggerWebhook("completed", stream);
  // SSB-2026-108: keep list results consistent with committed state.
  invalidateCacheSync(`stream:${stream.id}`);
  invalidateCacheSync("streams:list:");
  invalidateCacheSync("streams:export:");

  return stream;
}

export function deleteStreamById(id: string): boolean {
  const db = getDb();

  const now = nowInSeconds();
  let deleted = false;
  try {
    db.transaction(() => {
      const stream = db
        .prepare("SELECT id, archived_at FROM streams WHERE id = ?")
        .get(id) as { id: string; archived_at: number | null } | undefined;

      if (!stream) return;
      if (stream.archived_at !== null) return;

      db.prepare("UPDATE streams SET archived_at = ? WHERE id = ?").run(now, id);
      deleted = true;
    })();
  } catch (err) {
    logger.error({ err, streamId: id }, "stream delete rolled back");
    return false;
  }

  if (!deleted) return false;

  // SSB-2026-108: keep list results consistent with committed state.
  invalidateCacheSync(`stream:${id}`);
  invalidateCacheSync("streams:list:");
  invalidateCacheSync("streams:export:");
  return true;
}
