import { listStreams, calculateProgress, nowInSeconds } from "./streamStore";
import { broadcastStreamProgress } from "./websocket";
import { ProgressBroadcastOrdering } from "./progressBroadcastOrdering";
import { logger } from "../logger";

let broadcasterInterval: NodeJS.Timeout | null = null;
let broadcasterInFlight = false;
const progressOrdering = new ProgressBroadcastOrdering();

export function resetStreamProgressBroadcaster(): void {
  progressOrdering.reset();
}

export async function runStreamProgressBroadcastCycle(): Promise<void> {
  if (broadcasterInFlight) {
    return;
  }

  broadcasterInFlight = true;
  try {
    const streams = listStreams(false); // Only broadcast active streams
    const now = nowInSeconds();

    for (const stream of streams) {
      const progress = calculateProgress(stream, now);
      const snapshot = {
        timestamp: now,
        vestedAmount: progress.vestedAmount,
        percentComplete: progress.percentComplete,
      };
      if (!progressOrdering.shouldBroadcast(stream.id, snapshot)) {
        continue;
      }
      broadcastStreamProgress(stream.id, progress.vestedAmount, progress.percentComplete);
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
    runStreamProgressBroadcastCycle().catch((err) => {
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
