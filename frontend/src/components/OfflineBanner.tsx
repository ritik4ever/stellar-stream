import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useOfflineTransactionGuard } from '../hooks/useOfflineTransactionGuard';
import type { GuardedTransaction } from '../services/offlineTransactionGuard';

export type OfflineBannerTransaction = Pick<
  GuardedTransaction,
  'reference' | 'streamId' | 'action' | 'status' | 'lastError'
>;

export interface OfflineBannerProps {
  /** Deterministic override for connection state (defaults to browser online status). */
  isOnline?: boolean;
  /** Deterministic pending/unknown transaction fixture (defaults to the shared guard store). */
  pendingTransaction?: OfflineBannerTransaction | null;
  checking?: boolean;
  recoveryError?: string | null;
  onCheckStatus?: () => void | Promise<unknown>;
}

function WarningIcon() {
  return (
    <svg
      className="h-5 w-5 text-yellow-400"
      viewBox="0 0 20 20"
      fill="currentColor"
    >
      <path
        fillRule="evenodd"
        d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function OfflineBannerView({
  isOnline,
  pendingTransaction,
  checking,
  recoveryError,
  onCheckStatus,
}: {
  isOnline: boolean;
  pendingTransaction: OfflineBannerTransaction | null;
  checking: boolean;
  recoveryError: string | null;
  onCheckStatus: () => void | Promise<unknown>;
}) {
  const showTransaction = Boolean(
    pendingTransaction &&
      (!isOnline || pendingTransaction.status !== 'pending'),
  );
  const isChecking =
    checking || pendingTransaction?.status === 'recovering';

  const transactionDetails = showTransaction && pendingTransaction ? (
    <div
      className="mt-2 rounded border border-yellow-300 bg-yellow-100/60 p-3 text-sm text-yellow-900"
      data-testid="offline-transaction-guard"
    >
      <p>
        <strong>
          {isChecking
            ? 'Checking transaction status…'
            : 'Transaction awaiting acknowledgement.'}
        </strong>{' '}
        Reference{' '}
        <code
          className="break-all rounded bg-yellow-200 px-1 py-0.5 font-mono text-xs"
          data-testid="offline-transaction-reference"
        >
          {pendingTransaction.reference}
        </code>{' '}
        for stream #{pendingTransaction.streamId}. Duplicate claim actions are
        disabled until this transaction is confirmed.
      </p>
      {recoveryError && (
        <p className="mt-2" data-testid="offline-recovery-message">
          {recoveryError}
        </p>
      )}
      <button
        type="button"
        className="mt-3 rounded border border-yellow-500 bg-white px-3 py-1.5 text-sm font-medium text-yellow-900 disabled:cursor-not-allowed disabled:opacity-60"
        data-testid="offline-check-status"
        disabled={!isOnline || checking}
        onClick={() => {
          void onCheckStatus();
        }}
      >
        {checking ? 'Checking status…' : 'Check transaction status'}
      </button>
    </div>
  ) : null;

  if (!isOnline) {
    return (
      <div
        className="bg-yellow-50 border-l-4 border-yellow-400 p-4 mb-4"
        data-testid="offline-banner"
      >
        <div className="flex">
          <div className="flex-shrink-0">
            <WarningIcon />
          </div>
          <div className="ml-3">
            <p className="text-sm text-yellow-700">
              <strong>You're offline.</strong> Showing cached data. Some features may be limited until you reconnect.
            </p>
            {transactionDetails}
          </div>
        </div>
      </div>
    );
  }

  if (!showTransaction || !pendingTransaction) {
    return null;
  }

  return (
    <div
      className="bg-blue-50 border-l-4 border-blue-400 p-4 mb-4"
      role="status"
      aria-live="polite"
      data-testid="offline-transaction-guard"
    >
      <div className="flex">
        <div className="ml-3">
          <p className="text-sm text-blue-900">
            <strong>
              {isChecking
                ? 'Checking transaction status…'
                : 'Connection restored — confirm transaction.'}
            </strong>{' '}
            Reference{' '}
            <code
              className="break-all rounded bg-blue-100 px-1 py-0.5 font-mono text-xs"
              data-testid="offline-transaction-reference"
            >
              {pendingTransaction.reference}
            </code>{' '}
            for stream #{pendingTransaction.streamId} was signed before the
            connection dropped. Its status is unknown and duplicate claim actions
            are disabled until it is confirmed.
          </p>
          {recoveryError && (
            <p className="mt-2 text-sm text-blue-900" data-testid="offline-recovery-message">
              {recoveryError}
            </p>
          )}
          {!recoveryError && pendingTransaction.status === 'unknown' && (
            <p className="mt-2 text-sm text-blue-900">
              Status not yet confirmed. Duplicate claim actions remain disabled.
            </p>
          )}
          <button
            type="button"
            className="mt-3 rounded border border-blue-500 bg-white px-3 py-1.5 text-sm font-medium text-blue-900 disabled:cursor-not-allowed disabled:opacity-60"
            data-testid="offline-check-status"
            disabled={checking}
            onClick={() => {
              void onCheckStatus();
            }}
          >
            {checking ? 'Checking status…' : 'Check transaction status'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ConnectedOfflineBanner(props: OfflineBannerProps) {
  const browserOnline = useOnlineStatus();
  const guard = useOfflineTransactionGuard();
  const isOnline = props.isOnline ?? browserOnline;
  const pendingTransaction =
    props.pendingTransaction !== undefined
      ? props.pendingTransaction
      : guard.transaction;
  const checking = props.checking ?? guard.checking;
  const recoveryError =
    props.recoveryError ??
    (guard.recovery.status === 'unknown' || guard.recovery.status === 'error'
      ? guard.recovery.error ?? null
      : null);

  return (
    <OfflineBannerView
      isOnline={isOnline}
      pendingTransaction={pendingTransaction}
      checking={checking}
      recoveryError={recoveryError}
      onCheckStatus={props.onCheckStatus ?? guard.checkStatus}
    />
  );
}

/**
 * Banner component that shows when the user is offline and guards transactions
 * that were signed before an acknowledgement was received.
 */
export function OfflineBanner(props: OfflineBannerProps = {}) {
  const isDeterministicFixture =
    props.isOnline !== undefined && props.pendingTransaction !== undefined;

  if (isDeterministicFixture) {
    return (
      <OfflineBannerView
        isOnline={props.isOnline as boolean}
        pendingTransaction={props.pendingTransaction ?? null}
        checking={props.checking ?? false}
        recoveryError={props.recoveryError ?? null}
        onCheckStatus={props.onCheckStatus ?? (() => undefined)}
      />
    );
  }

  return <ConnectedOfflineBanner {...props} />;
}
