import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StreamsTable } from "./StreamsTable";
import { cancelStream } from "../services/api";
import type { Stream } from "../types/stream";

vi.mock("./CopyableAddress", () => ({
  CopyableAddress: ({ address }: { address: string }) => <span>{address}</span>,
}));

vi.mock("../services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api")>();
  return { ...actual, cancelStream: vi.fn() };
});

const mockCancelStream = vi.mocked(cancelStream);

const SHARED_START_AT = 1735689600;
const SENDER = "GSENDER_SORT_STABILITY_TEST";
const RECIPIENT = "GRECIPIENT_SORT_STABILITY_TEST";

const baseProps = {
  filters: {},
  onFiltersChange: vi.fn(),
  onCancel: vi.fn().mockResolvedValue(undefined),
  onPause: vi.fn().mockResolvedValue(undefined),
  onResume: vi.fn().mockResolvedValue(undefined),
  onEditStartTime: vi.fn(),
};

function createTiedStream(
  id: string,
  overrides: Omit<Partial<Stream>, "progress"> & {
    progress?: Partial<Stream["progress"]>;
  } = {},
): Stream {
  const { progress: progressOverride, ...rest } = overrides;
  return {
    id,
    sender: SENDER,
    recipient: RECIPIENT,
    assetCode: "USDC",
    totalAmount: 1000,
    durationSeconds: 3600,
    startAt: SHARED_START_AT,
    createdAt: SHARED_START_AT,
    ...rest,
    progress: {
      status: "active",
      ratePerSecond: 0.01,
      elapsedSeconds: 100,
      vestedAmount: 20,
      remainingAmount: 80,
      percentComplete: 20,
      ...progressOverride,
    },
  };
}

function cancelledStream(id: string): Stream {
  return createTiedStream(id, {
    progress: {
      status: "canceled",
      ratePerSecond: 0,
      vestedAmount: 20,
      remainingAmount: 80,
      percentComplete: 20,
    },
  });
}

function rowSelectionLabels(): string[] {
  return screen
    .getAllByRole("checkbox", { name: /^Select stream / })
    .map((checkbox) => checkbox.getAttribute("aria-label"));
}

function rowCheckbox(id: string): HTMLInputElement {
  return screen.getByRole("checkbox", {
    name: `Select stream ${id}`,
  }) as HTMLInputElement;
}

describe("StreamsTable sort stability boundary and failure (SSB-2026-340)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_WS_URL", "");
    mockCancelStream.mockReset();
    mockCancelStream.mockImplementation(async (id: string) => cancelledStream(id));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("keeps deterministic order and the selected row when a refreshed page arrives after a sort change", () => {
    const beta = createTiedStream("stream-beta");
    const alpha = createTiedStream("stream-alpha");

    const view = render(
      <StreamsTable
        {...baseProps}
        streams={[beta, alpha]}
        filters={{ sort: "startAt:desc" }}
      />,
    );

    expect(beta.startAt).toBe(alpha.startAt);
    expect(rowSelectionLabels()).toEqual([
      "Select stream stream-alpha",
      "Select stream stream-beta",
    ]);

    fireEvent.click(rowCheckbox("stream-beta"));
    expect(rowCheckbox("stream-beta")).toBeChecked();
    expect(rowCheckbox("stream-alpha")).not.toBeChecked();
    expect(screen.getByTestId("bulk-selection-count")).toHaveTextContent(
      "1 stream selected",
    );

    const refreshedBeta = createTiedStream("stream-beta", {
      progress: { percentComplete: 45, vestedAmount: 450, remainingAmount: 550 },
    });
    const refreshedAlpha = createTiedStream("stream-alpha", {
      progress: { percentComplete: 35, vestedAmount: 350, remainingAmount: 650 },
    });

    view.rerender(
      <StreamsTable
        {...baseProps}
        streams={[refreshedAlpha, refreshedBeta]}
        filters={{ sort: "startAt:asc" }}
      />,
    );

    expect(rowSelectionLabels()).toEqual([
      "Select stream stream-alpha",
      "Select stream stream-beta",
    ]);
    expect(rowCheckbox("stream-beta")).toBeChecked();
    expect(rowCheckbox("stream-alpha")).not.toBeChecked();
    expect(screen.getByTestId("bulk-selection-count")).toHaveTextContent(
      "1 stream selected",
    );
    expect(screen.getAllByRole("checkbox", { name: /^Select stream / })).toHaveLength(2);
  });

  it("recovers a failed refresh with a single retry while preserving order and selection", () => {
    const onRetryLoad = vi.fn();
    const beta = createTiedStream("stream-beta");
    const alpha = createTiedStream("stream-alpha");
    const loadError = "Failed loading streams. Check your connection and retry.";

    const view = render(
      <StreamsTable
        {...baseProps}
        streams={[beta, alpha]}
        filters={{ sort: "startAt:asc" }}
        onRetryLoad={onRetryLoad}
      />,
    );

    fireEvent.click(rowCheckbox("stream-beta"));

    view.rerender(
      <StreamsTable
        {...baseProps}
        streams={[beta, alpha]}
        filters={{ sort: "startAt:asc" }}
        loadError={loadError}
        onRetryLoad={onRetryLoad}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Check your connection and retry.",
    );
    expect(rowSelectionLabels()).toEqual([
      "Select stream stream-alpha",
      "Select stream stream-beta",
    ]);
    expect(rowCheckbox("stream-beta")).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryLoad).toHaveBeenCalledTimes(1);

    view.rerender(
      <StreamsTable
        {...baseProps}
        streams={[beta, alpha]}
        filters={{ sort: "startAt:asc" }}
        loadError={loadError}
        onRetryLoad={onRetryLoad}
        loading
      />,
    );

    const retryingButton = screen.getByRole("button", { name: "Retrying…" });
    expect(retryingButton).toBeDisabled();
    fireEvent.click(retryingButton);
    expect(onRetryLoad).toHaveBeenCalledTimes(1);

    const refreshedBeta = createTiedStream("stream-beta", {
      progress: { percentComplete: 60 },
    });
    const refreshedAlpha = createTiedStream("stream-alpha", {
      progress: { percentComplete: 40 },
    });

    view.rerender(
      <StreamsTable
        {...baseProps}
        streams={[refreshedBeta, refreshedAlpha]}
        filters={{ sort: "startAt:desc" }}
        onRetryLoad={onRetryLoad}
      />,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(rowSelectionLabels()).toEqual([
      "Select stream stream-alpha",
      "Select stream stream-beta",
    ]);
    expect(rowCheckbox("stream-beta")).toBeChecked();
    expect(rowCheckbox("stream-alpha")).not.toBeChecked();
    expect(screen.getByTestId("bulk-selection-count")).toHaveTextContent(
      "1 stream selected",
    );
  });

  it("dispatches one cancel per selected tied row and recovers the controls after a partial failure", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockCancelStream.mockImplementation(async (id: string) => {
      if (id === "stream-beta") {
        throw new Error("Timeout connecting to Soroban RPC node");
      }
      return cancelledStream(id);
    });

    const beta = createTiedStream("stream-beta");
    const alpha = createTiedStream("stream-alpha");

    render(<StreamsTable {...baseProps} streams={[beta, alpha]} />);

    fireEvent.click(rowCheckbox("stream-alpha"));
    fireEvent.click(rowCheckbox("stream-beta"));
    expect(screen.getByTestId("bulk-selection-count")).toHaveTextContent(
      "2 streams selected",
    );

    fireEvent.click(screen.getByTestId("bulk-cancel-action-btn"));

    await waitFor(() => {
      expect(screen.queryByTestId("bulk-action-bar")).not.toBeInTheDocument();
    });

    expect(mockCancelStream).toHaveBeenCalledTimes(2);
    expect(mockCancelStream.mock.calls.map(([id]) => id)).toEqual([
      "stream-alpha",
      "stream-beta",
    ]);

    const recoveredCheckbox = rowCheckbox("stream-beta");
    expect(recoveredCheckbox).not.toBeChecked();
    expect(recoveredCheckbox).not.toBeDisabled();
    fireEvent.click(recoveredCheckbox);
    expect(recoveredCheckbox).toBeChecked();
    expect(screen.getByTestId("bulk-selection-count")).toHaveTextContent(
      "1 stream selected",
    );
    consoleErrorSpy.mockRestore();
  });

  it("does not duplicate an in-flight cancel when the action is clicked again or the page refreshes", async () => {
    let releaseCancel: (() => void) | undefined;
    const pendingCancel = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });

    mockCancelStream.mockImplementation(async (id: string) => {
      await pendingCancel;
      return cancelledStream(id);
    });

    const beta = createTiedStream("stream-beta");
    const alpha = createTiedStream("stream-alpha");

    const view = render(
      <StreamsTable
        {...baseProps}
        streams={[beta, alpha]}
        filters={{ sort: "startAt:asc" }}
      />,
    );

    fireEvent.click(rowCheckbox("stream-alpha"));

    const bulkCancelButton = screen.getByTestId("bulk-cancel-action-btn");
    fireEvent.click(bulkCancelButton);
    expect(bulkCancelButton).toBeDisabled();

    await waitFor(() => {
      expect(mockCancelStream).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(bulkCancelButton);
    expect(mockCancelStream).toHaveBeenCalledTimes(1);

    const refreshedBeta = createTiedStream("stream-beta", {
      progress: { percentComplete: 70 },
    });
    const refreshedAlpha = createTiedStream("stream-alpha", {
      progress: { percentComplete: 30 },
    });

    view.rerender(
      <StreamsTable
        {...baseProps}
        streams={[refreshedBeta, refreshedAlpha]}
        filters={{ sort: "startAt:desc" }}
      />,
    );

    expect(rowSelectionLabels()).toEqual([
      "Select stream stream-alpha",
      "Select stream stream-beta",
    ]);
    expect(mockCancelStream).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseCancel?.();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("bulk-action-bar")).not.toBeInTheDocument();
    });

    expect(mockCancelStream).toHaveBeenCalledTimes(1);
    expect(mockCancelStream).toHaveBeenCalledWith("stream-alpha");
  });
});
