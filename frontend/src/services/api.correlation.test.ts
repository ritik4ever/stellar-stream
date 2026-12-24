import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ApiError,
  cancelStream,
  createStream,
  pauseStream,
  reconcileStream,
  resumeStream,
  setAuthToken,
  updateStreamStartAt,
} from "./api";
import {
  CORRELATION_CHANNEL,
  REQUEST_ID_HEADER,
  ResponseCorrelationError,
  resetCorrelationState,
  subscribeToOutcomes,
  type CorrelatedOutcome,
} from "./requestCorrelation";

const stream = (id: string) => ({ id, sender: "GS", recipient: "GR", assetCode: "USDC" });

/** A fetch double that echoes the request id the way the backend does, unless told otherwise. */
function mockFetch(opts: { id?: string; status?: number; echo?: "request" | "none" | string; body?: unknown } = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const sentId = (init?.headers as Record<string, string>)[REQUEST_ID_HEADER];
    const headers = new Headers({ "Content-Type": "application/json" });
    const echo = opts.echo ?? "request";
    if (echo === "request") headers.set(REQUEST_ID_HEADER, sentId);
    else if (echo !== "none") headers.set(REQUEST_ID_HEADER, echo);
    const status = opts.status ?? 200;
    const body = opts.body ?? (status < 400 ? { data: stream(opts.id ?? "42") } : { error: "nope" });
    return new Response(JSON.stringify(body), { status, headers });
  });
}

class FakeChannel {
  static all: FakeChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public name: string) {
    FakeChannel.all.push(this);
  }
  postMessage(data: unknown) {
    for (const other of FakeChannel.all) if (other !== this) other.onmessage?.({ data } as MessageEvent);
  }
  close() {}
}

beforeEach(() => {
  sessionStorage.clear();
  resetCorrelationState();
  FakeChannel.all = [];
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  setAuthToken(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetCorrelationState();
});

const headersOf = (spy: ReturnType<typeof mockFetch>, call = 0) => (spy.mock.calls[call][1]?.headers ?? {}) as Record<string, string>;

describe("stream actions send a correlated request", () => {
  it.each([
    ["cancelStream", () => cancelStream("42")],
    ["pauseStream", () => pauseStream("42")],
    ["resumeStream", () => resumeStream("42")],
    ["updateStreamStartAt", () => updateStreamStartAt("42", 100)],
    ["reconcileStream", () => reconcileStream("42", "abc")],
  ])("%s sends X-Request-ID and returns the matching stream", async (_name, run) => {
    const spy = mockFetch({ id: "42" });
    const result = await run();
    expect(result.id).toBe("42");
    expect(headersOf(spy)[REQUEST_ID_HEADER]).toMatch(/^[0-9a-f]{8}-[0-9a-z]+-[0-9a-f]{8}$/);
  });

  it("createStream sends one and accepts whatever stream id comes back", async () => {
    const spy = mockFetch({ id: "777" });
    const result = await createStream({ recipient: "G", amount: 1, asset: "XLM", duration: 60 } as never);
    expect(result.id).toBe("777");
    expect(headersOf(spy)[REQUEST_ID_HEADER]).toBeDefined();
  });

  it("uses a fresh request id for every action", async () => {
    const spy = mockFetch({ id: "42" });
    await cancelStream("42");
    await cancelStream("42");
    expect(headersOf(spy, 0)[REQUEST_ID_HEADER]).not.toBe(headersOf(spy, 1)[REQUEST_ID_HEADER]);
  });

  it("keeps the auth and content-type headers it already sent", async () => {
    setAuthToken("jwt");
    const spy = mockFetch({ id: "42" });
    await updateStreamStartAt("42", 100);
    expect(headersOf(spy)).toMatchObject({ Authorization: "Bearer jwt", "Content-Type": "application/json" });
  });
});

describe("responses that do not belong to the request are not applied", () => {
  it("rejects a response that echoes another tab's request id", async () => {
    mockFetch({ id: "42", echo: "othertab-1-aaaaaaaa" });
    const promise = cancelStream("42");
    await expect(promise).rejects.toBeInstanceOf(ResponseCorrelationError);
    await expect(promise).rejects.toMatchObject({ outcome: { status: "mismatch", reason: "request_id_mismatch", streamId: "42" } });
  });

  it("rejects a response about a different stream", async () => {
    mockFetch({ id: "99" });
    await expect(pauseStream("42")).rejects.toMatchObject({
      outcome: { status: "mismatch", reason: "stream_id_mismatch", streamId: "42" },
    });
  });

  it("rejects a mismatched error response too, rather than blaming this request", async () => {
    mockFetch({ status: 409, echo: "othertab-1-aaaaaaaa" });
    await expect(cancelStream("42")).rejects.toBeInstanceOf(ResponseCorrelationError);
  });
});

describe("responses that cannot be proven are still applied", () => {
  it("applies a response with no echoed id, as unverified", async () => {
    mockFetch({ id: "42", echo: "none" });
    const seen: CorrelatedOutcome[] = [];
    subscribeToOutcomes((o) => seen.push(o));
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    const received: CorrelatedOutcome[] = [];
    remote.onmessage = (e) => received.push(e.data as CorrelatedOutcome);

    expect((await resumeStream("42")).id).toBe("42");
    expect(received[0]).toMatchObject({ status: "unverified", reason: "request_id_not_echoed", streamId: "42" });
  });
});

describe("errors stay tied to their request", () => {
  it("attaches the request id to an ApiError so a failure can be reported with it", async () => {
    const spy = mockFetch({ status: 409 });
    const error = await cancelStream("42").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.statusCode).toBe(409);
    expect(error.requestId).toBe(headersOf(spy)[REQUEST_ID_HEADER]);
  });

  it("rethrows a network failure unchanged and announces it as failed", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    const received: CorrelatedOutcome[] = [];
    remote.onmessage = (e) => received.push(e.data as CorrelatedOutcome);
    subscribeToOutcomes(() => {});

    await expect(cancelStream("42")).rejects.toThrow("offline");
    expect(received[0]).toMatchObject({ status: "failed", httpStatus: null, streamId: "42", action: "cancel" });
  });
});

describe("other tabs see the same outcome", () => {
  it("announces matched and failed outcomes with ids and status only", async () => {
    subscribeToOutcomes(() => {});
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    const received: CorrelatedOutcome[] = [];
    remote.onmessage = (e) => received.push(e.data as CorrelatedOutcome);

    mockFetch({ id: "42" });
    await cancelStream("42");
    vi.restoreAllMocks();
    mockFetch({ status: 409 });
    await pauseStream("42").catch(() => {});

    expect(received.map((o) => [o.action, o.status, o.streamId, o.httpStatus])).toEqual([
      ["cancel", "matched", "42", 200],
      ["pause", "failed", "42", 409],
    ]);
    for (const outcome of received) {
      expect(JSON.stringify(outcome)).not.toMatch(/jwt|Bearer|GS|GR|USDC/);
    }
  });

  it("lets a second tab observe the first tab's outcome but not its own", async () => {
    // Tab A sends the action. Tab B subscribes and hears about it.
    mockFetch({ id: "42" });
    const heardByB: CorrelatedOutcome[] = [];
    const tabB = new FakeChannel(CORRELATION_CHANNEL);
    tabB.onmessage = (e) => heardByB.push(e.data as CorrelatedOutcome);
    const heardByA: CorrelatedOutcome[] = [];
    subscribeToOutcomes((o) => heardByA.push(o));

    await cancelStream("42");

    expect(heardByB).toHaveLength(1);
    expect(heardByB[0]).toMatchObject({ action: "cancel", streamId: "42", status: "matched" });
    expect(heardByA).toHaveLength(0);
  });
});
