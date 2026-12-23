import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listStreams: vi.fn(),
  calculateProgress: vi.fn(),
  nowInSeconds: vi.fn(),
  broadcastStreamProgress: vi.fn(),
}));

vi.mock("./streamStore", () => ({
  listStreams: mocks.listStreams,
  calculateProgress: mocks.calculateProgress,
  nowInSeconds: mocks.nowInSeconds,
}));

vi.mock("./websocket", () => ({
  broadcastStreamProgress: mocks.broadcastStreamProgress,
}));

import {
  resetStreamProgressBroadcasterState,
  runBroadcastCycle,
} from "./streamProgressBroadcaster";

const stream = { id: "stream-1" } as any;

describe("streamProgressBroadcaster ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStreamProgressBroadcasterState();
    mocks.listStreams.mockReturnValue([stream]);
  });

  it("broadcasts two increasing updates that share the same timestamp", async () => {
    mocks.nowInSeconds.mockReturnValue(1000);
    mocks.calculateProgress
      .mockReturnValueOnce({ vestedAmount: 100, percentComplete: 10 })
      .mockReturnValueOnce({ vestedAmount: 200, percentComplete: 20 });

    await runBroadcastCycle();
    await runBroadcastCycle();

    expect(mocks.broadcastStreamProgress).toHaveBeenCalledTimes(2);
    expect(mocks.broadcastStreamProgress).toHaveBeenNthCalledWith(
      1,
      "stream-1",
      100,
      10,
      { timestamp: 1000000 },
    );
    expect(mocks.broadcastStreamProgress).toHaveBeenNthCalledWith(
      2,
      "stream-1",
      200,
      20,
      { timestamp: 1000000 },
    );
  });

  it("skips a stale replay with an older timestamp", async () => {
    mocks.nowInSeconds.mockReturnValueOnce(2000).mockReturnValueOnce(1000);
    mocks.calculateProgress
      .mockReturnValueOnce({ vestedAmount: 400, percentComplete: 40 })
      .mockReturnValueOnce({ vestedAmount: 100, percentComplete: 10 });

    await runBroadcastCycle();
    await runBroadcastCycle();

    expect(mocks.broadcastStreamProgress).toHaveBeenCalledTimes(1);
  });

  it("skips regressed progress even when the timestamp is newer", async () => {
    mocks.nowInSeconds.mockReturnValueOnce(1000).mockReturnValueOnce(2000);
    mocks.calculateProgress
      .mockReturnValueOnce({ vestedAmount: 400, percentComplete: 40 })
      .mockReturnValueOnce({ vestedAmount: 300, percentComplete: 30 });

    await runBroadcastCycle();
    await runBroadcastCycle();

    expect(mocks.broadcastStreamProgress).toHaveBeenCalledTimes(1);
  });

  it("skips duplicate updates with the same timestamp and progress", async () => {
    mocks.nowInSeconds.mockReturnValue(1000);
    mocks.calculateProgress.mockReturnValue({
      vestedAmount: 100,
      percentComplete: 10,
    });

    await runBroadcastCycle();
    await runBroadcastCycle();

    expect(mocks.broadcastStreamProgress).toHaveBeenCalledTimes(1);
  });
});
