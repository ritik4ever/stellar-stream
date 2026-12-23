# Stream Progress Broadcast Ordering

**Batch ID**: SSB-2026-471  
**Area**: `backend` + `frontend`

This document specifies how `stream_progress` WebSocket updates are ordered so every subscribed consumer observes monotonic progress per stream, including when two updates share the same timestamp.

---

## 1. Wire Contract

Each accepted update sent by `broadcastStreamProgress` has this shape:

```json
{
  "type": "stream_progress",
  "streamId": "stream-1",
  "vestedAmount": 250,
  "percentComplete": 25,
  "timestamp": 1700000000000,
  "sequence": 2
}
```

- `timestamp` is the server wall-clock time in milliseconds, clamped to be non-decreasing per stream.
- `sequence` is a per-stream counter starting at `1` and incrementing by exactly one for every accepted update.
- Streams are ordered independently: stream A and stream B can both start at sequence `1`.

## 2. Server Ordering Rules (`backend/src/services/websocket.ts`)

1. **Monotonic progress**: if an incoming update has a lower `vestedAmount` or lower `percentComplete` than the last update broadcast for that stream, it is suppressed and the call returns `false`. This prevents clock rollback or stale reads from regressing subscribers.
2. **Clock rollback**: if the wall clock moves backwards but progress advances, the update is still broadcast with `timestamp = max(now, previous timestamp)`. `sequence` identifies it as newer.
3. **Same timestamp**: two updates produced in the same millisecond both carry that timestamp. The second receives `sequence = previous + 1`, so the later update always has the higher sequence.
4. **Order state lifecycle**: ordering state is reset when `initWebSocket` initializes a WebSocket server (process/server restart). After a restart, `timestamp` moves forward while `sequence` restarts at `1`.
5. **Broadcast fan-out**: `streamProgressBroadcaster.runBroadcastCycle()` calculates progress once per active stream and calls `broadcastStreamProgress` once, so all subscribed clients receive the same `(timestamp, sequence)` pair in WebSocket frame order.

## 3. Consumer Ordering Rules

Consumers compare updates per stream using the tuple `(timestamp, sequence)`:

1. A newer timestamp wins.
2. If timestamps are equal, the higher `sequence` wins. This is the tie-breaker for two updates with the same timestamp.
3. Equal timestamp and equal sequence is a duplicate and is ignored.
4. An update with a missing or older timestamp is ignored.
5. Messages with no ordering metadata keep the legacy accept-all behavior.

The shared frontend helper is `frontend/src/utils/progressOrdering.ts` (`isNewerProgressUpdate`). Both `DashboardPage` and `StreamsTable` use it before applying a `stream_progress` payload. `StreamsTable` accepts both the flat wire payload above and the legacy nested `progress` object.

## 4. Verification

```bash
cd backend
npx vitest run src/services/websocket.isolation.test.ts src/services/streamProgressBroadcaster.test.ts

cd ../frontend
npx vitest run src/utils/progressOrdering.test.ts src/components/StreamsTable.test.tsx src/pages/DashboardPage.test.tsx
```

Covered cases:

- First update has sequence `1`; same-millisecond updates get `[1, 2]` with identical timestamps.
- Regressive `vestedAmount`/`percentComplete` is not broadcast.
- Wall-clock rollback keeps timestamps non-decreasing and sequences strictly increasing.
- Ordering counters are isolated per stream.
- Frontend consumers accept higher timestamps or same-timestamp higher sequences and reject stale/duplicate updates.
