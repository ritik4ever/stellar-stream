import type { Stream } from "../types/stream";

/**
 * Client-side sort orders offered by the Streams table (SSB-2026-336).
 *
 * - `id`: by stream ID (the table's historical default).
 * - `startAsc`: start time, earliest first.
 * - `startDesc`: start time, latest first.
 */
export type StreamSortKey = "id" | "startAsc" | "startDesc";

export const STREAM_SORT_KEYS: readonly StreamSortKey[] = ["id", "startAsc", "startDesc"];

export const DEFAULT_STREAM_SORT_KEY: StreamSortKey = "id";

export const STREAM_SORT_LABELS: Record<StreamSortKey, string> = {
  id: "Stream ID",
  startAsc: "Start time (earliest first)",
  startDesc: "Start time (latest first)",
};

/**
 * Plain-language statement of the sort stability boundary. Shown under the
 * table toolbar so users can predict row order before acting on a row.
 */
export const STREAM_SORT_STABILITY_RULE =
  "Streams with the same start time always keep the same order: earlier created first, then by stream ID.";

export function isStreamSortKey(value: string): value is StreamSortKey {
  return (STREAM_SORT_KEYS as readonly string[]).includes(value);
}

export function isStartTimeSort(key: StreamSortKey): boolean {
  return key === "startAsc" || key === "startDesc";
}

type SortableStream = Pick<Stream, "id" | "startAt" | "createdAt">;

function compareById(a: SortableStream, b: SortableStream): number {
  return a.id.localeCompare(b.id);
}

/**
 * Tie-breaker for streams that share a start time. It never depends on the
 * selected direction or on input order, so a tie group cannot flip or
 * reshuffle between refreshes: earlier `createdAt` first, then stream ID.
 */
function compareStartTie(a: SortableStream, b: SortableStream): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return compareById(a, b);
}

/**
 * Returns a new array sorted by `key`. The input array is not mutated.
 *
 * For start-time sorts, streams with an equal `startAt` are always ordered by
 * `createdAt` ascending and then by `id` ascending, regardless of direction.
 */
export function sortStreamsStable<T extends SortableStream>(
  streams: readonly T[],
  key: StreamSortKey,
): T[] {
  const copy = [...streams];
  switch (key) {
    case "startAsc":
      return copy.sort((a, b) =>
        a.startAt !== b.startAt ? a.startAt - b.startAt : compareStartTie(a, b),
      );
    case "startDesc":
      return copy.sort((a, b) =>
        a.startAt !== b.startAt ? b.startAt - a.startAt : compareStartTie(a, b),
      );
    case "id":
    default:
      return copy.sort(compareById);
  }
}

export interface StartTimeTie {
  /** 1-based position of the stream inside its tie group, in displayed order. */
  position: number;
  /** Number of streams sharing the start time. Always >= 2. */
  size: number;
  /** IDs of every stream in the group, in displayed order. */
  groupIds: string[];
}

/**
 * Finds streams that share a start time in an already sorted list.
 * Returns a map keyed by stream ID; streams with a unique start time are absent.
 * Group members are listed in the order they appear in `sorted`.
 */
export function startTimeTieInfo(
  sorted: readonly SortableStream[],
): Map<string, StartTimeTie> {
  const groups = new Map<number, string[]>();
  for (const stream of sorted) {
    const ids = groups.get(stream.startAt);
    if (ids) ids.push(stream.id);
    else groups.set(stream.startAt, [stream.id]);
  }

  const info = new Map<string, StartTimeTie>();
  groups.forEach((groupIds) => {
    if (groupIds.length < 2) return;
    groupIds.forEach((id, index) => {
      info.set(id, { position: index + 1, size: groupIds.length, groupIds });
    });
  });
  return info;
}

function joinIds(ids: readonly string[]): string {
  if (ids.length <= 1) return ids.join("");
  return `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
}

/** Maximum number of tie groups spelled out in the hint before summarising. */
export const MAX_DESCRIBED_TIE_GROUPS = 3;

/**
 * Builds the sort hint text. With the default sort, or when no visible rows
 * share a start time, it is exactly {@link STREAM_SORT_STABILITY_RULE}.
 * With a start-time sort and ties present, it also names each tie group in
 * the order it is shown.
 */
export function describeStreamSort(
  sorted: readonly SortableStream[],
  key: StreamSortKey,
): string {
  if (!isStartTimeSort(key)) return STREAM_SORT_STABILITY_RULE;

  const ties = startTimeTieInfo(sorted);
  if (ties.size === 0) return STREAM_SORT_STABILITY_RULE;

  const groups: string[][] = [];
  const seen = new Set<string>();
  for (const stream of sorted) {
    const tie = ties.get(stream.id);
    if (!tie || seen.has(stream.id)) continue;
    tie.groupIds.forEach((id) => seen.add(id));
    groups.push(tie.groupIds);
  }

  const sentences = groups
    .slice(0, MAX_DESCRIBED_TIE_GROUPS)
    .map(
      (ids) =>
        `${joinIds(ids)} share a start time and are shown in ${
          ids.length === 2 ? "that" : "this"
        } order.`,
    );
  const remaining = groups.length - MAX_DESCRIBED_TIE_GROUPS;
  if (remaining > 0) {
    sentences.push(
      `${remaining} more group${remaining === 1 ? "" : "s"} of streams share a start time.`,
    );
  }

  return [STREAM_SORT_STABILITY_RULE, ...sentences].join(" ");
}
