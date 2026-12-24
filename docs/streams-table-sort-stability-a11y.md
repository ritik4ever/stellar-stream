# Streams Table Sort Stability Accessibility (SSB-2026-338)

## Overview
This document describes the accessible sort stability behavior in `StreamsTable.tsx`, `FilterBar.tsx`, and `DashboardPage.tsx`.

## Root Cause & Behavior
1. **Deterministic Tie-Breaking:** `StreamsTable` previously sorted streams solely by `id` and ignored `filters.sort`. It now uses `compareStreamsStable` with `normalizeStreamSort(filters.sort)` to support sorting by ID, start time (`startAt_asc` / `startAt_desc`), creation time (`createdAt_desc`), and total amount (`totalAmount_desc`), always falling back to `a.id.localeCompare(b.id)` when primary keys (such as two streams with the same `startAt`) are equal.
2. **URL & Refresh Persistence:** `DashboardPage` now forwards `sort` between `useStreamFilter` / `useUrlFilters` and `StreamsTable` (`tableFilters.sort` and `onFiltersChange`), and `FilterBar` preserves `sort` across presets while clearing it on full reset. A refreshed page arriving with `?sort=...` restores the sort selection and table order.
3. **Keyboard & Screen-Reader Accessibility:**
   - A labeled `<select id="streams-table-sort">` (`Sort by` / `aria-label="Sort streams"`) lets keyboard users change sort order without losing focus.
   - The `ID` column header exposes `aria-sort="ascending"` when sorted by ID.
   - A polite live region (`data-testid="streams-sort-announcement"`, `aria-live="polite"`) announces the active sort order and stable row count on sort changes and when arriving on a refreshed page with an active sort.
   - Table rows expose `aria-selected={isSelected}` and preserve selection across sort changes so users can complete bulk cancellation or abandon via `Escape`.

## Verification
- **Test File:** `frontend/src/components/StreamsTableSortStabilityA11y.test.tsx`
