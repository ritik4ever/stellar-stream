# Streams Table Sort Stability Boundary and Failure (SSB-2026-340)

## Overview
This document records the observable sort-stability behavior of `frontend/src/components/StreamsTable.tsx` for streams that share the same start time, including refreshed pages, refresh failures, and bulk cancel recovery.

## Stable Ordering Boundary
- `StreamsTable` normalizes visible rows with a deterministic ascending order by stream `id` (`a.id.localeCompare(b.id)`).
- When two streams have the same `startAt`, the stream `id` is the tie-breaker, so the rendered order does not depend on the order of the incoming `streams` prop.
- When a refreshed page arrives in a different order (for example after a sort parameter change), the rendered row order stays stable and no duplicate rows are introduced.
- Row selection is keyed by stream `id`. A selected row remains selected across refreshed pages and sort changes while that stream remains in the visible data.

## Refresh Failure and Recovery
- When a refresh fails, `loadError` renders an alert with a `Retry` button wired to `onRetryLoad`.
- While loading is in progress, the button is disabled and labelled `Retrying…`, preventing duplicate retry requests.
- After a successful refresh following recovery, the table keeps the stable row order and preserves the selected row.

## Bulk Cancel Boundary and Failure
- Bulk cancel snapshots the selected stream IDs and dispatches one `cancelStream` request per selected ID.
- The bulk cancel action is disabled while cancellation is in flight, so repeated clicks do not duplicate requests.
- If one request in the batch fails, the remaining selected streams are still processed and the selection is cleared at the end, leaving the table controls usable for a new selection.
- Refreshed data arriving while a bulk cancel is in flight does not cause a second request for the same stream.

## Verification
- **Test File:** `frontend/src/components/StreamsTableSortStabilityBoundary.test.tsx`
- **Coverage:**
  - Deterministic row order for two streams with the same `startAt` when the refreshed page arrives in a different order after a sort change.
  - Selected row preservation across refresh and sort changes.
  - Refresh failure recovery with a single retry call while loading disables duplicate retries.
  - Single cancel dispatch per selected stream, partial failure recovery, and no duplicate in-flight cancel after repeated clicks or a refreshed page.
- **Local command:**
  ```bash
  cd frontend && npx vitest run src/components/StreamsTableSortStabilityBoundary.test.tsx
  ```
- All fixtures are deterministic component fixtures using mocked stream actions; no live funds or testnet transactions are required.
