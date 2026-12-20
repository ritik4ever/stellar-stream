import { useState } from "react";

interface CopyableAddressProps {
  address: string;
  truncationMode?: "middle" | "end";
}

type CopyState = "idle" | "copied" | "error";

export function CopyableAddress({
  address,
  truncationMode = "middle",
}: CopyableAddressProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopyState("copied");
      setTimeout(() => setCopyState("idle"), 2000);
    } catch (err) {
      console.error("Failed to copy text", err);
      setCopyState("error");
      setTimeout(() => setCopyState("idle"), 3000);
    }
  };

  const truncatedAddress =
    address.length <= 12
      ? address
      : truncationMode === "middle"
      ? `${address.slice(0, 8)}…${address.slice(-4)}`
      : `${address.slice(0, 8)}...`;

  const buttonLabel =
    copyState === "copied"
      ? "Address copied"
      : copyState === "error"
      ? "Copy failed — clipboard access denied"
      : `Copy address: ${address}`;

  const statusMessage =
    copyState === "copied"
      ? "Address copied to clipboard"
      : copyState === "error"
      ? "Copy failed — clipboard access denied"
      : "";

  return (
    <div
      className="copyable-address"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "0.4rem",
        flexWrap: "wrap",
        maxWidth: "100%",
      }}
    >
      <span className="truncate-address" title={address}>
        {truncatedAddress}
      </span>
      <button
        type="button"
        onClick={handleCopy}
        className="btn-ghost copyable-address__copy"
        aria-label={buttonLabel}
        style={{
          padding: "0.15rem 0.35rem",
          fontSize: "0.75rem",
          minHeight: "44px",
          lineHeight: "1",
          color: copyState === "error" ? "var(--color-error, #c0392b)" : undefined,
        }}
        title="Copy address"
      >
        {copyState === "copied" ? "✓" : copyState === "error" ? "✗" : "📋"}
      </button>
      {/* aria-live region: announces copy success/failure to screen readers */}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        style={{
          position: "absolute",
          width: "1px",
          height: "1px",
          padding: 0,
          margin: "-1px",
          overflow: "hidden",
          clip: "rect(0,0,0,0)",
          whiteSpace: "nowrap",
          borderWidth: 0,
        }}
      >
        {statusMessage}
      </span>
    </div>
  );
}
