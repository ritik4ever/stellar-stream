import { describe, expect, it } from "vitest";
import { createProgressOrderTracker } from "./streamProgressOrder";

describe("streamProgressOrder", () => {
  it("accepts monotonic updates in order", () => {
    const tracker = createProgressOrderTracker();

    const first = tracker.consider("stream-1", {
      timestamp: 1000,
      vestedAmount: 100,
      percentComplete: 10,
    });
    const second = tracker.consider("stream-1", {
      timestamp: 2000,
      vestedAmount: 200,
      percentComplete: 20,
    });

    expect(first?.sequence).toBe(1);
    expect(second?.sequence).toBe(2);
    expect(tracker.getLastAccepted("stream-1")).toEqual(second);
  });

  it("accepts increasing updates that share the same timestamp", () => {
    const tracker = createProgressOrderTracker();

    const first = tracker.consider("stream-1", {
      timestamp: 1000,
      vestedAmount: 100,
      percentComplete: 10,
    });
    const second = tracker.consider("stream-1", {
      timestamp: 1000,
      vestedAmount: 150,
      percentComplete: 15,
    });

    expect(first?.sequence).toBe(1);
    expect(second?.sequence).toBe(2);
    expect(second?.timestamp).toBe(1000);
  });

  it("rejects stale timestamps even if progress is higher", () => {
    const tracker = createProgressOrderTracker();
    tracker.consider("stream-1", {
      timestamp: 2000,
      vestedAmount: 100,
      percentComplete: 10,
    });

    expect(
      tracker.consider("stream-1", {
        timestamp: 1000,
        vestedAmount: 200,
        percentComplete: 20,
      }),
    ).toBeNull();
  });

  it("rejects regressed progress and duplicate replays", () => {
    const tracker = createProgressOrderTracker();
    tracker.consider("stream-1", {
      timestamp: 1000,
      vestedAmount: 200,
      percentComplete: 20,
    });

    expect(
      tracker.consider("stream-1", {
        timestamp: 2000,
        vestedAmount: 150,
        percentComplete: 15,
      }),
    ).toBeNull();
    expect(
      tracker.consider("stream-1", {
        timestamp: 1000,
        vestedAmount: 200,
        percentComplete: 20,
      }),
    ).toBeNull();
  });

  it("tracks ordering independently per stream", () => {
    const tracker = createProgressOrderTracker();
    tracker.consider("stream-1", {
      timestamp: 2000,
      vestedAmount: 200,
      percentComplete: 20,
    });

    const other = tracker.consider("stream-2", {
      timestamp: 1000,
      vestedAmount: 50,
      percentComplete: 5,
    });

    expect(other?.sequence).toBe(1);
  });
});
