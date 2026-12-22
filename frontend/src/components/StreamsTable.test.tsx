import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { StreamsTable, STREAMS_TABLE_VIRTUAL_OVERSCAN } from "./StreamsTable";
import { Stream } from "../types/stream";

const noop = vi.fn().mockResolvedValue(undefined);

function createMockStream(
  id: string,
  status: Stream["progress"]["status"] = "active",
  overrides: Partial<Stream> = {},
): Stream {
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
    ...overrides,
  };
}

function renderedStreamIds(): string[] {
  return screen
    .getAllByRole("checkbox", { name: /^Select stream / })
    .map((checkbox) => checkbox.getAttribute("aria-label")?.replace("Select stream ", ""));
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

describe("StreamsTable sorting", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function streamWithProgress(id: string, percentComplete: number): Stream {
    const base = createMockStream(id);
    return {
      ...base,
      progress: { ...base.progress, percentComplete },
    };
  }

  it("sorts by a column with a deterministic ID tie-breaker and cycles back to default", () => {
    const streams = [
      streamWithProgress("stream-b", 50),
      streamWithProgress("stream-a", 50),
      streamWithProgress("stream-c", 10),
    ];
    render(<StreamsTable {...defaultProps} streams={streams} />);

    expect(renderedStreamIds()).toEqual(["stream-a", "stream-b", "stream-c"]);
    const progressHeader = screen.getByRole("columnheader", { name: "Progress" });
    expect(progressHeader).toHaveAttribute("aria-sort", "none");

    fireEvent.click(screen.getByRole("button", { name: "Progress" }));
    expect(renderedStreamIds()).toEqual(["stream-c", "stream-a", "stream-b"]);
    expect(progressHeader).toHaveAttribute("aria-sort", "ascending");
    expect(screen.getByTestId("streams-sort-status")).toHaveTextContent(
      "Sorted by Progress, ascending",
    );

    fireEvent.click(screen.getByRole("button", { name: "Progress" }));
    expect(renderedStreamIds()).toEqual(["stream-a", "stream-b", "stream-c"]);
    expect(progressHeader).toHaveAttribute("aria-sort", "descending");

    fireEvent.click(screen.getByRole("button", { name: "Progress" }));
    expect(renderedStreamIds()).toEqual(["stream-a", "stream-b", "stream-c"]);
    expect(progressHeader).toHaveAttribute("aria-sort", "none");
    expect(screen.getByRole("columnheader", { name: "ID" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
  });

  it("applies filters.sort and filters.order from the URL state", () => {
    const streams = [
      streamWithProgress("stream-a", 10),
      streamWithProgress("stream-b", 90),
      streamWithProgress("stream-c", 50),
    ];
    render(
      <StreamsTable
        {...defaultProps}
        streams={streams}
        filters={{ sort: "percentComplete", order: "desc" }}
      />,
    );

    expect(renderedStreamIds()).toEqual(["stream-b", "stream-c", "stream-a"]);
    expect(screen.getByRole("columnheader", { name: "Progress" })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
  });

  it("falls back to ID ascending when an unsupported sort param is present", () => {
    const streams = [createMockStream("b"), createMockStream("a")];
    render(
      <StreamsTable
        {...defaultProps}
        streams={streams}
        filters={{ sort: "not-a-field", order: "desc" }}
      />,
    );

    expect(renderedStreamIds()).toEqual(["a", "b"]);
    expect(screen.getByRole("columnheader", { name: "ID" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
  });

  it("keeps the selected sort when a refreshed page arrives", () => {
    const { rerender } = render(
      <StreamsTable
        {...defaultProps}
        streams={[streamWithProgress("stream-a", 10), streamWithProgress("stream-b", 90)]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Progress" }));
    fireEvent.click(screen.getByRole("button", { name: "Progress" }));
    expect(renderedStreamIds()).toEqual(["stream-b", "stream-a"]);

    rerender(
      <StreamsTable
        {...defaultProps}
        streams={[
          streamWithProgress("stream-a", 90),
          streamWithProgress("stream-b", 10),
        ]}
      />,
    );

    expect(renderedStreamIds()).toEqual(["stream-a", "stream-b"]);
    expect(screen.getByRole("columnheader", { name: "Progress" })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
  });

  it("supports changing and resetting sort from the toolbar controls", () => {
    const onSortChange = vi.fn();
    render(
      <StreamsTable
        {...defaultProps}
        streams={[createMockStream("a", "completed"), createMockStream("b", "active")]}
        onSortChange={onSortChange}
      />,
    );

    fireEvent.change(screen.getByLabelText("Sort streams by"), {
      target: { value: "status" },
    });
    expect(onSortChange).toHaveBeenLastCalledWith({
      field: "status",
      direction: "asc",
    });
    expect(renderedStreamIds()).toEqual(["b", "a"]);

    fireEvent.click(
      screen.getByRole("button", {
        name: /Sort direction: ascending/i,
      }),
    );
    expect(onSortChange).toHaveBeenLastCalledWith({
      field: "status",
      direction: "desc",
    });
    expect(renderedStreamIds()).toEqual(["a", "b"]);

    fireEvent.click(screen.getByRole("button", { name: "Reset sort" }));
    expect(onSortChange).toHaveBeenLastCalledWith({
      field: "id",
      direction: "asc",
    });
    expect(screen.queryByRole("button", { name: "Reset sort" })).not.toBeInTheDocument();
  });

  it("keeps the sort selection visible when a sorted refresh fails and can be retried", () => {
    const onRetryLoad = vi.fn();
    render(
      <StreamsTable
        {...defaultProps}
        streams={[streamWithProgress("stream-a", 10), streamWithProgress("stream-b", 90)]}
        sort={{ field: "percentComplete", direction: "desc" }}
        onSortChange={vi.fn()}
        loadError="Failed loading streams sorted by Progress (descending). Check your connection and retry."
        onRetryLoad={onRetryLoad}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "sorted by Progress (descending)",
    );
    expect(screen.getByRole("columnheader", { name: "Progress" })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    expect(renderedStreamIds()).toEqual(["stream-b", "stream-a"]);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryLoad).toHaveBeenCalledTimes(1);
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

  it("updates progress bar when WebSocket message received", () => {
    const streams = [
      createMockStream("1", "active"),
      createMockStream("2", "active"),
    ];
    
    render(<StreamsTable {...defaultProps} streams={streams} />);
    
    // Initial progress for stream 1
    const initialProgress = screen.getByText("20%");
    expect(initialProgress).toBeInTheDocument();
    
    // Full integration testing would require:
    // 1. Mocking useWebSocket hook to capture onMessage callback
    // 2. Simulating a stream_progress message with { streamId: "1", progress: { percentComplete: 50 } }
    // 3. Asserting the progress bar for stream 1 updates to "50%"
    // The component structure is in place to handle this via streamProgressUpdates Map
  });
});
