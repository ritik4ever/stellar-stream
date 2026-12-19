import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CliffMarker } from "./CliffMarker";

const startAt = Date.UTC(2026, 0, 1) / 1000;

describe("CliffMarker", () => {
  it("shows the start and end boundary and preserves keyboard focus on schedule updates", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <CliffMarker startAt={startAt} cliffSeconds={0} durationSeconds={60} now={startAt} />,
    );
    const marker = screen.getByRole("status");
    await user.tab();
    expect(marker).toHaveFocus();
    expect(marker).toHaveTextContent("Cliff at stream start");
    expect(marker).toHaveTextContent("0% vested at the cliff");
    expect(marker.querySelector("time")).toHaveAttribute("datetime", "2026-01-01T00:00:00.000Z");

    rerender(<CliffMarker startAt={startAt} cliffSeconds={60} durationSeconds={60} now={startAt} />);
    expect(marker).toHaveFocus();
    expect(marker).toHaveAttribute("aria-live", "polite");
    expect(marker).toHaveTextContent("Cliff at stream end");
    expect(marker).toHaveTextContent("100% vested at the cliff");
    expect(marker).toHaveTextContent("Pending");
    expect(marker.querySelector("time")).toHaveAttribute("datetime", "2026-01-01T00:01:00.000Z");
  });

  it("announces invalid data and recovers when the schedule is corrected", () => {
    const { rerender } = render(
      <CliffMarker startAt={startAt} cliffSeconds={60} durationSeconds={0} now={startAt} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Cliff details are unavailable");
    rerender(<CliffMarker startAt={startAt} cliffSeconds={30} durationSeconds={60} now={startAt + 30} />);
    expect(screen.getByRole("status")).toHaveTextContent("50% vested at the cliff");
    expect(screen.getByRole("status")).toHaveTextContent("Reached");
  });
});
