import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "./db";
import { getWebhookQueueStats } from "./webhookQueueStats";

vi.mock("./db", () => ({ getDb: vi.fn() }));

describe("webhook queue count collection boundaries", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    // Only the columns used by the production count query are needed here.
    db.exec(`
      CREATE TABLE webhook_deliveries (status TEXT, next_retry_at INTEGER);
      CREATE TABLE webhook_dead_letters (id INTEGER PRIMARY KEY);
    `);
    vi.mocked(getDb).mockReturnValue(db);
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_999);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it("does not count a delivery twice when it moves after the delivery read", () => {
    db.exec("INSERT INTO webhook_deliveries VALUES ('pending', NULL)");
    const prepare = db.prepare.bind(db);
    let moved = false;
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (/FROM webhook_deliveries/.test(sql)) {
        const get = statement.get.bind(statement);
        vi.spyOn(statement, "get").mockImplementation((...params: unknown[]) => {
          const row = get(...params);
          if (!moved) {
            moved = true;
            // Simulate a worker committing between collection statements.
            db.exec(`BEGIN;
              DELETE FROM webhook_deliveries;
              INSERT INTO webhook_dead_letters DEFAULT VALUES;
              COMMIT;`);
          }
          return row;
        });
      }
      return statement;
    });

    expect(getWebhookQueueStats()).toMatchObject({
      pending: 1, dueNow: 1, deadLetters: 0, total: 1,
    });
    expect(moved).toBe(true);
    expect(getWebhookQueueStats()).toMatchObject({
      pending: 0, dueNow: 0, deadLetters: 1, total: 1,
    });
  });

  it("uses one captured second for null, elapsed, exact and future retries", () => {
    const insert = db.prepare("INSERT INTO webhook_deliveries VALUES (?, ?)");
    for (const retryAt of [null, 1_699_999_999, 1_700_000_000, 1_700_000_001]) {
      insert.run("pending", retryAt);
    }
    insert.run("success", null);
    insert.run("ignored", null);
    db.exec("INSERT INTO webhook_dead_letters VALUES (1), (2)");

    expect(getWebhookQueueStats()).toEqual({
      pending: 4, dueNow: 3, scheduledRetries: 1,
      delivered: 1, deadLetters: 2, total: 7,
    });
    expect(Date.now).toHaveBeenCalledTimes(1);
  });

  it("retains dead letters when the delivery table is empty", () => {
    db.exec("INSERT INTO webhook_dead_letters VALUES (1), (2)");
    expect(getWebhookQueueStats()).toEqual({
      pending: 0, dueNow: 0, scheduledRetries: 0,
      delivered: 0, deadLetters: 2, total: 2,
    });
  });

  it("normalizes aggregate nulls for an entirely empty queue", () => {
    expect(getWebhookQueueStats()).toEqual({
      pending: 0, dueNow: 0, scheduledRetries: 0,
      delivered: 0, deadLetters: 0, total: 0,
    });
  });
});
