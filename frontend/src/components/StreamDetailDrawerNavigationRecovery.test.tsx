/**
 * SSB-2026-332 — Recover Detail drawer navigation after failure.
 *
 * The drawer stays mounted when the dashboard switches `streamId`, so an
 * action submitted for one stream can finish while another is shown. These
 * tests pin down that:
 *  - the result of an action is applied to the stream it was sent for, never
 *    to the stream now on screen;
 *  - an action can never be dispatched twice (double click, or from another
 *    stream while one is still pending);
 *  - a failure is kept for the stream it belongs to and never retried
 *    automatically;
 *  - a stream that disappears keeps its last known identity visible, with a
 *    retry that only re-reads and a way to close the drawer.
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
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Serves every stream id and counts requests per id. */
function countingStreams() {
  const requests: Record<string, number> = {};
  server.use(
    http.get("/api/streams/:id", ({ params }) => {
      const id = String(params.id);
      requests[id] = (requests[id] ?? 0) + 1;
      return HttpResponse.json({ data: makeStream(id) });
    }),
  );
  return requests;
}

const onClose = vi.fn();
const signAction = vi.fn().mockResolvedValue("sig");

beforeEach(() => {
  onClose.mockClear();
  signAction.mockClear();
  clearCache();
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

describe("StreamDetailDrawer — navigation recovery (SSB-2026-332)", () => {
  it("applies a pending action's result to its own stream after switching, without refetching the old stream", async () => {
    const requests = countingStreams();
    const pause = deferred();
    const onPause = vi.fn(() => pause.promise);

    const { rerender } = render(drawer("42", { onPause }));
    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledWith("42"));

    rerender(drawer("43", { onPause }));
    await waitFor(() => expect(screen.getByText("43")).toBeInTheDocument());

    // The other stream's action is shown as pending and this stream is locked.
    expect(screen.getByTestId("drawer-pending-elsewhere")).toHaveTextContent(
      "Pause for stream 42 is still in progress",
    );
    expect(screen.getByTestId("stream-pause-btn")).toBeDisabled();
    fireEvent.click(screen.getByTestId("stream-pause-btn"));
    expect(onPause).toHaveBeenCalledTimes(1);

    const requestsFor42 = requests["42"];
    await act(async () => {
      pause.resolve();
    });

    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
        "Pause for stream 42 finished while you were viewing stream 43.",
      ),
    );
    // Stream 43 is still the one on screen; stream 42 was not re-read into it.
    expect(requests["42"]).toBe(requestsFor42);
    expect(screen.getByText("43")).toBeInTheDocument();
    expect(screen.queryByText("42")).not.toBeInTheDocument();
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 43");
    expect(screen.queryByTestId("drawer-pending-action")).not.toBeInTheDocument();
    expect(screen.getByTestId("stream-pause-btn")).not.toBeDisabled();
  });

  it("never dispatches the same action twice on a fast double click", async () => {
    countingStreams();
    const pause = deferred();
    const onPause = vi.fn(() => pause.promise);

    render(drawer("42", { onPause }));
    const btn = await screen.findByTestId("stream-pause-btn");
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(onPause).toHaveBeenCalledTimes(1));
    expect(signAction).toHaveBeenCalledTimes(1);

    await act(async () => {
      pause.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("stream-pause-btn")).not.toBeDisabled());
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(signAction).toHaveBeenCalledTimes(1);
  });

  it("keeps a failure with the stream it belongs to and never retries it", async () => {
    countingStreams();
    const pause = deferred();
    const onPause = vi.fn(() => pause.promise);

    const { rerender } = render(drawer("42", { onPause }));
    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledTimes(1));

    rerender(drawer("43", { onPause }));
    await waitFor(() => expect(screen.getByText("43")).toBeInTheDocument());

    await act(async () => {
      pause.reject(new Error("Network down"));
    });

    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
        "Pause for stream 42 failed: Network down. Open stream 42 to review it.",
      ),
    );
    // Not shown against the stream on screen.
    expect(screen.queryByText("Network down")).not.toBeInTheDocument();

    // Back on stream 42 the error is there, and nothing was resent.
    rerender(drawer("42", { onPause }));
    expect(await screen.findByText("Network down")).toBeInTheDocument();
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(signAction).toHaveBeenCalledTimes(1);
  });

  it("keeps the last known stream visible when it disappears, with read-only retry and close", async () => {
    let gone = false;
    server.use(
      http.get("/api/streams/:id", ({ params }) => {
        if (gone) return HttpResponse.json({ error: "Stream not found" }, { status: 404 });
        return HttpResponse.json({ data: makeStream(String(params.id)) });
      }),
    );
    const onCancel = vi.fn(async () => {
      gone = true;
    });

    render(drawer("42", { onCancel }));
    fireEvent.click(await screen.findByText("Cancel Stream"));

    expect(await screen.findByText("Stream not found")).toBeInTheDocument();
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 42");
    const lastKnown = screen.getByTestId("drawer-last-known");
    expect(lastKnown).toHaveTextContent("active");
    expect(lastKnown).toHaveTextContent("1000 USDC");
    expect(screen.getByTestId("drawer-missing-hint")).toHaveTextContent(/without resending any action/i);
    expect(screen.queryByText("Cancel Stream")).not.toBeInTheDocument();

    // Retry only re-reads the stream.
    gone = false;
    fireEvent.click(screen.getByText("Retry"));
    expect(await screen.findByText("Cancel Stream")).toBeInTheDocument();
    expect(onCancel).toHaveBeenCalledTimes(1);

    // And the user can always abandon the flow.
    gone = true;
    fireEvent.click(screen.getByText("Cancel Stream"));
    fireEvent.click(await screen.findByTestId("drawer-missing-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
