import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { rpc, Transaction } from "@stellar/stellar-sdk";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbModule from "./db";
import { logger } from "../logger";
import { reconcilePendingTransactions, submitTrackedTransaction } from "./reconciliationTransactions";

vi.mock("../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const hash = "12".repeat(32);
const transaction = {
  hash: () => Uint8Array.from(Buffer.from(hash, "hex")),
} as unknown as Transaction;
const success = { status: "SUCCESS" } as rpc.Api.GetTransactionResponse;
const failed = { status: "FAILED" } as rpc.Api.GetTransactionResponse;
const notFound = { status: "NOT_FOUND" } as rpc.Api.GetTransactionResponse;

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function finalEvents() {
  return vi.mocked(logger.info).mock.calls.filter(
    ([entry]) => typeof entry === "object" && entry !== null &&
      "event" in entry && entry.event === "reconciliation_transaction_finalized",
  );
}

describe("Soroban transaction reconciliation", () => {
  let directory: string;
  let firstDb: InstanceType<typeof Database>;
  let secondDb: InstanceType<typeof Database>;
  let now: number;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "reconciliation-transactions-"));
    const path = join(directory, "streams.db");
    vi.stubEnv("DB_PATH", path);
    vi.stubEnv("DATABASE_URL", "");
    dbModule.initDb();
    firstDb = dbModule.getDb();
    secondDb = new Database(path);
    vi.spyOn(dbModule, "getDb").mockReturnValue(firstDb);
    now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.clearAllMocks();
  });

  afterEach(() => {
    firstDb.close();
    secondDb.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  function readRow() {
    return secondDb.prepare(
      "SELECT reference, status, finalized_at FROM reconciliation_transactions WHERE hash = ?",
    ).get(hash);
  }

  it("shares one terminal outcome between the submitting request and scheduled workers", async () => {
    const server = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING" }),
      getTransaction: vi.fn().mockResolvedValue(success),
    };

    await expect(submitTrackedTransaction(server, transaction)).resolves.toBe(success);
    expect(readRow()).toMatchObject({ status: "succeeded", finalized_at: now });
    expect(server.getTransaction).toHaveBeenCalledWith(hash);

    vi.mocked(dbModule.getDb).mockReturnValue(secondDb);
    await reconcilePendingTransactions(server.getTransaction);
    expect(server.getTransaction).toHaveBeenCalledTimes(1);
    expect(finalEvents()).toHaveLength(1);
  });

  it("takes over an expired submission and fences the delayed worker's result", async () => {
    const delayedSend = deferred<{ status: string }>();
    const server = {
      sendTransaction: vi.fn(() => delayedSend.promise) as unknown as rpc.Server["sendTransaction"],
      getTransaction: vi.fn().mockResolvedValue(success),
    };
    const submission = submitTrackedTransaction(server, transaction);
    const requestOutcome = expect(submission).rejects.toMatchObject({ code: "TRANSACTION_PENDING" });
    const reference = (readRow() as { reference: string }).reference;

    vi.mocked(dbModule.getDb).mockReturnValue(secondDb);
    await reconcilePendingTransactions(server.getTransaction);
    expect(server.getTransaction).not.toHaveBeenCalled();

    now += 60_000;
    const delayedLookup = deferred<rpc.Api.GetTransactionResponse>();
    const lookup = vi.fn(() => delayedLookup.promise);
    const takeover = reconcilePendingTransactions(lookup);

    vi.mocked(dbModule.getDb).mockReturnValue(firstDb);
    const competingLookup = vi.fn().mockResolvedValue(failed);
    await reconcilePendingTransactions(competingLookup);
    expect(competingLookup).not.toHaveBeenCalled();
    expect(readRow()).toMatchObject({ status: "pending", finalized_at: null });

    delayedLookup.resolve(success);
    await takeover;
    delayedSend.resolve({ status: "PENDING" });
    await requestOutcome;

    expect(lookup).toHaveBeenCalledExactlyOnceWith(hash);
    expect(server.sendTransaction).toHaveBeenCalledTimes(1);
    expect(server.getTransaction).not.toHaveBeenCalled();
    expect(readRow()).toMatchObject({ reference, status: "succeeded", finalized_at: now });
    expect(finalEvents()).toEqual([[{
      event: "reconciliation_transaction_finalized", reference, outcome: "succeeded",
    }, "Soroban transaction outcome committed"]]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { event: "reconciliation_transaction_pending", reference, outcome: "pending", reason: "lease_expired" },
      "Soroban transaction outcome is pending",
    );
  });

  it("discards a late lookup after another worker finalizes the transaction", async () => {
    const delayedLookup = deferred<rpc.Api.GetTransactionResponse>();
    const lookupStarted = deferred<void>();
    const firstLookup = vi.fn(() => {
      lookupStarted.resolve();
      return delayedLookup.promise;
    });
    const sendTransaction = vi.fn().mockResolvedValue({ status: "PENDING" });
    const submission = submitTrackedTransaction({ sendTransaction, getTransaction: firstLookup }, transaction);
    const requestOutcome = expect(submission).rejects.toMatchObject({ code: "TRANSACTION_PENDING" });
    await lookupStarted.promise;

    now += 60_000;
    vi.mocked(dbModule.getDb).mockReturnValue(secondDb);
    await reconcilePendingTransactions(vi.fn().mockResolvedValue(success));

    delayedLookup.resolve(failed);
    await requestOutcome;
    expect(readRow()).toMatchObject({ status: "succeeded", finalized_at: now });
    expect(finalEvents()).toHaveLength(1);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("keeps an ambiguous send and an absent lookup pending until RPC confirms failure", async () => {
    const sendTransaction = vi.fn().mockRejectedValue(new Error("provider response with sensitive data"));
    const getTransaction = vi.fn().mockResolvedValueOnce(notFound).mockResolvedValueOnce(failed);
    await expect(submitTrackedTransaction({ sendTransaction, getTransaction }, transaction))
      .rejects.toMatchObject({ code: "TRANSACTION_PENDING" });
    expect(readRow()).toMatchObject({ status: "pending", finalized_at: null });

    vi.mocked(dbModule.getDb).mockReturnValue(secondDb);
    now += 60_000;
    await reconcilePendingTransactions(getTransaction);
    expect(readRow()).toMatchObject({ status: "pending", finalized_at: null });
    expect(finalEvents()).toHaveLength(0);

    now += 60_000;
    await reconcilePendingTransactions(getTransaction);
    await reconcilePendingTransactions(getTransaction);
    expect(readRow()).toMatchObject({ status: "failed", finalized_at: now });
    expect(getTransaction).toHaveBeenCalledTimes(2);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(finalEvents()).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("sensitive data");
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(hash);
  });
});
