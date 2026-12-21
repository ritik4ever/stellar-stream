import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CORRELATION_CHANNEL,
  REQUEST_ID_HEADER,
  ResponseCorrelationError,
  announceOutcome,
  beginAction,
  correlateResponse,
  createRequestId,
  getTabId,
  parseOutcome,
  resetCorrelationState,
  subscribeToOutcomes,
  type CorrelatedOutcome,
} from "./requestCorrelation";

const resp = (init: { ok?: boolean; status?: number; echo?: string | null }) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  headers: { get: (name: string) => (name === REQUEST_ID_HEADER ? (init.echo ?? null) : null) },
});

beforeEach(() => {
  sessionStorage.clear();
  resetCorrelationState();
});
afterEach(() => {
  resetCorrelationState();
  vi.restoreAllMocks();
});

describe("tab and request identity", () => {
  it("gives a tab a stable id and persists it for the session", () => {
    const id = getTabId();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(getTabId()).toBe(id);
    expect(sessionStorage.getItem("stellarstream.tabId")).toBe(id);
  });

  it("reuses the stored id after the module state is reset (a reload of the same tab)", () => {
    const id = getTabId();
    resetCorrelationState();
    expect(getTabId()).toBe(id);
  });

  it("gives a different tab a different id", () => {
    const first = getTabId();
    sessionStorage.clear();
    resetCorrelationState();
    expect(getTabId()).not.toBe(first);
  });

  it("ignores a corrupt stored id", () => {
    sessionStorage.setItem("stellarstream.tabId", "bad id with spaces!");
    expect(getTabId()).toMatch(/^[0-9a-f]{8}$/);
  });

  it("still gives a stable id when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const id = getTabId();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(getTabId()).toBe(id);
  });

  it("creates unique request ids that the backend will accept", () => {
    const ids = Array.from({ length: 200 }, () => createRequestId());
    expect(new Set(ids).size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9-]{1,128}$/);
    expect(ids[0].startsWith(getTabId())).toBe(true);
  });

  it("builds the request header and records the target stream", () => {
    const sent = beginAction("cancel", "42");
    expect(sent).toMatchObject({ action: "cancel", streamId: "42", tabId: getTabId() });
    expect(sent.headers).toEqual({ [REQUEST_ID_HEADER]: sent.requestId });
    expect(beginAction("create").streamId).toBeNull();
  });
});

describe("correlateResponse", () => {
  it("matches a response that echoes our request id for our stream", () => {
    const sent = beginAction("cancel", "42");
    expect(correlateResponse(sent, resp({ echo: sent.requestId }), "42", 5)).toEqual({
      requestId: sent.requestId,
      tabId: sent.tabId,
      action: "cancel",
      streamId: "42",
      status: "matched",
      reason: "request_id_echoed",
      httpStatus: 200,
      at: 5,
    });
  });

  it("treats numeric and string stream ids alike", () => {
    const sent = beginAction("pause", "42");
    expect(correlateResponse(sent, resp({ echo: sent.requestId }), 42).status).toBe("matched");
  });

  it("applies but does not claim a match when the id was not echoed", () => {
    const sent = beginAction("resume", "7");
    expect(correlateResponse(sent, resp({ echo: null }), "7")).toMatchObject({
      status: "unverified",
      reason: "request_id_not_echoed",
    });
  });

  it("rejects a response that echoes another request's id (another tab's response)", () => {
    const mine = beginAction("cancel", "42");
    const theirs = beginAction("cancel", "42");
    const outcome = correlateResponse(mine, resp({ echo: theirs.requestId }), "42");
    expect(outcome).toMatchObject({ status: "mismatch", reason: "request_id_mismatch", streamId: "42" });
  });

  it("rejects a response about a different stream, even with our request id", () => {
    const sent = beginAction("cancel", "42");
    expect(correlateResponse(sent, resp({ echo: sent.requestId }), "99")).toMatchObject({
      status: "mismatch",
      reason: "stream_id_mismatch",
      streamId: "42",
    });
  });

  it("learns the stream id from the response for a create", () => {
    const sent = beginAction("create");
    expect(correlateResponse(sent, resp({ echo: sent.requestId }), "123")).toMatchObject({
      status: "matched",
      streamId: "123",
    });
  });

  it("keeps a create matched when the response carries no stream id", () => {
    const sent = beginAction("create");
    expect(correlateResponse(sent, resp({ echo: sent.requestId }), undefined)).toMatchObject({
      status: "matched",
      streamId: null,
    });
  });

  it("reports an error response as failed but still tied to this request and stream", () => {
    const sent = beginAction("cancel", "42");
    expect(correlateResponse(sent, resp({ ok: false, status: 409, echo: sent.requestId }))).toMatchObject({
      status: "failed",
      reason: "request_failed",
      streamId: "42",
      httpStatus: 409,
    });
  });

  it("checks the request id before calling a failure ours", () => {
    const mine = beginAction("cancel", "42");
    const theirs = beginAction("cancel", "42");
    expect(correlateResponse(mine, resp({ ok: false, status: 500, echo: theirs.requestId })).status).toBe("mismatch");
  });

  it("reports no response as failed with no http status", () => {
    const sent = beginAction("pause", "1");
    expect(correlateResponse(sent, null)).toMatchObject({ status: "failed", httpStatus: null, streamId: "1" });
    expect(correlateResponse(sent, undefined).status).toBe("failed");
  });

  it("tolerates a response with no headers object", () => {
    const sent = beginAction("pause", "1");
    expect(correlateResponse(sent, { ok: true, status: 200 }, "1").status).toBe("unverified");
  });

  it("tolerates headers.get throwing", () => {
    const sent = beginAction("pause", "1");
    const broken = {
      ok: true,
      status: 200,
      headers: {
        get: () => {
          throw new Error("nope");
        },
      },
    };
    expect(correlateResponse(sent, broken, "1").status).toBe("unverified");
  });

  it("separates two actions sent from two tabs at once", () => {
    const tabA = beginAction("cancel", "42");
    sessionStorage.clear();
    resetCorrelationState();
    const tabB = beginAction("pause", "42");
    expect(tabA.tabId).not.toBe(tabB.tabId);
    expect(tabA.requestId).not.toBe(tabB.requestId);
    // Each tab only accepts its own response, whichever arrives first.
    expect(correlateResponse(tabA, resp({ echo: tabB.requestId }), "42").status).toBe("mismatch");
    expect(correlateResponse(tabB, resp({ echo: tabB.requestId }), "42").status).toBe("matched");
  });
});

describe("ResponseCorrelationError", () => {
  it("explains a stream mismatch and a request mismatch without any payload", () => {
    const sent = beginAction("cancel", "42");
    const stream = new ResponseCorrelationError(correlateResponse(sent, resp({ echo: sent.requestId }), "9"));
    expect(stream.message).toContain("different stream");
    expect(stream.name).toBe("ResponseCorrelationError");
    expect(stream.outcome.status).toBe("mismatch");
    const request = new ResponseCorrelationError(correlateResponse(sent, resp({ echo: "other" }), "42"));
    expect(request.message).toContain("did not match the request");
  });
});

describe("parseOutcome", () => {
  const valid = (): CorrelatedOutcome => ({
    requestId: "abc-1-ff",
    tabId: "deadbeef",
    action: "cancel",
    streamId: "42",
    status: "matched",
    reason: "request_id_echoed",
    httpStatus: 200,
    at: 1,
  });

  it("accepts a well-formed outcome and returns only the known fields", () => {
    const parsed = parseOutcome({ ...valid(), extra: "secret", token: "t" });
    expect(parsed).toEqual(valid());
    expect(parsed).not.toHaveProperty("extra");
  });

  it("accepts null stream and http status", () => {
    expect(parseOutcome({ ...valid(), streamId: null, httpStatus: null })).toMatchObject({ streamId: null, httpStatus: null });
  });

  it.each([
    ["not an object", "text"],
    ["null", null],
    ["bad request id", { ...valid(), requestId: "bad id!" }],
    ["empty request id", { ...valid(), requestId: "" }],
    ["too long tab id", { ...valid(), tabId: "a".repeat(129) }],
    ["unknown action", { ...valid(), action: "drain" }],
    ["unknown status", { ...valid(), status: "ok" }],
    ["unknown reason", { ...valid(), reason: "because" }],
    ["numeric stream id", { ...valid(), streamId: 42 }],
    ["fractional http status", { ...valid(), httpStatus: 20.5 }],
    ["missing time", { ...valid(), at: undefined }],
    ["non-finite time", { ...valid(), at: Infinity }],
  ])("drops %s", (_name, value) => {
    expect(parseOutcome(value)).toBeNull();
  });
});

describe("sharing outcomes between tabs", () => {
  class FakeChannel {
    static all: FakeChannel[] = [];
    onmessage: ((event: MessageEvent) => void) | null = null;
    closed = false;
    constructor(public name: string) {
      FakeChannel.all.push(this);
    }
    postMessage(data: unknown) {
      for (const other of FakeChannel.all) {
        if (other !== this && !other.closed && other.name === this.name) other.onmessage?.({ data } as MessageEvent);
      }
    }
    close() {
      this.closed = true;
    }
  }

  beforeEach(() => {
    FakeChannel.all = [];
    vi.stubGlobal("BroadcastChannel", FakeChannel);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const outcomeFrom = (tabId: string): CorrelatedOutcome => ({
    requestId: `${tabId}-1-aa`,
    tabId,
    action: "cancel",
    streamId: "42",
    status: "matched",
    reason: "request_id_echoed",
    httpStatus: 200,
    at: 1,
  });

  it("delivers another tab's outcome to subscribers", () => {
    const received: CorrelatedOutcome[] = [];
    subscribeToOutcomes((o) => received.push(o));
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    remote.postMessage(outcomeFrom("othertab"));
    expect(received).toEqual([outcomeFrom("othertab")]);
  });

  it("does not echo this tab's own outcomes back to it", () => {
    const received: CorrelatedOutcome[] = [];
    subscribeToOutcomes((o) => received.push(o));
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    remote.postMessage(outcomeFrom(getTabId()));
    expect(received).toEqual([]);
  });

  it("drops malformed messages", () => {
    const received: CorrelatedOutcome[] = [];
    subscribeToOutcomes((o) => received.push(o));
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    remote.postMessage({ nonsense: true });
    remote.postMessage("text");
    expect(received).toEqual([]);
  });

  it("stops delivering after unsubscribe and survives a throwing listener", () => {
    const good = vi.fn();
    const unsubscribeBad = subscribeToOutcomes(() => {
      throw new Error("boom");
    });
    const unsubscribeGood = subscribeToOutcomes(good);
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    remote.postMessage(outcomeFrom("othertab"));
    expect(good).toHaveBeenCalledTimes(1);
    unsubscribeBad();
    unsubscribeGood();
    remote.postMessage(outcomeFrom("othertab"));
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("announces this tab's outcome to the others, carrying ids and status only", () => {
    subscribeToOutcomes(() => {});
    const remote = new FakeChannel(CORRELATION_CHANNEL);
    const received: unknown[] = [];
    remote.onmessage = (e) => received.push(e.data);
    announceOutcome(outcomeFrom(getTabId()));
    expect(received).toHaveLength(1);
    expect(Object.keys(received[0] as object).sort()).toEqual(
      ["action", "at", "httpStatus", "reason", "requestId", "status", "streamId", "tabId"].sort(),
    );
  });

  it("does nothing, without throwing, when BroadcastChannel is unavailable", () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("BroadcastChannel", undefined);
    resetCorrelationState();
    expect(() => announceOutcome(outcomeFrom(getTabId()))).not.toThrow();
    const unsubscribe = subscribeToOutcomes(() => {});
    expect(() => unsubscribe()).not.toThrow();
  });
});
