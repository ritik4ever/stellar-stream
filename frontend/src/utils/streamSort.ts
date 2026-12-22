import type { Stream } from "../types/stream";

export const STREAM_SORT_FIELDS = [
  "id",
  "sender",
  "recipient",
  "assetCode",
  "durationSeconds",
  "ratePerSecond",
  "pausedDuration",
  "percentComplete",
  "vestedAmount",
  "status",
  "createdAt",
  "startAt",
  "totalAmount",
] as const;

export type StreamSortField = (typeof STREAM_SORT_FIELDS)[number];
export type StreamSortDirection = "asc" | "desc";

export interface StreamSort {
  field: StreamSortField;
  direction: StreamSortDirection;
}

export const DEFAULT_STREAM_SORT: StreamSort = { field: "id", direction: "asc" };

export const STREAM_SORT_LABELS: Record<StreamSortField, string> = {
  id: "ID",
  sender: "Sender",
  recipient: "Recipient",
  assetCode: "Asset",
  durationSeconds: "Duration",
  ratePerSecond: "Rate / sec",
  pausedDuration: "Paused",
  percentComplete: "Progress",
  vestedAmount: "Vested amount",
  status: "Status",
  createdAt: "Created at",
  startAt: "Start time",
  totalAmount: "Total amount",
};

const API_SORT_FIELDS = new Set<StreamSortField>([
  "createdAt",
  "startAt",
  "totalAmount",
  "durationSeconds",
]);

const SORT_FIELD_ALIASES: Record<string, StreamSortField> = {
  amount: "totalAmount",
  startdate: "startAt",
  vested: "vestedAmount",
  progress: "percentComplete",
  rate: "ratePerSecond",
  paused: "pausedDuration",
  asset: "assetCode",
};

const FIELD_BY_LOWER_NAME: Record<string, StreamSortField> = STREAM_SORT_FIELDS.reduce(
  (acc, field) => {
    acc[field.toLowerCase()] = field;
    return acc;
  },
  {} as Record<string, StreamSortField>,
);

const DEFAULT_DIRECTIONS: Record<StreamSortField, StreamSortDirection> = {
  id: "asc",
  sender: "asc",
  recipient: "asc",
  assetCode: "asc",
  durationSeconds: "desc",
  ratePerSecond: "desc",
  pausedDuration: "desc",
  percentComplete: "desc",
  vestedAmount: "desc",
  status: "asc",
  createdAt: "desc",
  startAt: "desc",
  totalAmount: "desc",
};

const STATUS_ORDER: Record<Stream["progress"]["status"], number> = {
  active: 0,
  scheduled: 1,
  paused: 2,
  completed: 3,
  canceled: 4,
};

function normalizeSortField(raw: string): StreamSortField | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  const alias = SORT_FIELD_ALIASES[key];
  if (alias) return alias;
  return FIELD_BY_LOWER_NAME[key] ?? null;
}

/**
 * Accepts `sort=field&order=dir`, legacy aliases (`amount`, `vested`, ...), and
 * inline directions (`field:desc`). Unknown values fall back to the default
 * ID/ascending order instead of being sent to the API, where they would
 * trigger a 400 validation error.
 */
export function parseStreamSort(
  rawSort?: string | null,
  rawOrder?: string | null,
): StreamSort {
  let candidate = (rawSort ?? "").trim();
  let inlineDirection = "";
  const separatorIndex = candidate.indexOf(":");
  if (separatorIndex > 0) {
    inlineDirection = candidate.slice(separatorIndex + 1).trim().toLowerCase();
    candidate = candidate.slice(0, separatorIndex).trim();
  }

  const field = normalizeSortField(candidate);
  if (!field) return DEFAULT_STREAM_SORT;

  const rawDirection = (rawOrder ?? "").trim().toLowerCase() || inlineDirection;
  const direction: StreamSortDirection =
    rawDirection === "asc" || rawDirection === "desc"
      ? rawDirection
      : DEFAULT_DIRECTIONS[field];

  return { field, direction };
}

export function isBackendSortField(field: StreamSortField): boolean {
  return API_SORT_FIELDS.has(field);
}

/**
 * Maps the table sort to query params the backend understands. Rows whose
 * sort field is client-only (ID, status, addresses, progress, ...) keep the
 * backend's default page ordering and are ordered locally by the table.
 */
export function toApiSortParams(
  sort: StreamSort,
): { sort?: StreamSortField; order?: StreamSortDirection } {
  if (!isBackendSortField(sort.field)) return {};
  return { sort: sort.field, order: sort.direction };
}

export function streamSortKey(sort: StreamSort): string {
  return `${sort.field}:${sort.direction}`;
}

export function describeStreamSort(sort: StreamSort): string {
  return `${STREAM_SORT_LABELS[sort.field]} (${
    sort.direction === "asc" ? "ascending" : "descending"
  })`;
}

export function nextStreamSort(
  current: StreamSort,
  field: StreamSortField,
): StreamSort {
  if (current.field !== field) return { field, direction: "asc" };
  if (current.direction === "asc") return { field, direction: "desc" };
  return DEFAULT_STREAM_SORT;
}

function getSortValue(stream: Stream, field: StreamSortField): string | number {
  switch (field) {
    case "id":
      return stream.id;
    case "sender":
      return stream.sender;
    case "recipient":
      return stream.recipient;
    case "assetCode":
      return stream.assetCode;
    case "durationSeconds":
      return stream.durationSeconds;
    case "ratePerSecond":
      return stream.progress.ratePerSecond;
    case "pausedDuration":
      return stream.pausedDuration ?? 0;
    case "percentComplete":
      return stream.progress.percentComplete;
    case "vestedAmount":
      return stream.progress.vestedAmount;
    case "status":
      return STATUS_ORDER[stream.progress.status];
    case "createdAt":
      return stream.createdAt;
    case "startAt":
      return stream.startAt;
    case "totalAmount":
      return stream.totalAmount;
  }
}

function compareSortValues(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0;
    if (Number.isNaN(a)) return 1;
    if (Number.isNaN(b)) return -1;
    return a - b;
  }
  return String(a).localeCompare(String(b));
}

/**
 * Primary compare in the selected direction, then an always-ascending ID
 * tie-breaker. That mirrors the backend's `ORDER BY <field> <dir>, id ASC`
 * clause, so pages returned by the API and rows loaded on the client can never
 * disagree about the relative order of streams with equal sort values.
 */
export function compareStreams(a: Stream, b: Stream, sort: StreamSort): number {
  const primary = compareSortValues(
    getSortValue(a, sort.field),
    getSortValue(b, sort.field),
  );
  if (primary !== 0) {
    return sort.direction === "asc" ? primary : -primary;
  }
  return a.id.localeCompare(b.id);
}

export function sortStreams(streams: Stream[], sort: StreamSort): Stream[] {
  return [...streams].sort((a, b) => compareStreams(a, b, sort));
}
