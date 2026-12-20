import { useCallback, useEffect, useRef, useState } from "react";

interface CopyableAddressProps {
  address: string;
  truncationMode?: "middle" | "end";
}

type CopyStatus = "idle" | "copied" | "error";

const COPIED_FEEDBACK_DURATION_MS = 2000;

export function CopyableAddress({
  address,
  truncationMode = "middle",
}: CopyableAddressProps) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyInFlightRef = useRef(false);

  const clearResetTimer = useCallback(() => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  }, []);

  // Prevent a pending reset timer from updating state after unmount.
  useEffect(() => clearResetTimer, [clearResetTimer]);

  const handleCopy = async () => {
    // Ignore repeated clicks while a copy is already pending so the
    // clipboard write (and its feedback) is never dispatched twice.
    if (copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    clearResetTimer();

    try {
      await navigator.clipboard.writeText(address);
      setStatus("copied");
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null;
        setStatus("idle");
      }, COPIED_FEEDBACK_DURATION_MS);
    } catch (err) {
      console.error("Failed to copy text", err);
      // Surface the failure so the user can retry with the same button.
      setStatus("error");
    } finally {
      copyInFlightRef.current = false;
    }
  };

  const truncatedAddress =
    address.length <= 12
      ? address
      : truncationMode === "middle"
      ? `${address.slice(0, 8)}…${address.slice(-4)}`
      : `${address.slice(0, 8)}...`;

  const isError = status === "error";

  return (
    <div
      className="copyable-address"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "0.4rem",
        maxWidth: "100%",
        minWidth: 0,
      }}
    >
      <span
        className="truncate-address"
        title={address}
        style={{
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {truncatedAddress}
      </span>
      <button
        type="button"
        onClick={handleCopy}
        className="btn-ghost copyable-address__copy"
        style={{
          padding: "0.15rem 0.35rem",
          fontSize: "0.75rem",
          minHeight: "44px",
          lineHeight: "1",
          flexShrink: 0,
        }}
        title={isError ? "Retry copy" : "Copy address"}
        aria-label={isError ? "Retry copying address" : "Copy address"}
      >
        {status === "copied" ? "✓" : "📋"}
      </button>
      {status !== "idle" && (
        <span
          role="status"
          aria-live="polite"
          className="copyable-address__feedback"
          data-state={status}
          style={{
            fontSize: "0.75rem",
            whiteSpace: "nowrap",
          }}
        >
          {status === "copied" ? "Copied" : "Copy failed — try again"}
        </span>
      )}
    </div>
  );
}
