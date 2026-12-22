# Streams Table Sort Stability Boundary (SSB-2026-336)

## Overview
This document specifies how the Streams table (`frontend/src/components/StreamsTable.tsx`) orders rows, how it treats streams that share a start time, and how it shows which rows are selected or open before the user acts on them.

---

## 1. Problem Addressed
The table sorted rows on the client by stream ID only. There was no way to view streams by start time. When two streams started at the same moment, nothing showed which one came first, and nothing promised that their order would hold. A refresh that returned the same streams in a different order could therefore appear to swap rows. A user could then pause, cancel or select the wrong stream. Selected rows were also identified only by their checkbox, and the row open in the detail drawer had no marker in the table.

---

## 2. Behaviour

1. **Sort control (client-side only):**
   - The toolbar has a labelled `Sort` select (`#streams-sort-select`, `data-testid="streams-sort-select"`) with three options:
     - `Stream ID` (default, the same order as before this change)
     - `Start time (earliest first)`
     - `Start time (latest first)`
   - Sorting is applied in memory to the loaded rows (`sortStreamsStable` in `frontend/src/utils/streamSort.ts`). Filters, pagination and API requests are unchanged.
   - The virtualized path (50+ rows) and the plain path render the same sorted array.

2. **Stability hint next to the control:**
   - Directly under the toolbar, `#streams-sort-hint` (`data-testid="streams-sort-hint"`, linked to the select via `aria-describedby`, `aria-live="polite"`) always states the rule:
     > Streams with the same start time always keep the same order: earlier created first, then by stream ID.
   - When a start-time sort is active and the visible rows contain a tie, the hint also names the tied streams in the order they are shown, e.g. `stream-b and stream-a share a start time and are shown in that order.` Up to three tie groups are named; any others are summarised as a count.

3. **Tie badges:**
   - With a start-time sort, each row in a tie group shows a `Same start · N of M` badge (`.stream-tie-badge`, `data-testid="stream-tie-badge-<id>"`) in the ID cell. Screen readers hear `Same start time as K other stream(s), shown N of M` instead.
   - The row carries `data-start-tie="N/M"`.
   - With the default ID sort, no badges or `data-start-tie` attributes are rendered.

---

## 3. Tie Rule (the stability boundary)

| Sort | Primary key | Ties (equal `startAt`) |
|------|-------------|------------------------|
| Stream ID | `id` ascending | n/a (IDs are unique) |
| Start time (earliest first) | `startAt` ascending | `createdAt` ascending, then `id` ascending |
| Start time (latest first) | `startAt` descending | `createdAt` ascending, then `id` ascending |

- The tie-breaker does **not** change with direction. Switching between earliest and latest first moves a tie group as one block but never flips it.
- The result depends only on stream data and never on input order. Refreshes, polling and "load more" cannot reshuffle a tie group.
- The comparator always returns a new array and never mutates the `streams` prop.

---

## 4. Selected and Active Row Cues

1. **Selected rows (checkbox):** the `<tr>` gets `class="stream-row--selected"` and `data-selected="true"`. The selection follows the stream ID, not the row position, so re-sorting or refreshing keeps the same streams selected.
2. **Active row (open in the detail drawer):** `StreamsTable` accepts an optional `activeStreamId` prop. `DashboardPage` passes its `detailStreamId`. The matching `<tr>` gets `aria-current="true"`, `data-active="true"` and `class="stream-row--active"`, and its ID cell shows an `Open in detail` marker (`data-testid="stream-open-marker-<id>"`).
3. Rows that are neither selected nor active render exactly as before (no extra attributes).

---

## 5. Verification
- **Test Files:**
  - `frontend/src/utils/streamSort.test.ts`: unit tests for `sortStreamsStable`, `startTimeTieInfo` and `describeStreamSort`. They cover ties broken by `createdAt` and then `id` in both directions, independence from input order, no mutation of the input, and hint text.
  - `frontend/src/components/StreamsTableSortStability.test.tsx`: component tests with mock streams (no network, no live funds). Two streams share a start time and arrive in shuffled order. With a start-time sort, the DOM row order is deterministic and stays the same after a re-render with reversed input. The tests also cover the hint naming both IDs, the tie badges and `data-start-tie`, the unchanged default ID order, selected row markers that survive a refresh, and `aria-current` for `activeStreamId`.
  - `frontend/tests/snapshots/StreamsTable.snapshot.test.tsx`: snapshots now include the sort control and the default hint.
