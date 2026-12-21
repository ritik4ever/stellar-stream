# Stream action response correlation

Covers SSB-2026-496: two stream actions submitted from different tabs, and how every consumer sees the stream ID and the matching request outcome.

## The problem

Two tabs can act on the same stream at once (for example one cancels while the other pauses). A response must be tied to the request that caused it before the UI applies it, or one tab can show the other tab's result.

## What a stream action does

`createStream`, `cancelStream`, `pauseStream`, `resumeStream`, `updateStreamStartAt` and `reconcileStream` in `frontend/src/services/api.ts` go through one path, `runStreamAction`:

1. It sends an `X-Request-ID` header: `<tab id>-<sequence>-<random>`. The tab ID is stored in `sessionStorage`, so it is stable for one tab and different in every other tab. The format passes the backend's validation (`^[a-zA-Z0-9-]{1,128}$`), and the backend echoes the ID in its `X-Request-ID` response header.
2. It records the stream the action targets (known up front for everything except `create`).
3. It compares the response with what it sent, using `correlateResponse` in `frontend/src/services/requestCorrelation.ts`.

## Outcomes

| `status` | `reason` | Meaning | Applied? |
| --- | --- | --- | --- |
| `matched` | `request_id_echoed` | The echoed request ID is ours and any stream ID in the response is the one requested. | Yes |
| `unverified` | `request_id_not_echoed` | Nothing contradicts the response, but the ID was not echoed (for example a proxy removed the header), so a match cannot be proven. | Yes. Never worse than before this change. |
| `mismatch` | `request_id_mismatch` | The echoed ID belongs to a different request, such as another tab's. | **No.** Throws `ResponseCorrelationError`. |
| `mismatch` | `stream_id_mismatch` | The response is about a different stream than the one requested. | **No.** Throws `ResponseCorrelationError`. |
| `failed` | `request_failed` | An error response, or no response at all. | Not applicable. The original `ApiError` or network error is thrown. |

The request ID is checked before anything else. An error response that echoes another request's ID is a `mismatch`, so one tab's failure is never reported as another tab's.

A failed request still carries its identity: the thrown `ApiError` has `requestId`, so an error shown to the user can be reported with it and found in the backend log (which records the same ID as `correlation_id`).

## What other tabs see

Each outcome is also broadcast on the `stellarstream-stream-actions` `BroadcastChannel`. Call `subscribeToOutcomes(listener)` to receive outcomes of actions sent from **other** tabs. A tab never receives its own. Each message is:

```json
{
  "requestId": "3f9a1c07-1-9be2d4a0",
  "tabId": "3f9a1c07",
  "action": "cancel",
  "streamId": "42",
  "status": "matched",
  "reason": "request_id_echoed",
  "httpStatus": 200,
  "at": 1767225600000
}
```

Only IDs, the action name, a status and an HTTP status are sent. No amounts, addresses, tokens or response bodies. Incoming messages are validated field by field and anything malformed is dropped.

Sharing is best effort. If `BroadcastChannel` or `sessionStorage` is unavailable, the sending tab still gets its own outcome and an in-memory tab ID.

## Two tabs, one stream

| Step | Tab A | Tab B |
| --- | --- | --- |
| 1 | Sends cancel for stream `42` with request ID `A-1-...`. | Sends pause for stream `42` with request ID `B-1-...`. |
| 2 | Accepts only a response that echoes `A-1-...`. | Accepts only a response that echoes `B-1-...`. |
| 3 | Receives its outcome, then hears B's outcome over the channel. | Receives its outcome, then hears A's outcome over the channel. |

Both tabs end up with the same stream ID and the same outcome for each action. Which action wins on the server is the backend's decision, as before; this change makes sure neither tab mistakes the other's result for its own.

## Verify

```bash
cd frontend
npm test -- src/services/requestCorrelation.test.ts src/services/api.correlation.test.ts
```
