import { describe, expect, it } from "vitest";
import { isNewerProgressUpdate } from "./progressOrdering";

describe("isNewerProgressUpdate", () => {
  it("accepts the first update when no prior ordering exists", () => {
    expect(isNewerProgressUpdate({ timestamp: 100, sequence: 1 }, undefined)).toBe(true);
  });

  it("orders by timestamp when timestamps differ", () => {
    expect(
      isNewerProgressUpdate({ timestamp: 200, sequence: 1 }, { timestamp: 100, sequence: 9 }),
    ).toBe(true);
    expect(
      isNewerProgressUpdate({ timestamp: 100, sequence: 9 }, { timestamp: 200, sequence: 1 }),
    ).toBe(false);
  });

  it("uses sequence to order two updates with the same timestamp", () => {
    expect(
      isNewerProgressUpdate({ timestamp: 100, sequence: 2 }, { timestamp: 100, sequence: 1 }),
    ).toBe(true);
    expect(
      isNewerProgressUpdate({ timestamp: 100, sequence: 1 }, { timestamp: 100, sequence: 2 }),
    ).toBe(false);
  });

  it("rejects duplicate updates with the same timestamp and sequence", () => {
    expect(
      isNewerProgressUpdate({ timestamp: 100, sequence: 2 }, { timestamp: 100, sequence: 2 }),
    ).toBe(false);
  });

  it("rejects same-timestamp updates that have no sequence tie-breaker", () => {
    expect(isNewerProgressUpdate({ timestamp: 100 }, { timestamp: 100 })).toBe(false);
    expect(
      isNewerProgressUpdate({ timestamp: 100 }, { timestamp: 100, sequence: 1 }),
    ).toBe(false);
  });

  it("falls back to sequence when timestamps are missing", () => {
    expect(isNewerProgressUpdate({ sequence: 3 }, { sequence: 2 })).toBe(true);
    expect(isNewerProgressUpdate({ sequence: 2 }, { sequence: 3 })).toBe(false);
  });

  it("keeps accepting legacy updates that carry no ordering metadata", () => {
    expect(isNewerProgressUpdate({}, {})).toBe(true);
  });
});
