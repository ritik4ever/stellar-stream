/**
 * SSB-2026-333 — Make Detail drawer navigation accessible.
 *
 * A keyboard / screen-reader user must be able to tell which stream is shown
 * and which action is focused, follow a switch between streams while an
 * action is pending, notice the selected stream closing, and complete or
 * abandon the flow.
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../server";
import { StreamDetailDrawer } from "./StreamDetailDrawer";
import { clearCache } from "../services/api";

const SENDER = "GSENDER123";

function makeStream(id: string, status = "active") {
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
      status,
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
  signAction.mockClear();
  clearCache();
  server.use(
    http.get("/api/streams/:id", ({ params }) => HttpResponse.json({ data: makeStream(String(params.id)) })),
  );
});

function drawer(streamId: string, props: Partial<React.ComponentProps<typeof StreamDetailDrawer>> = {}) {
  return (
    <StreamDetailDrawer
      streamId={streamId}
      onClose={onClose}
      walletAddress={SENDER}
      signAction={signAction}
      {...props}
    />
  );
}

describe("StreamDetailDrawer — navigation accessibility (SSB-2026-333)", () => {
  it("names the panel and every action after the stream it acts on", async () => {
    render(drawer("42", { onPause: vi.fn().mockResolvedValue(undefined), onCancel: vi.fn() }));
    const pause = await screen.findByTestId("stream-pause-btn");

    expect(screen.getByRole("dialog", { name: "Stream detail: 42" })).toBeInTheDocument();
    const identity = screen.getByTestId("drawer-stream-identity");
    expect(identity).toHaveAttribute("id", "drawer-stream-identity");
    expect(identity).toHaveTextContent("Stream 42");
    expect(document.getElementById("stream-detail-panel")).toHaveAttribute(
      "aria-labelledby",
      "drawer-title drawer-stream-identity",
    );
    expect(pause).toHaveAttribute("aria-describedby", "drawer-stream-identity");
    expect(screen.getByTestId("stream-cancel-btn")).toHaveAttribute("aria-describedby", "drawer-stream-identity");
  });

  it("announces a switch and moves focus to the heading instead of losing it", async () => {
    const { rerender } = render(drawer("42", { onPause: vi.fn().mockResolvedValue(undefined) }));
    const pause = await screen.findByTestId("stream-pause-btn");
    pause.focus();
    expect(pause).toHaveFocus();

    rerender(drawer("43", { onPause: vi.fn().mockResolvedValue(undefined) }));

    const heading = screen.getByRole("heading", { level: 2, name: "Stream Detail" });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent("Showing stream 43.");
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 43");
  });

  it("announces a pending action, marks it busy, then returns focus to an action", async () => {
    const pending = deferred();
    const onPause = vi.fn(() => pending.promise);
    render(drawer("42", { onPause }));

    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent("Pausing stream 42…"),
    );
    expect(screen.getByTestId("drawer-pending-action")).toHaveTextContent("Pausing stream 42…");
    expect(screen.getByTestId("stream-pause-btn")).toHaveAttribute("aria-busy", "true");

    await act(async () => {
      pending.resolve();
    });

    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent("Pause for stream 42 finished."),
    );
    await waitFor(() => expect(document.activeElement).toHaveAttribute("data-drawer-action"));
  });

  it("announces the selected stream closing and keeps focus inside the drawer", async () => {
    let status = "active";
    server.use(
      http.get("/api/streams/:id", ({ params }) =>
        HttpResponse.json({ data: makeStream(String(params.id), status) }),
      ),
    );
    const onCancel = vi.fn(async () => {
      status = "canceled";
    });

    render(drawer("42", { onCancel }));
    fireEvent.click(await screen.findByText("Cancel Stream"));

    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
        "Stream 42 is now canceled. Actions are no longer available.",
      ),
    );
    expect(screen.queryByText("Cancel Stream")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2, name: "Stream Detail" })).toHaveFocus(),
    );
  });

  it("lets the user abandon the flow with Escape while an action is pending", async () => {
    const pending = deferred();
    const onPause = vi.fn(() => pending.promise);
    render(drawer("42", { onPause }));

    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPause).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve();
    });
  });
});
