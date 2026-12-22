import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockListStreams,
  mockCalculateProgress,
  mockNowInSeconds,
  mockBroadcastStreamProgress,
} = vi.hoisted(() => ({
  mockListStreams: vi.fn(),
  mockCalculateProgress: vi.fn(),
  mockNowInSeconds: vi.fn(),
  mockBroadcastStreamProgress: vi.fn(),
}));

vi.mock("./streamStore", () => ({
  listStreams: mockListStreams,
  calculateProgress: mockCalculateProgress,
  nowInSeconds: mockNowInSeconds,
}));

vi.mock("./websocket", () => ({
  broadcastStreamProgress: mockBroadcastStreamProgress,
}));

import {
  runBroadcastCycle,
  startStreamProgressBroadcaster,
  stopStreamProgressBroadcaster,
  resetStreamProgressBroadcasterState,
} from "./streamProgressBroadcaster";

describe("streamProgressBroadcaster ordering & recovery (#1708)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetStreamProgressBroadcasterState();
  });

  afterEach(() => {
    stopStreamProgressBroadcaster();
    vi.useRealTimers();
  });

  it("emits monotonic sequence numbers and deduplicates identical progress across cycles", async () => {
    mockListStreams.mockReturnValue([{ id: "stream-1" }]);
    mockNowInSeconds
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(105)
      .mockReturnValueOnce(110);
    mockCalculateProgress
      .mockReturnValueOnce({ vestedAmount: 25, percentComplete: 25 })
      .mockReturnValueOnce({ vestedAmount: 25, percentComplete: 25 })
      .mockReturnValueOnce({ vestedAmount: 50, percentComplete: 50 });

    await runBroadcastCycle();
    await runBroadcastCycle();
    await runBroadcastCycle();

    expect(mockBroadcastStreamProgress).toHaveBeenCalledTimes(2);
    expect(mockBroadcastStreamProgress).toHaveBeenNthCalledWith(1, "stream-1", 25, 25, 1);
    expect(mockBroadcastStreamProgress).toHaveBeenNthCalledWith(2, "stream-1", 50, 50, 2);
  });

  it("ignores stale or regressed updates replayed after restart without dropping new committed progress", async () => {
    mockListStreams.mockReturnValue([{ id: "stream-1" }]);

    // Cycle 1 before interruption
    mockNowInSeconds.mockReturnValueOnce(200);
    mockCalculateProgress.mockReturnValueOnce({ vestedAmount: 60, percentComplete: 60 });
    await runBroadcastCycle();

    expect(mockBroadcastStreamProgress).toHaveBeenCalledTimes(1);
    expect(mockBroadcastStreamProgress).toHaveBeenLastCalledWith("stream-1", 60, 60, 1);

    // Simulate interruption and restart
    stopStreamProgressBroadcaster();
    startStreamProgressBroadcaster(1000);

    // Reconnect replays stale timestamp / regressed vestedAmount and identical snapshot
    mockNowInSeconds
      .mockReturnValueOnce(190) // older timestamp
      .mockReturnValueOnce(205) // newer timestamp but regressed amount
      .mockReturnValueOnce(210) // identical committed progress
      .mockReturnValueOnce(215); // new committed progress
    mockCalculateProgress
      .mockReturnValueOnce({ vestedAmount: 50, percentComplete: 50 })
      .mockReturnValueOnce({ vestedAmount: 55, percentComplete: 55 })
      .mockReturnValueOnce({ vestedAmount: 60, percentComplete: 60 })
      .mockReturnValueOnce({ vestedAmount: 80, percentComplete: 80 });

    await vi.advanceTimersByTimeAsync(4000);

    expect(mockBroadcastStreamProgress).toHaveBeenCalledTimes(2);
    expect(mockBroadcastStreamProgress).toHaveBeenNthCalledWith(2, "stream-1", 80, 80, 2);
  });

  it("aborts an interrupted cycle mid-flight so delayed stale streams do not emit after restart", async () => {
    mockListStreams.mockReturnValue([{ id: "stream-1" }, { id: "stream-2" }]);
    mockNowInSeconds.mockReturnValue(300);

    let callCount = 0;
    mockCalculateProgress.mockImplementation((stream: { id: string }) => {
      callCount += 1;
      if (callCount === 1) {
        // Simulate stop/restart interrupting the cycle after the first stream
        stopStreamProgressBroadcaster();
      }
      return { vestedAmount: 10, percentComplete: 10, streamId: stream.id };
    });

    await runBroadcastCycle();

    // Only stream-1 (before interruption) was processed; stream-2 was aborted cleanly
    expect(mockBroadcastStreamProgress).toHaveBeenCalledTimes(1);
    expect(mockBroadcastStreamProgress).toHaveBeenCalledWith("stream-1", 10, 10, 1);

    // After restart, stream-2 still receives its committed update without being dropped
    mockNowInSeconds.mockReturnValue(305);
    mockCalculateProgress.mockImplementation((stream: { id: string }) =>
      stream.id === "stream-1"
        ? { vestedAmount: 10, percentComplete: 10 }
        : { vestedAmount: 20, percentComplete: 20 },
    );

    startStreamProgressBroadcaster(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(mockBroadcastStreamProgress).toHaveBeenCalledTimes(2);
    expect(mockBroadcastStreamProgress).toHaveBeenNthCalledWith(2, "stream-2", 20, 20, 1);
  });
});
