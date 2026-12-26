import { getStreamHistory, reconcileStream } from "./api";
import type { StreamEvent } from "./api";
import type { ClaimResult } from "./soroban";

export type OfflineTransactionStatus = "pending" | "unknown" | "recovering";

export interface GuardedTransaction {
  reference: string;
  streamId: string;
  action: "claim";
  recipientAddress: string;
  amount: number;
  assetCode: string;
  createdAt: number;
  status: OfflineTransactionStatus;
  txHash?: string;
  lastError?: string | null;
}

export interface GuardRecoveryState {
  status: "idle" | "recovering" | "unknown" | "error" | "confirmed";
  attempt: number;
  streamId?: string;
  transactionReference?: string;
  result?: ClaimResult;
  history?: StreamEvent[];
  error?: string | null;
}

export interface OfflineTransactionGuardState {
  transaction: GuardedTransaction | null;
  recovery: GuardRecoveryState;
}

export type GuardRecoveryOutcome =
  | { status: "idle" }
  | {
      status: "unknown";
      transaction: GuardedTransaction;
      error: string;
    }
  | {
      status: "confirmed";
      streamId: string;
      transactionReference: string;
      result: ClaimResult;
      history: StreamEvent[];
    };

const listeners = new Set<() => void>();
let sequence = 0;
let attemptCounter = 0;
let recoveryPromise: Promise<GuardRecoveryOutcome> | null = null;

function createIdleRecovery(): GuardRecoveryState {
  return { status: "idle", attempt: attemptCounter };
}

let state: OfflineTransactionGuardState = {
  transaction: null,
  recovery: createIdleRecovery(),
};

function emit(next: OfflineTransactionGuardState) {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeToOfflineTransactionGuard(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getOfflineTransactionGuardSnapshot(): OfflineTransactionGuardState {
  return state;
}

export function resetOfflineTransactionGuard(): void {
  recoveryPromise = null;
  attemptCounter += 1;
  emit({
    transaction: null,
    recovery: { status: "idle", attempt: attemptCounter },
  });
}

export function createClaimReference(streamId: string, now = Date.now()): string {
  sequence += 1;
  return `claim-${streamId}-${now.toString(36)}-${sequence.toString(36)}`;
}

export function getErrorTransactionReference(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate =
    (error as { transactionReference?: unknown }).transactionReference ??
    (error as { txHash?: unknown }).txHash;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

export function isUnknownClaimFailure(error: unknown, isOnline: boolean): boolean {
  const code =
    error && typeof error === "object"
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  return (
    !isOnline ||
    Boolean(getErrorTransactionReference(error)) ||
    code === "TRANSACTION_OUTCOME_UNKNOWN" ||
    code === "TRANSACTION_STATUS_UNKNOWN"
  );
}

export function beginGuardedTransaction(
  input: Omit<GuardedTransaction, "reference" | "action" | "status" | "createdAt" | "lastError"> & {
    reference?: string;
    createdAt?: number;
  },
): GuardedTransaction {
  const transaction: GuardedTransaction = {
    reference: input.reference ?? createClaimReference(input.streamId),
    streamId: input.streamId,
    action: "claim",
    recipientAddress: input.recipientAddress,
    amount: input.amount,
    assetCode: input.assetCode,
    createdAt: input.createdAt ?? Date.now(),
    status: "pending",
    lastError: null,
  };
  emit({
    transaction,
    recovery: { status: "idle", attempt: attemptCounter },
  });
  return transaction;
}

export function markGuardedTransactionUnknown(
  lookupReference: string,
  update: { reference?: string; txHash?: string; error?: string | null } = {},
): GuardedTransaction | null {
  const current = state.transaction;
  if (!current) return null;
  if (
    current.reference !== lookupReference &&
    current.txHash !== lookupReference
  ) {
    return null;
  }

  const txHash = update.txHash ?? current.txHash;
  const reference = update.reference ?? txHash ?? current.reference;
  const transaction: GuardedTransaction = {
    ...current,
    reference,
    txHash,
    status: "unknown",
    lastError: update.error ?? current.lastError ?? null,
  };
  emit({ transaction, recovery: state.recovery });
  return transaction;
}

export function clearGuardedTransaction(reference?: string): void {
  const current = state.transaction;
  if (!current) return;
  if (
    reference &&
    current.reference !== reference &&
    current.txHash !== reference
  ) {
    return;
  }
  emit({ transaction: null, recovery: state.recovery });
}

function isGeneratedReference(reference: string): boolean {
  return reference.startsWith("claim-");
}

function findMatchingClaimedEvent(
  history: StreamEvent[],
  transaction: GuardedTransaction,
): StreamEvent | undefined {
  const claimed = history.filter((event) => event.eventType === "claimed");
  const knownHashes = new Set<string>();
  if (transaction.txHash) knownHashes.add(transaction.txHash.toLowerCase());
  if (!isGeneratedReference(transaction.reference)) {
    knownHashes.add(transaction.reference.toLowerCase());
  }

  const byHash = claimed.find((event) => {
    const txHash = event.txHash ?? event.metadata?.txHash ?? event.metadata?.transactionHash;
    return typeof txHash === "string" && knownHashes.has(txHash.toLowerCase());
  });
  if (byHash) return byHash;

  const createdSeconds = Math.floor(transaction.createdAt / 1000);
  return claimed.find((event) => {
    if (event.actor && event.actor !== transaction.recipientAddress) {
      return false;
    }
    return event.timestamp >= createdSeconds - 5;
  });
}

export async function checkGuardedTransactionStatus(): Promise<GuardRecoveryOutcome> {
  if (recoveryPromise) {
    return recoveryPromise;
  }

  const transaction = state.transaction;
  if (!transaction || transaction.status === "pending") {
    return { status: "idle" };
  }

  const attempt = ++attemptCounter;
  const reference = transaction.txHash ?? transaction.reference;
  const recoveringTransaction: GuardedTransaction = {
    ...transaction,
    status: "recovering",
  };

  emit({
    transaction: recoveringTransaction,
    recovery: {
      status: "recovering",
      attempt,
      streamId: transaction.streamId,
      transactionReference: reference,
      error: null,
    },
  });

  const run = (async (): Promise<GuardRecoveryOutcome> => {
    try {
      await reconcileStream(transaction.streamId, reference).catch(() => null);
    } catch {
      // Reconciliation is best-effort; event history can still confirm the claim.
    }

    let history: StreamEvent[] | null = null;
    try {
      history = await getStreamHistory(transaction.streamId);
    } catch {
      history = null;
    }

    if (state.recovery.attempt !== attempt) {
      return { status: "idle" };
    }

    const matching = history
      ? findMatchingClaimedEvent(history, transaction)
      : undefined;

    if (matching && history) {
      const result: ClaimResult = {
        claimedAmount: matching.amount ?? transaction.amount,
        assetCode: transaction.assetCode,
        txHash: transaction.txHash ?? matching.txHash ?? transaction.reference,
      };
      emit({
        transaction: null,
        recovery: {
          status: "confirmed",
          attempt,
          streamId: transaction.streamId,
          transactionReference: reference,
          result,
          history,
          error: null,
        },
      });
      return {
        status: "confirmed",
        streamId: transaction.streamId,
        transactionReference: reference,
        result,
        history,
      };
    }

    const error = history
      ? "Claim transaction has not been confirmed yet. Duplicate claim actions remain disabled."
      : "Unable to check claim status right now. Duplicate claim actions remain disabled.";
    const stillUnknown: GuardedTransaction = {
      ...transaction,
      status: "unknown",
      lastError: error,
    };
    emit({
      transaction: stillUnknown,
      recovery: {
        status: history ? "unknown" : "error",
        attempt,
        streamId: transaction.streamId,
        transactionReference: reference,
        history: history ?? undefined,
        error,
      },
    });
    return { status: "unknown", transaction: stillUnknown, error };
  })();

  recoveryPromise = run.finally(() => {
    recoveryPromise = null;
  });
  return recoveryPromise;
}
