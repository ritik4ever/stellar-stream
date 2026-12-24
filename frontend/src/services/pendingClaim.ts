import { useSyncExternalStore } from "react";

interface PendingClaim {
  reference: string;
  streamId: string;
  status: "pending" | "unknown" | "recovering";
  error?: string;
}

const listeners = new Set<() => void>();
let pendingClaim: PendingClaim | null = null;
let recoveryCheck: (() => Promise<boolean>) | null = null;

export function getPendingClaim() {
  return pendingClaim;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePendingClaim() {
  return useSyncExternalStore(subscribe, getPendingClaim);
}

export function setPendingClaim(claim: PendingClaim | null) {
  pendingClaim = claim;
  listeners.forEach((listener) => listener());
}

export function waitForClaimRecovery(check: () => Promise<boolean>) {
  return new Promise<void>((resolve, reject) => {
    recoveryCheck = async () => {
      try {
        if (!(await check())) return false;
        resolve();
      } catch (error) {
        reject(error);
      }
      return true;
    };
    if (pendingClaim) setPendingClaim({ ...pendingClaim, status: "unknown" });
  });
}

export async function checkPendingClaim() {
  const claim = pendingClaim;
  if (!claim || claim.status !== "unknown" || !recoveryCheck || !navigator.onLine) return;
  setPendingClaim({ ...claim, status: "recovering", error: undefined });
  if (await recoveryCheck()) {
    recoveryCheck = null;
  } else {
    setPendingClaim({
      ...claim,
      error: "The transaction status is still unknown. Check again when connected.",
    });
  }
}
