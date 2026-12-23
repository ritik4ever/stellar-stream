# Vesting Bar Precision Boundary (SSB-2026-341)

## Overview
This document specifies precision-boundary handling in `frontend/src/components/VestingBar.tsx` for nearly complete Stellar streams with sub-cent / single-stroop (`0.0000001`, $10^{-7}$) remaining balances.

## Root Cause & Behavior
1. **Preventing False `100.00%` Rounding:** `clampedPercent.toFixed(2)` previously rounded `99.99999999%` up to `100.00%` even when unvested stroops remained. `formatVestingPercent` now caps the formatted percentage at `99.99` whenever `remainingAmount > 0`.
2. **Avoiding Scientific Notation (`1e-7`):** `formatStellarAmount` formats Stellar amounts up to 7 decimal places and strips trailing fractional zeros, rendering `0.0000001` instead of `1e-7`.
3. **Explicit Precision-Boundary Readout:** When `0 < remainingAmount < 0.01`, `VestingBar` renders `data-testid="vesting-bar-precision"` showing the claimable (`vestedAmount`) and remaining amount (explicitly noting `(1 stroop)` when 1 stroop remains), and updates `aria-valuenow` / `aria-valuetext` accordingly.

## Verification
- **Test File:** `frontend/src/components/VestingBar.test.tsx`
- **Snapshots:** `frontend/tests/snapshots/VestingBar.snapshot.test.tsx`
