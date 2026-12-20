import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CopyableAddress } from "./CopyableAddress";

describe("CopyableAddress Component", () => {
  const mockWriteText = vi.fn();
  let originalClipboard: any;

  beforeEach(() => {
    mockWriteText.mockReset();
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

  describe("feedback boundary and failure recovery (SSB-2026-315)", () => {
    const LONG_RECIPIENT_ADDRESS = "G" + "B".repeat(54);

    const renderAtNarrowWidth = (address: string) =>
      render(
        <div data-testid="narrow-viewport" style={{ width: 320 }}>
          <CopyableAddress address={address} />
        </div>
      );

    it("renders a long recipient address at 320px width and copies the full address", async () => {
      renderAtNarrowWidth(LONG_RECIPIENT_ADDRESS);

      expect(screen.getByTestId("narrow-viewport")).toHaveStyle({ width: "320px" });

      const addressSpan = screen.getByTitle(LONG_RECIPIENT_ADDRESS);
      expect(addressSpan.textContent).toBe("GBBBBBBB…BBBB");

      fireEvent.click(screen.getByTitle("Copy address"));

      await waitFor(() => {
        expect(mockWriteText).toHaveBeenCalledTimes(1);
        expect(mockWriteText).toHaveBeenCalledWith(LONG_RECIPIENT_ADDRESS);
      });
      expect(await screen.findByText("Copied")).toBeVisible();
    });

    it("shows a visible failure state when the browser denies clipboard access", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockWriteText.mockRejectedValue(
        Object.assign(new Error("Write permission denied"), { name: "NotAllowedError" })
      );

      renderAtNarrowWidth(LONG_RECIPIENT_ADDRESS);
      fireEvent.click(screen.getByTitle("Copy address"));

      const failureMessage = await screen.findByText("Copy failed — try again");
      expect(failureMessage).toBeVisible();
      expect(failureMessage.closest('[role="status"]')).toHaveAttribute("data-state", "error");

      // Retry path is exposed on the same control and no success is claimed.
      const retryButton = screen.getByTitle("Retry copy");
      expect(retryButton.textContent).toBe("📋");

      // The address input is preserved across the failure.
      const addressSpan = screen.getByTitle(LONG_RECIPIENT_ADDRESS);
      expect(addressSpan.textContent).toBe("GBBBBBBB…BBBB");

      consoleErrorSpy.mockRestore();
    });

    it("recovers after a denied copy when the retry succeeds", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockWriteText
        .mockRejectedValueOnce(
          Object.assign(new Error("Write permission denied"), { name: "NotAllowedError" })
        )
        .mockResolvedValueOnce(undefined);

      renderAtNarrowWidth(LONG_RECIPIENT_ADDRESS);
      fireEvent.click(screen.getByTitle("Copy address"));

      await screen.findByText("Copy failed — try again");

      const retryButton = screen.getByTitle("Retry copy");
      fireEvent.click(retryButton);

      expect(await screen.findByText("Copied")).toBeVisible();
      expect(screen.queryByText("Copy failed — try again")).not.toBeInTheDocument();
      expect(retryButton.textContent).toBe("✓");

      expect(mockWriteText).toHaveBeenCalledTimes(2);
      expect(mockWriteText).toHaveBeenNthCalledWith(1, LONG_RECIPIENT_ADDRESS);
      expect(mockWriteText).toHaveBeenNthCalledWith(2, LONG_RECIPIENT_ADDRESS);

      consoleErrorSpy.mockRestore();
    });

    it("does not duplicate the clipboard write while a copy is pending", async () => {
      let resolveWrite!: () => void;
      mockWriteText.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        })
      );

      renderAtNarrowWidth(LONG_RECIPIENT_ADDRESS);
      const copyButton = screen.getByTitle("Copy address");

      fireEvent.click(copyButton);
      fireEvent.click(copyButton);
      fireEvent.click(copyButton);

      expect(mockWriteText).toHaveBeenCalledTimes(1);

      resolveWrite();

      expect(await screen.findByText("Copied")).toBeVisible();
      expect(mockWriteText).toHaveBeenCalledTimes(1);
      expect(mockWriteText).toHaveBeenCalledWith(LONG_RECIPIENT_ADDRESS);
    });
  });
});
