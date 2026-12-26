import { useState, useRef, useCallback, useEffect } from "react";
import { claimStream, ClaimResult } from "../services/soroban";
import type { StreamEvent } from "../services/api";
import { useOnlineStatus } from "./useOnlineStatus";
import { useOfflineTransactionGuard } from "./useOfflineTransactionGuard";
import {
  beginGuardedTransaction,
  clearGuardedTransaction,
  createClaimReference,
  getErrorTransactionReference,
  isUnknownClaimFailure,
  markGuardedTransactionUnknown,
} from "../services/offlineTransactionGuard";

// ── Types ──────────────────────────────────────────────────────────────────

export type ClaimStatus = "idle" | "pending" | "confirmed" | "failed" | "unknown";

export interface ClaimState {
  /** ID of the stream currently being claimed (null when idle). */
  streamId: string | null;
  status: ClaimStatus;
  /** Error message when status === "failed" or "unknown". */
  error: string | null;
  /** Transaction hash or local reference when status === "unknown". */
  transactionReference: string | null;
}

export interface ClaimInput {
  streamId: string;
  recipientAddress: string;
  /** Claimable amount shown in the UI (informational; contract enforces the real amount). */
  amount: number;
  /** Asset label shown after the direct Soroban claim is submitted. */
  assetCode?: string;
}

// ── Hook ───────────────────────────────────────────────────────────────────

/**
 * Manages the lifecycle of a single on-chain claim operation.
 *
 * Only one claim can be in-flight at a time. Concurrent claims are rejected
 * until the current one resolves. If the connection drops after signing but
 * before acknowledgement, the claim enters an "unknown" state and duplicate
 * claims stay blocked until the transaction status is verified on reconnect.
 */
export function useClaimStream(
  onSuccess: (streamId: string, result: ClaimResult, history: StreamEvent[]) => void | Promise<void>,
  onFailure: (streamId: string, message: string) => void,
) {
  const [claimState, setClaimState] = useState<ClaimState>({
    streamId: null,
    status: "idle",
    error: null,
    transactionReference: null,
  });

  const isOnline = useOnlineStatus();
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;

  const {
    transaction: guardedTransaction,
    recovery,
    checking: isRecovering,
    checkStatus,
  } = useOfflineTransactionGuard();

  // Monotonic claim ID prevents stale async callbacks from updating state.
  const claimIdRef = useRef(0);
  const recoveryAttemptRef = useRef<string | null>(null);
  const handledRecoveryAttemptRef = useRef(0);

  const hasUnresolvedGuard = Boolean(
    guardedTransaction &&
      guardedTransaction.status !== "pending" &&
      guardedTransaction.status !== "recovering",
  );

  const claim = useCallback(
    async ({ streamId, recipientAddress, amount, assetCode }: ClaimInput) => {
      // Block concurrent claims and duplicate claims while a prior outcome is unknown.
      if (
        claimState.status === "pending" ||
        claimState.status === "unknown" ||
        hasUnresolvedGuard
      ) {
        return;
      }

      // Early return for zero amount to prevent unnecessary API calls
      if (amount === 0) return;

      const claimId = ++claimIdRef.current;
      const localReference = createClaimReference(streamId);
      recoveryAttemptRef.current = null;

      beginGuardedTransaction({
        reference: localReference,
        streamId,
        recipientAddress,
        amount,
        assetCode: assetCode ?? "tokens",
        createdAt: Date.now(),
      });

      setClaimState({
        streamId,
        status: "pending",
        error: null,
        transactionReference: localReference,
      });

      try {
        const { result, history } = assetCode
          ? await claimStream(streamId, recipientAddress, amount, assetCode)
          : await claimStream(streamId, recipientAddress, amount);

        // Guard against stale callbacks from superseded claims
        if (claimIdRef.current !== claimId) return;

        clearGuardedTransaction(localReference);
        setClaimState({
          streamId,
          status: "confirmed",
          error: null,
          transactionReference: result.txHash,
        });
        await onSuccess(streamId, result, history);

        // Reset to idle after a short delay so the "Claimed ✓" label is visible
        setTimeout(() => {
          if (claimIdRef.current === claimId) {
            setClaimState({
              streamId: null,
              status: "idle",
              error: null,
              transactionReference: null,
            });
          }
        }, 2000);
      } catch (err) {
        if (claimIdRef.current !== claimId) return;

        const message =
          err instanceof Error ? err.message : "Claim failed. Please try again.";

        if (isUnknownClaimFailure(err, isOnlineRef.current)) {
          const txReference = getErrorTransactionReference(err);
          const reference = txReference ?? localReference;
          markGuardedTransactionUnknown(localReference, {
            reference,
            txHash: txReference,
            error: message,
          });
          setClaimState({
            streamId,
            status: "unknown",
            error: message,
            transactionReference: reference,
          });
          onFailure(streamId, message);
          return;
        }

        clearGuardedTransaction(localReference);
        setClaimState({
          streamId,
          status: "failed",
          error: message,
          transactionReference: null,
        });
        onFailure(streamId, message);
      }
    },
    [
      claimState.status,
      hasUnresolvedGuard,
      onSuccess,
      onFailure,
    ],
  );

  // After reconnecting, verify any unknown transaction instead of resubmitting it.
  useEffect(() => {
    if (!isOnline) {
      recoveryAttemptRef.current = null;
      return;
    }
    if (claimState.status !== "unknown" || !claimState.transactionReference) {
      return;
    }
    if (recoveryAttemptRef.current === claimState.transactionReference) {
      return;
    }
    recoveryAttemptRef.current = claimState.transactionReference;
    void checkStatus();
  }, [isOnline, claimState.status, claimState.transactionReference, checkStatus]);

  // Apply a recovery result triggered here or from the offline banner.
  useEffect(() => {
    if (claimState.status !== "unknown") return;
    if (recovery.status !== "confirmed" || !recovery.result || !recovery.streamId) {
      return;
    }
    if (handledRecoveryAttemptRef.current === recovery.attempt) return;
    const matchesTransaction =
      recovery.transactionReference === claimState.transactionReference ||
      recovery.streamId === claimState.streamId;
    if (!matchesTransaction) return;

    handledRecoveryAttemptRef.current = recovery.attempt;
    const claimId = claimIdRef.current;
    const { streamId, result } = recovery;
    const history = recovery.history ?? [];

    setClaimState({
      streamId,
      status: "confirmed",
      error: null,
      transactionReference: result.txHash,
    });
    void Promise.resolve(onSuccess(streamId, result, history));

    setTimeout(() => {
      if (claimIdRef.current === claimId) {
        setClaimState({
          streamId: null,
          status: "idle",
          error: null,
          transactionReference: null,
        });
      }
    }, 2000);
  }, [
    claimState.status,
    claimState.streamId,
    claimState.transactionReference,
    recovery,
    onSuccess,
  ]);

  return {
    claimState,
    claim,
    isPending: claimState.status === "pending",
    isRecovering,
  };
}
