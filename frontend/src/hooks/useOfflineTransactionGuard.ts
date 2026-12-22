import { useCallback, useSyncExternalStore } from "react";
import {
  checkGuardedTransactionStatus,
  getOfflineTransactionGuardSnapshot,
  subscribeToOfflineTransactionGuard,
} from "../services/offlineTransactionGuard";

export function useOfflineTransactionGuard() {
  const state = useSyncExternalStore(
    subscribeToOfflineTransactionGuard,
    getOfflineTransactionGuardSnapshot,
    getOfflineTransactionGuardSnapshot,
  );
  const checkStatus = useCallback(() => checkGuardedTransactionStatus(), []);
  const checking =
    state.transaction?.status === "recovering" ||
    state.recovery.status === "recovering";

  return {
    transaction: state.transaction,
    recovery: state.recovery,
    checking,
    checkStatus,
  };
}
