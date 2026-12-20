# Metrics counter reset and counted-event outcomes

Covers SSB-2026-491 (counter source and reliable rate after a restart) and SSB-2026-495 (a redacted reference and a pending or committed outcome for an indexer event that is replayed).

## Where the counters live

The Prometheus counters in `backend/src/services/metrics.ts` (for example `events_indexed_total` and `indexer_events_deduped_total`) live in process memory. **A restart starts every counter again from zero. Nothing is persisted.** The database is the durable record; the counters are not.

Every consumer reads the same two facts about that:

| Surface | What it shows |
| --- | --- |
| `GET /metrics` | `counters_started_at_seconds` (Unix time the counters last started from zero) and `counter_source_info{source="process_memory",instance="<id>"} 1`. A later `counters_started_at_seconds` than before means a restart reset every counter. |
| `GET /api/indexer/monitoring` | `counters.counterSource` with `source`, `instanceId`, `startedAt`, `uptimeSeconds`, `resetsOnRestart: true`, `persisted: false`. |
| `GET /api/metrics` | `counterSource` next to the unchanged `data` field. |

`instanceId` is a random per-process value. If it changes between two reads, the process restarted.

## Reliable rate

`GET /api/indexer/monitoring` also returns `counters.eventsIndexed` and `counters.eventsDeduped`, each with a `total` and a `rate`. The rate is only a number when it can be trusted:

| `rate.reason` | `reliable` | `ratePerSecond` | When |
| --- | --- | --- | --- |
| `ok` | true | number | Two samples from the same process, value did not fall, window between 1 second and 15 minutes. |
| `no_previous_sample` | false | null | The first request after startup. |
| `process_restarted` | false | null | The `instanceId` changed between samples. |
| `counter_reset` | false | null | The value fell. |
| `clock_went_backwards` | false | null | The newer sample is older than the previous one. |
| `interval_too_short` | false | null | Under 1 second apart, too noisy to call a rate. |
| `interval_too_long` | false | null | Over 15 minutes apart, too stale to call current. |
| `invalid_sample` | false | null | A negative, infinite or missing value. |

A rate is never negative and is never guessed. After one unreliable answer the next request compares against the newest sample, so a restart costs one unreliable reading, not a permanently poisoned one. In Prometheus, keep using `rate()` or `increase()`: they already handle counter resets. The JSON rate exists for consumers that read the API directly.

Samples are kept per process and taken when `/api/indexer/monitoring` is requested, so a rate describes the time between two requests.

## Counted-event references and outcomes

When the indexer writes a batch of events it records each event under a **redacted reference** (`evt_` plus 12 hex characters, a one-way hash of the RPC event id). The raw event id is never stored or returned.

`counters.recentEvents` lists the 20 most recent, newest first:

```json
{ "ref": "evt_3f9a1c07d2b4", "state": "committed", "replays": 1, "ledger": 105 }
```

| `state` | Meaning |
| --- | --- |
| `pending` | The event was handled inside a database transaction that has not committed yet. Its count is not in the counters. |
| `committed` | The transaction committed. The row exists and the counters include it. |

`replays` is how many times the same event was served again after it was committed. A replay is skipped by `INSERT OR IGNORE`, counted in `indexer_events_deduped_total`, and never counted twice in `events_indexed_total`.

Rules an operator can rely on:

- Counters are incremented only after the transaction commits, so a `committed` event is always one the counters include.
- If the transaction rolls back, its pending marks are removed. Nothing claims a count that did not happen.
- After a restart the in-memory record is empty. An event replayed after a restart is reported as `committed` with `replays: 1`, because its row already exists in the database.
- The same references appear in the indexer log as `replayedEventRefs` (at most 10 per batch) on the lines "indexer replayed already-committed events" and "indexer page: duplicate events silently skipped", so a log line can be matched to a monitoring row.
- The record keeps the most recent 500 events and drops the oldest. An event that is not in it is simply not listed.

## Privacy

The counter source, rates and references carry no RPC URL, contract ID, wallet address or payload, and no raw event id.

## Verify without a network

```bash
cd backend
npm test -- src/services/counterSource.test.ts src/services/indexerCounterReport.test.ts src/services/indexer.countedEvents.test.ts
```
