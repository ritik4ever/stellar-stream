import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { StreamsTable } from "./StreamsTable";
import type { Stream } from "../types/stream";
import { STREAM_SORT_STABILITY_RULE } from "../utils/streamSort";

// SSB-2026-336: Streams table sort stability boundary.
// Mock data only — no network, no live funds.

const SHARED_START = 1_700_050_000;

function mockStream(id: string, startAt: number, createdAt: number): Stream {
  return {
    id,
    sender: "GSENDER_SORT_STABILITY_TEST",
    recipient: "GRECIPIENT_SORT_STABILITY_TEST",
    assetCode: "USDC",
    totalAmount: 100,
    durationSeconds: 3600,
    startAt,
    createdAt,
    progress: {
      status: "active",
      ratePerSecond: 0.01,
      elapsedSeconds: 100,
      vestedAmount: 20,
      remainingAmount: 80,
      percentComplete: 20,
    },
  };
}

// stream-b and stream-a share a start time. stream-b was created first, so it
// must be shown first in either start-time direction, even though "stream-a"
// sorts first by ID.
const streamA = mockStream("stream-a", SHARED_START, 1_699_000_200);
const streamB = mockStream("stream-b", SHARED_START, 1_699_000_100);
const streamEarly = mockStream("stream-0", SHARED_START - 1_000, 1_699_000_000);
const streamLate = mockStream("stream-z", SHARED_START + 1_000, 1_699_000_300);

// Deliberately shuffled input order.
const SHUFFLED: Stream[] = [streamLate, streamA, streamEarly, streamB];

const baseProps = {
  filters: {},
  onFiltersChange: vi.fn(),
  onCancel: vi.fn().mockResolvedValue(undefined),
  onPause: vi.fn().mockResolvedValue(undefined),
  onResume: vi.fn().mockResolvedValue(undefined),
  onEditStartTime: vi.fn(),
};

function renderedRowIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("tbody > tr[data-index]")).map((tr) =>
    (tr.querySelector('input[type="checkbox"]')?.getAttribute("aria-label") ?? "").replace(
      "Select stream ",
      "",
    ),
  );
}

function rowFor(container: HTMLElement, id: string): HTMLTableRowElement {
  const checkbox = screen.getByLabelText(`Select stream ${id}`);
  const row = checkbox.closest("tr");
  if (!row || !container.contains(row)) throw new Error(`Row for ${id} not found`);
  return row as HTMLTableRowElement;
}

function chooseSort(value: string) {
  fireEvent.change(screen.getByTestId("streams-sort-select"), { target: { value } });
}

describe("StreamsTable sort stability boundary (SSB-2026-336)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_WS_URL", "");
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("keeps the default stream ID order and shows the stability rule near the sort control", () => {
    const { container } = render(<StreamsTable {...baseProps} streams={SHUFFLED} />);

    const select = screen.getByTestId("streams-sort-select");
    expect(select).toHaveValue("id");
    expect(select).toHaveAttribute("aria-describedby", "streams-sort-hint");
    expect(screen.getByLabelText("Sort")).toBe(select);

    expect(renderedRowIds(container)).toEqual(["stream-0", "stream-a", "stream-b", "stream-z"]);
    expect(screen.getByTestId("streams-sort-hint")).toHaveTextContent(STREAM_SORT_STABILITY_RULE);
    expect(screen.getByTestId("streams-sort-hint").textContent).toBe(STREAM_SORT_STABILITY_RULE);
    expect(screen.queryAllByTestId(/^stream-tie-badge-/)).toHaveLength(0);
    expect(container.querySelectorAll("tr[data-start-tie]")).toHaveLength(0);
  });

  it("orders two streams with the same start time deterministically, across refreshes", () => {
    const { container, rerender } = render(<StreamsTable {...baseProps} streams={SHUFFLED} />);

    chooseSort("startAsc");
    const expectedAsc = ["stream-0", "stream-b", "stream-a", "stream-z"];
    expect(renderedRowIds(container)).toEqual(expectedAsc);

    // Simulate a refresh that returns the same streams in a different order.
    rerender(<StreamsTable {...baseProps} streams={[...SHUFFLED].reverse()} />);
    expect(renderedRowIds(container)).toEqual(expectedAsc);

    // Reversing the direction moves the tie group but never flips it.
    chooseSort("startDesc");
    expect(renderedRowIds(container)).toEqual(["stream-z", "stream-b", "stream-a", "stream-0"]);
  });

  it("names the tied streams in the hint and marks them with a tie badge", () => {
    const { container } = render(<StreamsTable {...baseProps} streams={SHUFFLED} />);

    chooseSort("startAsc");

    const hint = screen.getByTestId("streams-sort-hint");
    expect(hint).toHaveTextContent(STREAM_SORT_STABILITY_RULE);
    expect(hint).toHaveTextContent(
      "stream-b and stream-a share a start time and are shown in that order.",
    );

    expect(rowFor(container, "stream-b")).toHaveAttribute("data-start-tie", "1/2");
    expect(rowFor(container, "stream-a")).toHaveAttribute("data-start-tie", "2/2");
    expect(rowFor(container, "stream-0")).not.toHaveAttribute("data-start-tie");
    expect(rowFor(container, "stream-z")).not.toHaveAttribute("data-start-tie");

    expect(screen.getByTestId("stream-tie-badge-stream-b")).toHaveTextContent(
      "Same start · 1 of 2",
    );
    expect(screen.getByTestId("stream-tie-badge-stream-a")).toHaveTextContent(
      "Same start · 2 of 2",
    );
    expect(screen.getByTestId("stream-tie-badge-stream-a")).toHaveTextContent(
      "Same start time as 1 other stream, shown 2 of 2",
    );
    expect(screen.queryByTestId("stream-tie-badge-stream-0")).not.toBeInTheDocument();

    // Switching back to the default sort removes the tie cues.
    chooseSort("id");
    expect(screen.queryAllByTestId(/^stream-tie-badge-/)).toHaveLength(0);
    expect(hint.textContent).toBe(STREAM_SORT_STABILITY_RULE);
  });

  it("marks selected rows so the user can identify them before acting", () => {
    const { container, rerender } = render(<StreamsTable {...baseProps} streams={SHUFFLED} />);
    chooseSort("startAsc");

    expect(rowFor(container, "stream-a")).not.toHaveAttribute("data-selected");

    fireEvent.click(screen.getByLabelText("Select stream stream-a"));

    const selectedRow = rowFor(container, "stream-a");
    expect(selectedRow).toHaveAttribute("data-selected", "true");
    expect(selectedRow).toHaveClass("stream-row--selected");
    expect(rowFor(container, "stream-b")).not.toHaveAttribute("data-selected");

    // After a refresh with a different input order, the selected stream keeps
    // both its selection and its position inside the tie group.
    rerender(<StreamsTable {...baseProps} streams={[...SHUFFLED].reverse()} />);
    expect(renderedRowIds(container)).toEqual(["stream-0", "stream-b", "stream-a", "stream-z"]);
    expect(rowFor(container, "stream-a")).toHaveAttribute("data-selected", "true");
    expect(rowFor(container, "stream-b")).not.toHaveAttribute("data-selected");
  });

  it("marks the stream open in the detail drawer with aria-current", () => {
    const { container, rerender } = render(
      <StreamsTable {...baseProps} streams={SHUFFLED} activeStreamId="stream-b" />,
    );

    const activeRow = rowFor(container, "stream-b");
    expect(activeRow).toHaveAttribute("aria-current", "true");
    expect(activeRow).toHaveAttribute("data-active", "true");
    expect(activeRow).toHaveClass("stream-row--active");
    expect(screen.getByTestId("stream-open-marker-stream-b")).toHaveTextContent("Open in detail");
    expect(rowFor(container, "stream-a")).not.toHaveAttribute("aria-current");

    rerender(<StreamsTable {...baseProps} streams={SHUFFLED} activeStreamId={null} />);
    expect(rowFor(container, "stream-b")).not.toHaveAttribute("aria-current");
    expect(screen.queryByTestId("stream-open-marker-stream-b")).not.toBeInTheDocument();
  });
});
