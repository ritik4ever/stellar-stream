# Streams Table Sort Stability & Recovery

**Batch ID**: SSB-2026-337  
**Area**: `frontend`  
**Component**: `frontend/src/components/StreamsTable.tsx`  
**Related Issue**: #1573

This document describes the sorting contract for the Streams table, how the
selected order survives a refresh that fails or arrives late, and why a retry
can never repeat an on-chain or paid action.

---

## 1. Problem Overview & Scope

The Streams table used to sort rows by `id` inside a `useMemo` on every render,
ignoring the `sort` query parameter already read by `useStreamFilter` /
`useUrlFilters`. There was no way to change the sort from the UI, and any
refresh (polling, WebSocket event, retry, or filter change) replaced the row
list right after a sort change. In addition:

- an unsupported `sort` value from the URL was forwarded to `GET /api/streams`,
  where Zod rejected it with a `400` error;
- loading a later page appended rows without deduplicating stream IDs, so an
  overlapping page could render the same stream twice;
- the selected sort was not part of the request lifecycle, so there was no
  documented path for recovering when a refresh failed after a sort change.

The fix keeps behavior outside sorting unchanged and never calls a mutation
endpoint (`cancelStream`, `pauseStream`, `resumeStream`, `createStream`,
`updateStreamStartAt`) as part of loading, sorting, or retrying the list.

---

## 2. Sorting Contract

| Concern | Behavior |
|---|---|
| Default order | `id` ascending, matching the previous table behavior. |
| URL parameters | `sort=<field>&order=asc\|desc`. Legacy aliases (`amount`, `startDate`, `vested`, `progress`, `rate`, `paused`, `asset`) are normalized on read; inline directions (`field:desc`) are also accepted. |
| Unknown sort values | Fall back to `id` ascending and are **not** sent to the API, avoiding a `400` validation error. |
| Server sort fields | `createdAt`, `startAt`, `totalAmount`, `durationSeconds` are forwarded as `sort` + `order` to `GET /api/streams`. |
| Client sort fields | `id`, `sender`, `recipient`, `assetCode`, `ratePerSecond`, `pausedDuration`, `percentComplete`, `vestedAmount`, `status` are ordered locally; the API keeps its default page ordering. |
| Tie-breaker | Primary comparison in the requested direction, then `id` **ascending** in both directions. This mirrors the backend's `ORDER BY <field> <dir>, id ASC` clause so server pages and client rows agree about equal values. |
| Status ordering | `active`, `scheduled`, `paused`, `completed`, `canceled` (reversed for descending). |
| Controls | Sortable column headers expose `aria-sort` and cycle ascending → descending → default. A toolbar select + direction toggle remains available at narrow widths where the table header is visually hidden. A `Reset sort` button appears whenever a non-default sort is active. |

`parseStreamSort`, `toApiSortParams`, `nextStreamSort`, and `sortStreams` live
in `frontend/src/utils/streamSort.ts` and are unit-tested independently of the
component.

---

## 3. Refresh / Failure Recovery Behavior

| Scenario | In-Flight Behavior | UI / State Invariant | Recovery Path |
|---|---|---|---|
| **Sort changes while a refresh is in flight** | `handleSortChange` increments the request ID before dispatching the new query, so the older response is discarded. | The table switches to the new sort, resets to page 1, and the URL reflects `sort`/`order`. | The newest request renders; late responses are ignored. |
| **A slow page-1 response from the previous sort arrives after the sort change** | Stale response is ignored by the request-ID guard. | The sorted view stays intact; no stale rows overwrite it. | None needed; if the new request fails, see below. |
| **Refresh for a new sort fails** | `streams` is not cleared. Error names the selected sort, e.g. `Failed loading streams sorted by Duration (ascending) (500). Previous results are preserved. Check your connection and retry.` | Sort selection, search/filter input, and URL parameters are preserved; rows already loaded remain visible under the selected sort. | `Retry` button re-requests the latest filters/sort. Repeated clicks while retrying are coalesced by `retryInFlight`. |
| **Client-only sort selected** | The sort is stored in filters/URL and applied locally; local state is re-sorted even if a refreshed page arrives. | The refreshed page is re-sorted under the selected order; no header state is lost. | Selecting another column or `Reset sort`. |
| **Overlapping page loaded via `Load more`** | `mergeUniqueStreams` replaces duplicate IDs with the newest server copy while preserving position. | Each stream ID appears at most once in the table. | Retry/load-more continues from the last accepted page. |
| **Retry after a read failure** | Only `GET /api/streams` is called. | No cancel/pause/resume/create/update request is dispatched, so a retry cannot duplicate an on-chain or paid action. | Safe to retry as soon as connectivity returns. |

---

## 4. Acceptance Criteria Verification

- [x] Recovery preserves the user's input (search, filters, sort field, direction, and URL state).
- [x] Retrying a failed sorted refresh only re-fetches the stream list and cannot duplicate an on-chain or paid action.
- [x] Deterministic ordering (including the ID tie-breaker) is preserved across refreshed pages and both sort directions.
- [x] Invalid/legacy sort URL values are normalized rather than causing an API validation error.
- [x] Unrelated table, bulk-action, virtualization, and mobile behavior is unchanged.
- [x] Focused tests cover the sort utilities, table headers/toolbar, stale-response rejection, failed-refresh retry, and pagination deduplication.

---

## 5. Tests

- `frontend/src/utils/streamSort.test.ts` — parse/normalize aliases, API param mapping, deterministic comparators and tie-breaking, header cycle helpers.
- `frontend/src/components/StreamsTable.test.tsx` — "StreamsTable sorting" suite: header cycling with `aria-sort`, URL-provided sort, invalid sort fallback, sort persistence across refreshed rows, toolbar controls, and retry visibility during a failed sorted refresh.
- `frontend/src/pages/DashboardPage.test.tsx` — "Dashboard stream sort stability" suite: server sort query + URL sync, legacy/invalid sort normalization, stale older-sort response ignored, failed sorted refresh retried once without duplicate actions, and overlapping page deduplication.
- `frontend/src/hooks/useStreamFilter.test.ts`, `frontend/src/hooks/useUrlFilters.test.ts` — `sort`/`order` URL round-tripping and invalid-order rejection.
- `frontend/tests/snapshots/StreamsTable.snapshot.test.tsx` — updated markup snapshot for the sortable headers/controls.
