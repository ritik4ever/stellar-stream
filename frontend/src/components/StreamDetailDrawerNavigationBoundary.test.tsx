/**
 * SSB-2026-335 — Cover Detail drawer navigation boundary and failure.
 *
 * The drawer stays mounted when the dashboard switches `streamId`, so an
 * action submitted for one stream can finish while another is shown. These
 * tests pin down that:
 *  - the stream identity is visible and each focused action names its stream;
 *  - switching streams while an action is pending shows the expected state
 *    near the controls and never dispatches a duplicate action;
 *  - failures stay with their stream and the user can recover without an
 *    automatic retry;
 *  - a stream that closes or disappears while an action is pending exits
 *    safely, with read-only retry and close controls.
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../server";
import { StreamDetailDrawer } from "./StreamDetailDrawer";
import { ApiError, clearCache } from "../services/api";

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
  server.use(
    http.get("/api/streams/:id", ({ params }) =>
      HttpResponse.json({ data: makeStream(String(params.id)) }),
    ),
    http.get("/api/streams/:id/history", () => HttpResponse.json({ data: [] })),
  );
});

function drawer(
  streamId: string,
  props: Partial<React.ComponentProps<typeof StreamDetailDrawer>> = {},
) {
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

describe("StreamDetailDrawer — navigation boundary and failure (SSB-2026-335)", () => {
  it("shows stream identity and ties each focused action to that stream", async () => {
    const onPause = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn().mockResolvedValue(undefined);
    server.use(
      http.get("/api/streams/:id", ({ params }) =>
        HttpResponse.json({ data: makeStream(String(params.id)) }),
      ),
      http.get("/api/streams/:id/history", () => HttpResponse.json({ data: [] })),
    );

    render(drawer("42", { onPause, onCancel }));

    const identity = await screen.findByTestId("drawer-stream-identity");
    expect(identity).toHaveTextContent("Stream 42");
    expect(identity).toHaveAttribute("id", "drawer-stream-identity");
    expect(document.getElementById("stream-detail-panel")).toHaveAttribute(
      "aria-labelledby",
      "drawer-title drawer-stream-identity",
    );

    const pause = screen.getByTestId("stream-pause-btn");
    const cancel = screen.getByTestId("stream-cancel-btn");
    pause.focus();
    expect(pause).toHaveFocus();
    expect(pause).toHaveAccessibleDescription("Stream 42");
    expect(cancel).toHaveAccessibleDescription("Stream 42");
    expect(pause).toHaveTextContent("⏸ Pause");
    expect(cancel).toHaveTextContent("Cancel Stream");
  });

  it("shows the expected pending state near the controls after switching streams and never duplicates the action", async () => {
    const requests = countingStreams();
    const pause = deferred();
    const onPause = vi.fn(() => pause.promise);
    const onCancel = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(drawer("42", { onPause, onCancel }));
    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledWith("42"));
    expect(signAction).toHaveBeenCalledTimes(1);

    rerender(drawer("43", { onPause, onCancel }));
    expect(await screen.findByTestId("drawer-stream-identity")).toHaveTextContent("Stream 43");
    await waitFor(() => expect(screen.getByText("43")).toBeInTheDocument());

    expect(screen.getByRole("heading", { name: "Stream Detail" })).toHaveFocus();

    const pendingHeader = screen.getByTestId("drawer-pending-action");
    expect(pendingHeader).toHaveTextContent("Pause for stream 42 is still in progress");

    const actions = screen.getByTestId("stream-progress-actions");
    const notice = screen.getByTestId("drawer-pending-elsewhere");
    expect(actions).toContainElement(notice);
    expect(notice).toHaveTextContent(/Pause for stream 42 is still in progress/i);
    expect(notice).toHaveTextContent(/Actions for stream 43 are disabled/i);

    const pauseBtn = screen.getByTestId("stream-pause-btn");
    const cancelBtn = screen.getByTestId("stream-cancel-btn");
    expect(pauseBtn).toBeDisabled();
    expect(cancelBtn).toBeDisabled();
    fireEvent.click(pauseBtn);
    fireEvent.click(cancelBtn);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(signAction).toHaveBeenCalledTimes(1);

    const requestsFor42 = requests["42"];
    await act(async () => {
      pause.resolve();
    });

    await waitFor(() =>
      expect(screen.queryByTestId("drawer-pending-action")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
      "Pause for stream 42 finished while you were viewing stream 43.",
    );
    // The old action must not refresh stream 42 over the stream on screen.
    expect(requests["42"]).toBe(requestsFor42);
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 43");
    expect(screen.getByText("43")).toBeInTheDocument();
    expect(screen.queryByText("42")).not.toBeInTheDocument();
    expect(screen.getByTestId("stream-pause-btn")).not.toBeDisabled();
  });

  it("keeps the pending action when closing and opening another stream", async () => {
    const pause = deferred();
    const onPause = vi.fn(() => pause.promise);
    const { rerender } = render(drawer("42", { onPause }));
    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledWith("42"));

    rerender(drawer("42", { isOpen: false, onPause }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(drawer("43", { onPause }));

    const nextPause = await screen.findByTestId("stream-pause-btn");
    expect(nextPause).toBeDisabled();
    expect(screen.getByTestId("drawer-pending-elsewhere")).toHaveTextContent("Pause for stream 42");
    fireEvent.click(nextPause);
    expect(onPause).toHaveBeenCalledTimes(1);

    await act(async () => { pause.resolve(); });
    expect(screen.getByTestId("stream-pause-btn")).toBeEnabled();
  });

  it("recovers after a failure without an automatic retry", async () => {
    countingStreams();
    const onPause = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce(undefined);

    render(drawer("42", { onPause }));

    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Network down"));
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(signAction).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("stream-pause-btn")).toBeEnabled();
    expect(screen.getByTestId("stream-pause-btn")).toHaveFocus();
    expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
      "Pause for stream 42 failed. Nothing was resent.",
    );

    fireEvent.click(screen.getByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(signAction).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByTestId("stream-pause-btn")).not.toBeDisabled());
  });

  it("keeps a failure with the stream it belongs to when the user switches away and back", async () => {
    countingStreams();
    const pause = deferred();
    const onPause = vi.fn(() => pause.promise);

    const { rerender } = render(drawer("42", { onPause }));
    fireEvent.click(await screen.findByTestId("stream-pause-btn"));
    await waitFor(() => expect(onPause).toHaveBeenCalledTimes(1));

    rerender(drawer("43", { onPause }));
    expect(await screen.findByTestId("drawer-stream-identity")).toHaveTextContent("Stream 43");

    await act(async () => {
      pause.reject(new Error("User rejected signing"));
    });

    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
        "Pause for stream 42 failed: User rejected signing. Open stream 42 to review it.",
      ),
    );
    expect(screen.queryByText("User rejected signing")).not.toBeInTheDocument();

    rerender(drawer("42", { onPause }));
    expect(await screen.findByText("User rejected signing")).toBeInTheDocument();
    expect(screen.getByTestId("stream-pause-btn")).not.toBeDisabled();
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(signAction).toHaveBeenCalledTimes(1);
  });

  it("stops showing actions when the selected stream closes, and announces it", async () => {
    let closed = false;
    server.use(
      http.get("/api/streams/:id", ({ params }) =>
        HttpResponse.json({
          data: makeStream(String(params.id), closed ? "canceled" : "active"),
        }),
      ),
      http.get("/api/streams/:id/history", () => HttpResponse.json({ data: [] })),
    );
    const onPause = vi.fn(async () => {
      closed = true;
    });

    render(drawer("42", { onPause }));
    fireEvent.click(await screen.findByTestId("stream-pause-btn"));

    expect(await screen.findByLabelText("Canceled stream")).toBeInTheDocument();
    expect(screen.queryByTestId("stream-pause-btn")).not.toBeInTheDocument();
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 42");
    await waitFor(() =>
      expect(screen.getByTestId("drawer-nav-announcer")).toHaveTextContent(
        "Stream 42 is now canceled. Actions are no longer available.",
      ),
    );
    expect(screen.getByRole("heading", { name: "Stream Detail" })).toHaveFocus();
    expect(onPause).toHaveBeenCalledTimes(1);
  });

  it("removes stale actions when the mutation reports the stream is missing", async () => {
    const onCancel = vi.fn().mockRejectedValue(new ApiError("Missing stream", 404));
    render(drawer("42", { onCancel }));
    fireEvent.click(await screen.findByTestId("stream-cancel-btn"));

    expect(await screen.findByText("Stream not found")).toBeInTheDocument();
    expect(screen.queryByTestId("stream-cancel-btn")).not.toBeInTheDocument();
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 42");
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps the last known identity when the stream disappears, with read-only retry and close", async () => {
    let gone = false;
    const onCancel = vi.fn(async () => {
      gone = true;
    });
    const onPause = vi.fn().mockResolvedValue(undefined);
    server.use(
      http.get("/api/streams/:id", ({ params }) => {
        if (gone) {
          return HttpResponse.json({ error: "Stream not found" }, { status: 404 });
        }
        return HttpResponse.json({ data: makeStream(String(params.id)) });
      }),
      http.get("/api/streams/:id/history", () => HttpResponse.json({ data: [] })),
    );

    render(drawer("42", { onCancel, onPause }));
    fireEvent.click(await screen.findByTestId("stream-cancel-btn"));

    expect(await screen.findByText("Stream not found")).toBeInTheDocument();
    expect(screen.getByTestId("drawer-stream-identity")).toHaveTextContent("Stream 42");
    const lastKnown = screen.getByTestId("drawer-last-known");
    expect(lastKnown).toHaveTextContent("active");
    expect(lastKnown).toHaveTextContent("1000 USDC");
    expect(screen.getByTestId("drawer-missing-hint")).toHaveTextContent(
      /without resending any action/i,
    );
    expect(screen.queryByTestId("stream-cancel-btn")).not.toBeInTheDocument();

    // Retry only re-reads; it must never resend the pending action.
    gone = false;
    fireEvent.click(screen.getByText("Retry"));
    expect(await screen.findByTestId("stream-cancel-btn")).toBeInTheDocument();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("drawer-pending-action")).not.toBeInTheDocument();

    // The user can always abandon the flow, even if the stream is gone again.
    gone = true;
    fireEvent.click(screen.getByTestId("stream-cancel-btn"));
    const close = await screen.findByTestId("drawer-missing-close");
    const retry = screen.getByText("Retry");
    expect(close.parentElement).toBe(retry.parentElement);
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
