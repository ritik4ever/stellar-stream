interface CliffMarkerProps {
  startAt: number;
  cliffSeconds: number;
  durationSeconds: number;
  now: number;
}

export function CliffMarker({ startAt, cliffSeconds, durationSeconds, now }: CliffMarkerProps) {
  const cliffTimestamp = startAt + cliffSeconds;
  const cliffDate = new Date(cliffTimestamp * 1000);
  const validSchedule =
    Number.isFinite(cliffDate.getTime()) &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0 &&
    cliffSeconds >= 0 &&
    cliffSeconds <= durationSeconds;
  const fraction = validSchedule ? cliffSeconds / durationSeconds : 0;
  const boundary = fraction === 0 ? "at stream start" : fraction === 1 ? "at stream end" : "after stream start";

  return (
    <div className="cliff-marker-container">
      <div
        tabIndex={0}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        style={{ overflowWrap: "anywhere", marginBottom: "0.5rem" }}
      >
        {validSchedule ? (
          <>
            <strong>Cliff {boundary}</strong>{fraction === 0 ? " (no waiting period) " : " "}
            <time dateTime={cliffDate.toISOString()}>
              {cliffDate.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" })}
            </time>
            {" · "}
            {fraction.toLocaleString("en-US", { style: "percent", maximumFractionDigits: 2 })} vested at the cliff
            {" · "}
            {now >= cliffTimestamp ? "Reached" : "Pending"}
          </>
        ) : (
          "Cliff details are unavailable for this schedule. Check back after the next refresh."
        )}
      </div>
      {validSchedule && (
        <div aria-hidden="true" style={{ position: "relative", height: "6px" }}>
          <span
            className="cliff-marker"
            style={{
              position: "absolute",
              left: `clamp(0px, calc(${fraction * 100}% - 1px), calc(100% - 2px))`,
              width: "2px",
              height: "6px",
              backgroundColor: "currentColor",
            }}
          />
        </div>
      )}
    </div>
  );
}
