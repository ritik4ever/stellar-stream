import { listStreams, calculateProgress, nowInSeconds } from "./streamStore";
import { broadcastStreamProgress } from "./websocket";
import { createProgressOrderTracker } from "./streamProgressOrder";
import { logger } from "../logger";

let broadcasterInterval: NodeJS.Timeout | null = null;
let broadcasterInFlight = false;
const progressOrder = createProgressOrderTracker();

/** Test helper: clears per-stream broadcast ordering state. */
export function resetStreamProgressBroadcasterState(): void {
  progressOrder.clear();
}

export async function runBroadcastCycle(): Promise<void> {
  if (broadcasterInFlight) {
    return;
  }

  broadcasterInFlight = true;
  try {
    const streams = listStreams(false); // Only broadcast active streams
    const now = nowInSeconds();
    const timestamp = now * 1000;

    for (const stream of streams) {
      const progress = calculateProgress(stream, now);
      const ordered = progressOrder.consider(stream.id, {
        timestamp,
        vestedAmount: progress.vestedAmount,
        percentComplete: progress.percentComplete,
      });
      if (!ordered) {
        logger.debug(
          { streamId: stream.id, timestamp },
          "skipped stale or duplicate stream progress broadcast",
        );
        continue;
      }
      broadcastStreamProgress(
        stream.id,
        progress.vestedAmount,
        progress.percentComplete,
        { timestamp: ordered.timestamp },
      );
    }

    if (streams.length > 0) {
      logger.debug({ streamCount: streams.length }, "broadcasted stream progress");
    }
  } catch (err) {
    logger.error({ err }, "stream progress broadcast cycle failed");
  } finally {
    broadcasterInFlight = false;
  }
}

export function startStreamProgressBroadcaster(intervalMs = 5000): void {
  if (broadcasterInterval) {
    return;
  }

  logger.info({ intervalMs }, "stream progress broadcaster started");

  broadcasterInterval = setInterval(() => {
    runBroadcastCycle().catch((err) => {
      logger.error({ err }, "broadcast cycle error");
    });
  }, intervalMs);
}

export function stopStreamProgressBroadcaster(): void {
  if (!broadcasterInterval) {
    return;
  }

  clearInterval(broadcasterInterval);
  broadcasterInterval = null;
  logger.info("stream progress broadcaster stopped");
}
