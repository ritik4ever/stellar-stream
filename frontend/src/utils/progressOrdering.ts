export interface ProgressOrderMeta {
  timestamp?: number;
  sequence?: number;
}

/**
 * Progress updates are ordered by (timestamp, sequence). Sequence breaks ties
 * for updates produced in the same millisecond; equal tuples are duplicates.
 * Messages without either field keep the legacy accept-all behavior.
 */
export function isNewerProgressUpdate(
  incoming: ProgressOrderMeta,
  current: ProgressOrderMeta | undefined,
): boolean {
  if (!current) return true;

  const incomingTs = incoming.timestamp;
  const currentTs = current.timestamp;
  if (typeof incomingTs === "number" && typeof currentTs === "number") {
    if (incomingTs !== currentTs) return incomingTs > currentTs;
    return (incoming.sequence ?? -Infinity) > (current.sequence ?? -Infinity);
  }

  if (
    typeof incoming.sequence === "number" &&
    typeof current.sequence === "number"
  ) {
    return incoming.sequence > current.sequence;
  }

  return true;
}
