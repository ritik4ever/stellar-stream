# Offline transaction guard (SSB-2026-330 / #1566)

Covers the boundary and failure state where a claim transaction is signed in Freighter and the connection drops before the RPC acknowledgement is received. On reconnect the browser must verify the existing transaction instead of sending a duplicate claim.

## Current behavior before this change

`OfflineBanner` only showed a generic offline warning. `claimWithFreighter` threw a generic error when `sendTransaction` failed, and `useClaimStream` marked the claim as `failed`. Nothing recorded the signed transaction reference, so after reconnecting the recipient could press Claim again and submit a duplicate transaction even though the first one may have succeeded.

## Guarded states

| State | Trigger | UI and behavior |
| --- | --- | --- |
| `pending` | Claim starts and the guarded transaction is recorded before calling `claimStream`. | Claim button shows `Claiming…` and is disabled. The offline banner can show the local reference if the browser goes offline during submission. |
| `unknown` | Submission throws without an acknowledgement (`SorobanClaimError` code `TRANSACTION_OUTCOME_UNKNOWN` / `TRANSACTION_STATUS_UNKNOWN` / `MISSING_TRANSACTION_HASH`, an error carrying `transactionReference`, or any failure while offline). | Claim state becomes `unknown` with a transaction reference. The claim button shows `Awaiting confirmation` and is disabled. `useClaimStream` rejects further `claim()` calls while unresolved. `OfflineBanner` and the recipient dashboard show the reference and explain that duplicate claim actions are disabled. |
| `recovering` | The browser reconnects (`online` event), or the user presses **Check transaction status**. | Status checks are deduplicated. The claim remains disabled and no new claim transaction is sent while verification is in flight. |
| Confirmed recovery | `reconcileStream` is called, then `getStreamHistory` contains a matching `claimed` event (matching `txHash`, or a claimed event for the same recipient at/after the guarded transaction time). | The guard clears, `useClaimStream` emits the normal `confirmed` state and success callback, the dashboard shows the success toast with the transaction hash, and `claimStream` has still been called only once for the action. |
| Still unknown | History has no matching claimed event yet, or the history request fails. | The reference stays visible, the claim button remains disabled, and **Check transaction status** stays available once online. No duplicate transaction is sent. |

## Transaction references

`claimWithFreighter` derives the transaction reference from the signed Soroban transaction hash (`Transaction.hash()` from `@stellar/stellar-sdk`) before calling `sendTransaction`. If the send acknowledgement is lost, the thrown `SorobanClaimError` carries that reference. When no hash is available, `useClaimStream` uses a local `claim-<streamId>-...` reference so the user still has a stable identifier to report while recovery runs.

## Deterministic component fixtures

`OfflineBanner` accepts optional deterministic props, so tests and Storybook-style fixtures can pin connection loss and reconnect states without touching browser events or the shared store:

- `isOnline` — override connection state.
- `pendingTransaction` — fixture with `reference`, `streamId`, `action`, and `status` (`pending | unknown | recovering`).
- `checking` / `recoveryError` — recovery progress and error messaging.
- `onCheckStatus` — callback invoked by **Check transaction status**.

When these props are omitted (the app default), `OfflineBanner` reads the shared guard store (`useOfflineTransactionGuard`) and browser online status.

## Tests and safety

Focused tests use mocks and MSW handlers only — no live RPC, wallet extension, or funds are used:

- `frontend/src/components/OfflineBanner.test.tsx` — deterministic offline, restored, checking, recovery-error, and dismissed fixtures; asserts the transaction reference, duplicate-disabled notice, and disabled status checks while offline.
- `frontend/src/components/RecipientDashboard.offlineGuard.test.tsx` — connection loss after signing with a mocked claim rejection and MSW reconcile/history handlers. Asserts the reference is shown, the claim action is disabled and cannot call `claimStream` again, reconnect recovery confirms without a duplicate call, and an unresolved reconnect stays disabled until **Check transaction status** confirms it.
- `frontend/src/hooks/useClaimStream.test.ts` — unknown state, reference propagation, failure callback, and duplicate-call blocking.
- `frontend/src/services/soroban.test.ts` — `sendTransaction` acknowledgement loss surfaces `TRANSACTION_OUTCOME_UNKNOWN` with the signed transaction reference.

Verify with:

```bash
cd frontend
npx vitest run src/components/OfflineBanner.test.tsx \
  src/components/RecipientDashboard.offlineGuard.test.tsx \
  src/hooks/useClaimStream.test.ts \
  src/services/soroban.test.ts
```

## Files

- `frontend/src/services/offlineTransactionGuard.ts` — shared guard store, unknown-outcome classification, and reconcile/history recovery.
- `frontend/src/hooks/useOfflineTransactionGuard.ts` — React external-store hook.
- `frontend/src/hooks/useClaimStream.ts` — `unknown` claim state, duplicate blocking, reconnect recovery, and success handoff.
- `frontend/src/services/soroban.ts` — signed transaction reference and unknown-outcome errors.
- `frontend/src/components/OfflineBanner.tsx` — offline/restored transaction guard banner and deterministic fixture props.
- `frontend/src/components/RecipientDashboard.tsx` — disabled duplicate claim action and unknown-status notice.
- `frontend/src/index.css` — unknown transaction notice styling.
