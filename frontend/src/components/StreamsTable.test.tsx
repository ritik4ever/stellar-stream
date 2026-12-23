import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { StreamsTable, STREAMS_TABLE_VIRTUAL_OVERSCAN } from "./StreamsTable";
import { Stream } from "../types/stream";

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
    const statuses = screen.getAllByRole("status");
    const loadMoreStatus = statuses.find((el) => /Loading more streams/i.test(el.textContent ?? ""));
    expect(loadMoreStatus).toBeTruthy();
    expect(loadMoreStatus).toHaveTextContent(/Loading more streams/i);
  });

  it("shows end of results message when hasMore is false", () => {
    render(
      <StreamsTable
        {...defaultProps}
        onLoadMore={vi.fn()}
        hasMore={false}
      />,
    );
    const statuses = screen.getAllByRole("status");
    const endStatus = statuses.find((el) => /End of results/i.test(el.textContent ?? ""));
    expect(endStatus).toBeTruthy();
    expect(endStatus).toHaveTextContent(/End of results/i);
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
    const statuses = screen.getAllByRole("status");
    const errorStatus = statuses.find((el) =>
      /Failed loading more streams/i.test(el.textContent ?? ""),
    );
    expect(errorStatus).toBeTruthy();
    expect(errorStatus).toHaveTextContent("Failed loading more streams");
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

  it("hides disconnected banner when no WebSocket URL is configured", () => {
    // VITE_WS_URL is stubbed to "" in beforeEach, so hasWebSocketUrl is false
    // and the banner should not be rendered
    render(<StreamsTable {...defaultProps} />);
    expect(screen.queryByText(/Live updates paused/i)).not.toBeInTheDocument();
  });

  it("shows disconnected banner when a WebSocket URL is configured but not yet connected", () => {
    vi.stubEnv("VITE_WS_URL", "ws://localhost:4000");
    render(<StreamsTable {...defaultProps} />);
    // The WebSocket won't reach OPEN state in JSDOM so readyState stays at CONNECTING
    // which is not 1 (OPEN), so the disconnected banner should appear
    expect(screen.getByText(/Live updates paused/i)).toBeInTheDocument();
  });

  it("renders progress display for each stream row", () => {
    const streams = [
      createMockStream("1", "active"),
      createMockStream("2", "active"),
    ];

    render(<StreamsTable {...defaultProps} streams={streams} />);

    // Both streams have percentComplete: 20, displayed as "20.00%"
    const progressCells = screen.getAllByText("20.00%");
    expect(progressCells).toHaveLength(2);
  });
});

describe("StreamsTable sort stability", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders Start column header with aria-sort ascending", () => {
    render(<StreamsTable {...defaultProps} />);
    const startHeader = screen.getByRole("columnheader", { name: /Start/i });
    expect(startHeader).toBeInTheDocument();
    expect(startHeader).toHaveAttribute("aria-sort", "ascending");
  });

  it("sorts two streams with equal startAt by id as tiebreaker", () => {
    const sharedStartAt = 1670000000;
    const streamA: Stream = {
      ...createMockStream("b-stream"),
      startAt: sharedStartAt,
    };
    const streamB: Stream = {
      ...createMockStream("a-stream"),
      startAt: sharedStartAt,
    };
    // Passed in reverse order: b first, then a
    render(<StreamsTable {...defaultProps} streams={[streamA, streamB]} />);

    const idButtons = screen.getAllByRole("button", { name: /▼/ });
    const idTexts = idButtons.map((btn) => btn.textContent?.trim() ?? "");
    // a-stream should appear before b-stream (lexicographic tiebreaker)
    const aIndex = idTexts.findIndex((t) => t.includes("a-stream"));
    const bIndex = idTexts.findIndex((t) => t.includes("b-stream"));
    expect(aIndex).toBeLessThan(bIndex);
  });

  it("sorts streams with an earlier startAt before a later one", () => {
    const early: Stream = { ...createMockStream("early"), startAt: 1_000_000 };
    const late: Stream = { ...createMockStream("late"), startAt: 2_000_000 };
    // Passed late-first
    render(<StreamsTable {...defaultProps} streams={[late, early]} />);

    const idButtons = screen.getAllByRole("button", { name: /▼/ });
    const idTexts = idButtons.map((btn) => btn.textContent?.trim() ?? "");
    const earlyIndex = idTexts.findIndex((t) => t.includes("early"));
    const lateIndex = idTexts.findIndex((t) => t.includes("late"));
    expect(earlyIndex).toBeLessThan(lateIndex);
  });

  it("renders selected rows with aria-selected attribute", () => {
    render(<StreamsTable {...defaultProps} />);

    // Select the stream
    const checkbox = screen.getByRole("checkbox", { name: "Select stream 1" });
    fireEvent.click(checkbox);

    // The row should have aria-selected
    const row = checkbox.closest("tr");
    expect(row).toHaveAttribute("aria-selected", "true");
  });

  it("displays the Start cell content in each stream row", () => {
    render(<StreamsTable {...defaultProps} />);
    // stream.startAt = 1670000000; formatTimestamp renders a locale date string
    const startCell = screen.getByRole("cell", { name: /2022/i });
    expect(startCell).toBeInTheDocument();
    expect(startCell).toHaveAttribute("data-label", "Start");
  });
});
