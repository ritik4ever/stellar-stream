# Detail Drawer Navigation Accessibility (SSB-2026-333)

## Overview
Keyboard and screen-reader behaviour of `StreamDetailDrawer` when the user switches between streams while an action is pending, and when the selected stream closes or disappears.

---

## 1. Stream identity
- The header shows `Stream <id>` (`#drawer-stream-identity`) under the "Stream Detail" heading. It sits in the non-scrolling header, so it is always visible.
- The panel is labelled by both the heading and the identity: `aria-labelledby="drawer-title drawer-stream-identity"`. The dialog keeps its `Stream detail: <id>` label.
- Every action button (Pause, Resume, Cancel Stream) has `aria-describedby="drawer-stream-identity"`. A screen reader announces which stream the focused action will affect, and the visible button text is unchanged.

## 2. Announcements
A polite, atomic live region (`data-testid="drawer-nav-announcer"`) announces:

| Event | Message |
| --- | --- |
| Switched stream | `Showing stream 43.` |
| Action submitted | `Pausing stream 42…` |
| Action finished on the shown stream | `Pause for stream 42 finished.` |
| Action finished after switching away | `Pause for stream 42 finished while you were viewing stream 43.` |
| Action failed on the shown stream | `Pause for stream 42 failed. Nothing was resent.` (the error itself is a `role="alert"`) |
| Action failed after switching away | `Pause for stream 42 failed: <reason>. Open stream 42 to review it.` |
| Shown stream closed | `Stream 42 is now canceled. Actions are no longer available.` |

## 3. Focus
- **On open,** focus goes to the close button, as before.
- **On a stream switch,** focus moves to the "Stream Detail" heading (`tabIndex=-1`). The previously focused control, often an action button, is unmounted while the next stream loads, and focus would otherwise drop to `<body>`.
- **When an action finishes on the shown stream,** focus moves to the next available action, for example from Pause to Resume. If no action is left, it moves to the heading.
- **When the shown stream closes,** focus moves to the heading if it was lost.
- **Pending buttons** keep `aria-busy="true"`.

## 4. Completing or abandoning the flow
- Escape and the close button always close the drawer, including while an action is pending. The submitted action is not cancelled, and no second action is sent.
- When the stream disappears, the alert offers **Retry**, which never resends an action, and **Close drawer**.

---

## Verification
- **Test file:** `frontend/src/components/StreamDetailDrawerNavigationA11y.test.tsx`
