import { act, render, screen, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { StreamsTable, STREAMS_TABLE_VIRTUAL_OVERSCAN } from "./StreamsTable";
import { Stream } from "../types/stream";

const { wsOnMessageRef } = vi.hoisted(() => ({
  wsOnMessageRef: { current: null as ((message: unknown) => void) | null },
}));

vi.mock("../hooks/useWebSocket", () => ({
  useWebSocket: (url: string, options?: { onMessage?: (message: unknown) => void }) => {
    wsOnMessageRef.current = options?.onMessage ?? null;
    return { lastMessage: null, readyState: url ? 1 : 0 };
  },
}));

vi.mock("./CopyableAddress", () => ({
  CopyableAddress: ({ address }: { address: string }) => (
    <span>{address.slice(0, 8)}...</span>
  ),
}));

const noop = vi.fn().mockResolvedValue(undefined);

function createMockStream(id: string, status: Stream["progress"]["status"] = "active"): Stream {
  return {
    id,
    sender: "G_SENDER123456789012345678901234567890123456789012345678901",
    recipient: "G_RECIPIENT123456789012345678901234567890123456789012345",
    assetCode: "USDC",
    totalAmount: 100,
    durationSeconds: 3600,
    startAt: 1670000000,
    createdAt: 1670000000,
    progress: {
      status,
      ratePerSecond: 0.01,
      elapsedSeconds: 100,
      vestedAmount: 20,
      remainingAmount: 80,
      percentComplete: 20,
    },
  };
}

const mockStreams: Stream[] = [createMockStream("1")];

const defaultProps = {
  streams: mockStreams,
  filters: {},
  onFiltersChange: vi.fn(),
  onCancel: noop,
  onPause: noop,
  onResume: noop,
  onEditStartTime: vi.fn(),
};

function setScrollViewport(element: HTMLElement, height: number) {
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(element, "offsetHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    value: height * 20,
  });
}

function createIntersectionObserverMock(
  onObserve: (callback: IntersectionObserverCallback) => void,
): typeof IntersectionObserver {
  return class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds: ReadonlyArray<number> = [];

    constructor(callback: IntersectionObserverCallback) {
      onObserve(callback);
    }

    observe = vi.fn();
    disconnect = vi.fn();
    unobserve = vi.fn();
    takeRecords = vi.fn((): IntersectionObserverEntry[] => []);
  };
}

describe("StreamsTable column visibility", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("hides optional column by default and shows it when toggled", () => {
    render(<StreamsTable {...defaultProps} />);

    expect(screen.queryByRole("columnheader", { name: "Asset" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Toggle table columns" }));
    fireEvent.click(screen.getByLabelText("Asset"));

    expect(screen.getByRole("columnheader", { name: "Asset" })).toBeInTheDocument();
    expect(screen.getByText("USDC")).toBeInTheDocument();
  });

  it("persists column visibility to localStorage", () => {
    const { unmount } = render(<StreamsTable {...defaultProps} />);

    fireEvent.click(screen.getByRole("button", { name: "Toggle table columns" }));
    fireEvent.click(screen.getByLabelText("Asset"));

    const stored = JSON.parse(localStorage.getItem("stream-table-columns") ?? "{}");
    expect(stored.assetCode).toBe(true);

    unmount();
    render(<StreamsTable {...defaultProps} />);

    expect(screen.getByRole("columnheader", { name: "Asset" })).toBeInTheDocument();
  });

  it("shows a stream load error and invokes its retry action", () => {
    const onRetryLoad = vi.fn();
    render(
      <StreamsTable
        {...defaultProps}
        filters={{ status: "active" }}
        loadError="Failed loading streams. Check your connection and retry."
        onRetryLoad={onRetryLoad}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Check your connection and retry.",
    );
    expect(screen.getByLabelText("Status")).toHaveValue("active");
    expect(screen.getByText("Vested: 20.00 USDC")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(onRetryLoad).toHaveBeenCalledTimes(1);
  });

  it("keeps the stream amount and row actions available in labeled cells", () => {
    const { container } = render(<StreamsTable {...defaultProps} />);

    expect(screen.getByText("Vested: 20.00 USDC").closest("td")).toHaveAttribute(
      "data-label",
      "Progress",
    );
    expect(screen.getByRole("button", { name: "Cancel stream 1" }).closest("td"))
      .toHaveAttribute("data-label", "Actions");
    expect(screen.getByText("G_SENDER...").closest("td")).toHaveAttribute(
      "data-label",
      "Sender",
    );
    expect(
      screen.getByTitle(
        "G_SENDER123456789012345678901234567890123456789012345678901",
      ),
    ).toBeInTheDocument();
    expect(container.querySelector(".copyable-address__copy")).toHaveStyle({
      minHeight: "44px",
    });
    expect(container.querySelector(".mobile-select-all input")).toHaveAttribute(
      "aria-label",
      "Select all streams",
    );
  });
});

describe("StreamsTable virtual scrolling", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("uses a bounded scroll container for the table body", () => {
    render(<StreamsTable {...defaultProps} />);

    const scrollContainer = screen.getByTestId("streams-table-scroll");
    expect(scrollContainer).toHaveClass("streams-table-scroll");
    expect(scrollContainer.getAttribute("style")).toContain("max-height");
  });

  it("renders only visible rows plus overscan for large lists", () => {
    const manyStreams = Array.from({ length: 500 }, (_, i) =>
      createMockStream(String(i + 1).padStart(4, "0")),
    );

    const view = render(<StreamsTable {...defaultProps} streams={manyStreams} />);
    setScrollViewport(screen.getByTestId("streams-table-scroll"), 400);
    view.rerender(<StreamsTable {...defaultProps} streams={manyStreams} />);

    const renderedRows = screen.getAllByRole("checkbox", {
      name: /^Select stream /,
    });
    const expectedMax =
      Math.ceil(400 / 52) + STREAMS_TABLE_VIRTUAL_OVERSCAN + 2;

    expect(renderedRows.length).toBeLessThan(500);
    expect(renderedRows.length).toBeLessThanOrEqual(expectedMax);
  });

  it("configures virtual overscan to five rows", () => {
    expect(STREAMS_TABLE_VIRTUAL_OVERSCAN).toBe(5);
  });

  it("preserves keyboard focus order for rendered row actions", () => {
    render(<StreamsTable {...defaultProps} />);

    const cancelButton = screen.getByRole("button", { name: "Cancel stream 1" });
    cancelButton.focus();
    expect(document.activeElement).toBe(cancelButton);
  });
});

describe("StreamsTable infinite scroll", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders sentinel element for infinite scroll", () => {
    render(<StreamsTable {...defaultProps} onLoadMore={vi.fn()} hasMore={true} />);
    expect(screen.getByTestId("infinite-scroll-sentinel")).toBeInTheDocument();
  });

  it("shows loading indicator when loadingMore is true", () => {
    render(
      <StreamsTable
        {...defaultProps}
        onLoadMore={vi.fn()}
        loadingMore={true}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/Loading more streams/i);
  });

  it("shows end of results message when hasMore is false", () => {
    render(
      <StreamsTable
        {...defaultProps}
        onLoadMore={vi.fn()}
        hasMore={false}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/End of results/i);
  });

  it("supports loading and retrying more streams from the keyboard with a polite status", async () => {
    const user = userEvent.setup();
    const onLoadMore = vi.fn();
    const { rerender } = render(
      <StreamsTable {...defaultProps} onLoadMore={onLoadMore} hasMore />,
    );

    const loadMoreButton = screen.getByRole("button", { name: "Load more streams" });
    loadMoreButton.focus();
    expect(document.activeElement).toBe(loadMoreButton);
    await user.keyboard("{Enter}");
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    rerender(
      <StreamsTable
        {...defaultProps}
        onLoadMore={onLoadMore}
        hasMore
        loadMoreError="Failed loading more streams. Check your connection and retry."
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Failed loading more streams");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const retryButton = screen.getByRole("button", { name: "Retry loading streams" });
    retryButton.focus();
    await user.keyboard("{Enter}");
    expect(onLoadMore).toHaveBeenCalledTimes(2);
  });

  it("calls onLoadMore when sentinel becomes visible", () => {
    const onLoadMore = vi.fn();
    let observerCallback: IntersectionObserverCallback = () => {};

    vi.spyOn(window, "IntersectionObserver").mockImplementation(
      createIntersectionObserverMock((callback) => {
        observerCallback = callback;
      }),
    );

    render(
      <StreamsTable
        {...defaultProps}
        onLoadMore={onLoadMore}
        hasMore={true}
        loadingMore={false}
      />,
    );

    // Simulate sentinel becoming visible
    const sentinel = screen.getByTestId("infinite-scroll-sentinel");
    observerCallback([{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry], null!);

    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("does not call onLoadMore when hasMore is false", () => {
    const onLoadMore = vi.fn();
    let observerCallback: IntersectionObserverCallback = () => {};

    vi.spyOn(window, "IntersectionObserver").mockImplementation(
      createIntersectionObserverMock((callback) => {
        observerCallback = callback;
      }),
    );

    render(
      <StreamsTable
        {...defaultProps}
        onLoadMore={onLoadMore}
        hasMore={false}
        loadingMore={false}
      />,
    );

    const sentinel = screen.getByTestId("infinite-scroll-sentinel");
    observerCallback([{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry], null!);

    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it("does not call onLoadMore when already loadingMore", () => {
    const onLoadMore = vi.fn();
    let observerCallback: IntersectionObserverCallback = () => {};

    vi.spyOn(window, "IntersectionObserver").mockImplementation(
      createIntersectionObserverMock((callback) => {
        observerCallback = callback;
      }),
    );

    render(
      <StreamsTable
        {...defaultProps}
        onLoadMore={onLoadMore}
        hasMore={true}
        loadingMore={true}
      />,
    );

    const sentinel = screen.getByTestId("infinite-scroll-sentinel");
    observerCallback([{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry], null!);

    expect(onLoadMore).not.toHaveBeenCalled();
  });
});

describe("StreamsTable WebSocket progress updates", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_WS_URL", "");
    wsOnMessageRef.current = null;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("shows disconnected banner when WebSocket is not connected", () => {
    render(<StreamsTable {...defaultProps} />);
    expect(screen.getByText(/Live updates paused/i)).toBeInTheDocument();
  });

  it("applies flat stream_progress updates monotonically using same-timestamp sequence", () => {
    render(
      <StreamsTable
        {...defaultProps}
        streams={[createMockStream("1", "active")]}
      />,
    );

    expect(screen.getByText("20.00%")).toBeInTheDocument();
    expect(wsOnMessageRef.current).not.toBeNull();

    act(() => {
      wsOnMessageRef.current?.({
        type: "stream_progress",
        streamId: "1",
        vestedAmount: 50,
        percentComplete: 50,
        timestamp: 1_000,
        sequence: 1,
      });
    });
    expect(screen.getByText("50.00%")).toBeInTheDocument();

    act(() => {
      wsOnMessageRef.current?.({
        type: "stream_progress",
        streamId: "1",
        vestedAmount: 40,
        percentComplete: 40,
        timestamp: 999,
        sequence: 2,
      });
    });
    expect(screen.getByText("50.00%")).toBeInTheDocument();

    act(() => {
      wsOnMessageRef.current?.({
        type: "stream_progress",
        streamId: "1",
        vestedAmount: 60,
        percentComplete: 60,
        timestamp: 1_000,
        sequence: 2,
      });
    });
    expect(screen.getByText("60.00%")).toBeInTheDocument();

    act(() => {
      wsOnMessageRef.current?.({
        type: "stream_progress",
        streamId: "1",
        vestedAmount: 30,
        percentComplete: 30,
        timestamp: 1_000,
        sequence: 1,
      });
    });
    expect(screen.getByText("60.00%")).toBeInTheDocument();
  });
});
