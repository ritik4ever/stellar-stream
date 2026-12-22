export interface ProgressBroadcastSnapshot {
  timestamp: number;
  vestedAmount: number;
  percentComplete: number;
}

/**
 * Returns true when `next` would move a stream's progress backwards or replay
 * an already delivered update. Ordering is deterministic for equal timestamps:
 * higher progress is accepted while equal or lower progress is treated as stale.
 */
export function isStaleProgressUpdate(
  previous: ProgressBroadcastSnapshot | undefined,
  next: ProgressBroadcastSnapshot,
): boolean {
  if (!previous) {
    return false;
  }

  if (next.timestamp < previous.timestamp) {
    return true;
  }

  if (next.vestedAmount < previous.vestedAmount) {
    return true;
  }

  if (next.percentComplete < previous.percentComplete) {
    return true;
  }

  return (
    next.timestamp === previous.timestamp &&
    next.vestedAmount === previous.vestedAmount &&
    next.percentComplete === previous.percentComplete
  );
}

/**
 * Tracks the last accepted progress snapshot per stream so updates can be
 * emitted in monotonic order, including across client reconnects.
 */
export class ProgressBroadcastOrdering {
  private readonly lastAcceptedByStream = new Map<
    string,
    ProgressBroadcastSnapshot
  >();

  shouldBroadcast(
    streamId: string,
    snapshot: ProgressBroadcastSnapshot,
  ): boolean {
    const previous = this.lastAcceptedByStream.get(streamId);
    if (isStaleProgressUpdate(previous, snapshot)) {
      return false;
    }

    this.lastAcceptedByStream.set(streamId, snapshot);
    return true;
  }

  reset(): void {
    this.lastAcceptedByStream.clear();
  }
}
