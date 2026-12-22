import { describe, expect, it } from "vitest";
import type { Stream } from "../types/stream";
import {
  DEFAULT_STREAM_SORT,
  compareStreams,
  describeStreamSort,
  nextStreamSort,
  parseStreamSort,
  sortStreams,
  streamSortKey,
  toApiSortParams,
} from "./streamSort";

function makeStream(id: string, overrides: Partial<Stream> = {}): Stream {
  return {
    id,
    sender: "G_SENDER",
    recipient: "G_RECIPIENT",
    assetCode: "USDC",
    totalAmount: 100,
    durationSeconds: 3600,
    startAt: 1000,
    createdAt: 900,
    progress: {
      status: "active",
      ratePerSecond: 1,
      elapsedSeconds: 100,
      vestedAmount: 10,
      remainingAmount: 90,
      percentComplete: 50,
    },
    ...overrides,
  };
}

describe("parseStreamSort", () => {
  it("falls back to ID ascending for empty or unknown values", () => {
    expect(parseStreamSort()).toEqual(DEFAULT_STREAM_SORT);
    expect(parseStreamSort("bogus", "desc")).toEqual(DEFAULT_STREAM_SORT);
    expect(parseStreamSort("", "sideways")).toEqual(DEFAULT_STREAM_SORT);
  });

  it("normalizes field aliases and casing", () => {
    expect(parseStreamSort("amount", "desc")).toEqual({
      field: "totalAmount",
      direction: "desc",
    });
    expect(parseStreamSort("startDate", "asc")).toEqual({
      field: "startAt",
      direction: "asc",
    });
    expect(parseStreamSort("DurationSeconds")).toEqual({
      field: "durationSeconds",
      direction: "desc",
    });
  });

  it("supports inline directions and explicit order overrides", () => {
    expect(parseStreamSort("durationSeconds:asc")).toEqual({
      field: "durationSeconds",
      direction: "asc",
    });
    expect(parseStreamSort("durationSeconds:asc", "desc")).toEqual({
      field: "durationSeconds",
      direction: "desc",
    });
  });

  it("uses backend-matching descending defaults for server sort fields", () => {
    expect(parseStreamSort("createdAt")).toEqual({
      field: "createdAt",
      direction: "desc",
    });
    expect(parseStreamSort("id")).toEqual({
      field: "id",
      direction: "asc",
    });
  });
});

describe("toApiSortParams", () => {
  it("forwards backend-supported sort fields with direction", () => {
    expect(
      toApiSortParams({ field: "durationSeconds", direction: "asc" }),
    ).toEqual({ sort: "durationSeconds", order: "asc" });
    expect(
      toApiSortParams({ field: "totalAmount", direction: "desc" }),
    ).toEqual({ sort: "totalAmount", order: "desc" });
  });

  it("omits client-only sort fields so the API never receives an invalid enum", () => {
    expect(toApiSortParams({ field: "id", direction: "asc" })).toEqual({});
    expect(toApiSortParams({ field: "status", direction: "desc" })).toEqual({});
    expect(
      toApiSortParams({ field: "percentComplete", direction: "desc" }),
    ).toEqual({});
  });
});

describe("sortStreams", () => {
  it("sorts by the selected field and reverses only the primary comparison", () => {
    const streams = [
      makeStream("b", { durationSeconds: 100 }),
      makeStream("a", { durationSeconds: 300 }),
      makeStream("c", { durationSeconds: 200 }),
    ];

    expect(
      sortStreams(streams, { field: "durationSeconds", direction: "asc" }).map(
        (stream) => stream.id,
      ),
    ).toEqual(["b", "c", "a"]);
    expect(
      sortStreams(streams, { field: "durationSeconds", direction: "desc" }).map(
        (stream) => stream.id,
      ),
    ).toEqual(["a", "c", "b"]);
  });

  it("breaks ties by ascending ID in both directions, matching the backend", () => {
    const tied = [
      makeStream("stream-c", { durationSeconds: 60 }),
      makeStream("stream-a", { durationSeconds: 60 }),
      makeStream("stream-b", { durationSeconds: 60 }),
    ];

    expect(
      sortStreams(tied, { field: "durationSeconds", direction: "asc" }).map(
        (stream) => stream.id,
      ),
    ).toEqual(["stream-a", "stream-b", "stream-c"]);
    expect(
      sortStreams(tied, { field: "durationSeconds", direction: "desc" }).map(
        (stream) => stream.id,
      ),
    ).toEqual(["stream-a", "stream-b", "stream-c"]);
  });

  it("does not mutate the input array and is deterministic across calls", () => {
    const streams = [
      makeStream("z", { createdAt: 10 }),
      makeStream("a", { createdAt: 20 }),
      makeStream("m", { createdAt: 10 }),
    ];
    const originalOrder = streams.map((stream) => stream.id);
    const sort = { field: "createdAt" as const, direction: "desc" as const };

    const first = sortStreams(streams, sort);
    const second = sortStreams(streams, sort);

    expect(first.map((stream) => stream.id)).toEqual(["a", "m", "z"]);
    expect(second.map((stream) => stream.id)).toEqual(["a", "m", "z"]);
    expect(streams.map((stream) => stream.id)).toEqual(originalOrder);
  });

  it("orders statuses deterministically", () => {
    const streams = [
      makeStream("1", {
        progress: { ...makeStream("1").progress, status: "completed" },
      }),
      makeStream("2", {
        progress: { ...makeStream("2").progress, status: "active" },
      }),
      makeStream("3", {
        progress: { ...makeStream("3").progress, status: "paused" },
      }),
      makeStream("4", {
        progress: { ...makeStream("4").progress, status: "scheduled" },
      }),
    ];

    expect(
      sortStreams(streams, { field: "status", direction: "asc" }).map(
        (stream) => stream.progress.status,
      ),
    ).toEqual(["active", "scheduled", "paused", "completed"]);
  });

  it("compares numeric NaN values after finite values without throwing", () => {
    const a = makeStream("a", { durationSeconds: Number.NaN });
    const b = makeStream("b", { durationSeconds: 10 });
    const sort = { field: "durationSeconds" as const, direction: "asc" as const };

    expect(compareStreams(a, b, sort)).toBeGreaterThan(0);
    expect(compareStreams(b, a, sort)).toBeLessThan(0);
  });
});

describe("sort header helpers", () => {
  it("cycles ascending, descending, then back to the default ID sort", () => {
    const first = nextStreamSort(DEFAULT_STREAM_SORT, "status");
    expect(first).toEqual({ field: "status", direction: "asc" });

    const second = nextStreamSort(first, "status");
    expect(second).toEqual({ field: "status", direction: "desc" });

    const third = nextStreamSort(second, "status");
    expect(third).toEqual(DEFAULT_STREAM_SORT);
  });

  it("builds stable keys and readable descriptions", () => {
    expect(
      streamSortKey({ field: "percentComplete", direction: "desc" }),
    ).toBe("percentComplete:desc");
    expect(
      describeStreamSort({ field: "durationSeconds", direction: "asc" }),
    ).toBe("Duration (ascending)");
  });
});
