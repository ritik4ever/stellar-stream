import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineBanner, type OfflineBannerTransaction } from "./OfflineBanner";
import { resetOfflineTransactionGuard } from "../services/offlineTransactionGuard";

const pendingTransaction: OfflineBannerTransaction = {
  reference: "claim-tx-ref-9f2a4c",
  streamId: "42",
  action: "claim",
  status: "unknown",
  lastError: null,
};

afterEach(() => {
  resetOfflineTransactionGuard();
});

describe("OfflineBanner offline transaction guard fixtures", () => {
  it("renders nothing when online without a pending transaction", () => {
    const { container } = render(
      <OfflineBanner isOnline pendingTransaction={null} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the existing offline message when no transaction is pending", () => {
    render(<OfflineBanner isOnline={false} pendingTransaction={null} />);

    const banner = screen.getByTestId("offline-banner");
    expect(banner).toHaveTextContent("You're offline.");
    expect(banner).toHaveTextContent(
      "Showing cached data. Some features may be limited until you reconnect.",
    );
    expect(screen.queryByTestId("offline-transaction-guard")).not.toBeInTheDocument();
  });

  it("shows the transaction reference and disables status checks while offline", async () => {
    const onCheckStatus = vi.fn();
    render(
      <OfflineBanner
        isOnline={false}
        pendingTransaction={pendingTransaction}
        onCheckStatus={onCheckStatus}
      />,
    );

    expect(screen.getByTestId("offline-banner")).toHaveTextContent("You're offline.");
    expect(screen.getByTestId("offline-transaction-guard")).toHaveTextContent(
      "Duplicate claim actions are disabled",
    );
    expect(screen.getByTestId("offline-transaction-reference")).toHaveTextContent(
      "claim-tx-ref-9f2a4c",
    );
    expect(screen.getByText(/stream #42/i)).toBeInTheDocument();

    const checkButton = screen.getByTestId("offline-check-status");
    expect(checkButton).toBeDisabled();
    await userEvent.click(checkButton);
    expect(onCheckStatus).not.toHaveBeenCalled();
  });

  it("shows the restored connection state, runs status recovery, and hides after confirmation", async () => {
    const onCheckStatus = vi.fn().mockResolvedValue(undefined);
    const { rerender, container } = render(
      <OfflineBanner
        isOnline
        pendingTransaction={pendingTransaction}
        onCheckStatus={onCheckStatus}
      />,
    );

    const guard = screen.getByTestId("offline-transaction-guard");
    expect(guard).toHaveTextContent("Connection restored — confirm transaction.");
    expect(guard).toHaveTextContent("duplicate claim actions are disabled");
    expect(guard).toHaveTextContent("Status not yet confirmed");
    expect(screen.getByTestId("offline-transaction-reference")).toHaveTextContent(
      "claim-tx-ref-9f2a4c",
    );

    const checkButton = screen.getByTestId("offline-check-status");
    expect(checkButton).toBeEnabled();
    await userEvent.click(checkButton);
    expect(onCheckStatus).toHaveBeenCalledTimes(1);

    rerender(
      <OfflineBanner
        isOnline
        pendingTransaction={{ ...pendingTransaction, status: "recovering" }}
        checking
        onCheckStatus={onCheckStatus}
      />,
    );
    expect(screen.getByTestId("offline-check-status")).toBeDisabled();
    expect(screen.getByTestId("offline-check-status")).toHaveTextContent(
      "Checking status…",
    );
    expect(screen.getByTestId("offline-transaction-guard")).toHaveTextContent(
      "Checking transaction status…",
    );

    rerender(
      <OfflineBanner
        isOnline
        pendingTransaction={pendingTransaction}
        recoveryError="Claim transaction has not been confirmed yet."
        onCheckStatus={onCheckStatus}
      />,
    );
    expect(screen.getByTestId("offline-recovery-message")).toHaveTextContent(
      "not been confirmed yet",
    );
    expect(screen.getByTestId("offline-check-status")).toBeEnabled();

    rerender(<OfflineBanner isOnline pendingTransaction={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
