/**
 * SSB-2026-474 — progress broadcast ordering outcome.
 *
 * Every `stream_progress` message carries `epoch`, a per-stream `seq`, a
 * redacted `progressRef` and an `outcome` (`pending` vs `committed`). On
 * (re)subscribe the server replays the latest update only when it is newer
 * than what the client reports having applied, so a reconnect never replays a
 * stale update as if it were new.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, Server as HttpServer } from "http";
import { AddressInfo } from "net";
import WebSocket from "ws";
import {
  broadcastStreamProgress,
  classifyProgressUpdate,
  getLastStreamProgress,
  getProgressEpoch,
  initWebSocket,
  progressOutcomeForStatus,
  resetProgressOrderingState,
} from "./websocket";

type Msg = Record<string, any>;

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

/** Opens a client that records every JSON message it receives. */
function connect(url: string): Promise<{ ws: WebSocket; inbox: Msg[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox: Msg[] = [];
    ws.on("message", (raw) => {
      try {
        inbox.push(JSON.parse(raw.toString()));
      } catch {
        // ignore
      }
    });
    ws.once("open", () => resolve({ ws, inbox }));
    ws.once("error", reject);
  });
}

async function waitFor<T>(fn: () => T | undefined, ms = 1000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() - start > ms) throw new Error("timed out waiting for message");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 60));

async function subscribe(
  client: { ws: WebSocket; inbox: Msg[] },
  streamId: string,
  extra: Msg = {},
): Promise<Msg> {
  const before = client.inbox.length;
  client.ws.send(JSON.stringify({ type: "subscribe", streamId, ...extra }));
  return waitFor(() =>
    client.inbox.slice(before).find((m) => m.type === "subscribed" && m.streamId === streamId),
  );
}

const progressFor = (inbox: Msg[], streamId: string) =>
  inbox.filter((m) => m.type === "stream_progress" && m.streamId === streamId);

let server: HttpServer;
let url: string;
const clients: WebSocket[] = [];

beforeEach(async () => {
  resetProgressOrderingState();
  ({ server, url } = await createTestServer());
});

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function client() {
  const c = await connect(url);
  clients.push(c.ws);
  return c;
}

describe("progress outcome", () => {
  it("is pending for live projections and committed for frozen states", () => {
    expect(progressOutcomeForStatus("scheduled")).toBe("pending");
    expect(progressOutcomeForStatus("active")).toBe("pending");
    expect(progressOutcomeForStatus(undefined)).toBe("pending");
    expect(progressOutcomeForStatus("paused")).toBe("committed");
    expect(progressOutcomeForStatus("completed")).toBe("committed");
    expect(progressOutcomeForStatus("canceled")).toBe("committed");
  });
});

describe("classifyProgressUpdate", () => {
  it("orders updates by seq within an epoch", () => {
    expect(classifyProgressUpdate(null, { epoch: "e1", seq: 1 })).toBe("fresh");
    expect(classifyProgressUpdate({ epoch: "e1", seq: 3 }, { epoch: "e1", seq: 4 })).toBe("fresh");
    expect(classifyProgressUpdate({ epoch: "e1", seq: 3 }, { epoch: "e1", seq: 3 })).toBe("duplicate");
    expect(classifyProgressUpdate({ epoch: "e1", seq: 3 }, { epoch: "e1", seq: 2 })).toBe("stale");
  });

  it("treats a new epoch (server restart) as fresh even with a lower seq", () => {
    expect(classifyProgressUpdate({ epoch: "old", seq: 900 }, { epoch: "new", seq: 1 })).toBe("fresh");
  });
});

describe("broadcast ordering fields", () => {
  it("adds epoch, increasing seq, a redacted reference and the outcome", async () => {
    const c = await client();
    await subscribe(c, "s1");

    broadcastStreamProgress("s1", 10, 10, "active");
    broadcastStreamProgress("s1", 20, 20, "active");
    broadcastStreamProgress("s1", 50, 50, "paused");
    const msgs = await waitFor(() => {
      const p = progressFor(c.inbox, "s1");
      return p.length === 3 ? p : undefined;
    });

    expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(new Set(msgs.map((m) => m.epoch))).toEqual(new Set([getProgressEpoch()]));
    expect(msgs.map((m) => m.outcome)).toEqual(["pending", "pending", "committed"]);
    expect(msgs[2].status).toBe("paused");
    for (const m of msgs) {
      expect(m.progressRef).toMatch(/^prg_[0-9a-f]{16}$/);
      expect(m.progressRef).not.toContain("s1");
      expect(m.replay).toBeUndefined();
    }
    expect(new Set(msgs.map((m) => m.progressRef)).size).toBe(3);
  });

  it("keeps an independent sequence per stream", async () => {
    broadcastStreamProgress("a", 1, 1, "active");
    broadcastStreamProgress("a", 2, 2, "active");
    broadcastStreamProgress("b", 1, 1, "active");
    expect(getLastStreamProgress("a")?.seq).toBe(2);
    expect(getLastStreamProgress("b")?.seq).toBe(1);
  });

  it("still does not deliver progress to unsubscribed clients", async () => {
    const watcher = await client();
    const bystander = await client();
    await subscribe(watcher, "s1");
    broadcastStreamProgress("s1", 5, 5, "active");
    await waitFor(() => progressFor(watcher.inbox, "s1")[0]);
    await settle();
    expect(progressFor(bystander.inbox, "s1")).toHaveLength(0);
  });
});

describe("reconnect replay", () => {
  it("replays the latest update to a new subscriber, marked replay: true", async () => {
    broadcastStreamProgress("s1", 10, 10, "active");
    broadcastStreamProgress("s1", 30, 30, "active");

    const c = await client();
    const ack = await subscribe(c, "s1");
    const replayed = await waitFor(() => progressFor(c.inbox, "s1")[0]);

    expect(ack).toMatchObject({ epoch: getProgressEpoch(), latestSeq: 2, replay: true });
    expect(ack.latestProgressRef).toBe(replayed.progressRef);
    expect(replayed).toMatchObject({ seq: 2, vestedAmount: 30, replay: true, outcome: "pending" });
  });

  it("does not replay when the client already applied the latest update", async () => {
    broadcastStreamProgress("s1", 10, 10, "active");
    const latest = getLastStreamProgress("s1")!;

    const c = await client();
    const ack = await subscribe(c, "s1", { lastEpoch: latest.epoch, lastSeq: latest.seq });
    await settle();

    expect(ack).toMatchObject({ replay: false, latestSeq: 1, latestProgressRef: latest.progressRef });
    expect(progressFor(c.inbox, "s1")).toHaveLength(0);
  });

  it("does not replay an update older than the client's (stale replay)", async () => {
    broadcastStreamProgress("s1", 10, 10, "active");
    const c = await client();
    const ack = await subscribe(c, "s1", { lastEpoch: getProgressEpoch(), lastSeq: 5 });
    await settle();
    expect(ack.replay).toBe(false);
    expect(progressFor(c.inbox, "s1")).toHaveLength(0);
  });

  it("replays when the client's last update is from a previous server epoch", async () => {
    broadcastStreamProgress("s1", 10, 10, "active");
    const c = await client();
    const ack = await subscribe(c, "s1", { lastEpoch: "previous-boot", lastSeq: 500 });
    const replayed = await waitFor(() => progressFor(c.inbox, "s1")[0]);
    expect(ack.replay).toBe(true);
    expect(replayed).toMatchObject({ seq: 1, replay: true });
  });

  it("replays a committed final state so a reconnecting client sees it", async () => {
    broadcastStreamProgress("s1", 100, 100, "completed");
    const c = await client();
    await subscribe(c, "s1");
    const replayed = await waitFor(() => progressFor(c.inbox, "s1")[0]);
    expect(replayed).toMatchObject({ outcome: "committed", status: "completed", replay: true });
  });

  it("acknowledges with no replay when nothing has been broadcast for the stream", async () => {
    const c = await client();
    const ack = await subscribe(c, "never");
    await settle();
    expect(ack).toMatchObject({ replay: false, latestSeq: null, latestProgressRef: null });
    expect(progressFor(c.inbox, "never")).toHaveLength(0);
  });

  it("live updates after a replay continue the sequence", async () => {
    broadcastStreamProgress("s1", 10, 10, "active");
    const c = await client();
    await subscribe(c, "s1");
    await waitFor(() => progressFor(c.inbox, "s1")[0]);

    broadcastStreamProgress("s1", 20, 20, "active");
    const [replayed, live] = await waitFor(() => {
      const p = progressFor(c.inbox, "s1");
      return p.length === 2 ? p : undefined;
    });
    expect(classifyProgressUpdate(replayed as any, live as any)).toBe("fresh");
    expect(live.replay).toBeUndefined();
  });
});
