import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import {
  StreamsTable,
  compareStreamsStable,
  normalizeStreamSort,
} from "./StreamsTable";
import { Stream } from "../types/stream";

vi.mock("./CopyableAddress", () => ({
  CopyableAddress: ({ address }: { address: string }) => (
    <span data-testid="copyable-address">{address}</span>
  ),
}));

function makeStream(
  id: string,
  overrides: Partial<Stream> = {},
): Stream {
  return {
    id,
    sender: "GSENDER_SORT_TEST",
    recipient: "GRECIPIENT_SORT_TEST",
    assetCode: "USDC",
    totalAmount: 1000,
    durationSeconds: 3600,
    startAt: 1700000000,
    createdAt: 1700000000,
    progress: {
      status: "active",
      ratePerSecond: 0.25,
      elapsedSeconds: 1800,
      vestedAmount: 500,
      remainingAmount: 500,
      percentComplete: 50,
    },
    ...overrides,
  };
}

const baseProps = {
  filters: {},
  onFiltersChange: vi.fn(),
  onCancel: vi.fn().mockResolvedValue(undefined),
  onPause: vi.fn().mockResolvedValue(undefined),
  onResume: vi.fn().mockResolvedValue(undefined),
  onEditStartTime: vi.fn(),
};

describe("StreamsTable sort stability & accessibility (SSB-2026-338)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("normalizes sort keys and breaks equal startAt ties deterministically by ID", () => {
    expect(normalizeStreamSort(undefined)).toBe("id_asc");
    expect(normalizeStreamSort("startAt")).toBe("startAt_asc");
    expect(normalizeStreamSort("startAt_desc")).toBe("startAt_desc");

    const sB = makeStream("stream-b", { startAt: 1700000500 });
    const sA = makeStream("stream-a", { startAt: 1700000500 });
    const sEarly = makeStream("stream-z", { startAt: 1700000100 });

    const asc = [sB, sEarly, sA].sort((a, b) =>
      compareStreamsStable(a, b, "startAt_asc"),
    );
    expect(asc.map((s) => s.id)).toEqual(["stream-z", "stream-a", "stream-b"]);

    const desc = [sA, sEarly, sB].sort((a, b) =>
      compareStreamsStable(a, b, "startAt_desc"),
    );
    expect(desc.map((s) => s.id)).toEqual(["stream-a", "stream-b", "stream-z"]);
  });

  it("announces sort changes politely, keeps focus on sort control, and orders equal-startAt streams stably", async () => {
    const user = userEvent.setup();
    const onFiltersChange = vi.fn();
    const setUrlFilters = vi.fn();
    const streams = [
      makeStream("stream-b", { startAt: 1700000500 }),
      makeStream("stream-a", { startAt: 1700000500 }),
    ];

    const { rerender } = render(
      <StreamsTable
        {...baseProps}
        streams={streams}
        onFiltersChange={onFiltersChange}
        setUrlFilters={setUrlFilters}
      />,
    );

    const sortSelect = screen.getByLabelText("Sort by");
    sortSelect.focus();
    expect(document.activeElement).toBe(sortSelect);

    await user.selectOptions(sortSelect, "startAt_asc");

    expect(onFiltersChange).toHaveBeenCalledWith(
      expect.objectContaining({ sort: "startAt_asc" }),
    );
    expect(setUrlFilters).toHaveBeenCalledWith(
      expect.objectContaining({ sort: "startAt_asc", page: 1 }),
    );
    expect(document.activeElement).toBe(sortSelect);

    rerender(
      <StreamsTable
        {...baseProps}
        streams={streams}
        filters={{ sort: "startAt_asc" }}
        onFiltersChange={onFiltersChange}
        setUrlFilters={setUrlFilters}
      />,
    );

    const announcement = screen.getByTestId("streams-sort-announcement");
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(announcement).toHaveTextContent(
      "Sorted by Start time (oldest first, then ID). 2 streams in stable order.",
    );

    const checkboxes = screen.getAllByRole("checkbox", {
      name: /^Select stream /,
    });
    expect(checkboxes.map((cb) => cb.getAttribute("aria-label"))).toEqual([
      "Select stream stream-a",
      "Select stream stream-b",
    ]);
  });

  it("restores sort state and announces order when arriving on a refreshed page with sort filter", () => {
    const streams = [
      makeStream("stream-1", { startAt: 1700000100 }),
      makeStream("stream-2", { startAt: 1700000900 }),
    ];

    render(
      <StreamsTable
        {...baseProps}
        streams={streams}
        filters={{ sort: "startAt_desc" }}
      />,
    );

    const sortSelect = screen.getByTestId("streams-table-sort") as HTMLSelectElement;
    expect(sortSelect.value).toBe("startAt_desc");

    const checkboxes = screen.getAllByRole("checkbox", {
      name: /^Select stream /,
    });
    expect(checkboxes.map((cb) => cb.getAttribute("aria-label"))).toEqual([
      "Select stream stream-2",
      "Select stream stream-1",
    ]);

    expect(screen.getByTestId("streams-sort-announcement")).toHaveTextContent(
      "Sorted by Start time (newest first, then ID). 2 streams in stable order.",
    );
  });

  it("preserves selected row state across sort changes and allows completing or abandoning via keyboard", async () => {
    const user = userEvent.setup();
    const streams = [
      makeStream("stream-a", { startAt: 1700000500 }),
      makeStream("stream-b", { startAt: 1700000500 }),
    ];

    const { rerender } = render(
      <StreamsTable
        {...baseProps}
        streams={streams}
        filters={{ sort: "startAt_asc" }}
      />,
    );

    const rowBCheckbox = screen.getByRole("checkbox", {
      name: "Select stream stream-b",
    });
    await user.click(rowBCheckbox);

    const rowB = rowBCheckbox.closest("tr");
    expect(rowB).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("bulk-selection-count")).toHaveTextContent(
      "1 stream selected",
    );

    // Re-render with updated sort while selection is active
    rerender(
      <StreamsTable
        {...baseProps}
        streams={streams}
        filters={{ sort: "startAt_desc" }}
      />,
    );

    expect(
      screen.getByRole("checkbox", { name: "Select stream stream-b" }),
    ).toBeChecked();
    expect(screen.getByTestId("bulk-action-bar")).toBeInTheDocument();

    // Abandon selection via Escape key
    fireEvent.keyDown(screen.getByTestId("streams-table-scroll"), {
      key: "Escape",
    });
    expect(screen.queryByTestId("bulk-action-bar")).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Select stream stream-b" }),
    ).not.toBeChecked();
  });
});
