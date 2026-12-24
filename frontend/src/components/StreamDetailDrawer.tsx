import { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { Stream } from "../types/stream";
import { ApiError, StreamEvent, getStream, getStreamHistory } from "../services/api";
import { CopyableAddress } from "./CopyableAddress";
import { CliffMarker } from "./CliffMarker";

const STELLAR_EXPERT_BASE = "https://stellar.expert/explorer/testnet/tx";

/**
 * Renders a transaction hash as a truncated, clickable link to Stellar Expert.
 * Shows first 8 + last 8 characters with the full hash in a tooltip.
 */
export function TxHashLink({ txHash }: { txHash: string }) {
  const truncated = `${txHash.slice(0, 8)}…${txHash.slice(-8)}`;
  return (
    <a
      href={`${STELLAR_EXPERT_BASE}/${txHash}`}
      target="_blank"
      rel="noopener noreferrer"
      title={txHash}
      className="tx-hash-link"
      aria-label={`View transaction ${txHash} on Stellar Expert`}
    >
      <code>{truncated}</code>
    </a>
  );
}

interface StreamDetailDrawerProps {
  isOpen?: boolean;
  onPendingChange?: (pending: boolean) => void;
  streamId: string;
  /** Called when the drawer should close */
  onClose: () => void;
  /** Called when cancel action is triggered from the drawer */
  onCancel?: (streamId: string) => Promise<void>;
  /** Called when pause action is triggered from the drawer */
  onPause?: (streamId: string) => Promise<void>;
  /** Called when resume action is triggered from the drawer */
  onResume?: (streamId: string) => Promise<void>;
  /**
   * Sign an arbitrary action payload before mutating actions.
   * Receives { action, streamId, timestamp } and returns the signature.
   * When not provided the action buttons are not shown.
   */
  signAction?: (payload: Record<string, unknown>) => Promise<string>;
  /** The connected wallet address — used to gate sender-only actions */
  walletAddress?: string | null;
}

function formatTs(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleString();
}

function statusClass(status: Stream["progress"]["status"]): string {
  const map: Record<string, string> = {
    active: "badge badge-active",
    scheduled: "badge badge-scheduled",
    completed: "badge badge-completed",
    canceled: "badge badge-canceled",
    paused: "badge badge-paused",
  };
  return map[status] ?? "badge";
}

function eventIcon(type: StreamEvent["eventType"]): string {
  const icons: Record<string, string> = {
    created: "✦",
    claimed: "↓",
    canceled: "✕",
    start_time_updated: "✎",
    paused: "⏸",
    resumed: "▶",
  };
  return icons[type] ?? "•";
}

function eventLabel(type: StreamEvent["eventType"]): string {
  const labels: Record<string, string> = {
    created: "Stream created",
    claimed: "Tokens claimed",
    canceled: "Stream canceled",
    start_time_updated: "Start time updated",
    paused: "Stream paused",
    resumed: "Stream resumed",
  };
  return labels[type] ?? type;
}

type DrawerActionKind = "cancel" | "pause" | "resume";

/** An action submitted from the drawer, tied to the stream it was sent for. */
interface DrawerAction {
  kind: DrawerActionKind;
  streamId: string;
}

interface DrawerActionError extends DrawerAction {
  message: string;
}

const ACTION_COPY: Record<
  DrawerActionKind,
  { name: string; pending: string; fallbackError: string }
> = {
  cancel: { name: "Cancel", pending: "Canceling", fallbackError: "Cancel failed." },
  pause: { name: "Pause", pending: "Pausing", fallbackError: "Pause failed." },
  resume: { name: "Resume", pending: "Resuming", fallbackError: "Resume failed." },
};

function isFinalStatus(status: Stream["progress"]["status"] | undefined): boolean {
  return status === "completed" || status === "canceled";
}

/** Skeleton block for loading state */
function Skeleton({ width = "100%", height = "1rem" }: { width?: string; height?: string }) {
  return (
    <span
      className="skeleton"
      style={{ width, height, display: "block" }}
      aria-hidden="true"
    />
  );
}

export function StreamDetailDrawer({
  isOpen = true,
  onPendingChange,
  streamId,
  onClose,
  onCancel,
  onPause,
  onResume,
  signAction,
  walletAddress,
}: StreamDetailDrawerProps) {
  const [stream, setStream] = useState<Stream | null>(null);
  const [history, setHistory] = useState<StreamEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<"missing" | "load" | "refresh" | null>(null);
  // The action in flight (if any) and the stream it was submitted for. Kept
  // across stream switches so a pending action can never be submitted twice
  // and its result is never applied to a different stream (#1567).
  const [pendingAction, setPendingAction] = useState<DrawerAction | null>(null);
  const [actionErrorState, setActionErrorState] = useState<DrawerActionError | null>(null);
  // Polite screen-reader announcements for navigation and action outcomes.
  const [announcement, setAnnouncement] = useState("");

  // Abort controller to avoid race conditions on rapid open/close
  const abortRef = useRef<AbortController | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  // Synchronous guard: React state updates are async, so a fast double click
  // could otherwise dispatch the same on-chain action twice.
  const pendingRef = useRef<DrawerAction | null>(null);
  // The stream currently shown, readable from async action continuations.
  const streamIdRef = useRef(streamId);
  const openRef = useRef(isOpen);
  useLayoutEffect(() => {
    streamIdRef.current = streamId;
    openRef.current = isOpen;
  }, [streamId, isOpen]);
  const previousStreamIdRef = useRef<string | null>(null);
  const restoreFocusAfterActionRef = useRef(false);
  const previousStatusRef = useRef<{ id: string; status: Stream["progress"]["status"] } | null>(null);

  const fetchData = useCallback(async (id: string, refresh = false) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setRefreshing(refresh);
    if (!refresh) {
      setLoading(true);
      setError(null);
      setErrorKind(null);
      setStream(null);
      setHistory([]);
    }

    try {
      const [s, h] = await Promise.all([
        getStream(id, ctrl.signal),
        getStreamHistory(id, ctrl.signal),
      ]);
      if (ctrl.signal.aborted) return;
      setError(null);
      setErrorKind(null);
      setStream(s);
      setHistory(Array.isArray(h) ? h : []);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : "Failed to load stream.";
      if (err instanceof ApiError && err.statusCode === 404) {
        setError(`Stream "${id}" could not be found. It may have been deleted.`);
        setErrorKind("missing");
      } else if (refresh) {
        setError(msg);
        setErrorKind("refresh");
      } else {
        setError(msg);
        setErrorKind("load");
      }
    } finally {
      if (!ctrl.signal.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // Fetch whenever streamId changes
  useEffect(() => {
    if (!isOpen) return;
    fetchData(streamId);
    return () => { abortRef.current?.abort(); };
  }, [isOpen, streamId, fetchData]);

  // Pause updates while document is hidden, refresh when tab becomes visible
  useEffect(() => {
    if (!isOpen) return;
    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        fetchData(streamId, true);
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [isOpen, streamId, fetchData]);

  // Auto-focus close button when drawer opens
  useEffect(() => {
    if (isOpen) closeButtonRef.current?.focus();
  }, [isOpen]);

  // Switching streams while the drawer is open: announce the new stream and
  // move focus to the heading, since the previously focused control (often an
  // action button) is unmounted while the new stream loads.
  useEffect(() => {
    if (!isOpen) return;
    const previous = previousStreamIdRef.current;
    previousStreamIdRef.current = streamId;
    if (previous === null || previous === streamId) return;
    setAnnouncement(`Showing stream ${streamId}.`);
    titleRef.current?.focus();
  }, [isOpen, streamId]);

  // The selected stream closing (completed/canceled) while it is shown: its
  // actions disappear, so announce that and keep focus inside the drawer.
  useEffect(() => {
    if (!stream || stream.id !== streamId) return;
    const previous = previousStatusRef.current;
    previousStatusRef.current = { id: stream.id, status: stream.progress.status };
    if (
      previous &&
      previous.id === stream.id &&
      !isFinalStatus(previous.status) &&
      isFinalStatus(stream.progress.status)
    ) {
      setAnnouncement(
        `Stream ${stream.id} is now ${stream.progress.status}. Actions are no longer available.`
      );
      const active = document.activeElement;
      if (!active || active === document.body || !panelRef.current?.contains(active)) {
        titleRef.current?.focus();
      }
    }
  }, [stream, streamId]);

  // After an action on the shown stream finishes and the drawer has refreshed,
  // the button that was pressed may be gone (Pause becomes Resume). Put focus
  // on the next available action, or the heading when none is left.
  useEffect(() => {
    if (!restoreFocusAfterActionRef.current || pendingAction || refreshing || loading) return;
    restoreFocusAfterActionRef.current = false;
    const nextAction = panelRef.current?.querySelector<HTMLButtonElement>(
      "[data-drawer-action]:not(:disabled)"
    );
    (nextAction ?? titleRef.current)?.focus();
  }, [pendingAction, refreshing, loading, stream]);

  // Trap focus inside drawer and close on Escape
  useEffect(() => {
    if (!isOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = document.getElementById("stream-detail-panel");
      if (!panel) return;
      const focusable = panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey ? document.activeElement === first || document.activeElement === titleRef.current : document.activeElement === last) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  /**
   * Run one drawer action for the stream currently shown.
   *
   * - Only one action can be in flight at a time (synchronous ref guard plus
   *   disabled buttons), so nothing is ever submitted twice.
   * - The result is applied to the stream the action was sent for. If the
   *   user switched streams meanwhile the drawer is not refreshed with the
   *   old stream's data; the outcome is announced and any error is kept for
   *   when the user returns to that stream.
   * - A failure is never retried automatically.
   */
  async function runAction(
    kind: DrawerActionKind,
    perform: (id: string) => Promise<void>
  ): Promise<void> {
    if (!stream || stream.id !== streamId || pendingRef.current) return;
    const id = stream.id;
    const action: DrawerAction = { kind, streamId: id };
    const copy = ACTION_COPY[kind];

    pendingRef.current = action;
    onPendingChange?.(true);
    setPendingAction(action);
    setActionErrorState(null);
    setAnnouncement(`${copy.pending} stream ${id}…`);

    try {
      await perform(id);
      if (openRef.current && streamIdRef.current === id) {
        restoreFocusAfterActionRef.current = true;
        setAnnouncement(`${copy.name} for stream ${id} finished.`);
        await fetchData(id, true);
      } else {
        setAnnouncement(
          `${copy.name} for stream ${id} finished while you were viewing stream ${streamIdRef.current}.`
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : copy.fallbackError;
      setActionErrorState({ ...action, message });
      if (openRef.current && streamIdRef.current === id) {
        restoreFocusAfterActionRef.current = true;
        setAnnouncement(`${copy.name} for stream ${id} failed. Nothing was resent.`);
        if (err instanceof ApiError && err.statusCode === 404) {
          setError(`Stream "${id}" could not be found. It may have been deleted.`);
          setErrorKind("missing");
        }
      } else {
        setAnnouncement(
          `${copy.name} for stream ${id} failed: ${message}. Open stream ${id} to review it.`
        );
      }
    } finally {
      pendingRef.current = null;
      onPendingChange?.(false);
      setPendingAction(null);
    }
  }

  function handleCancel() {
    if (!onCancel) return;
    return runAction("cancel", (id) => onCancel(id));
  }

  function handlePause() {
    if (!onPause || !signAction) return;
    return runAction("pause", async (id) => {
      await signAction({ action: "pause", streamId: id, timestamp: Date.now() });
      await onPause(id);
    });
  }

  function handleResume() {
    if (!onResume || !signAction) return;
    return runAction("resume", async (id) => {
      await signAction({ action: "resume", streamId: id, timestamp: Date.now() });
      await onResume(id);
    });
  }

  const pendingHere = pendingAction !== null && pendingAction.streamId === streamId;
  const pendingElsewhere = pendingAction !== null && pendingAction.streamId !== streamId;
  const canceling = pendingHere && pendingAction?.kind === "cancel";
  const pausing = pendingHere && pendingAction?.kind === "pause";
  const resuming = pendingHere && pendingAction?.kind === "resume";
  const errorHere = actionErrorState && actionErrorState.streamId === streamId ? actionErrorState : null;
  const cancelError = errorHere?.kind === "cancel" ? errorHere.message : null;
  const actionError = errorHere && errorHere.kind !== "cancel" ? errorHere.message : null;
  const actionLocked = pendingAction !== null;
  // Last data shown for this stream, kept when a refresh finds it gone so the
  // user still sees which stream disappeared.
  const lastKnown = stream && stream.id === streamId ? stream : null;

  const isFinalised = stream ? isFinalStatus(stream.progress.status) : false;

  // Sender-only action gate: wallet must be connected and match stream sender
  const isSender =
    !!walletAddress &&
    !!stream &&
    walletAddress === stream.sender;

  const showPause =
    isSender &&
    !!onPause &&
    !!signAction &&
    stream?.progress.status === "active";

  const showResume =
    isSender &&
    !!onResume &&
    !!signAction &&
    stream?.progress.status === "paused";

  const hasActions =
    !refreshing &&
    errorKind !== "refresh" &&
    !isFinalised &&
    (!!onCancel || showPause || showResume);

  if (!isOpen) return null;

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Stream detail: ${streamId}`}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside
        id="stream-detail-panel"
        ref={panelRef}
        className="drawer-panel"
        aria-labelledby="drawer-title drawer-stream-identity"
        aria-busy={loading || refreshing}
      >
        {/* Header — stays visible while the body scrolls, so stream identity
            and any pending action are never scrolled or clipped away. */}
        <div className="drawer-header">
          <div className="drawer-heading">
            <h2 id="drawer-title" ref={titleRef} tabIndex={-1} className="drawer-title">
              Stream Detail
            </h2>
            <p
              id="drawer-stream-identity"
              className="drawer-identity"
              data-testid="drawer-stream-identity"
            >
              {`Stream ${streamId}`}
            </p>
            {pendingAction && (
              <p className="drawer-pending" data-testid="drawer-pending-action">
                {pendingHere
                  ? `${ACTION_COPY[pendingAction.kind].pending} stream ${pendingAction.streamId}…`
                  : `${ACTION_COPY[pendingAction.kind].name} for stream ${pendingAction.streamId} is still in progress`}
              </p>
            )}
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
              data-testid="drawer-nav-announcer"
            >
              {announcement}
            </div>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="modal-close"
            aria-label="Close stream detail"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="drawer-body">
          {/* Error state */}
          {error && !loading && (
            <div className="drawer-error" role="alert">
              <span className="drawer-error__icon" aria-hidden="true">⚠</span>
              <div>
                {errorKind === "missing" && (
                  <p className="drawer-error__title"><strong>Stream not found</strong></p>
                )}
                {errorKind === "refresh" && (
                  <p className="drawer-error__title"><strong>Unable to refresh stream</strong></p>
                )}
                {errorKind === "load" && (
                  <p className="drawer-error__title"><strong>Unable to load stream</strong></p>
                )}
                <p className="drawer-error__msg">{error}</p>
                {errorKind === "missing" && lastKnown && (
                  <dl className="drawer-dl drawer-last-known" data-testid="drawer-last-known">
                    <div className="drawer-dl__row">
                      <dt>Last known status</dt>
                      <dd>{lastKnown.progress.status}</dd>
                    </div>
                    <div className="drawer-dl__row">
                      <dt>Amount</dt>
                      <dd>{lastKnown.totalAmount} {lastKnown.assetCode}</dd>
                    </div>
                  </dl>
                )}
                {errorKind === "missing" && (
                  <p className="drawer-error__msg" data-testid="drawer-missing-hint">
                    Retry checks again without resending any action. Close the drawer to pick another stream.
                  </p>
                )}
                <div className="drawer-recovery-actions">
                  <button
                    type="button"
                    className="retry-btn"
                    disabled={refreshing}
                    onClick={() => fetchData(streamId, errorKind === "refresh" || lastKnown !== null)}
                    style={{ marginTop: "0.5rem" }}
                  >
                    Retry
                  </button>
                  {errorKind === "missing" && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={onClose}
                      style={{ marginTop: "0.5rem" }}
                      data-testid="drawer-missing-close"
                    >
                      Close drawer
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Loading skeleton */}
          {loading && (
            <div className="drawer-skeleton" aria-label="Loading stream details" aria-busy="true">
              <Skeleton height="1.2rem" width="60%" />
              <Skeleton height="0.9rem" width="40%" />
              <Skeleton height="0.9rem" width="80%" />
              <Skeleton height="0.9rem" width="70%" />
              <Skeleton height="7px" />
              <Skeleton height="60px" />
              <Skeleton height="60px" />
            </div>
          )}

          {/* Content */}
          {!loading && (!error || errorKind === "refresh") && stream?.id === streamId && (
            <>
              {stream.progress.status === "canceled" && (
                <div className="drawer-error" role="status" aria-label="Canceled stream">
                  <span className="drawer-error__icon" aria-hidden="true">✕</span>
                  <p><strong>This stream is canceled and cannot be modified.</strong></p>
                </div>
              )}

              {/* Metadata section */}
              <section className="drawer-section" aria-labelledby="drawer-meta-heading">
                <h3 id="drawer-meta-heading" className="drawer-section-title">Metadata</h3>
                <dl className="drawer-dl">
                  <div className="drawer-dl__row">
                    <dt>Stream ID</dt>
                    <dd><code className="drawer-code">{stream.id}</code></dd>
                  </div>
                  <div className="drawer-dl__row">
                    <dt>Status</dt>
                    <dd><span className={statusClass(stream.progress.status)}>{stream.progress.status}</span></dd>
                  </div>
                  <div className="drawer-dl__row">
                    <dt>Asset</dt>
                    <dd>{stream.totalAmount} {stream.assetCode}</dd>
                  </div>
                  <div className="drawer-dl__row">
                    <dt>Sender</dt>
                    <dd><CopyableAddress address={stream.sender} truncationMode="end" /></dd>
                  </div>
                  <div className="drawer-dl__row">
                    <dt>Recipient</dt>
                    <dd><CopyableAddress address={stream.recipient} truncationMode="end" /></dd>
                  </div>
                  <div className="drawer-dl__row">
                    <dt>Created</dt>
                    <dd>{formatTs(stream.createdAt)}</dd>
                  </div>
                  <div className="drawer-dl__row">
                    <dt>Start</dt>
                    <dd>{formatTs(stream.startAt)}</dd>
                  </div>
                  {stream.cliffSeconds != null && stream.cliffSeconds > 0 && (
                    <div className="drawer-dl__row">
                      <dt>Cliff Period</dt>
                      <dd>{(stream.cliffSeconds / 86400).toFixed(1)} days ({stream.cliffSeconds}s)</dd>
                    </div>
                  )}
                  {stream.canceledAt && (
                    <div className="drawer-dl__row">
                      <dt>Canceled</dt>
                      <dd>{formatTs(stream.canceledAt)}</dd>
                    </div>
                  )}
                </dl>
              </section>

              {/* On-chain metadata */}
              {stream.metadata && Object.keys(stream.metadata).length > 0 && (
                <section className="drawer-section" aria-labelledby="drawer-onchain-meta-heading">
                  <h3 id="drawer-onchain-meta-heading" className="drawer-section-title">On-chain Metadata</h3>
                  <table className="drawer-metadata-table" aria-label="Stream metadata">
                    <thead>
                      <tr>
                        <th>Key</th>
                        <th>Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(stream.metadata).map(([key, value]) => (
                        <tr key={key}>
                          <td><code className="drawer-code">{key}</code></td>
                          <td>{value}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}

              {/* Progress section */}
              <section className="drawer-section" aria-labelledby="drawer-progress-heading" data-testid="stream-progress-section">
                <h3 id="drawer-progress-heading" className="drawer-section-title">Progress</h3>
                <div
                  className="drawer-progress-header"
                  data-testid="stream-progress-header"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "0.5rem",
                    wordBreak: "break-word",
                  }}
                >
                  <span className="drawer-progress-pct" data-testid="stream-progress-pct">{Math.min(100, Math.max(0, stream.progress.percentComplete))}%</span>
                  <span
                    className="muted"
                    data-testid="stream-progress-vested-label"
                    style={{ wordBreak: "break-word", maxWidth: "100%" }}
                  >
                    {stream.progress.vestedAmount} / {stream.totalAmount} {stream.assetCode} vested
                  </span>
                </div>
                <div style={{ position: "relative", padding: "0.5rem 0", width: "100%" }}>
                  {stream.cliffSeconds != null && (
                    <CliffMarker
                      startAt={stream.startAt}
                      cliffSeconds={stream.cliffSeconds}
                      durationSeconds={stream.durationSeconds}
                      now={Math.floor(Date.now() / 1000)}
                    />
                  )}
                  <div
                    className="progress-bar"
                    role="progressbar"
                    data-testid="stream-progress-bar"
                    aria-valuenow={Math.min(100, Math.max(0, stream.progress.percentComplete))}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Stream progress"
                    aria-valuetext={`${stream.progress.percentComplete}% complete, ${stream.progress.vestedAmount} ${stream.assetCode} vested, ${Math.max(0, stream.progress.remainingAmount)} ${stream.assetCode} remaining`}
                  >
                    <div style={{ width: `${Math.min(100, Math.max(0, stream.progress.percentComplete))}%` }} />
                  </div>
                </div>

                {/* A11Y: Polite status announcement for screen readers */}
                <div
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  className="sr-only"
                  data-testid="stream-progress-live-announcer"
                >
                  {`Stream status: ${stream.progress.status}. ${stream.progress.percentComplete}% vested.`}
                </div>

                <dl className="drawer-dl" style={{ marginTop: "0.75rem", wordBreak: "break-word" }}>
                  <div className="drawer-dl__row" style={{ flexWrap: "wrap", gap: "0.25rem" }}>
                    <dt id="label-stream-rate">Rate</dt>
                    <dd aria-labelledby="label-stream-rate" style={{ wordBreak: "break-all" }}>{stream.progress.ratePerSecond} {stream.assetCode}/s</dd>
                  </div>
                  <div className="drawer-dl__row" style={{ flexWrap: "wrap", gap: "0.25rem" }}>
                    <dt id="label-stream-elapsed">Elapsed</dt>
                    <dd aria-labelledby="label-stream-elapsed">{stream.progress.elapsedSeconds}s</dd>
                  </div>
                  <div className="drawer-dl__row" style={{ flexWrap: "wrap", gap: "0.25rem" }}>
                    <dt id="label-stream-remaining">Remaining</dt>
                    <dd
                      aria-labelledby="label-stream-remaining"
                      data-testid="stream-progress-remaining"
                      style={{ wordBreak: "break-all" }}
                    >
                      {Math.max(0, stream.progress.remainingAmount)} {stream.assetCode}
                    </dd>
                  </div>
                </dl>
              </section>

              {/* Actions */}
              {hasActions && (
                <section className="drawer-section drawer-actions" aria-labelledby="drawer-actions-heading" data-testid="stream-progress-actions">
                  <h3 id="drawer-actions-heading" className="drawer-section-title">Actions</h3>

                  {pendingElsewhere && pendingAction && (
                    <p
                      className="drawer-pending-notice"
                      role="status"
                      data-testid="drawer-pending-elsewhere"
                    >
                      {`${ACTION_COPY[pendingAction.kind].name} for stream ${pendingAction.streamId} is still in progress. Actions for stream ${streamId} are disabled until it finishes.`}
                    </p>
                  )}
                  {cancelError && (
                    <p className="drawer-cancel-error" role="alert">{cancelError}</p>
                  )}
                  {actionError && (
                    <p className="drawer-cancel-error" role="alert">{actionError}</p>
                  )}

                  <div
                    className="action-cell"
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "0.75rem",
                      alignItems: "center",
                    }}
                  >
                    {/* Pause — active streams, sender only */}
                    {showPause && (
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ minHeight: "44px", minWidth: "44px", padding: "0.5rem 1rem" }}
                        disabled={actionLocked}
                        onClick={handlePause}
                        aria-busy={pausing}
                        aria-describedby="drawer-stream-identity"
                        data-drawer-action="pause"
                        data-testid="stream-pause-btn"
                      >
                        {pausing ? "Pausing…" : "⏸ Pause"}
                      </button>
                    )}

                    {/* Resume — paused streams, sender only */}
                    {showResume && (
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ minHeight: "44px", minWidth: "44px", padding: "0.5rem 1rem" }}
                        disabled={actionLocked}
                        onClick={handleResume}
                        aria-busy={resuming}
                        aria-describedby="drawer-stream-identity"
                        data-drawer-action="resume"
                        data-testid="stream-resume-btn"
                      >
                        {resuming ? "Resuming…" : "▶ Resume"}
                      </button>
                    )}

                    {/* Cancel */}
                    {onCancel && (
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ minHeight: "44px", minWidth: "44px", padding: "0.5rem 1rem" }}
                        disabled={isFinalised || actionLocked}
                        onClick={handleCancel}
                        aria-busy={canceling}
                        aria-describedby="drawer-stream-identity"
                        data-drawer-action="cancel"
                        data-testid="stream-cancel-btn"
                      >
                        {canceling ? "Canceling…" : "Cancel Stream"}
                      </button>
                    )}
                  </div>
                </section>
              )}

              {/* Event history */}
              <section className="drawer-section" aria-labelledby="drawer-history-heading">
                <h3 id="drawer-history-heading" className="drawer-section-title">Event History</h3>
                {!history || history.length === 0 ? (
                  <div className="activity-empty" role="status">
                    <span className="activity-empty-icon" aria-hidden="true">📭</span>
                    <p>No events yet.</p>
                  </div>
                ) : (
                  <ol className="activity-feed drawer-history-list" aria-label="Event history">
                    {history.map((evt) => (
                      <li key={evt.id} className="activity-item">
                        <span className="activity-icon" aria-hidden="true">{eventIcon(evt.eventType)}</span>
                        <div className="activity-content">
                          <p className="activity-title">{eventLabel(evt.eventType)}</p>
                          <div className="activity-meta">
                            <time dateTime={new Date(evt.timestamp * 1000).toISOString()}>
                              {formatTs(evt.timestamp)}
                            </time>
                            {evt.actor && <span>· {evt.actor}</span>}
                            {evt.amount != null && (
                              <span>· {evt.amount} tokens</span>
                            )}
                            {evt.txHash && (
                              <span>· <TxHashLink txHash={evt.txHash} /></span>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
