import { describe, expect, it } from "vitest";
import {
  isStaleProgressUpdate,
  ProgressBroadcastOrdering,
} from "./progressBroadcastOrdering";

describe("progressBroadcastOrdering", () => {
  describe("isStaleProgressUpdate", () => {
    it("accepts the first update for a stream", () => {
      expect(
        isStaleProgressUpdate(undefined, {
          timestamp: 1000,
          vestedAmount: 0,
          percentComplete: 0,
        }),
      ).toBe(false);
    });

    it("accepts newer timestamps with non-decreasing progress", () => {
      expect(
        isStaleProgressUpdate(
          { timestamp: 1000, vestedAmount: 100, percentComplete: 10 },
          { timestamp: 1005, vestedAmount: 250, percentComplete: 25 },
        ),
      ).toBe(false);
    });

    it("rejects older timestamps even when progress is equal", () => {
      expect(
        isStaleProgressUpdate(
          { timestamp: 1005, vestedAmount: 250, percentComplete: 25 },
          { timestamp: 1000, vestedAmount: 250, percentComplete: 25 },
        ),
      ).toBe(true);
    });

    it("rejects lower vested amount or percent complete", () => {
      expect(
        isStaleProgressUpdate(
          { timestamp: 1005, vestedAmount: 250, percentComplete: 25 },
          { timestamp: 1010, vestedAmount: 200, percentComplete: 25 },
        ),
      ).toBe(true);
      expect(
        isStaleProgressUpdate(
          { timestamp: 1005, vestedAmount: 250, percentComplete: 25 },
          { timestamp: 1010, vestedAmount: 250, percentComplete: 20 },
        ),
      ).toBe(true);
    });

    it("resolves equal timestamps deterministically by progress", () => {
      const higher = { timestamp: 1000, vestedAmount: 400, percentComplete: 40 };
      const lower = { timestamp: 1000, vestedAmount: 200, percentComplete: 20 };

      expect(isStaleProgressUpdate(lower, higher)).toBe(false);
      expect(isStaleProgressUpdate(higher, lower)).toBe(true);
      expect(isStaleProgressUpdate(higher, higher)).toBe(true);
    });
  });

  describe("ProgressBroadcastOrdering", () => {
    it("tracks ordering independently per stream", () => {
      const ordering = new ProgressBroadcastOrdering();

      expect(
        ordering.shouldBroadcast("stream-a", {
          timestamp: 1000,
          vestedAmount: 500,
          percentComplete: 50,
        }),
      ).toBe(true);
      expect(
        ordering.shouldBroadcast("stream-b", {
          timestamp: 1000,
          vestedAmount: 100,
          percentComplete: 10,
        }),
      ).toBe(true);
      expect(
        ordering.shouldBroadcast("stream-a", {
          timestamp: 1005,
          vestedAmount: 400,
          percentComplete: 40,
        }),
      ).toBe(false);
      expect(
        ordering.shouldBroadcast("stream-b", {
          timestamp: 1005,
          vestedAmount: 200,
          percentComplete: 20,
        }),
      ).toBe(true);
    });

    it("clears ordering state on reset", () => {
      const ordering = new ProgressBroadcastOrdering();
      const high = { timestamp: 1000, vestedAmount: 900, percentComplete: 90 };

      expect(ordering.shouldBroadcast("stream-a", high)).toBe(true);
      ordering.reset();
      expect(
        ordering.shouldBroadcast("stream-a", {
          timestamp: 900,
          vestedAmount: 100,
          percentComplete: 10,
        }),
      ).toBe(true);
    });
  });
});
