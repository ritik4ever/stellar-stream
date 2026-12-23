import { useState, useRef, useCallback } from "react";
import { claimStream, ClaimResult } from "../services/soroban";
import type { StreamEvent } from "../services/api";

// ── Types ──────────────────────────────────────────────────────────────────

export type ClaimStatus = "idle" | "pending" | "confirmed" | "failed";

export interface ClaimState {
  /** ID of the stream currently being claimed (null when idle). */
  streamId: string | null;
  status: ClaimStatus;
  /** Error message when status === "failed". */
  error: string | null;
}

export interface ClaimInput {
  streamId: string;
  recipientAddress: string;
  /** Claimable amount shown in the UI (informational; contract enforces the real amount). */
  amount: number;
  /** Asset label shown after the direct Soroban claim is submitted. */
  assetCode?: string;
}

/**
 * Per-stream stale state.  After a confirmed on-chain claim, the backend
 * indexer may take a few seconds to reflect the updated vested/remaining
 * amounts.  This flag tells the UI to show a "data is refreshing" indicator
 * on the VestingBar rather than showing the old (pre-claim) percent as
 * accurate current data.
 *
 * `isStale` is set to true immediately after a successful claim and cleared
 * once `markFresh` is called — typically by the parent after a successful
 * re-fetch of stream data.
 */
export interface StaleState {
  /** Stream ID whose progress data is currently stale, or null. */
  streamId: string | null;
  isStale: boolean;
}

// ── Hook ───────────────────────────────────────────────────────────────────

/**
 * Manages the lifecycle of a single on-chain claim operation.
 *
 * Usage:
 * ```tsx
 * const { claimState, claim, isPending, staleState, markFresh } =
 *   useClaimStream(onSuccess, onFailure);
 *
 * <VestingBar
 *   percentComplete={stream.progress.percentComplete}
 *   isStale={staleState.isStale && staleState.streamId === stream.id}
 *   onRefresh={() => { refreshStream(stream.id); markFresh(stream.id); }}
 * />
 * ```
 *
 * Only one claim can be in-flight at a time.  Concurrent claims are rejected
 * until the current one resolves.
 *
 * The `staleState` is set immediately after a successful on-chain claim so
 * the VestingBar can show a "catching up" indicator while the backend indexer
 * processes the transaction.  Call `markFresh(streamId)` once the stream data
 * has been re-fetched to clear the indicator.
 */
export function useClaimStream(
  onSuccess: (streamId: string, result: ClaimResult, history: StreamEvent[]) => void | Promise<void>,
  onFailure: (streamId: string, message: string) => void,
) {
  const [claimState, setClaimState] = useState<ClaimState>({
    streamId: null,
    status: "idle",
    error: null,
  });

  const [staleState, setStaleState] = useState<StaleState>({
    streamId: null,
    isStale: false,
  });

  // Monotonic claim ID prevents stale async callbacks from updating state.
  const claimIdRef = useRef(0);

  /**
   * Mark a stream's progress data as fresh again (indexer has caught up).
   * Safe to call even when the stream is not currently stale.
   */
  const markFresh = useCallback((streamId: string) => {
    setStaleState((prev) =>
      prev.streamId === streamId ? { streamId: null, isStale: false } : prev,
    );
  }, []);

  const claim = useCallback(
    async ({ streamId, recipientAddress, amount, assetCode }: ClaimInput) => {
      // Block concurrent claims
      if (claimState.status === "pending") return;

      // Early return for zero amount to prevent unnecessary API calls
      if (amount === 0) return;

      const claimId = ++claimIdRef.current;

      setClaimState({ streamId, status: "pending", error: null });

      try {
        const { result, history } = assetCode
          ? await claimStream(streamId, recipientAddress, amount, assetCode)
          : await claimStream(streamId, recipientAddress, amount);

        // Guard against stale callbacks from superseded claims
        if (claimIdRef.current !== claimId) return;

        setClaimState({ streamId, status: "confirmed", error: null });

        // Mark the stream progress as stale immediately: the on-chain claim
        // succeeded but the indexer may not have caught up yet.  The parent
        // component should call markFresh(streamId) once it re-fetches.
        setStaleState({ streamId, isStale: true });

        await onSuccess(streamId, result, history);

        // Reset to idle after a short delay so the "Claimed ✓" label is visible
        setTimeout(() => {
          if (claimIdRef.current === claimId) {
            setClaimState({ streamId: null, status: "idle", error: null });
          }
        }, 2000);
      } catch (err) {
        if (claimIdRef.current !== claimId) return;

        const message =
          err instanceof Error ? err.message : "Claim failed. Please try again.";

        setClaimState({ streamId, status: "failed", error: message });
        onFailure(streamId, message);
      }
    },
    [claimState.status, onSuccess, onFailure],
  );

  return {
    claimState,
    claim,
    isPending: claimState.status === "pending",
    staleState,
    markFresh,
  };
}
