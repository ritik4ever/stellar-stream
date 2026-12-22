import { describe, it, expect } from "vitest";
import {
  MAX_RETRY_AFTER_SECONDS,
  isRateLimitStatus,
  parseRetryAfter,
  planRetry,
} from "./webhookBackoff";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

describe("parseRetryAfter", () => {
  it.each([
    ["0", 0],
    ["1", 1],
    ["120", 120],
    [" 30 ", 30],
  ])("reads delta-seconds %j", (value, seconds) => {
    expect(parseRetryAfter(value, NOW)).toBe(seconds);
  });

  it("reads an HTTP-date relative to now, rounding up", () => {
    expect(parseRetryAfter(new Date(NOW + 90_000).toUTCString(), NOW)).toBe(90);
    // HTTP dates have whole-second resolution, so a half-second of "now" rounds the wait up.
    expect(parseRetryAfter(new Date(NOW + 91_000).toUTCString(), NOW + 500)).toBe(91);
  });

  it("treats a date equal to now as zero and a past date as unusable", () => {
    expect(parseRetryAfter(new Date(NOW).toUTCString(), NOW)).toBe(0);
    expect(parseRetryAfter(new Date(NOW - 5000).toUTCString(), NOW)).toBeNull();
  });

  it("uses the first value when the header arrives as a list", () => {
    expect(parseRetryAfter(["45", "90"], NOW)).toBe(45);
  });

  it.each([undefined, null, 30, {}, [], "", "   ", "-5", "1.5", "soon", "12abc", "9".repeat(30), "x".repeat(101)])(
    "rejects %j",
    (value) => {
      expect(parseRetryAfter(value, NOW)).toBeNull();
    },
  );
});

describe("isRateLimitStatus", () => {
  it("is true only for 429 and 503", () => {
    expect([200, 400, 404, 429, 500, 502, 503, 504].filter(isRateLimitStatus)).toEqual([429, 503]);
    expect(isRateLimitStatus(undefined)).toBe(false);
  });
});

describe("planRetry", () => {
  const nowSeconds = Math.floor(NOW / 1000);

  it("falls back to the own backoff ladder with no Retry-After", () => {
    expect(planRetry(1, 429, undefined, NOW)).toEqual({
      delaySeconds: 5,
      nextAttemptAt: nowSeconds + 5,
      delaySource: "backoff",
      retryAfterSeconds: null,
      clamped: false,
    });
    expect(planRetry(3, 500, undefined, NOW).delaySeconds).toBe(60);
    expect(planRetry(9, undefined, undefined, NOW).delaySeconds).toBe(900);
  });

  it("honours a Retry-After longer than the backoff on a 429", () => {
    const plan = planRetry(1, 429, "120", NOW);
    expect(plan).toMatchObject({ delaySeconds: 120, delaySource: "retry_after", retryAfterSeconds: 120, clamped: false });
    expect(plan.nextAttemptAt).toBe(nowSeconds + 120);
  });

  it("honours Retry-After on a 503 too", () => {
    expect(planRetry(1, 503, "30", NOW).delaySource).toBe("retry_after");
  });

  it("never shortens the wait below the own backoff", () => {
    for (const header of ["0", "1", "4"]) {
      const plan = planRetry(1, 429, header, NOW);
      expect(plan.delaySeconds).toBe(5);
      expect(plan.delaySource).toBe("backoff");
    }
    expect(planRetry(3, 429, "30", NOW).delaySeconds).toBe(60);
  });

  it("uses the backoff when Retry-After equals it", () => {
    expect(planRetry(1, 429, "5", NOW).delaySource).toBe("backoff");
    expect(planRetry(1, 429, "6", NOW).delaySource).toBe("retry_after");
  });

  it("clamps an enormous Retry-After and says so", () => {
    const plan = planRetry(1, 429, String(10 * 24 * 3600), NOW);
    expect(plan.delaySeconds).toBe(MAX_RETRY_AFTER_SECONDS);
    expect(plan.clamped).toBe(true);
    expect(plan.retryAfterSeconds).toBe(864000);
  });

  it("accepts exactly the maximum without clamping", () => {
    const plan = planRetry(1, 429, String(MAX_RETRY_AFTER_SECONDS), NOW);
    expect(plan.delaySeconds).toBe(MAX_RETRY_AFTER_SECONDS);
    expect(plan.clamped).toBe(false);
  });

  it("ignores Retry-After on other statuses", () => {
    for (const status of [400, 404, 500, 502, undefined]) {
      const plan = planRetry(1, status, "600", NOW);
      expect(plan.delaySource).toBe("backoff");
      expect(plan.retryAfterSeconds).toBeNull();
    }
  });

  it("ignores an unusable Retry-After", () => {
    for (const header of ["garbage", "-1", "", undefined]) {
      expect(planRetry(1, 429, header, NOW).delaySource).toBe("backoff");
    }
  });

  it("converts an HTTP-date Retry-After", () => {
    const plan = planRetry(1, 429, new Date(NOW + 300_000).toUTCString(), NOW);
    expect(plan).toMatchObject({ delaySeconds: 300, delaySource: "retry_after" });
  });

  it("treats an attempt number below one like the first attempt", () => {
    expect(planRetry(0, 429, undefined, NOW).delaySeconds).toBe(5);
    expect(planRetry(-3, 429, undefined, NOW).delaySeconds).toBe(5);
  });
});
