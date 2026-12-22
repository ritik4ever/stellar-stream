# Detail Drawer Navigation on Small Screens (SSB-2026-334)

## Overview
How `StreamDetailDrawer` keeps the stream's identity, the pending action and the controls readable and operable at **320px** width and **200% text zoom** while the user switches between streams with an action pending.

---

## 1. Layout rules
- **Pinned header.**
  - The identity (`Stream <id>`) and the pending-action status ("Pausing stream 42…" or "Pause for stream 42 is still in progress") live in `.drawer-header`, outside the scrolling `.drawer-body`.
  - They stay on screen however far the user scrolls, and text zoom grows the header instead of clipping it.
- **No horizontal overflow.**
  - `.drawer-identity` uses `overflow-wrap: anywhere; word-break: break-all`, so long stream ids wrap.
  - `.drawer-heading` has `min-width: 0`, so the flex header can shrink.
- **At ≤360px** (which also covers a 640px viewport at 200% zoom):
  - the header wraps, so the close button drops below the identity instead of squeezing it;
  - the panel padding shrinks;
  - recovery buttons (Retry, Close drawer) go full width.
  - The existing ≤480px rule already stacks the action buttons full width.
- **Touch targets.**
  - Action and recovery buttons keep a 44px minimum height and width, including while locked by a pending action.
  - When a pending action elsewhere locks the controls, the reason is printed next to them (`.drawer-pending-notice`).
- **Zoom-friendly sizing.** All new sizes use `rem`/`em`, so they scale with text zoom.

---

## 2. Verification
- **Test file:** `frontend/src/components/StreamDetailDrawerNavigationMobile.test.tsx`
- **Coverage:**
  - Identity and pending status are rendered in the header and not in the scrolling body, while switching streams with a pending action. A long id is used.
  - Locked controls stay visible with 44px targets, next to the notice explaining why.
  - Retry and Close drawer sit side by side in `.drawer-recovery-actions` when the stream disappears.
  - The stylesheet rules above exist: id wrapping, a shrinkable heading, 44px recovery targets and the 360px header wrap.
- **Manual check:** open the dashboard in device mode at 320×640 and at 200% zoom, start a pause, switch streams, and confirm the identity, the pending notice and every button stay visible without horizontal scroll.
