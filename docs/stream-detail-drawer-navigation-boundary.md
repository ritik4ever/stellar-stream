# Stream detail drawer navigation

The drawer header identifies the selected stream. Pause, Resume, and Cancel
Stream announce that identity when a user focuses the control.

When an action is pending, opening another stream moves focus to the new
stream's heading. The drawer names the action and its original stream next to
the disabled controls. Closing and reopening the drawer preserves the pending
action, and the dashboard table also blocks stream actions until it settles.

A failure appears on the stream where it occurred. If the selected stream
closes, the drawer removes actions and announces its final status. If the stream
disappears, the drawer keeps the stream ID and last known details visible.
**Retry** reloads the stream, and **Close drawer** returns to the table.

`frontend/src/components/StreamDetailDrawerNavigationBoundary.test.tsx`
uses deferred actions and mocked stream responses to verify focus, action
identity, failure recovery, and duplicate prevention.
