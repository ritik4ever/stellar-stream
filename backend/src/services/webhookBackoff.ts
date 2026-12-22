import { getRetryDelaySeconds } from "./webhook";

/**
 * Retry scheduling for webhook deliveries that hit HTTP rate limiting
 * (SSB-2026-486).
 *
 * A receiver that answers `429 Too Many Requests` (or `503`) may send
 * `Retry-After`, either as delta-seconds or as an HTTP-date. The worker's own
 * backoff ladder (`getRetryDelaySeconds`) knows nothing about it, so a limited
 * receiver was retried on our schedule, burning attempts while still limited.
 *
 * Contract, shared by every consumer of a delivery:
 *
 * - The delivery ID is the dedup key. The receiver sees it as the
 *   `Idempotency-Key` header (`stellar-stream-<id>`); a retry reuses it.
 * - `webhook_deliveries.next_retry_at` is the single source of truth for the
 *   next attempt. The log fields `nextAttemptAt` / `delaySource` mirror it.
 * - `Retry-After` can only lengthen the wait. The delay is
 *   `max(own backoff, Retry-After)`, clamped to `MAX_RETRY_AFTER_SECONDS`, so a
 *   hostile or buggy receiver can neither hammer us (`Retry-After: 0`) nor park
 *   a delivery for days.
 * - A rate-limited attempt still counts toward `max_attempts`, so a receiver
 *   that limits forever ends in dead-letter storage like any other failure.
 */

/** Longest wait honoured from a receiver. */
export const MAX_RETRY_AFTER_SECONDS = 3600;

/** HTTP statuses for which `Retry-After` is meaningful (RFC 9110). */
export const RETRY_AFTER_STATUSES: readonly number[] = [429, 503];

export type RetryDelaySource = "backoff" | "retry_after";

export interface RetryPlan {
  /** Seconds from now until the next attempt. */
  delaySeconds: number;
  /** Epoch seconds of the next attempt; what is stored in `next_retry_at`. */
  nextAttemptAt: number;
  /** Which input decided the delay. */
  delaySource: RetryDelaySource;
  /** Parsed `Retry-After` in seconds (before clamping), or null if absent or unusable. */
  retryAfterSeconds: number | null;
  /** True when the receiver asked for longer than `MAX_RETRY_AFTER_SECONDS`. */
  clamped: boolean;
}

/** Whether a response status makes a `Retry-After` header relevant. */
export function isRateLimitStatus(status: number | undefined): boolean {
  return typeof status === "number" && RETRY_AFTER_STATUSES.includes(status);
}

/**
 * Parses a `Retry-After` header value into whole seconds from `nowMs`.
 * Returns null for anything that is not a usable, non-negative wait:
 * missing, empty, negative, fractional garbage, an unparsable date, or a date
 * already in the past.
 */
export function parseRetryAfter(value: unknown, nowMs: number): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > 100) return null;

  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }

  // HTTP-date. Reject anything that is not clearly a date, since Date.parse
  // accepts surprising inputs.
  if (!/[A-Za-z]{3}/.test(text)) return null;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  const seconds = Math.ceil((at - nowMs) / 1000);
  return seconds >= 0 ? seconds : null;
}

/**
 * Decides when to retry a failed delivery.
 *
 * @param newAttempt Attempts made so far including the one that just failed (>= 1).
 * @param status HTTP status of the failed attempt, if a response was received.
 * @param retryAfterHeader Raw `Retry-After` header value, if any.
 * @param nowMs Current time in milliseconds.
 */
export function planRetry(
  newAttempt: number,
  status: number | undefined,
  retryAfterHeader: unknown,
  nowMs: number,
): RetryPlan {
  const backoffSeconds = getRetryDelaySeconds(Math.max(0, newAttempt - 1));
  const nowSeconds = Math.floor(nowMs / 1000);

  const retryAfterSeconds = isRateLimitStatus(status) ? parseRetryAfter(retryAfterHeader, nowMs) : null;
  const clamped = retryAfterSeconds !== null && retryAfterSeconds > MAX_RETRY_AFTER_SECONDS;
  const honoured = retryAfterSeconds === null ? 0 : Math.min(retryAfterSeconds, MAX_RETRY_AFTER_SECONDS);

  const useRetryAfter = honoured > backoffSeconds;
  const delaySeconds = useRetryAfter ? honoured : backoffSeconds;

  return {
    delaySeconds,
    nextAttemptAt: nowSeconds + delaySeconds,
    delaySource: useRetryAfter ? "retry_after" : "backoff",
    retryAfterSeconds,
    clamped,
  };
}
