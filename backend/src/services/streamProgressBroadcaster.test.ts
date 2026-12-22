import { beforeEach, describe, expect, it, vi } from "vitest";

const listStreamsMock = vi.hoisted(() => vi.fn());
const calculateProgressMock = vi.hoisted(() => vi.fn());
const nowInSecondsMock = vi.hoisted(() => vi.fn());
const broadcastStreamProgressMock = vi.hoisted(() => vi.fn());
const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./streamStore", () => ({
  listStreams: listStreamsMock,
  calculateProgress: calculateProgressMock,
  nowInSeconds: nowInSecondsMock,
}));

vi.mock("./websocket", () => ({
  broadcastStreamProgress: broadcastStreamProgressMock,
}));

vi.mock("../logger", () => ({
  logger: loggerMock,
}));

import {
  resetStreamProgressBroadcaster,
  runStreamProgressBroadcastCycle,
} from "./streamProgressBroadcaster";

const progressByStream = new Map<
  string,
  { vestedAmount: number; percentComplete: number }
>();

function setProgress(
  streamId: string,
  vestedAmount: number,
  percentComplete: number,
): void {
  progressByStream.set(streamId, { vestedAmount, percentComplete });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStreamProgressBroadcaster();
  progressByStream.clear();
  listStreamsMock.mockReturnValue([{ id: "stream-a" }, { id: "stream-b" }]);
  calculateProgressMock.mockImplementation((stream: { id: string }) => {
    const progress = progressByStream.get(stream.id);
    if (!progress) {
      throw new Error(`No progress fixture for ${stream.id}`);
    }
    return progress;
  });
});

describe("streamProgressBroadcaster ordering", () => {
  it("broadcasts monotonically increasing progress per stream", async () => {
    setProgress("stream-a", 100, 10);
    setProgress("stream-b", 50, 5);
    nowInSecondsMock.mockReturnValue(1000);
    await runStreamProgressBroadcastCycle();

    setProgress("stream-a", 250, 25);
    setProgress("stream-b", 75, 7.5);
    nowInSecondsMock.mockReturnValue(1005);
    await runStreamProgressBroadcastCycle();

    expect(broadcastStreamProgressMock.mock.calls).toEqual([
      ["stream-a", 100, 10],
      ["stream-b", 50, 5],
      ["stream-a", 250, 25],
      ["stream-b", 75, 7.5],
    ]);
  });

  it("drops regressed progress even when the broadcast timestamp advances", async () => {
    setProgress("stream-a", 500, 50);
    setProgress("stream-b", 200, 20);
    nowInSecondsMock.mockReturnValue(1000);
    await runStreamProgressBroadcastCycle();

    setProgress("stream-a", 400, 40);
    setProgress("stream-b", 200, 20);
    nowInSecondsMock.mockReturnValue(1005);
    await runStreamProgressBroadcastCycle();

    expect(broadcastStreamProgressMock.mock.calls).toEqual([
      ["stream-a", 500, 50],
      ["stream-b", 200, 20],
      ["stream-b", 200, 20],
    ]);
  });

  it("orders two updates with the same timestamp deterministically", async () => {
    nowInSecondsMock.mockReturnValue(2000);

    setProgress("stream-a", 200, 20);
    setProgress("stream-b", 900, 90);
    await runStreamProgressBroadcastCycle();

    // Higher progress is accepted for stream-a; lower progress is dropped for stream-b.
    setProgress("stream-a", 450, 45);
    setProgress("stream-b", 300, 30);
    await runStreamProgressBroadcastCycle();

    // Identical same-timestamp update is treated as a duplicate.
    await runStreamProgressBroadcastCycle();

    const streamACalls = broadcastStreamProgressMock.mock.calls.filter(
      ([streamId]) => streamId === "stream-a",
    );
    const streamBCalls = broadcastStreamProgressMock.mock.calls.filter(
      ([streamId]) => streamId === "stream-b",
    );

    expect(streamACalls).toEqual([
      ["stream-a", 200, 20],
      ["stream-a", 450, 45],
    ]);
    expect(streamBCalls).toEqual([["stream-b", 900, 90]]);
  });

  it("rejects a stale update replayed after state moves forward", async () => {
    setProgress("stream-a", 600, 60);
    setProgress("stream-b", 100, 10);
    nowInSecondsMock.mockReturnValue(3000);
    await runStreamProgressBroadcastCycle();

    // Simulate a reconnect replaying a stale update with an older timestamp.
    setProgress("stream-a", 300, 30);
    setProgress("stream-b", 100, 10);
    nowInSecondsMock.mockReturnValue(2990);
    await runStreamProgressBroadcastCycle();

    // Simulate replaying a lower snapshot with the same timestamp.
    setProgress("stream-a", 400, 40);
    nowInSecondsMock.mockReturnValue(3000);
    await runStreamProgressBroadcastCycle();

    setProgress("stream-a", 700, 70);
    setProgress("stream-b", 200, 20);
    nowInSecondsMock.mockReturnValue(3005);
    await runStreamProgressBroadcastCycle();

    const streamACalls = broadcastStreamProgressMock.mock.calls.filter(
      ([streamId]) => streamId === "stream-a",
    );
    expect(streamACalls).toEqual([
      ["stream-a", 600, 60],
      ["stream-a", 700, 70],
    ]);
  });
});
