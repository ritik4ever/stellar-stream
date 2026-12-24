/**
 * Unit tests for the indexer monitoring outcome signal.
 *
 * Verifies that the coarse `success` / `transient_delay` / `blocked`
 * classification matches the documented owner actions for the two reviewed
 * cases (RPC rate limit or disconnection, and lag while RPC is healthy), and
 * that the same signal is what gets published to Prometheus.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockIndexerOutcomeGauge, currentSnapshot, currentPersistedLedger } = vi.hoisted(() => ({
  mockIndexerOutcomeGauge: { set: vi.fn() },
  currentSnapshot: { value: undefined as unknown },
  currentPersistedLedger: { value: 1000 as number | null },
}));

vi.mock("./metrics", () => ({
  indexerOutcome: mockIndexerOutcomeGauge,
}));

vi.mock("./indexer", () => ({
  CircuitState: { CLOSED: "CLOSED", OPEN: "OPEN", HALF_OPEN: "HALF_OPEN" },
  getIndexerMonitoringSnapshot: () => currentSnapshot.value,
  getPersistedIndexedLedger: () => currentPersistedLedger.value,
}));

import {
  INDEXER_OUTCOME_CODES,
  classifyIndexerOutcome,
  getIndexerOutcomeSignal,
  refreshIndexerMetrics,
  evaluateIndexerGapEscalation,
  dispatchIndexerGapAlert,
} from "./indexerMonitor";
import type { IndexerMonitoringSnapshot } from "./indexer";

function makeSnapshot(
  overrides: Record<string, unknown> = {},
): IndexerMonitoringSnapshot {
  return {
    rpcConfigured: true,
    latestLedger: 1000,
    indexedLedger: 1000,
    ledgerLag: 0,
    consecutiveFailures: 0,
    failureThreshold: 5,
    circuitState: "CLOSED",
    lastFailureKind: null,
    pollInFlight: false,
    lastPollOutcome: null,
    lastPollDurationMs: null,
    pollCycleId: 0,
    ...overrides,
  } as unknown as IndexerMonitoringSnapshot;
}

beforeEach(() => {
  vi.clearAllMocks();
  currentSnapshot.value = makeSnapshot();
  currentPersistedLedger.value = 1000;
});

describe("classifyIndexerOutcome", () => {
  it("reports success when the circuit is closed and the checkpoint is current", () => {
    const signal = classifyIndexerOutcome(makeSnapshot());

    expect(signal.outcome).toBe("success");
    expect(signal.outcomeCode).toBe(INDEXER_OUTCOME_CODES.success);
    expect(signal.detail).toMatch(/no owner action is required/i);
  });

  it("reports transient_delay for a rate-limited poll while the retry budget is intact", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        consecutiveFailures: 1,
        lastFailureKind: "rate_limited",
        ledgerLag: 1,
      }),
    );

    expect(signal.outcome).toBe("transient_delay");
    expect(signal.outcomeCode).toBe(INDEXER_OUTCOME_CODES.transient_delay);
    expect(signal.detail).toMatch(/rate limit/i);
    expect(signal.detail).toMatch(/retry budget is intact/i);
  });

  it("reports transient_delay for a disconnection while the retry budget is intact", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        consecutiveFailures: 3,
        lastFailureKind: "disconnected",
      }),
    );

    expect(signal.outcome).toBe("transient_delay");
    expect(signal.detail).toMatch(/connection failed or timed out/i);
    expect(signal.detail).toMatch(/3\/5/);
  });

  it("reports transient_delay while a half-open recovery probe is allowed", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        circuitState: "HALF_OPEN",
        consecutiveFailures: 5,
        lastFailureKind: "disconnected",
      }),
    );

    expect(signal.outcome).toBe("transient_delay");
    expect(signal.detail).toMatch(/half-open probe/i);
  });

  it("reports blocked once the circuit is open", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        circuitState: "OPEN",
        consecutiveFailures: 5,
        lastFailureKind: "rate_limited",
        ledgerLag: 12,
      }),
    );

    expect(signal.outcome).toBe("blocked");
    expect(signal.outcomeCode).toBe(INDEXER_OUTCOME_CODES.blocked);
    expect(signal.detail).toMatch(/rate limit/i);
    expect(signal.detail).toMatch(/provider rate-limit status/i);
  });

  it("reports blocked when work is outstanding and no RPC is configured", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        rpcConfigured: false,
        latestLedger: null,
        ledgerLag: 7,
      }),
    );

    expect(signal.outcome).toBe("blocked");
    expect(signal.detail).toMatch(/Stellar RPC URL and contract/i);
  });

  it("keeps an unconfigured but idle indexer at success", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        rpcConfigured: false,
        latestLedger: null,
        ledgerLag: 0,
        consecutiveFailures: 0,
      }),
    );

    expect(signal.outcome).toBe("success");
  });

  it("does not treat a non-zero lag alone as blocked while RPC is healthy", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({ ledgerLag: 4, pollInFlight: true }),
    );

    expect(signal.outcome).toBe("success");
    expect(signal.state.ledgerLag).toBe(4);
  });

  it("never leaks an RPC URL, contract, credential or raw provider code", () => {
    const signal = classifyIndexerOutcome(
      makeSnapshot({
        circuitState: "OPEN",
        consecutiveFailures: 5,
        lastFailureKind: "disconnected",
        // Hostile extras: a classifier that stringified the snapshot would
        // echo these into the detail.
        rpcUrl: "https://rpc.internal.example/v1/SECRET-KEY",
        contractId: "CCONTRACTSECRET",
        lastErrorMessage: "ECONNREFUSED 10.0.0.1:443",
      }),
    );

    expect(signal.detail).not.toMatch(/https?:\/\//);
    expect(signal.detail).not.toMatch(/secret/i);
    expect(signal.detail).not.toMatch(/econnrefused|10\.0\.0\.1|contractsecret/i);
  });
});

describe("getIndexerOutcomeSignal", () => {
  it("classifies the live indexer snapshot", () => {
    currentSnapshot.value = makeSnapshot({
      consecutiveFailures: 2,
      lastFailureKind: "rate_limited",
    });

    const signal = getIndexerOutcomeSignal();

    expect(signal.outcome).toBe("transient_delay");
    expect(signal.state.lastFailureKind).toBe("rate_limited");
  });
});

describe("refreshIndexerMetrics", () => {
  it("publishes the numeric outcome code to Prometheus", () => {
    const signal = refreshIndexerMetrics();

    expect(signal.outcome).toBe("success");
    expect(mockIndexerOutcomeGauge.set).toHaveBeenCalledWith(
      INDEXER_OUTCOME_CODES.success,
    );
  });

  it("publishes blocked when the live snapshot is blocked", () => {
    currentSnapshot.value = makeSnapshot({
      circuitState: "OPEN",
      consecutiveFailures: 5,
      lastFailureKind: "disconnected",
    });

    const signal = refreshIndexerMetrics(
      currentSnapshot.value as IndexerMonitoringSnapshot,
    );

    expect(signal.outcome).toBe("blocked");
    expect(mockIndexerOutcomeGauge.set).toHaveBeenCalledWith(
      INDEXER_OUTCOME_CODES.blocked,
    );
  });
});

describe("evaluateIndexerGapEscalation", () => {
  it("escalates when a missing ledger reaches the exact alert threshold and persisted state agrees", () => {
    const snapshot = makeSnapshot({
      latestLedger: 1100,
      indexedLedger: 1000,
      ledgerLag: 100,
    });

    const result = evaluateIndexerGapEscalation({
      snapshot,
      persistedIndexedLedger: 1000,
      alertThreshold: 100,
    });

    expect(result.status).toBe("escalated");
    expect(result.shouldAlert).toBe(true);
    expect(result.alertSent).toBe(false);
    expect(result.currentGap).toBe(100);
    expect(result.lastIndexedLedger).toBe(1000);
    expect(result.persistedIndexedLedger).toBe(1000);
    expect(result.persistedStateAgreement).toBe("agreed");
    expect(result.uncertain).toBe(false);
    expect(result.detail).toMatch(/current gap is 100 ledger\(s\)/i);
    expect(result.detail).toMatch(/last indexed ledger 1000/i);
  });

  it("returns ok when the gap is below the alert threshold", () => {
    const snapshot = makeSnapshot({
      latestLedger: 1099,
      indexedLedger: 1000,
      ledgerLag: 99,
    });

    const result = evaluateIndexerGapEscalation({
      snapshot,
      persistedIndexedLedger: 1000,
      alertThreshold: 100,
    });

    expect(result.status).toBe("ok");
    expect(result.shouldAlert).toBe(false);
    expect(result.currentGap).toBe(99);
    expect(result.lastIndexedLedger).toBe(1000);
    expect(result.persistedStateAgreement).toBe("agreed");
    expect(result.uncertain).toBe(false);
  });

  it("explicitly reports uncertainty when persisted checkpoint disagrees with in-memory snapshot", () => {
    const snapshot = makeSnapshot({
      latestLedger: 1100,
      indexedLedger: 1050,
      ledgerLag: 50,
    });

    const result = evaluateIndexerGapEscalation({
      snapshot,
      persistedIndexedLedger: 1000,
      alertThreshold: 100,
    });

    expect(result.status).toBe("uncertain");
    expect(result.shouldAlert).toBe(false);
    expect(result.persistedStateAgreement).toBe("disagreed");
    expect(result.uncertain).toBe(true);
    expect(result.lastIndexedLedger).toBe(1000);
    expect(result.currentGap).toBe(100);
    expect(result.detail).toMatch(/disagrees/i);
  });

  it("explicitly reports uncertainty when persisted checkpoint cannot be read", () => {
    const snapshot = makeSnapshot({
      latestLedger: 1100,
      indexedLedger: 1000,
      ledgerLag: 100,
    });

    const result = evaluateIndexerGapEscalation({
      snapshot,
      persistedIndexedLedger: null,
      alertThreshold: 100,
    });

    expect(result.status).toBe("uncertain");
    expect(result.shouldAlert).toBe(false);
    expect(result.persistedStateAgreement).toBe("unavailable");
    expect(result.uncertain).toBe(true);
    expect(result.detail).toMatch(/could not be read/i);
  });
});

describe("dispatchIndexerGapAlert", () => {
  it("suppresses the alert when RPC recovers and closes the gap before the alert is sent", async () => {
    const snapshots = [
      makeSnapshot({ latestLedger: 1100, indexedLedger: 1000, ledgerLag: 100 }),
      makeSnapshot({ latestLedger: 1100, indexedLedger: 1100, ledgerLag: 0 }),
    ];
    const persisted = [1000, 1100];
    let step = 0;
    const sendAlert = vi.fn();

    const result = await dispatchIndexerGapAlert({
      alertThreshold: 100,
      getSnapshot: () => snapshots[step],
      getPersistedLedger: () => persisted[step++],
      sendAlert,
    });

    expect(sendAlert).not.toHaveBeenCalled();
    expect(result.status).toBe("recovered_before_alert");
    expect(result.shouldAlert).toBe(false);
    expect(result.alertSent).toBe(false);
    expect(result.currentGap).toBe(0);
    expect(result.lastIndexedLedger).toBe(1100);
    expect(result.persistedStateAgreement).toBe("agreed");
    expect(result.uncertain).toBe(false);
    expect(result.detail).toMatch(/RPC recovered before alert dispatch/i);
  });

  it("dispatches the alert when the gap remains at or above threshold and persisted state agrees", async () => {
    const snapshot = makeSnapshot({
      latestLedger: 1100,
      indexedLedger: 1000,
      ledgerLag: 100,
    });
    const sendAlert = vi.fn();

    const result = await dispatchIndexerGapAlert({
      alertThreshold: 100,
      getSnapshot: () => snapshot,
      getPersistedLedger: () => 1000,
      sendAlert,
    });

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("escalated");
    expect(result.alertSent).toBe(true);
    expect(result.currentGap).toBe(100);
    expect(result.lastIndexedLedger).toBe(1000);
    expect(result.persistedStateAgreement).toBe("agreed");
  });

  it("does not dispatch when persisted state becomes uncertain before send", async () => {
    const snapshots = [
      makeSnapshot({ latestLedger: 1100, indexedLedger: 1000, ledgerLag: 100 }),
      makeSnapshot({ latestLedger: 1100, indexedLedger: 1050, ledgerLag: 50 }),
    ];
    const persisted = [1000, 1000];
    let step = 0;
    const sendAlert = vi.fn();

    const result = await dispatchIndexerGapAlert({
      alertThreshold: 100,
      getSnapshot: () => snapshots[step],
      getPersistedLedger: () => persisted[step++],
      sendAlert,
    });

    expect(sendAlert).not.toHaveBeenCalled();
    expect(result.status).toBe("uncertain");
    expect(result.alertSent).toBe(false);
    expect(result.uncertain).toBe(true);
    expect(result.persistedStateAgreement).toBe("disagreed");
  });
});
