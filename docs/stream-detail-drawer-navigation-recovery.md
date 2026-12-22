# Detail Drawer Navigation Recovery (SSB-2026-332)

## Overview
`StreamDetailDrawer` stays mounted while the dashboard switches its `streamId`, so an action (cancel, pause or resume) submitted for one stream can still be running when the user opens another one. This document describes how the drawer recovers when the selected stream changes, closes or disappears mid-flow.

---

## 1. Problem Addressed
- **Result applied to the wrong stream.** Before this change, an action's completion called `fetchData(<old id>, true)` even after the user had switched streams. The old stream's data was loaded under the new stream's identity, and the old action's error appeared against the new stream.
- **Duplicate dispatch.** Only the button for the running action was disabled. A second action could start while the first was pending, and a fast double click could get past the async state update.
- **No recovery path for a vanished stream.** When a refresh returned 404 (for example, the stream was archived), the drawer hid everything it knew about the stream and offered only a retry.

---

## 2. Behaviour

1. **Actions are tied to the stream they were sent for.**
   - The drawer records the in-flight action as `{ kind, streamId }`.
   - If the user is still viewing that stream when the action finishes, the drawer refreshes it.
   - If the user has switched away, nothing on screen changes and the outcome is announced instead, e.g. "Pause for stream 42 finished while you were viewing stream 43."
   - An error is kept for its own stream. It shows only when the user returns to that stream.
2. **No duplicate on-chain actions.**
   - A synchronous ref guard allows one action at a time, and every action button is disabled while any action is pending, on any stream.
   - When the pending action belongs to another stream, the Actions section says so: "Pause for stream 42 is still in progress. Actions for this stream unlock when it finishes."
   - A failed action is never resent automatically. The user decides whether to try again.
3. **The stream closes or disappears.**
   - If a refresh shows the stream is now `completed` or `canceled`, the actions disappear and this is announced (see the a11y doc).
   - If a refresh returns 404, the "Stream not found" alert keeps the last known status and amount, and the header still shows the stream's identity.
   - The alert offers **Retry**, which only re-reads the stream and never resends an action, and **Close drawer**.

---

## 3. Verification
- **Test file:** `frontend/src/components/StreamDetailDrawerNavigationRecovery.test.tsx`
- **Coverage:**
  - Switching streams while a pause is pending: the old stream is not refetched into the drawer, the outcome is announced, and the new stream's actions stay locked until the pending action finishes.
  - A fast double click dispatches `signAction` and `onPause` exactly once.
  - A failure on stream A is not shown on stream B. It appears when the user returns to A, and is not retried.
  - A stream that disappears after cancel keeps its last known state. Retry re-reads without resending the cancel, and Close drawer calls `onClose`.
