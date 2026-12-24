import React from "react";
import { render, screen, fireEvent, cleanup, renderHook, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ClaimBatchModal } from "./ClaimBatchModal";
import { useClaimBatch, type BatchClaimState } from "../hooks/useClaimBatch";
import { claimStream, getClaimableBatch, type ClaimResult } from "../services/soroban";
import type { StreamEvent } from "../services/api";

vi.mock("../services/soroban", () => ({
  claimStream: vi.fn(),
  getClaimableBatch: vi.fn(),
  SorobanClaimError: class SorobanClaimError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = "SorobanClaimError";
      this.code = code;
    }
  },
}));

const mockClaimStream = vi.mocked(claimStream);
const mockGetClaimableBatch = vi.mocked(getClaimableBatch);

const createState = (overrides: Partial<BatchClaimState> = {}): BatchClaimState => ({
  phase: "ready",
  claimableByStreamId: {
    "stream-eligible-1": 120.5,
    "stream-eligible-2": 79.5,
  },
  totalClaimable: 200,
  assetLabel: "USDC",
  progress: { current: 0, total: 2 },
  failures: [],
  successCount: 0,
  error: null,
  ...overrides,
});

describe("Batch claim confirmation boundary and failure (SSB-2026-305)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  describe("One already claimed stream among eligible streams", () => {
    it("renders partial claim boundary, confirms eligible streams, and completes through claiming state", () => {
      const initialPartialState = createState({
        phase: "ready",
        claimableByStreamId: {
          "stream-eligible-1": 120.5,
          "stream-already-claimed": 0,
          "stream-eligible-2": 79.5,
        },
        totalClaimable: 200,
        progress: { current: 0, total: 2 },
      });

      const onConfirm = vi.fn();
      const onClose = vi.fn();

      const { rerender } = render(
        <ClaimBatchModal
          state={initialPartialState}
          streamCount={3}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      expect(screen.getByTestId("claim-preview-summary")).toHaveTextContent(
        "Claim 200.0000 USDC across 3 streams"
      );

      const partialNotice = screen.getByTestId("claim-preview-partial-notice");
      expect(partialNotice).toBeInTheDocument();
      expect(partialNotice).toHaveTextContent(
        "Only 2 of 3 streams have vested funds ready to claim (200.0000 USDC)"
      );

      const confirmBtn = screen.getByTestId("claim-confirm-btn");
      expect(confirmBtn).toBeEnabled();
      expect(confirmBtn).toHaveTextContent("Confirm partial claim");

      fireEvent.click(confirmBtn);
      expect(onConfirm).toHaveBeenCalledTimes(1);

      // While in claiming phase, dismissal via Escape or backdrop click is blocked.
      rerender(
        <ClaimBatchModal
          state={createState({
            phase: "claiming",
            claimableByStreamId: initialPartialState.claimableByStreamId,
            totalClaimable: 200,
            progress: { current: 1, total: 2 },
          })}
          streamCount={3}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      const busyBtn = screen.getByRole("button", { name: "Claiming…" });
      expect(busyBtn).toBeDisabled();
      expect(busyBtn).toHaveAttribute("aria-busy", "true");
      expect(screen.getByTestId("claim-a11y-announcer")).toHaveTextContent(
        "Claiming 1 of 2 streams."
      );

      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();

      // Completes for the 2 eligible streams.
      rerender(
        <ClaimBatchModal
          state={createState({
            phase: "complete",
            claimableByStreamId: initialPartialState.claimableByStreamId,
            totalClaimable: 200,
            progress: { current: 2, total: 2 },
            successCount: 2,
          })}
          streamCount={3}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      expect(screen.getByText("2 of 2 claims succeeded.")).toBeInTheDocument();
      expect(screen.getByTestId("claim-a11y-announcer")).toHaveTextContent(
        "Batch claim complete. 2 of 2 claims succeeded."
      );

      fireEvent.click(screen.getByTestId("claim-close-btn"));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("surfaces recovery state when one stream among eligible streams fails as already claimed", () => {
      const partialFailureState = createState({
        phase: "complete",
        claimableByStreamId: {
          "stream-eligible-1": 100,
          "stream-already-claimed": 50,
          "stream-eligible-2": 75,
        },
        totalClaimable: 225,
        progress: { current: 3, total: 3 },
        successCount: 2,
        failures: [
          {
            streamId: "stream-already-claimed",
            message: "Stream already claimed on ledger",
          },
        ],
      });

      const onConfirm = vi.fn();
      const onClose = vi.fn();

      render(
        <ClaimBatchModal
          state={partialFailureState}
          streamCount={3}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      const recoveryBox = screen.getByTestId("claim-error-recovery");
      expect(recoveryBox).toBeInTheDocument();
      expect(recoveryBox).toHaveTextContent("Transaction Failed");
      expect(screen.getByTestId("claim-error-message")).toHaveTextContent(
        "Stream already claimed on ledger"
      );
      expect(screen.getByTestId("claim-a11y-announcer")).toHaveTextContent(
        "Batch claim complete. 2 of 3 claims succeeded."
      );

      fireEvent.click(screen.getByTestId("claim-retry-btn"));
      expect(onConfirm).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId("claim-cancel-btn"));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("skips already-claimed zero balance streams during useClaimBatch execution", async () => {
      mockGetClaimableBatch.mockResolvedValue({
        amounts: {
          "stream-eligible-1": 120,
          "stream-already-claimed": 0,
          "stream-eligible-2": 80,
        },
        at: 1716812160,
      });

      const mockResult: ClaimResult = {
        claimedAmount: 120,
        assetCode: "USDC",
        txHash: "0xmockhash1",
      };
      const mockHistory: StreamEvent[] = [
        {
          id: 1,
          streamId: "stream-eligible-1",
          eventType: "claimed",
          timestamp: 1716812160,
          actor: "GTEST123456789",
          amount: 120,
        },
      ];

      mockClaimStream
        .mockResolvedValueOnce({ result: mockResult, history: mockHistory })
        .mockResolvedValueOnce({
          result: { ...mockResult, claimedAmount: 80, txHash: "0xmockhash2" },
          history: mockHistory,
        });

      const onSuccess = vi.fn();
      const { result } = renderHook(() => useClaimBatch(onSuccess));

      let claimable: { streamId: string; amount: number; assetCode: string }[] = [];
      await act(async () => {
        claimable = await result.current.fetchClaimable([
          { streamId: "stream-eligible-1", amount: 0, assetCode: "USDC" },
          { streamId: "stream-already-claimed", amount: 0, assetCode: "USDC" },
          { streamId: "stream-eligible-2", amount: 0, assetCode: "USDC" },
        ]);
      });

      expect(claimable.map((c) => c.streamId)).toEqual([
        "stream-eligible-1",
        "stream-eligible-2",
      ]);
      expect(result.current.state.totalClaimable).toBe(200);
      expect(result.current.state.claimableByStreamId).toEqual({
        "stream-eligible-1": 120,
        "stream-eligible-2": 80,
      });

      await act(async () => {
        await result.current.executeBatch(claimable, "GTEST123456789");
      });

      expect(mockClaimStream).toHaveBeenCalledTimes(2);
      expect(mockClaimStream).toHaveBeenNthCalledWith(
        1,
        "stream-eligible-1",
        "GTEST123456789",
        120,
        "USDC"
      );
      expect(mockClaimStream).toHaveBeenNthCalledWith(
        2,
        "stream-eligible-2",
        "GTEST123456789",
        80,
        "USDC"
      );
      expect(result.current.state.phase).toBe("complete");
      expect(result.current.state.successCount).toBe(2);
      expect(result.current.state.failures).toEqual([]);
    });
  });

  describe("Wallet rejection after the preview changes", () => {
    it("renders Wallet Signature Rejected recovery and preserves updated preview after preview changes", () => {
      const initialPreview = createState({
        phase: "ready",
        claimableByStreamId: {
          "stream-1": 60,
          "stream-2": 40,
        },
        totalClaimable: 100,
        progress: { current: 0, total: 2 },
      });

      const onConfirm = vi.fn();
      const onClose = vi.fn();

      const { rerender } = render(
        <ClaimBatchModal
          state={initialPreview}
          streamCount={2}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      expect(screen.getByTestId("claim-preview-summary")).toHaveTextContent(
        "Claim 100.0000 USDC across 2 streams"
      );
      expect(screen.getByTestId("claim-confirm-btn")).toHaveTextContent("Confirm claim");

      // Preview updates before confirmation (one stream settled/zeroed while remaining accrued more).
      const updatedPreview = createState({
        phase: "ready",
        claimableByStreamId: {
          "stream-1": 140.25,
          "stream-2": 0,
        },
        totalClaimable: 140.25,
        progress: { current: 0, total: 1 },
      });

      rerender(
        <ClaimBatchModal
          state={updatedPreview}
          streamCount={2}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      expect(screen.getByTestId("claim-preview-summary")).toHaveTextContent(
        "Claim 140.2500 USDC across 2 streams"
      );
      expect(screen.getByTestId("claim-preview-partial-notice")).toHaveTextContent(
        "Only 1 of 2 streams have vested funds ready to claim (140.2500 USDC)"
      );
      const partialConfirmBtn = screen.getByTestId("claim-confirm-btn");
      expect(partialConfirmBtn).toHaveTextContent("Confirm partial claim");

      fireEvent.click(partialConfirmBtn);
      expect(onConfirm).toHaveBeenCalledTimes(1);

      // Wallet rejects signature during submission of the changed preview.
      rerender(
        <ClaimBatchModal
          state={createState({
            phase: "complete",
            claimableByStreamId: updatedPreview.claimableByStreamId,
            totalClaimable: 140.25,
            progress: { current: 1, total: 1 },
            successCount: 0,
            failures: [
              {
                streamId: "stream-1",
                message: "User rejected transaction signature in Freighter",
              },
            ],
          })}
          streamCount={2}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      );

      // Updated preview summary remains preserved alongside rejection recovery UI.
      expect(screen.getByTestId("claim-preview-summary")).toHaveTextContent(
        "Claim 140.2500 USDC across 2 streams"
      );
      const recoveryAlert = screen.getByTestId("claim-error-recovery");
      expect(recoveryAlert).toHaveAttribute("role", "alert");
      expect(recoveryAlert).toHaveTextContent("Wallet Signature Rejected");
      expect(screen.getByTestId("claim-error-message")).toHaveTextContent(
        "User rejected transaction signature in Freighter"
      );
      expect(screen.queryByTestId("claim-confirm-btn")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("claim-retry-btn"));
      expect(onConfirm).toHaveBeenCalledTimes(2);
    });

    it("preserves updated preview amounts in useClaimBatch after wallet rejection and succeeds on retry", async () => {
      mockGetClaimableBatch
        .mockResolvedValueOnce({
          amounts: { "stream-1": 60, "stream-2": 40 },
          at: 1716812100,
        })
        .mockResolvedValueOnce({
          amounts: { "stream-1": 140.25, "stream-2": 0 },
          at: 1716812200,
        });

      const onSuccess = vi.fn();
      const { result } = renderHook(() => useClaimBatch(onSuccess));

      await act(async () => {
        await result.current.fetchClaimable([
          { streamId: "stream-1", amount: 0, assetCode: "USDC" },
          { streamId: "stream-2", amount: 0, assetCode: "USDC" },
        ]);
      });
      expect(result.current.state.totalClaimable).toBe(100);

      let refreshedClaimable: { streamId: string; amount: number; assetCode: string }[] = [];
      await act(async () => {
        refreshedClaimable = await result.current.fetchClaimable([
          { streamId: "stream-1", amount: 0, assetCode: "USDC" },
          { streamId: "stream-2", amount: 0, assetCode: "USDC" },
        ]);
      });

      expect(result.current.state.totalClaimable).toBe(140.25);
      expect(refreshedClaimable).toEqual([
        { streamId: "stream-1", amount: 140.25, assetCode: "USDC" },
      ]);

      mockClaimStream.mockRejectedValueOnce(new Error("Wallet declined signature request"));

      await act(async () => {
        await result.current.executeBatch(refreshedClaimable, "GTEST123456789");
      });

      expect(result.current.state.phase).toBe("complete");
      expect(result.current.state.successCount).toBe(0);
      expect(result.current.state.totalClaimable).toBe(140.25);
      expect(result.current.state.failures).toEqual([
        {
          streamId: "stream-1",
          message: "Wallet declined signature request",
        },
      ]);

      // Retry executes cleanly using the refreshed preview amount without live funds.
      mockClaimStream.mockResolvedValueOnce({
        result: {
          claimedAmount: 140.25,
          assetCode: "USDC",
          txHash: "0xretryhash",
        },
        history: [],
      });

      await act(async () => {
        await result.current.executeBatch(refreshedClaimable, "GTEST123456789");
      });

      expect(result.current.state.phase).toBe("complete");
      expect(result.current.state.successCount).toBe(1);
      expect(result.current.state.failures).toEqual([]);
      expect(mockClaimStream).toHaveBeenLastCalledWith(
        "stream-1",
        "GTEST123456789",
        140.25,
        "USDC"
      );
    });
  });
});
