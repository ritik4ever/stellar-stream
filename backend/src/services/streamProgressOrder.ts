export interface ProgressBroadcastCandidate {
  timestamp: number;
  vestedAmount: number;
  percentComplete: number;
}

export interface OrderedProgressBroadcast extends ProgressBroadcastCandidate {
  sequence: number;
}

export type ProgressBroadcastRejection =
  | "stale_timestamp"
  | "regressed_progress"
  | "duplicate";

function classifyProgressBroadcast(
  previous: OrderedProgressBroadcast | undefined,
  candidate: ProgressBroadcastCandidate,
):
  | { accepted: true; sequence: number }
  | { accepted: false; rejection: ProgressBroadcastRejection } {
  if (!previous) {
    return { accepted: true, sequence: 1 };
  }

  if (candidate.timestamp < previous.timestamp) {
    return { accepted: false, rejection: "stale_timestamp" };
  }

  if (
    candidate.vestedAmount < previous.vestedAmount ||
    candidate.percentComplete < previous.percentComplete
  ) {
    return { accepted: false, rejection: "regressed_progress" };
  }

  if (
    candidate.timestamp === previous.timestamp &&
    candidate.vestedAmount === previous.vestedAmount &&
    candidate.percentComplete === previous.percentComplete
  ) {
    return { accepted: false, rejection: "duplicate" };
  }

  return { accepted: true, sequence: previous.sequence + 1 };
}

/**
 * Per-stream monotonic ordering state for progress broadcasts. The timestamp is
 * compared first, then progress values so updates sharing a timestamp can still
 * advance while stale or regressing replays are rejected.
 */
export function createProgressOrderTracker() {
  const lastAcceptedByStream = new Map<string, OrderedProgressBroadcast>();

  return {
    consider(
      streamId: string,
      candidate: ProgressBroadcastCandidate,
    ): OrderedProgressBroadcast | null {
      if (
        !Number.isFinite(candidate.timestamp) ||
        !Number.isFinite(candidate.vestedAmount) ||
        !Number.isFinite(candidate.percentComplete)
      ) {
        return null;
      }

      const previous = lastAcceptedByStream.get(streamId);
      const result = classifyProgressBroadcast(previous, candidate);
      if (!result.accepted) {
        return null;
      }

      const ordered: OrderedProgressBroadcast = {
        ...candidate,
        sequence: result.sequence,
      };
      lastAcceptedByStream.set(streamId, ordered);
      return ordered;
    },

    getLastAccepted(streamId: string): OrderedProgressBroadcast | undefined {
      return lastAcceptedByStream.get(streamId);
    },

    clear(): void {
      lastAcceptedByStream.clear();
    },
  };
}
