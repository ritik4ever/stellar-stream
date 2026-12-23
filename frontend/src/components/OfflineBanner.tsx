import { useOnlineStatus } from "../hooks/useOnlineStatus";
import { checkPendingClaim, usePendingClaim } from "../services/pendingClaim";

export function OfflineBanner() {
  const isOnline = useOnlineStatus();
  const claim = usePendingClaim();

  if (isOnline && !claim) return null;

  return (
    <section
      className={isOnline ? "offline-guard offline-guard--restored" : "offline-banner"}
      aria-label="Connection and transaction status"
    >
      <div className="offline-banner__body">
        {!isOnline && (
          <p className="offline-banner__message" role="status">
            <strong>You're offline.</strong> Showing cached data. Some features may be limited until you reconnect.
          </p>
        )}
        {claim && (
          <div className="offline-guard">
            <p className="offline-guard__message" role="status">
              <strong>Claim for stream {claim.streamId} awaiting confirmation.</strong>{" "}
              Transaction reference <code className="offline-guard__reference">{claim.reference}</code>.{" "}
              Duplicate claims are disabled.
            </p>
            {claim.error && <p className="offline-guard__error" role="alert">{claim.error}</p>}
            <div className="offline-guard__controls">
              <button
                type="button"
                className="offline-guard__button offline-guard__button--check"
                disabled={!isOnline || claim.status !== "unknown"}
                onClick={() => { void checkPendingClaim(); }}
              >
                {claim.status === "recovering" ? "Checking status…" : "Check transaction status"}
              </button>
              <button type="button" className="offline-guard__button" disabled>
                Resubmit claim
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
