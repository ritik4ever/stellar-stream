import { listStreams, calculateProgress, nowInSeconds } from "./streamStore";
import { broadcastStreamProgress } from "./websocket";
import { logger } from "../logger";

interface LastBroadcastState {
  vestedAmount: number;
  percentComplete: number;
  timestamp: number;
  sequence: number;
}

let broadcasterInterval: NodeJS.Timeout | null = null;
let broadcasterInFlight = false;
let broadcasterGeneration = 0;
const lastBroadcastByStream = new Map<string, LastBroadcastState>();

export async function runBroadcastCycle(): Promise<void> {
  if (broadcasterInFlight) {
    return;
  }

  const cycleGeneration = broadcasterGeneration;
  broadcasterInFlight = true;
  try {
    const streams = listStreams(false); // Only broadcast active streams
    const now = nowInSeconds();
    let emittedCount = 0;

    for (const stream of streams) {
      if (cycleGeneration !== broadcasterGeneration) {
        logger.debug("aborting stale progress broadcast cycle after interruption");
        return;
      }

      const progress = calculateProgress(stream, now);
      const prev = lastBroadcastByStream.get(stream.id);

      if (prev) {
        if (
          now < prev.timestamp ||
          progress.vestedAmount < prev.vestedAmount ||
          progress.percentComplete < prev.percentComplete
        ) {
          logger.debug(
            {
              streamId: stream.id,
              now,
              prevTimestamp: prev.timestamp,
              vestedAmount: progress.vestedAmount,
              prevVestedAmount: prev.vestedAmount,
            },
            "ignoring stale stream progress update",
          );
          continue;
        }

        if (
          progress.vestedAmount === prev.vestedAmount &&
          progress.percentComplete === prev.percentComplete
        ) {
          continue;
        }
      }

      const sequence = (prev?.sequence ?? 0) + 1;
      lastBroadcastByStream.set(stream.id, {
        vestedAmount: progress.vestedAmount,
        percentComplete: progress.percentComplete,
        timestamp: now,
        sequence,
      });

      broadcastStreamProgress(
        stream.id,
        progress.vestedAmount,
        progress.percentComplete,
        sequence,
      );
      emittedCount += 1;
    }

    if (emittedCount > 0) {
      logger.debug({ streamCount: emittedCount }, "broadcasted stream progress");
    }
  } catch (err) {
    logger.error({ err }, "stream progress broadcast cycle failed");
  } finally {
    if (cycleGeneration === broadcasterGeneration) {
      broadcasterInFlight = false;
    }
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
  broadcasterGeneration += 1;
  broadcasterInFlight = false;

  if (!broadcasterInterval) {
    return;
  }

  clearInterval(broadcasterInterval);
  broadcasterInterval = null;
  logger.info("stream progress broadcaster stopped");
}

export function resetStreamProgressBroadcasterState(): void {
  stopStreamProgressBroadcaster();
  lastBroadcastByStream.clear();
  broadcasterGeneration = 0;
}
