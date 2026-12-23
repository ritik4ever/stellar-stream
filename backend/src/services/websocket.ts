import { WebSocketServer, WebSocket } from "ws";
import { Server as HttpServer } from "http";
import { createHash, randomUUID } from "crypto";
import { logger } from "../logger";

/**
 * Whether a progress value can still move without a new write (SSB-2026-474).
 *
 * - `pending`: a live projection for a `scheduled` or `active` stream; the next
 *   broadcast will differ.
 * - `committed`: the stream is `paused`, `completed` or `canceled`, so the
 *   value is frozen by persisted state and only a new write changes it.
 */
export type ProgressOutcome = "pending" | "committed";

const COMMITTED_STATUSES = new Set(["paused", "completed", "canceled"]);

export function progressOutcomeForStatus(status: string | undefined): ProgressOutcome {
  return status !== undefined && COMMITTED_STATUSES.has(status) ? "committed" : "pending";
}

/**
 * Ordering fields carried by every `stream_progress` message.
 *
 * `seq` increases by one per broadcast for a stream within one server `epoch`.
 * The epoch changes on every process start, so a client that reconnects to a
 * restarted server never compares sequence numbers across restarts.
 * `progressRef` is a redacted reference (no stream id, amount or address) to
 * quote in logs, alerts or support requests.
 */
export interface StreamProgressMessage {
  type: "stream_progress";
  streamId: string;
  vestedAmount: number;
  percentComplete: number;
  timestamp: number;
  epoch: string;
  seq: number;
  progressRef: string;
  outcome: ProgressOutcome;
  status?: string;
  /** Present and `true` only on the copy sent to a client when it (re)subscribes. */
  replay?: boolean;
}

export type ProgressOrdering = "fresh" | "stale" | "duplicate";

/**
 * How a client should treat an incoming progress update given the last one it
 * applied for the same stream. Updates from a different epoch are `fresh`
 * (the server restarted); within an epoch only a higher `seq` is `fresh`.
 */
export function classifyProgressUpdate(
  previous: Pick<StreamProgressMessage, "epoch" | "seq"> | null | undefined,
  incoming: Pick<StreamProgressMessage, "epoch" | "seq">,
): ProgressOrdering {
  if (!previous || previous.epoch !== incoming.epoch) return "fresh";
  if (incoming.seq > previous.seq) return "fresh";
  return incoming.seq === previous.seq ? "duplicate" : "stale";
}

/** Server epoch: one per process start. */
const SERVER_EPOCH = randomUUID().slice(0, 8);

/** Most recent progress message per stream, replayed on (re)subscribe. */
const lastProgress = new Map<string, StreamProgressMessage>();
const progressSeq = new Map<string, number>();
const MAX_TRACKED_STREAMS = 10_000;

function progressReference(epoch: string, streamId: string, seq: number): string {
  const digest = createHash("sha256").update(`${epoch}:${streamId}:${seq}`).digest("hex");
  return `prg_${digest.slice(0, 16)}`;
}

function rememberProgress(message: StreamProgressMessage): void {
  // Re-insert so Map order tracks recency, then evict the least recent stream.
  lastProgress.delete(message.streamId);
  lastProgress.set(message.streamId, message);
  if (lastProgress.size > MAX_TRACKED_STREAMS) {
    const oldest = lastProgress.keys().next().value as string;
    lastProgress.delete(oldest);
    progressSeq.delete(oldest);
  }
}

/** Server epoch included in every progress message and subscribe ack. */
export function getProgressEpoch(): string {
  return SERVER_EPOCH;
}

/** Latest progress message broadcast for a stream, if any. */
export function getLastStreamProgress(streamId: string): StreamProgressMessage | undefined {
  return lastProgress.get(streamId);
}

/** @internal test helper */
export function resetProgressOrderingState(): void {
  lastProgress.clear();
  progressSeq.clear();
}

/**
 * Extended WebSocket type that carries a set of stream IDs this client has
 * explicitly subscribed to.  An empty set means the client wants no targeted
 * stream events (they will still receive un-targeted broadcasts if any are
 * added in the future, but will NOT receive per-stream progress/events for
 * streams they haven't subscribed to).
 */
interface SubscribedWebSocket extends WebSocket {
  subscribedStreams: Set<string>;
}

let wss: WebSocketServer | null = null;

export function initWebSocket(server: HttpServer): void {
  wss = new WebSocketServer({ server, path: "/api/ws" });

  wss.on("connection", (ws: WebSocket) => {
    // Attach an empty subscription set to every new connection.
    const subscribedWs = ws as SubscribedWebSocket;
    subscribedWs.subscribedStreams = new Set<string>();

    logger.info("WebSocket client connected");

    ws.on("message", (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        // Ignore malformed frames
        return;
      }

      if (
        typeof msg === "object" &&
        msg !== null &&
        "type" in msg
      ) {
        const typed = msg as Record<string, unknown>;

        if (typed.type === "subscribe" && typeof typed.streamId === "string") {
          const streamId = typed.streamId;
          subscribedWs.subscribedStreams.add(streamId);
          logger.debug({ streamId }, "WebSocket client subscribed to stream");

          // A reconnecting client may report the last update it applied. Replay
          // the latest one only if it is newer for the client; otherwise the
          // client is already current and a replay would be a stale update.
          const latest = lastProgress.get(streamId);
          const clientLast =
            typeof typed.lastEpoch === "string" && Number.isSafeInteger(typed.lastSeq)
              ? { epoch: typed.lastEpoch, seq: typed.lastSeq as number }
              : null;
          const ordering = latest ? classifyProgressUpdate(clientLast, latest) : null;
          const replay = latest !== undefined && ordering === "fresh";

          // Send acknowledgment so the client knows the subscription is active.
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "subscribed",
                streamId,
                epoch: SERVER_EPOCH,
                latestSeq: latest?.seq ?? null,
                latestProgressRef: latest?.progressRef ?? null,
                replay,
              }),
              (err) => {
                if (err) {
                  logger.warn({ err }, "Failed to send subscribe ack");
                }
              },
            );
            if (latest && replay) {
              ws.send(JSON.stringify({ ...latest, replay: true }), (err) => {
                if (err) {
                  logger.warn({ err, progressRef: latest.progressRef }, "Failed to replay stream progress");
                }
              });
            } else if (latest) {
              logger.debug(
                { progressRef: latest.progressRef, ordering, seq: latest.seq, clientSeq: clientLast?.seq },
                "skipped progress replay: client already has this or a newer update",
              );
            }
          }
        } else if (typed.type === "unsubscribe" && typeof typed.streamId === "string") {
          subscribedWs.subscribedStreams.delete(typed.streamId);
          logger.debug({ streamId: typed.streamId }, "WebSocket client unsubscribed from stream");
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({ type: "unsubscribed", streamId: typed.streamId }),
              (err) => {
                if (err) {
                  logger.warn({ err }, "Failed to send unsubscribe ack");
                }
              },
            );
          }
        }
      }
    });

    ws.on("close", () => {
      logger.info("WebSocket client disconnected");
    });

    ws.on("error", (error: Error) => {
      logger.error({ err: error }, "WebSocket error");
    });
  });

  logger.info("WebSocket server initialized on /api/ws");
}

/**
 * Send a progress update only to clients that have subscribed to the given
 * streamId.  Clients that have not sent a `subscribe` message for this stream
 * will not receive the payload, preventing cross-user leakage.
 */
export function broadcastStreamProgress(
  streamId: string,
  vestedAmount: number,
  percentComplete: number,
  status?: string,
): StreamProgressMessage | undefined {
  if (!wss) {
    return undefined;
  }

  const seq = (progressSeq.get(streamId) ?? 0) + 1;
  progressSeq.set(streamId, seq);

  const message: StreamProgressMessage = {
    type: "stream_progress",
    streamId,
    vestedAmount,
    percentComplete,
    timestamp: Date.now(),
    epoch: SERVER_EPOCH,
    seq,
    progressRef: progressReference(SERVER_EPOCH, streamId, seq),
    outcome: progressOutcomeForStatus(status),
    ...(status !== undefined ? { status } : {}),
  };
  rememberProgress(message);

  const data = JSON.stringify(message);

  wss.clients.forEach((client: WebSocket) => {
    const subscribedClient = client as SubscribedWebSocket;
    if (
      client.readyState === WebSocket.OPEN &&
      subscribedClient.subscribedStreams?.has(streamId)
    ) {
      client.send(data, (error) => {
        if (error) {
          logger.warn({ err: error, progressRef: message.progressRef }, "Failed to send WebSocket message");
        }
      });
    }
  });

  return message;
}

/**
 * Send an event only to clients that have subscribed to the given streamId.
 * Clients subscribed to other streams will not receive this payload.
 */
export function broadcastStreamEvent(
  streamId: string,
  eventType: string,
  data?: Record<string, any>,
): void {
  if (!wss) {
    return;
  }

  const message = {
    type: eventType,
    streamId,
    data,
    timestamp: Date.now(),
  };

  const payload = JSON.stringify(message);

  wss.clients.forEach((client: WebSocket) => {
    const subscribedClient = client as SubscribedWebSocket;
    if (
      client.readyState === WebSocket.OPEN &&
      subscribedClient.subscribedStreams?.has(streamId)
    ) {
      client.send(payload, (error) => {
        if (error) {
          logger.warn({ err: error }, "Failed to send WebSocket event");
        }
      });
    }
  });
}
