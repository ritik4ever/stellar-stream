# Copyable Address Feedback Boundary and Failure Recovery (SSB-2026-315)

## Overview
This document specifies the feedback boundary and failure recovery behavior for the
`CopyableAddress` component (`frontend/src/components/CopyableAddress.tsx`), including
its narrow-viewport (320px) presentation and clipboard-denied failure path.

---

## 1. Feedback Boundary

- **Idle:** Only the truncated address (`title` holds the full address) and the copy
  button (`title="Copy address"`, `aria-label="Copy address"`) are rendered. No live
  region exists in the DOM, so pages that render many addresses do not emit extra
  `status` roles.
- **Copied:** After `navigator.clipboard.writeText(address)` resolves with the **full**
  address, the button shows `✓` and a polite live region (`role="status"`,
  `aria-live="polite"`) displays `Copied`. The feedback resets to idle after 2 seconds.
- **Failed:** If the browser denies clipboard access (for example `NotAllowedError`),
  the button keeps its copy icon and switches to `title="Retry copy"` /
  `aria-label="Retry copying address"`, and the live region displays
  `Copy failed — try again`.

---

## 2. Failure Recovery

- **Input preservation:** The address, truncation mode, and rendered text are unchanged
  by a failed copy; the user retries from the same button without re-entering data.
- **Retry path:** Clicking the button again re-attempts `writeText(address)`. A successful
  retry replaces the failure message with `Copied` and clears the error state.
- **No duplicate action:** An in-flight guard ignores repeated clicks while a clipboard
  write is pending, so `writeText` is dispatched exactly once per pending attempt and
  the feedback timer is never scheduled twice. The pending reset timer is cleared on
  unmount.

---

## 3. Narrow Viewport (320px)

The container is `inline-flex` with `max-width: 100%` and `min-width: 0`; the address
span truncates with ellipsis (`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`)
and the copy button does not shrink (`flex-shrink: 0`), keeping the control reachable
and the full address available via `title` and the clipboard payload.

---

## 4. Verification

- **Test file:** `frontend/src/components/CopyableAddress.test.tsx`
- **Coverage:**
  - Deterministic 320px fixture with a 56-character recipient address renders the
    truncated form and copies the full address.
  - Clipboard write denied by the browser shows the visible failure state while
    preserving the address.
  - Retry after a denied copy recovers to the copied state with exactly one write per
    attempt.
  - Repeated clicks while a copy is pending dispatch a single clipboard write.
