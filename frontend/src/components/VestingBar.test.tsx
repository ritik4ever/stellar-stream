import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import {
  VestingBar,
  formatStellarAmount,
  formatVestingPercent,
} from "./VestingBar";

describe("VestingBar precision boundary (SSB-2026-341)", () => {
  afterEach(() => {
    cleanup();
  });

  it("formats Stellar stroop amounts without scientific notation", () => {
    expect(formatStellarAmount(0.0000001)).toBe("0.0000001");
    expect(formatStellarAmount(999.9999999)).toBe("999.9999999");
    expect(formatStellarAmount(500)).toBe("500");
    expect(formatStellarAmount(-1)).toBe("0");
    expect(formatStellarAmount(Number.NaN)).toBe("0");
  });

  it("never rounds percentage up to 100.00% when remaining tokens exist", () => {
    expect(formatVestingPercent(99.99999999, 0.0000001)).toBe("99.99");
    expect(formatVestingPercent(100, 0.0000001)).toBe("99.99");
    expect(formatVestingPercent(100, 0)).toBe("100.00");
    expect(formatVestingPercent(50, 500)).toBe("50.00");
  });

  it("shows claimable amount, 1 stroop remaining, and non-100% progress for a nearly complete stream", () => {
    render(
      <VestingBar
        percentComplete={99.99999999}
        vestedAmount={999.9999999}
        totalAmount={1000}
        remainingAmount={0.0000001}
        assetCode="XLM"
        status="active"
      />,
    );

    expect(screen.getByText("99.99%")).toBeInTheDocument();
    expect(screen.queryByText("100.00%")).not.toBeInTheDocument();
    expect(screen.getByText("999.9999999 / 1000 XLM vested")).toBeInTheDocument();

    const precisionNote = screen.getByTestId("vesting-bar-precision");
    expect(precisionNote).toHaveTextContent("Claimable: 999.9999999 XLM");
    expect(precisionNote).toHaveTextContent("0.0000001 XLM (1 stroop) remaining");

    const progressBar = screen.getByRole("progressbar");
    expect(progressBar).toHaveAttribute("aria-valuenow", "99.99");
    expect(progressBar).toHaveAttribute(
      "aria-valuetext",
      "99.99% complete, 999.9999999 XLM vested, 0.0000001 XLM remaining",
    );
  });

  it("omits the precision boundary note when the stream is fully vested", () => {
    render(
      <VestingBar
        percentComplete={100}
        vestedAmount={1000}
        totalAmount={1000}
        remainingAmount={0}
        assetCode="XLM"
        status="completed"
      />,
    );

    expect(screen.getByText("100.00%")).toBeInTheDocument();
    expect(screen.queryByTestId("vesting-bar-precision")).not.toBeInTheDocument();
  });
});
