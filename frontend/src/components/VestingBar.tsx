export interface VestingBarProps {
  percentComplete: number;
  vestedAmount?: number;
  totalAmount?: number;
  remainingAmount?: number;
  assetCode?: string;
  status?: string;
  label?: string;
  className?: string;
  /**
   * When true, the displayed progress is known to be stale — the backend
   * has not yet caught up with an on-chain claim.  The bar renders a
   * warning indicator and surfaces `onRefresh` so the user can request an
   * immediate re-fetch without re-submitting the claim.
   */
  isStale?: boolean;
  /**
   * Called when the user requests a data refresh after a stale state.
   * Must not trigger a new on-chain action — only a read-side refresh.
   */
  onRefresh?: () => void;
  /**
   * When true, a refresh is already in flight; the refresh button is
   * disabled and shows a loading label.
   */
  isRefreshing?: boolean;
}

export function VestingBar({
  percentComplete,
  vestedAmount,
  totalAmount,
  remainingAmount,
  assetCode,
  status,
  label = "Vesting progress",
  className = "",
  isStale = false,
  onRefresh,
  isRefreshing = false,
}: VestingBarProps) {
  const clampedPercent = Number.isFinite(percentComplete)
    ? Math.min(100, Math.max(0, percentComplete))
    : 0;

  // Show up to 4 decimal places only when there is sub-integer precision to
  // display; otherwise keep the cleaner integer display.
  const displayPercent =
    clampedPercent % 1 === 0
      ? `${clampedPercent.toFixed(0)}`
      : clampedPercent.toFixed(4).replace(/\.?0+$/, "");

  const valueTextParts = [`${displayPercent}% complete`];
  if (vestedAmount !== undefined && assetCode) {
    valueTextParts.push(`${vestedAmount} ${assetCode} vested`);
  }
  if (remainingAmount !== undefined && assetCode) {
    valueTextParts.push(`${Math.max(0, remainingAmount)} ${assetCode} remaining`);
  }

  return (
    <div className={`vesting-bar ${className}`.trim()} data-testid="vesting-bar">
      <div className="vesting-bar__header">
        <span
          className="vesting-bar__percent"
          data-testid="vesting-bar-percent"
        >
          {displayPercent}%
        </span>
        {vestedAmount !== undefined && totalAmount !== undefined && assetCode && (
          <span className="vesting-bar__amounts muted">
            {vestedAmount} / {totalAmount} {assetCode} vested
          </span>
        )}
        {status && <span className={`badge badge-${status}`}>{status}</span>}
      </div>

      {/* Stale-data notice — shown when progress lags behind an on-chain claim */}
      {isStale && (
        <div
          className="vesting-bar__stale-notice"
          role="status"
          aria-live="polite"
          data-testid="vesting-bar-stale-notice"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.5rem",
            padding: "0.4rem 0.6rem",
            backgroundColor: "#fef9c3",
            border: "1px solid #fde047",
            borderRadius: "6px",
            fontSize: "0.8rem",
            color: "#713f12",
            marginBottom: "0.4rem",
          }}
        >
          <span aria-hidden="true">⚠</span>
          <span>
            Progress may not yet reflect your recent claim. Data is refreshing.
          </span>
          {onRefresh && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onRefresh}
              disabled={isRefreshing}
              aria-busy={isRefreshing}
              data-testid="vesting-bar-refresh-btn"
              style={{
                marginLeft: "auto",
                padding: "0.2rem 0.6rem",
                fontSize: "0.75rem",
                minHeight: "32px",
                flexShrink: 0,
              }}
            >
              {isRefreshing ? "Refreshing…" : "Refresh"}
            </button>
          )}
        </div>
      )}

      <div
        className="progress-bar"
        role="progressbar"
        aria-label={label}
        aria-valuenow={clampedPercent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={valueTextParts.join(", ")}
        data-testid="vesting-bar-progress"
        data-stale={isStale ? "true" : undefined}
      >
        <div style={{ width: `${clampedPercent}%` }} />
      </div>
    </div>
  );
}
