import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, afterEach } from "vitest";
import { VestingBar } from "./VestingBar";

afterEach(() => cleanup());

describe("VestingBar precision and recovery (SSB-2026-342)", () => {
  // ── Core rendering ────────────────────────────────────────────────────────

  it("renders progressbar with correct aria attributes for integer percent", () => {
    render(<VestingBar percentComplete={50} label="Vesting progress" />);

    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "50");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuetext", "50% complete");
  });

  it("includes vested and remaining amounts in aria-valuetext when provided", () => {
    render(
      <VestingBar
        percentComplete={75}
        vestedAmount={750}
        totalAmount={1000}
        remainingAmount={250}
        assetCode="USDC"
      />,
    );

    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute(
      "aria-valuetext",
      "75% complete, 750 USDC vested, 250 USDC remaining",
    );
  });

  it("displays the percent label with integer precision when value is whole", () => {
    render(
      <VestingBar
        percentComplete={33}
        vestedAmount={330}
        totalAmount={1000}
        assetCode="XLM"
      />,
    );

    expect(screen.getByTestId("vesting-bar-percent")).toHaveTextContent("33%");
  });

  it("displays sub-integer precision trimming trailing zeros", () => {
    render(
      <VestingBar
        percentComplete={66.6667}
        vestedAmount={666.667}
        totalAmount={1000}
        assetCode="USDC"
      />,
    );

    const pct = screen.getByTestId("vesting-bar-percent");
    // 66.6667 formatted to 4dp with trailing zeros stripped → "66.6667"
    expect(pct).toHaveTextContent("66.6667%");
  });

  it("displays sub-integer precision stripping unnecessary trailing zeros", () => {
    render(<VestingBar percentComplete={12.5} />);
    // 12.5000 → "12.5"
    expect(screen.getByTestId("vesting-bar-percent")).toHaveTextContent("12.5%");
  });

  // ── Boundary clamping ─────────────────────────────────────────────────────

  it("clamps percentComplete above 100 to 100 without throwing", () => {
    render(<VestingBar percentComplete={110} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByTestId("vesting-bar-percent")).toHaveTextContent("100%");
  });

  it("clamps percentComplete below 0 to 0 without throwing", () => {
    render(<VestingBar percentComplete={-5} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "0");
    expect(screen.getByTestId("vesting-bar-percent")).toHaveTextContent("0%");
  });

  it("treats non-finite percentComplete as 0", () => {
    render(<VestingBar percentComplete={NaN} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "0");
  });

  it("clamps negative remainingAmount to 0 in aria-valuetext", () => {
    render(
      <VestingBar
        percentComplete={110}
        vestedAmount={1100}
        totalAmount={1000}
        remainingAmount={-100}
        assetCode="USDC"
      />,
    );
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute(
      "aria-valuetext",
      "100% complete, 1100 USDC vested, 0 USDC remaining",
    );
  });

  // ── Stale-data recovery path ──────────────────────────────────────────────

  it("does not render the stale notice when isStale is false (default)", () => {
    render(<VestingBar percentComplete={50} />);
    expect(screen.queryByTestId("vesting-bar-stale-notice")).not.toBeInTheDocument();
  });

  it("renders stale-data notice with correct role and live region when isStale is true", () => {
    render(<VestingBar percentComplete={50} isStale />);

    const notice = screen.getByTestId("vesting-bar-stale-notice");
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveAttribute("role", "status");
    expect(notice).toHaveAttribute("aria-live", "polite");
    expect(notice).toHaveTextContent(/recent claim/i);
  });

  it("renders Refresh button inside stale notice when onRefresh is provided", () => {
    const onRefresh = vi.fn();
    render(<VestingBar percentComplete={50} isStale onRefresh={onRefresh} />);

    const btn = screen.getByTestId("vesting-bar-refresh-btn");
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveTextContent("Refresh");
    expect(btn).not.toBeDisabled();
  });

  it("calls onRefresh when the Refresh button is clicked", () => {
    const onRefresh = vi.fn();
    render(<VestingBar percentComplete={50} isStale onRefresh={onRefresh} />);

    fireEvent.click(screen.getByTestId("vesting-bar-refresh-btn"));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not render Refresh button when isStale is true but onRefresh is omitted", () => {
    render(<VestingBar percentComplete={50} isStale />);
    expect(screen.queryByTestId("vesting-bar-refresh-btn")).not.toBeInTheDocument();
  });

  it("disables Refresh button and shows 'Refreshing…' while isRefreshing is true", () => {
    const onRefresh = vi.fn();
    render(
      <VestingBar
        percentComplete={50}
        isStale
        onRefresh={onRefresh}
        isRefreshing
      />,
    );

    const btn = screen.getByTestId("vesting-bar-refresh-btn");
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("aria-busy", "true");
    expect(btn).toHaveTextContent("Refreshing…");
  });

  it("sets data-stale attribute on progressbar element when isStale is true", () => {
    render(<VestingBar percentComplete={50} isStale />);
    expect(screen.getByTestId("vesting-bar-progress")).toHaveAttribute(
      "data-stale",
      "true",
    );
  });

  it("does not set data-stale attribute when isStale is false", () => {
    render(<VestingBar percentComplete={50} />);
    expect(
      screen.getByTestId("vesting-bar-progress"),
    ).not.toHaveAttribute("data-stale");
  });

  // ── Duplicate-action safety ───────────────────────────────────────────────

  it("does not call onRefresh more than once per click (no duplicate submission)", () => {
    const onRefresh = vi.fn();
    render(<VestingBar percentComplete={50} isStale onRefresh={onRefresh} />);

    const btn = screen.getByTestId("vesting-bar-refresh-btn");
    fireEvent.click(btn);
    fireEvent.click(btn);
    // Both clicks go through, but the caller (useClaimStream / refreshStreams)
    // is responsible for de-duplication.  The button itself must remain
    // callable — not freeze the component.
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("prevents second click when isRefreshing is set after first click", () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <VestingBar percentComplete={50} isStale onRefresh={onRefresh} />,
    );

    fireEvent.click(screen.getByTestId("vesting-bar-refresh-btn"));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Caller sets isRefreshing=true after the first click
    rerender(
      <VestingBar
        percentComplete={50}
        isStale
        onRefresh={onRefresh}
        isRefreshing
      />,
    );

    fireEvent.click(screen.getByTestId("vesting-bar-refresh-btn"));
    // Disabled — still only 1 call total
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  // ── Stale notice disappears once isStale is cleared ───────────────────────

  it("removes stale notice when isStale transitions from true to false (data refreshed)", () => {
    const { rerender } = render(
      <VestingBar percentComplete={50} isStale onRefresh={vi.fn()} />,
    );

    expect(screen.getByTestId("vesting-bar-stale-notice")).toBeInTheDocument();

    // Simulate the parent calling markFresh and re-rendering
    rerender(<VestingBar percentComplete={75} isStale={false} />);

    expect(
      screen.queryByTestId("vesting-bar-stale-notice"),
    ).not.toBeInTheDocument();
    // Updated percent is reflected immediately
    expect(screen.getByTestId("vesting-bar-percent")).toHaveTextContent("75%");
  });
});
