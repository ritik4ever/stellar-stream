import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server } from "../server";
import { RecipientDashboard } from "./RecipientDashboard";
import { OfflineBanner } from "./OfflineBanner";
import { resetOfflineTransactionGuard } from "../services/offlineTransactionGuard";
import type { StreamEvent } from "../services/api";

vi.mock("./CopyableAddress", () => ({
  CopyableAddress: () => null,
}));

vi.mock("../services/soroban", () => {
  class SorobanClaimError extends Error {
    code: string;
    transactionReference?: string;
    constructor(message: string, code: string, transactionReference?: string) {
      super(message);
      this.name = "SorobanClaimError";
      this.code = code;
      this.transactionReference = transactionReference;
    }
  }
  return {
    claimStream: vi.fn(),
    claimOnChain: vi.fn(),
    SorobanClaimError,
  };
});

import { claimStream, SorobanClaimError } from "../services/soroban";
const mockClaimStream = vi.mocked(claimStream);

const RECIPIENT = "GRECIPIENT_OFFLINE_GUARD";
const CLAIM_REFERENCE = "claim-tx-ref-abc123";

const activeStream = {
  id: "42",
  sender: "GSENDER_OFFLINE_GUARD",
  recipient: RECIPIENT,
  assetCode: "USDC",
  totalAmount: 1000,
  durationSeconds: 86400,
  startAt: 1700000000,
  createdAt: 1699990000,
  progress: {
    status: "active",
    ratePerSecond: 0.01157,
    elapsedSeconds: 43200,
    vestedAmount: 500,
    remainingAmount: 500,
    percentComplete: 50,
  },
};

let historyEvents: StreamEvent[] = [];
let reconcileCalls = 0;
let historyCalls = 0;

function setupHandlers() {
  server.use(
    http.get(`/api/recipients/${RECIPIENT}/streams`, () =>
      HttpResponse.json({ data: [activeStream] }),
    ),
    http.post("/api/streams/:id/reconcile", () => {
      reconcileCalls += 1;
      return HttpResponse.json({ data: activeStream });
    }),
    http.get("/api/streams/:id/history", () => {
      historyCalls += 1;
      return HttpResponse.json({ data: historyEvents });
    }),
  );
}

async function flushAsyncWork() {
  await act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

async function loseConnectionAfterSigning() {
  const claimButton = await screen.findByLabelText(/claim 500 USDC from stream 42/i);
  act(() => {
    window.dispatchEvent(new Event("offline"));
  });
  await waitFor(() =>
    expect(screen.getByTestId("offline-banner")).toBeInTheDocument(),
  );

  mockClaimStream.mockRejectedValueOnce(
    new SorobanClaimError(
      "Connection lost before the claim transaction was acknowledged. Its status is unknown.",
      "TRANSACTION_OUTCOME_UNKNOWN",
      CLAIM_REFERENCE,
    ),
  );

  await act(async () => {
    fireEvent.click(claimButton);
  });

  await waitFor(() =>
    expect(screen.getByTestId("claim-unknown-banner")).toBeInTheDocument(),
  );
}

beforeEach(() => {
  resetOfflineTransactionGuard();
  mockClaimStream.mockReset();
  historyEvents = [];
  reconcileCalls = 0;
  historyCalls = 0;
  setupHandlers();
});

afterEach(() => {
  act(() => {
    resetOfflineTransactionGuard();
  });
});

describe("RecipientDashboard offline transaction guard (#1566)", () => {
  it("shows the signed transaction reference, disables duplicate claims, and recovers on reconnect", async () => {
    render(
      <>
        <OfflineBanner />
        <RecipientDashboard recipientAddress={RECIPIENT} />
      </>,
    );

    await loseConnectionAfterSigning();

    expect(screen.getByTestId("offline-transaction-reference")).toHaveTextContent(
      CLAIM_REFERENCE,
    );
    expect(screen.getByTestId("claim-unknown-reference")).toHaveTextContent(
      CLAIM_REFERENCE,
    );
    expect(screen.getByTestId("claim-unknown-banner")).toHaveTextContent(
      /duplicate claim actions are disabled/i,
    );

    const disabledClaimButton = screen.getByLabelText(
      /claim 500 USDC from stream 42/i,
    );
    expect(disabledClaimButton).toBeDisabled();
    expect(disabledClaimButton).toHaveTextContent("Awaiting confirmation");
    fireEvent.click(disabledClaimButton);
    expect(mockClaimStream).toHaveBeenCalledTimes(1);
    expect(reconcileCalls).toBe(0);

    historyEvents = [
      {
        id: 9,
        streamId: "42",
        eventType: "claimed",
        timestamp: Math.floor(Date.now() / 1000),
        actor: RECIPIENT,
        amount: 500,
        txHash: CLAIM_REFERENCE,
      },
    ];

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await flushAsyncWork();

    await waitFor(
      () =>
        expect(
          screen.getByText(
            /Successfully claimed 500 USDC from stream 42\. Transaction hash: claim-tx-ref-abc123/i,
          ),
        ).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(reconcileCalls).toBeGreaterThanOrEqual(1);
    expect(historyCalls).toBeGreaterThanOrEqual(1);
    expect(mockClaimStream).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("claim-unknown-banner")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("offline-transaction-guard"),
    ).not.toBeInTheDocument();
  });

  it("keeps duplicates disabled when reconnect cannot confirm yet, then recovers via status check", async () => {
    render(
      <>
        <OfflineBanner />
        <RecipientDashboard recipientAddress={RECIPIENT} />
      </>,
    );

    await loseConnectionAfterSigning();

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await flushAsyncWork();

    await waitFor(() =>
      expect(
        screen.getByText(
          /Claim transaction has not been confirmed yet\. Duplicate claim actions remain disabled\./i,
        ),
      ).toBeInTheDocument(),
    );
    expect(reconcileCalls).toBeGreaterThanOrEqual(1);
    expect(historyCalls).toBeGreaterThanOrEqual(1);

    const disabledClaimButton = screen.getByLabelText(
      /claim 500 USDC from stream 42/i,
    );
    expect(disabledClaimButton).toBeDisabled();
    fireEvent.click(disabledClaimButton);
    expect(mockClaimStream).toHaveBeenCalledTimes(1);

    const guard = screen.getByTestId("offline-transaction-guard");
    expect(guard).toHaveTextContent("Connection restored — confirm transaction.");
    expect(screen.getByTestId("offline-transaction-reference")).toHaveTextContent(
      CLAIM_REFERENCE,
    );

    historyEvents = [
      {
        id: 10,
        streamId: "42",
        eventType: "claimed",
        timestamp: Math.floor(Date.now() / 1000),
        actor: RECIPIENT,
        amount: 500,
        txHash: CLAIM_REFERENCE,
      },
    ];

    const checkButton = screen.getByTestId("offline-check-status");
    expect(checkButton).toBeEnabled();
    await act(async () => {
      fireEvent.click(checkButton);
    });
    await flushAsyncWork();

    await waitFor(
      () =>
        expect(
          screen.getByText(
            /Successfully claimed 500 USDC from stream 42\. Transaction hash: claim-tx-ref-abc123/i,
          ),
        ).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(mockClaimStream).toHaveBeenCalledTimes(1);
    expect(reconcileCalls).toBeGreaterThanOrEqual(2);
    expect(screen.queryByTestId("claim-unknown-banner")).not.toBeInTheDocument();
  });
});
