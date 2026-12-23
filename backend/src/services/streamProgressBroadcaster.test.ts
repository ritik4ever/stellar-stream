import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listStreams: vi.fn(),
  calculateProgress: vi.fn(),
  nowInSeconds: vi.fn(() => 1_000),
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

vi.mock("../logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runBroadcastCycle } from "./streamProgressBroadcaster";

describe("runBroadcastCycle", () => {
  beforeEach(() => {
    mocks.listStreams.mockReset();
    mocks.calculateProgress.mockReset();
    mocks.nowInSeconds.mockReset().mockReturnValue(1_000);
    mocks.broadcastStreamProgress.mockReset();
  });

  it("broadcasts calculated progress for each active stream at one shared timestamp", async () => {
    const active = { id: "stream-1", status: "active" };
    mocks.listStreams.mockReturnValue([active]);
    mocks.calculateProgress.mockReturnValue({
      vestedAmount: 125,
      percentComplete: 12.5,
    });

    await runBroadcastCycle();

    expect(mocks.listStreams).toHaveBeenCalledWith(false);
    expect(mocks.calculateProgress).toHaveBeenCalledWith(active, 1_000);
    expect(mocks.broadcastStreamProgress).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastStreamProgress).toHaveBeenCalledWith(
      "stream-1",
      125,
      12.5,
    );
  });

  it("does not broadcast when no streams are active", async () => {
    mocks.listStreams.mockReturnValue([]);

    await runBroadcastCycle();

    expect(mocks.calculateProgress).not.toHaveBeenCalled();
    expect(mocks.broadcastStreamProgress).not.toHaveBeenCalled();
  });
});
