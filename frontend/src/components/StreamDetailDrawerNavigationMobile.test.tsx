/**
 * SSB-2026-334 — Keep Detail drawer navigation readable on small screens.
 *
 * Layout is not measured by the DOM test environment, so these tests check
 * the structure the CSS relies on: stream identity and pending-action status
 * live in the non-scrolling header (never scrolled or clipped away), controls
 * keep 44px touch targets while locked, and the stylesheet wraps long ids and
 * stacks controls at 320px / 200% text zoom.
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../server";
import { StreamDetailDrawer } from "./StreamDetailDrawer";
import { clearCache } from "../services/api";
import { readFileSync } from "node:fs";

// Read from disk: Vitest stubs CSS imports, so a module import would be empty.
const stylesheet = readFileSync(new URL("../index.css", import.meta.url), "utf8");

const SENDER = "GSENDER123";
const LONG_ID = "stream-with-a-very-long-identifier-0123456789abcdef0123456789abcdef";

function makeStream(id: string) {
  return {
    id,
    sender: SENDER,
    recipient: "GRECIPIENT456",
    assetCode: "USDC",
    totalAmount: 1000,
    durationSeconds: 86400,
    startAt: 1700000000,
    createdAt: 1699990000,
    progress: {
      status: "active",
      ratePerSecond: 0.01157,
      elapsedSeconds: 43200,
      vestedAmount: 500,
      remainingAmount: 500,
      percentComplete: 50,
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const onClose = vi.fn();
const signAction = vi.fn().mockResolvedValue("sig");

beforeEach(() => {
  onClose.mockClear();
  clearCache();
  server.use(
    http.get("/api/streams/:id", ({ params }) => HttpResponse.json({ data: makeStream(String(params.id)) })),
  );
});

function narrow(streamId: string, onPause: (id: string) => Promise<void>) {
  return (
    <div style={{ width: "320px", overflowX: "hidden" }}>
      <StreamDetailDrawer
        streamId={streamId}
        onClose={onClose}
        walletAddress={SENDER}
        signAction={signAction}
        onPause={onPause}
        onCancel={vi.fn().mockResolvedValue(undefined)}
      />
    </div>
  );
}

describe("StreamDetailDrawer — navigation on small screens (SSB-2026-334)", () => {
  it("keeps stream identity and the pending action in the non-scrolling header while switching", async () => {
    const pending = deferred();
    const onPause = vi.fn(() => pending.promise);
    const { rerender } = render(narrow(LONG_ID, onPause));

    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    rerender(narrow("43", onPause));
    await waitFor(() => expect(screen.getByText("43")).toBeInTheDocument());

    const identity = screen.getByTestId("drawer-stream-identity");
    const pendingStatus = screen.getByTestId("drawer-pending-action");
    for (const el of [identity, pendingStatus]) {
      expect(el.closest(".drawer-header")).not.toBeNull();
      expect(el.closest(".drawer-body")).toBeNull();
    }
    expect(identity).toHaveClass("drawer-identity");
    expect(pendingStatus).toHaveTextContent(`Pause for stream ${LONG_ID} is still in progress`);

    // Locked controls stay visible with full touch targets, and the reason is
    // printed right next to them.
    const pauseBtn = screen.getByTestId("stream-pause-btn");
    const cancelBtn = screen.getByTestId("stream-cancel-btn");
    for (const btn of [pauseBtn, cancelBtn]) {
      expect(btn).toBeDisabled();
      expect(btn).toHaveStyle({ minHeight: "44px", minWidth: "44px" });
    }
    const notice = screen.getByTestId("drawer-pending-elsewhere");
    expect(notice.closest('[data-testid="stream-progress-actions"]')).not.toBeNull();

    await act(async () => {
      pending.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId("drawer-pending-action")).not.toBeInTheDocument());
    expect(screen.getByTestId("stream-pause-btn")).not.toBeDisabled();
  });

  it("offers retry and close as separate controls when the selected stream disappears", async () => {
    server.use(
      http.get("/api/streams/:id", () => HttpResponse.json({ error: "Stream not found" }, { status: 404 })),
    );
    render(narrow("missing-on-mobile", vi.fn()));

    const close = await screen.findByTestId("drawer-missing-close");
    const retry = screen.getByText("Retry");
    expect(close.parentElement).toBe(retry.parentElement);
    expect(close.parentElement).toHaveClass("drawer-recovery-actions");
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("styles wrap long ids and stack controls at 320px and 200% text zoom", () => {
    const css = stylesheet.replace(/\s+/g, " ");
    expect(css).toMatch(/\.drawer-identity \{[^}]*word-break: break-all;/);
    expect(css).toMatch(/\.drawer-heading \{[^}]*min-width: 0;/);
    expect(css).toMatch(/\.drawer-recovery-actions > button \{[^}]*min-height: 44px;/);
    expect(css).toMatch(
      /@media \(max-width: 360px\) \{ \.drawer-panel \{[^}]*\} \.drawer-header \{[^}]*flex-wrap: wrap;/,
    );
  });
});
