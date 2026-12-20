import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CopyableAddress } from "./CopyableAddress";

describe("CopyableAddress Component", () => {
  const mockWriteText = vi.fn();
  let originalClipboard: any;

  beforeEach(() => {
    vi.clearAllMocks();
    originalClipboard = global.navigator.clipboard;
    Object.defineProperty(global.navigator, "clipboard", {
      value: {
        writeText: mockWriteText,
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(global.navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
      writable: true,
    });
  });

  it("truncates a 56-character G-address correctly in middle mode", () => {
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    const addressSpan = screen.getByTitle(longAddress);
    expect(addressSpan.textContent).toBe("GAAAAAAA…AAAA");
  });

  it("truncates a 56-character G-address correctly in end mode", () => {
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} truncationMode="end" />);

    const addressSpan = screen.getByTitle(longAddress);
    expect(addressSpan.textContent).toBe("GAAAAAAA...");
  });

  it("copies the full address to clipboard when button is clicked", async () => {
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    const copyButton = screen.getByTitle("Copy address");
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith(longAddress);
    });
  });

  it("shows copied feedback (✓) after clicking the copy button", async () => {
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    const copyButton = screen.getByTitle("Copy address");
    expect(copyButton.textContent).toBe("📋");

    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(copyButton.textContent).toBe("✓");
    });
  });

  it("displays full address without truncation when address is short", () => {
    const shortAddress = "GABC";
    render(<CopyableAddress address={shortAddress} />);

    const addressSpan = screen.getByTitle(shortAddress);
    expect(addressSpan.textContent).toBe("GABC");
  });

  it("displays full address without truncation when address is exactly 12 characters", () => {
    const exactLengthAddress = "GABCDEFGHIJK";
    render(<CopyableAddress address={exactLengthAddress} />);

    const addressSpan = screen.getByTitle(exactLengthAddress);
    expect(addressSpan.textContent).toBe("GABCDEFGHIJK");
  });

  it("handles clipboard errors gracefully", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockWriteText.mockRejectedValue(new Error("Clipboard error"));

    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    const copyButton = screen.getByTitle("Copy address");
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(consoleErrorSpy).toHaveBeenCalledWith("Failed to copy text", expect.any(Error));
    });
    consoleErrorSpy.mockRestore();
  });

  // A11Y tests (issue #1549)

  it("copy button has an aria-label that includes the full address so screen readers can identify it", () => {
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    const copyButton = screen.getByRole("button");
    expect(copyButton.getAttribute("aria-label")).toContain(longAddress);
  });

  it("aria-label updates to 'Address copied' after a successful copy", async () => {
    mockWriteText.mockResolvedValue(undefined);
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(screen.getByRole("button").getAttribute("aria-label")).toBe("Address copied");
    });
  });

  it("aria-live status region announces successful copy to screen readers", async () => {
    mockWriteText.mockResolvedValue(undefined);
    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      const status = screen.getByRole("status");
      expect(status.textContent).toBe("Address copied to clipboard");
    });
  });

  it("shows a visible error indicator (✗) and updates aria-label when clipboard is denied", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockWriteText.mockRejectedValue(new Error("NotAllowedError"));

    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      const btn = screen.getByRole("button");
      expect(btn.textContent).toBe("✗");
      expect(btn.getAttribute("aria-label")).toContain("Copy failed");
    });
    consoleErrorSpy.mockRestore();
  });

  it("aria-live status region announces copy failure to screen readers", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockWriteText.mockRejectedValue(new Error("NotAllowedError"));

    const longAddress = "G" + "A".repeat(54);
    render(<CopyableAddress address={longAddress} />);

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      const status = screen.getByRole("status");
      expect(status.textContent).toContain("Copy failed");
    });
    consoleErrorSpy.mockRestore();
  });
});
