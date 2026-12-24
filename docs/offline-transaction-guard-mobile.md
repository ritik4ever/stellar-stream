# Offline claim recovery on small screens

After Freighter signs a claim, the app displays the signed transaction hash and
stream ID before sending the transaction to Stellar RPC. The guard remains
visible during connection loss and while the transaction outcome is unknown.
Single and batch claims stay disabled while the current claim is unresolved.

After reconnecting, **Check transaction status** reads the original hash from
Stellar RPC. A successful lookup completes the original claim and reconciles it
with the backend. A recorded failure or a confirmed expiry releases the claim
controls. When RPC history cannot establish the outcome, the guard continues
to show the reference and allows another status check. Recovery never submits
another transaction.

The guard follows the current page session across app navigation. Refreshing
the browser clears the in-memory claim recovery state.

At 320px with 200% text sizing, the reference wraps and the controls stack.
Run the mocked browser fixture from `frontend` with
`npx playwright test --config=playwright.offline-guard.config.ts`.
`src/services/soroban.test.ts` covers the signing and RPC lifecycle with mocks.
