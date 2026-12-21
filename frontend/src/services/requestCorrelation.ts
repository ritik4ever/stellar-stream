/**
 * Stream action response correlation (SSB-2026-496).
 *
 * Two tabs can act on streams at the same time, so a response must be matched
 * to the request that caused it before the UI applies it. Every stream action
 * sends an `X-Request-ID` (the backend echoes it back) and carries the stream
 * it targets. A response is then one of:
 *
 * - `matched`    the echoed request ID is ours, and any stream ID in the
 *                response is the one we asked about.
 * - `unverified` nothing contradicts the response, but the ID was not echoed
 *                (a proxy stripped it), so a match cannot be proven. It is
 *                still applied, so behaviour never gets worse than before.
 * - `mismatch`   the echoed ID is someone else's, or the response is about a
 *                different stream. It is NOT applied.
 * - `failed`     the request got an error response. It is still correlated:
 *                the failure belongs to this request and this stream.
 *
 * Every consumer (the tab that sent the action, and other open tabs) sees the
 * same outcome shape. Other tabs receive it over `BroadcastChannel`, minus
 * anything they sent themselves. Only IDs, an action name, a status and an
 * HTTP status travel: no amounts, addresses, tokens or response bodies.
 */

export type StreamAction = "create" | "cancel" | "pause" | "resume" | "update_start" | "reconcile";

export type CorrelationStatus = "matched" | "unverified" | "mismatch" | "failed";

export type CorrelationReason =
  | "request_id_echoed"
  | "request_id_not_echoed"
  | "request_id_mismatch"
  | "stream_id_mismatch"
  | "request_failed";

export interface SentAction {
  requestId: string;
  tabId: string;
  action: StreamAction;
  /** The stream the action targets, when known up front (everything except `create`). */
  streamId: string | null;
  /** Headers to add to the request. */
  headers: Record<string, string>;
}

export interface CorrelatedOutcome {
  requestId: string;
  tabId: string;
  action: StreamAction;
  /** Stream the action targeted, or the one the response is about for `create`. */
  streamId: string | null;
  status: CorrelationStatus;
  reason: CorrelationReason;
  /** HTTP status of the response; null when no response arrived. */
  httpStatus: number | null;
  at: number;
}

export const REQUEST_ID_HEADER = "X-Request-ID";
export const CORRELATION_CHANNEL = "stellarstream-stream-actions";
const TAB_ID_KEY = "stellarstream.tabId";

/** The backend accepts only these IDs and otherwise replaces them with its own. */
const VALID_REQUEST_ID = /^[a-zA-Z0-9-]{1,128}$/;

// ─── Identity ────────────────────────────────────────────────────────────────

function randomHex(bytes: number): string {
  const array = new Uint8Array(bytes);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(array);
  } else {
    for (let i = 0; i < bytes; i++) array[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(array, (b) => b.toString(16).padStart(2, "0")).join("");
}

let memoryTabId: string | null = null;

/** Identifies this tab. Stable for the tab's lifetime, different in every other tab. */
export function getTabId(): string {
  if (memoryTabId) return memoryTabId;
  try {
    const stored = sessionStorage.getItem(TAB_ID_KEY);
    if (stored && VALID_REQUEST_ID.test(stored)) {
      memoryTabId = stored;
      return stored;
    }
    const created = randomHex(4);
    sessionStorage.setItem(TAB_ID_KEY, created);
    memoryTabId = created;
    return created;
  } catch {
    // Storage blocked: the in-memory ID still separates this tab from the others.
    memoryTabId = randomHex(4);
    return memoryTabId;
  }
}

let sequence = 0;

export function createRequestId(): string {
  sequence += 1;
  return `${getTabId()}-${sequence.toString(36)}-${randomHex(4)}`;
}

/** Test helper. */
export function resetCorrelationState(): void {
  memoryTabId = null;
  sequence = 0;
  closeChannel();
}

// ─── Sending and verifying ───────────────────────────────────────────────────

export function beginAction(action: StreamAction, streamId?: string | null): SentAction {
  const requestId = createRequestId();
  return {
    requestId,
    tabId: getTabId(),
    action,
    streamId: streamId ?? null,
    headers: { [REQUEST_ID_HEADER]: requestId },
  };
}

function headerValue(response: { headers?: { get?: (name: string) => string | null } } | undefined, name: string): string | null {
  try {
    return response?.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

/**
 * Decides whether a response belongs to the action that was sent.
 *
 * @param returnedStreamId The stream ID found in the response body, if any.
 */
export function correlateResponse(
  sent: SentAction,
  response: { ok?: boolean; status?: number; headers?: { get?: (name: string) => string | null } } | null | undefined,
  returnedStreamId?: string | number | null,
  now: number = Date.now(),
): CorrelatedOutcome {
  const base = {
    requestId: sent.requestId,
    tabId: sent.tabId,
    action: sent.action,
    httpStatus: typeof response?.status === "number" ? response.status : null,
    at: now,
  };
  const returned = returnedStreamId === undefined || returnedStreamId === null ? null : String(returnedStreamId);

  if (!response) {
    return { ...base, streamId: sent.streamId, status: "failed", reason: "request_failed" };
  }

  const echoed = headerValue(response, REQUEST_ID_HEADER);
  if (echoed !== null && echoed !== sent.requestId) {
    // Someone else's response. Do not name the stream: it is not ours to claim.
    return { ...base, streamId: sent.streamId, status: "mismatch", reason: "request_id_mismatch" };
  }

  if (sent.streamId !== null && returned !== null && returned !== sent.streamId) {
    return { ...base, streamId: sent.streamId, status: "mismatch", reason: "stream_id_mismatch" };
  }

  const streamId = sent.streamId ?? returned;

  if (response.ok === false) {
    return { ...base, streamId, status: "failed", reason: "request_failed" };
  }

  return echoed === null
    ? { ...base, streamId, status: "unverified", reason: "request_id_not_echoed" }
    : { ...base, streamId, status: "matched", reason: "request_id_echoed" };
}

/** Raised instead of returning a response that belongs to a different request or stream. */
export class ResponseCorrelationError extends Error {
  readonly outcome: CorrelatedOutcome;

  constructor(outcome: CorrelatedOutcome) {
    super(
      outcome.reason === "stream_id_mismatch"
        ? "The response was for a different stream than the one requested, so it was not applied."
        : "The response did not match the request that was sent, so it was not applied.",
    );
    this.name = "ResponseCorrelationError";
    this.outcome = outcome;
  }
}

// ─── Sharing outcomes between tabs ───────────────────────────────────────────

type OutcomeListener = (outcome: CorrelatedOutcome) => void;

let channel: BroadcastChannel | null = null;
const listeners = new Set<OutcomeListener>();

function closeChannel(): void {
  try {
    channel?.close();
  } catch {
    // ignore
  }
  channel = null;
  listeners.clear();
}

function getChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    channel = new BroadcastChannel(CORRELATION_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      const outcome = parseOutcome(event.data);
      // Our own tab already knows its outcomes; only report what other tabs did.
      if (!outcome || outcome.tabId === getTabId()) return;
      for (const listener of [...listeners]) {
        try {
          listener(outcome);
        } catch {
          // A faulty listener must not stop the others.
        }
      }
    };
  } catch {
    channel = null;
  }
  return channel;
}

const STATUSES: readonly string[] = ["matched", "unverified", "mismatch", "failed"];
const REASONS: readonly string[] = [
  "request_id_echoed",
  "request_id_not_echoed",
  "request_id_mismatch",
  "stream_id_mismatch",
  "request_failed",
];
const ACTIONS: readonly string[] = ["create", "cancel", "pause", "resume", "update_start", "reconcile"];

/** Accepts only a well-formed outcome from another tab; anything else is dropped. */
export function parseOutcome(value: unknown): CorrelatedOutcome | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const text = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;
  if (!text(o.requestId, 128) || !VALID_REQUEST_ID.test(o.requestId as string)) return null;
  if (!text(o.tabId, 128) || !VALID_REQUEST_ID.test(o.tabId as string)) return null;
  if (!ACTIONS.includes(o.action as string)) return null;
  if (!STATUSES.includes(o.status as string)) return null;
  if (!REASONS.includes(o.reason as string)) return null;
  if (o.streamId !== null && !text(o.streamId, 128)) return null;
  if (o.httpStatus !== null && !(typeof o.httpStatus === "number" && Number.isInteger(o.httpStatus))) return null;
  if (typeof o.at !== "number" || !Number.isFinite(o.at)) return null;
  return {
    requestId: o.requestId as string,
    tabId: o.tabId as string,
    action: o.action as StreamAction,
    streamId: (o.streamId as string | null) ?? null,
    status: o.status as CorrelationStatus,
    reason: o.reason as CorrelationReason,
    httpStatus: (o.httpStatus as number | null) ?? null,
    at: o.at as number,
  };
}

/** Tells the other tabs what happened to an action this tab sent. */
export function announceOutcome(outcome: CorrelatedOutcome): void {
  try {
    getChannel()?.postMessage(outcome);
  } catch {
    // Cross-tab sharing is best effort; the sending tab already has the outcome.
  }
}

/**
 * Subscribes to outcomes of actions sent from OTHER tabs.
 * @returns An unsubscribe function.
 */
export function subscribeToOutcomes(listener: OutcomeListener): () => void {
  getChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
