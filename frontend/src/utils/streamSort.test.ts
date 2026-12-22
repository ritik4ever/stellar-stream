import { describe, it, expect } from "vitest";
import {
  STREAM_SORT_STABILITY_RULE,
  describeStreamSort,
  isStreamSortKey,
  sortStreamsStable,
  startTimeTieInfo,
} from "./streamSort";

type Row = { id: string; startAt: number; createdAt: number };

const row = (id: string, startAt: number, createdAt: number): Row => ({ id, startAt, createdAt });

const ids = (rows: Row[]) => rows.map((r) => r.id);

describe("sortStreamsStable (SSB-2026-336)", () => {
  const early = row("stream-early", 1_700_000_000, 1_699_000_000);
  const late = row("stream-late", 1_700_100_000, 1_699_000_000);
  // Same start time: tieB was created first, so it leads even though its ID sorts later.
  const tieA = row("stream-a", 1_700_050_000, 1_699_500_200);
  const tieB = row("stream-b", 1_700_050_000, 1_699_500_100);
  // Same start time and same createdAt as tieA: falls back to stream ID.
  const tieC = row("stream-c", 1_700_050_000, 1_699_500_200);

  it("sorts by stream ID by default key 'id' (unchanged behaviour)", () => {
    expect(ids(sortStreamsStable([late, tieC, early, tieA, tieB], "id"))).toEqual([
      "stream-a",
      "stream-b",
      "stream-c",
      "stream-early",
      "stream-late",
    ]);
  });

  it("orders start-time ties by createdAt, then id, when sorting earliest first", () => {
    expect(ids(sortStreamsStable([late, tieC, early, tieA, tieB], "startAsc"))).toEqual([
      "stream-early",
      "stream-b",
      "stream-a",
      "stream-c",
      "stream-late",
    ]);
  });

  it("keeps the same tie order when sorting latest first (ties never flip)", () => {
    expect(ids(sortStreamsStable([late, tieC, early, tieA, tieB], "startDesc"))).toEqual([
      "stream-late",
      "stream-b",
      "stream-a",
      "stream-c",
      "stream-early",
    ]);
  });

  it("is independent of input order", () => {
    const inputs: Row[][] = [
      [tieA, tieB, tieC],
      [tieC, tieB, tieA],
      [tieB, tieC, tieA],
      [tieC, tieA, tieB],
    ];
    for (const key of ["startAsc", "startDesc", "id"] as const) {
      const results = inputs.map((input) => ids(sortStreamsStable(input, key)));
      for (const result of results) {
        expect(result).toEqual(results[0]);
      }
    }
  });

  it("returns a new array and does not mutate the input", () => {
    const input = [tieC, early, tieA];
    const snapshot = [...input];
    const result = sortStreamsStable(input, "startAsc");
    expect(result).not.toBe(input);
    expect(input).toEqual(snapshot);
  });
});

describe("startTimeTieInfo", () => {
  it("reports position and size only for rows that share a start time", () => {
    const sorted = sortStreamsStable(
      [row("solo", 10, 1), row("tie-2", 20, 2), row("tie-1", 20, 1)],
      "startAsc",
    );
    const info = startTimeTieInfo(sorted);

    expect(info.has("solo")).toBe(false);
    expect(info.get("tie-1")).toEqual({ position: 1, size: 2, groupIds: ["tie-1", "tie-2"] });
    expect(info.get("tie-2")).toEqual({ position: 2, size: 2, groupIds: ["tie-1", "tie-2"] });
  });

  it("returns an empty map when no start times are shared", () => {
    expect(startTimeTieInfo([row("a", 1, 1), row("b", 2, 1)]).size).toBe(0);
  });
});

describe("describeStreamSort", () => {
  const tied = [row("stream-b", 50, 1), row("stream-a", 50, 2), row("stream-z", 10, 1)];

  it("returns the constant rule for the default ID sort", () => {
    expect(describeStreamSort(sortStreamsStable(tied, "id"), "id")).toBe(
      STREAM_SORT_STABILITY_RULE,
    );
  });

  it("returns the constant rule when no visible rows share a start time", () => {
    const untied = [row("a", 1, 1), row("b", 2, 1)];
    expect(describeStreamSort(sortStreamsStable(untied, "startAsc"), "startAsc")).toBe(
      STREAM_SORT_STABILITY_RULE,
    );
  });

  it("names tied streams in the order they are shown", () => {
    expect(describeStreamSort(sortStreamsStable(tied, "startDesc"), "startDesc")).toBe(
      `${STREAM_SORT_STABILITY_RULE} stream-b and stream-a share a start time and are shown in that order.`,
    );
  });
});

describe("isStreamSortKey", () => {
  it("accepts known keys only", () => {
    expect(isStreamSortKey("id")).toBe(true);
    expect(isStreamSortKey("startAsc")).toBe(true);
    expect(isStreamSortKey("startDesc")).toBe(true);
    expect(isStreamSortKey("status")).toBe(false);
  });
});
