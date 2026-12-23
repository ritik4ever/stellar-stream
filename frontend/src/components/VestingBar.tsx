export interface VestingBarProps {
  percentComplete: number;
  vestedAmount?: number;
  totalAmount?: number;
  remainingAmount?: number;
  assetCode?: string;
  status?: string;
  label?: string;
  className?: string;
}

const STROOPS_PER_UNIT = 10_000_000;

/** Format a Stellar token amount up to 7 decimals without scientific notation. */
export function formatStellarAmount(amount: number): string {
  if (!Number.isFinite(amount)) return "0";
  const clamped = Math.max(0, amount);
  const fixed = clamped.toFixed(7);
  return fixed.replace(/\.?0+$/, "") || "0";
}

/**
 * Format vesting percentage to 2 decimals, never rounding up to 100.00%
 * while unvested tokens (e.g. a single stroop) remain.
 */
export function formatVestingPercent(
  clampedPercent: number,
  remainingAmount?: number,
): string {
  const hasRemaining = remainingAmount !== undefined && remainingAmount > 0;
  if (clampedPercent <= 0) return "0.00";
  if (clampedPercent >= 100 && !hasRemaining) return "100.00";

  const rounded = clampedPercent.toFixed(2);
  if (rounded === "100.00") {
    return "99.99";
  }
  return rounded;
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
}: VestingBarProps) {
  const clampedPercent = Number.isFinite(percentComplete)
    ? Math.min(100, Math.max(0, percentComplete))
    : 0;
  const formattedPercent = formatVestingPercent(clampedPercent, remainingAmount);
  const hasSubCentRemaining =
    remainingAmount !== undefined && remainingAmount > 0 && remainingAmount < 0.01;
  const isOneStroopRemaining =
    remainingAmount !== undefined &&
    Math.round(remainingAmount * STROOPS_PER_UNIT) === 1;
  const effectiveBarWidth =
    hasSubCentRemaining && clampedPercent >= 100 ? 99.99 : clampedPercent;

  const valueTextParts = [
    `${hasSubCentRemaining ? formattedPercent : clampedPercent}% complete`,
  ];
  if (vestedAmount !== undefined && assetCode) {
    valueTextParts.push(`${formatStellarAmount(vestedAmount)} ${assetCode} vested`);
  }
  if (remainingAmount !== undefined && assetCode) {
    valueTextParts.push(
      `${formatStellarAmount(Math.max(0, remainingAmount))} ${assetCode} remaining`,
    );
  }

  return (
    <div className={`vesting-bar ${className}`.trim()} data-testid="vesting-bar">
      {(vestedAmount !== undefined || totalAmount !== undefined || status) && (
        <div className="vesting-bar__header">
          <span className="vesting-bar__percent">{formattedPercent}%</span>
          {vestedAmount !== undefined && totalAmount !== undefined && assetCode && (
            <span className="vesting-bar__amounts muted">
              {formatStellarAmount(vestedAmount)} / {formatStellarAmount(totalAmount)} {assetCode} vested
            </span>
          )}
          {status && <span className={`badge badge-${status}`}>{status}</span>}
        </div>
      )}
      <div
        className="progress-bar"
        role="progressbar"
        aria-label={label}
        aria-valuenow={hasSubCentRemaining ? Number(formattedPercent) : clampedPercent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={valueTextParts.join(", ")}
      >
        <div style={{ width: `${effectiveBarWidth}%` }} />
      </div>
      {hasSubCentRemaining && remainingAmount !== undefined && (
        <div className="vesting-bar__precision muted" data-testid="vesting-bar-precision">
          {vestedAmount !== undefined && assetCode && (
            <span>Claimable: {formatStellarAmount(vestedAmount)} {assetCode} · </span>
          )}
          <span>
            {formatStellarAmount(remainingAmount)}
            {assetCode ? ` ${assetCode}` : ""}
            {isOneStroopRemaining ? " (1 stroop)" : ""} remaining
          </span>
        </div>
      )}
    </div>
  );
}
