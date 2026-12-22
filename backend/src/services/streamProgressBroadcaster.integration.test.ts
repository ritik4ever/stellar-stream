import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, Server as HttpServer } from "http";
import { AddressInfo } from "net";
import WebSocket from "ws";

const listStreamsMock = vi.hoisted(() => vi.fn());
const calculateProgressMock = vi.hoisted(() => vi.fn());
const nowInSecondsMock = vi.hoisted(() => vi.fn());

vi.mock("./streamStore", () => ({
  listStreams: listStreamsMock,
  calculateProgress: calculateProgressMock,
  nowInSeconds: nowInSecondsMock,
}));

import { initWebSocket } from "./websocket";
import {
  resetStreamProgressBroadcaster,
  runStreamProgressBroadcastCycle,
} from "./streamProgressBroadcaster";

interface ReceivedProgress {
  type: string;
  streamId: string;
  vestedAmount: number;
  percentComplete: number;
  timestamp: number;
}

const STREAM_ID = "stream-ordering-e2e";

function createTestServer(): Promise<{ server: HttpServer; url: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    initWebSocket(server);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `ws://127.0.0.1:${port}/api/ws` });
    });
    server.once("error", reject);
  });
}

function connectClient(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function subscribeToStream(ws: WebSocket, streamId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`subscribe ack for ${streamId} not received`));
    }, 1000);

    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === "subscribed" && msg.streamId === streamId) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve();
      }
    };

    ws.on("message", onMessage);
    ws.send(JSON.stringify({ type: "subscribe", streamId }), (err) => {
      if (err) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        reject(err);
      }
    });
  });
}

function collectProgress(ws: WebSocket, durationMs: number): Promise<ReceivedProgress[]> {
  return new Promise((resolve) => {
    const received: ReceivedProgress[] = [];
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString()) as ReceivedProgress;
      if (msg.type === "stream_progress") {
        received.push(msg);
      }
    };
    ws.on("message", onMessage);
    setTimeout(() => {
      ws.off("message", onMessage);
      resolve(received);
    }, durationMs);
  });
}

function closeClient(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once("close", () => resolve());
    ws.close();
  });
}

function stopServer(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("streamProgressBroadcaster end-to-end ordering", () => {
  let server: HttpServer;
  let wsUrl: string;
  let client: WebSocket;

  beforeEach(async () => {
    resetStreamProgressBroadcaster();
    listStreamsMock.mockReturnValue([{ id: STREAM_ID }]);
    ({ server, url: wsUrl } = await createTestServer());
    client = await connectClient(wsUrl);
    await subscribeToStream(client, STREAM_ID);
  });

  afterEach(async () => {
    await closeClient(client);
    await stopServer(server);
  });

  it("emits monotonic progress through WebSocket for same-timestamp and stale updates", async () => {
    const received = collectProgress(client, 300);

    // First update at timestamp 2000.
    nowInSecondsMock.mockReturnValue(2000);
    calculateProgressMock.mockReturnValue({ vestedAmount: 200, percentComplete: 20 });
    await runStreamProgressBroadcastCycle();

    // Same timestamp, higher progress: accepted.
    calculateProgressMock.mockReturnValue({ vestedAmount: 350, percentComplete: 35 });
    await runStreamProgressBroadcastCycle();

    // Same timestamp, lower progress: dropped.
    calculateProgressMock.mockReturnValue({ vestedAmount: 300, percentComplete: 30 });
    await runStreamProgressBroadcastCycle();

    // Older timestamp (stale replay): dropped.
    nowInSecondsMock.mockReturnValue(1990);
    calculateProgressMock.mockReturnValue({ vestedAmount: 100, percentComplete: 10 });
    await runStreamProgressBroadcastCycle();

    // Newer timestamp with higher progress: accepted.
    nowInSecondsMock.mockReturnValue(2005);
    calculateProgressMock.mockReturnValue({ vestedAmount: 400, percentComplete: 40 });
    await runStreamProgressBroadcastCycle();

    const messages = await received;
    expect(messages.map((msg) => msg.streamId)).toEqual([
      STREAM_ID,
      STREAM_ID,
      STREAM_ID,
    ]);
    expect(messages.map((msg) => msg.vestedAmount)).toEqual([200, 350, 400]);
    expect(messages.map((msg) => msg.percentComplete)).toEqual([20, 35, 40]);

    const vestedAmounts = messages.map((msg) => msg.vestedAmount);
    for (let i = 1; i < vestedAmounts.length; i += 1) {
      expect(vestedAmounts[i]).toBeGreaterThanOrEqual(vestedAmounts[i - 1]);
    }
  });
});
