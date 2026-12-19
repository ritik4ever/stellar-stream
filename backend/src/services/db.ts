import Database from "better-sqlite3";
import path from "path";
import { runMigrations } from "./migrations";
import {
  getLiveRestoreOutcomeSignal,
  recordRestoreOutcome,
  refreshRestoreMetrics,
} from "./dbRestoreOutcome";
import { evaluateAssetAllowlistConfig } from "./assetAllowlistOutcome";
import { logger } from "../logger";

const DB_PATH =
  process.env.DB_PATH || path.join(__dirname, "..", "..", "data", "streams.db");

let db: any;

export function getDb(): any {
  if (!db) {
    throw new Error("Database not initialized. Call initDb() first.");
  }
  return db;
}

export function isPostgres(): boolean {
  return !!process.env.DATABASE_URL;
}

// Inline worker code for synchronous PostgreSQL access
const pgWorkerCode = `
const { workerData } = require("worker_threads");
const { Client } = require("pg");

async function run() {
  const client = new Client({ connectionString: workerData.connectionString });
  await client.connect();

  const state = workerData.state;
  const buffer = workerData.buffer;

  while (true) {
    // Wait for state[0] to become 1 (query pending)
    Atomics.wait(state, 0, 0); // Wait while state[0] is 0
    if (state[0] === 1) {
      const queryLen = state[1];
      const decoder = new TextDecoder();
      const queryStr = decoder.decode(buffer.subarray(0, queryLen));
      const { sql, params } = JSON.parse(queryStr);

      try {
        const res = await client.query(sql, params);
        const resultStr = JSON.stringify({ rows: res.rows, rowCount: res.rowCount });
        const encoder = new TextEncoder();
        const resultBytes = encoder.encode(resultStr);
        buffer.set(resultBytes);
        state[1] = resultBytes.length;
        state[0] = 2; // Success
      } catch (err) {
        const resultStr = JSON.stringify({ error: err.message });
        const encoder = new TextEncoder();
        const resultBytes = encoder.encode(resultStr);
        buffer.set(resultBytes);
        state[1] = resultBytes.length;
        state[0] = 3; // Error
      }

      Atomics.notify(state, 0);
    }
  }
}

run().catch(err => {
  console.error("Postgres Worker Error:", err);
  process.exit(1);
});
`;

export function translateSqlAndParams(sql: string, paramsObj: any): { sql: string; params: any[] } {
  if (!paramsObj || Array.isArray(paramsObj)) {
    let paramIndex = 1;
    let inQuote = false;
    let quoteChar = "";
    let pgSql = "";
    for (let i = 0; i < sql.length; i++) {
      const char = sql[i];
      if ((char === "'" || char === '"') && sql[i - 1] !== "\\") {
        if (!inQuote) {
          inQuote = true;
          quoteChar = char;
        } else if (char === quoteChar) {
          inQuote = false;
        }
        pgSql += char;
      } else if (char === "?" && !inQuote) {
        pgSql += `$${paramIndex++}`;
      } else {
        pgSql += char;
      }
    }
    return { sql: pgSql, params: paramsObj || [] };
  }

  const params: any[] = [];
  const nameToPos = new Map<string, string>();
  let paramIndex = 1;

  let inQuote = false;
  let quoteChar = "";
  let pgSql = "";
  let i = 0;
  while (i < sql.length) {
    const char = sql[i];
    if ((char === "'" || char === '"') && sql[i - 1] !== "\\") {
      if (!inQuote) {
        inQuote = true;
        quoteChar = char;
      } else if (char === quoteChar) {
        inQuote = false;
      }
      pgSql += char;
      i++;
    } else if (char === "@" && !inQuote) {
      let name = "";
      i++; // skip '@'
      while (i < sql.length && /[a-zA-Z0-9_]/.test(sql[i])) {
        name += sql[i];
        i++;
      }
      if (!name) {
        pgSql += "@";
        continue;
      }
      let placeholder = nameToPos.get(name);
      if (!placeholder) {
        placeholder = `$${paramIndex++}`;
        nameToPos.set(name, placeholder);
        let val = paramsObj[name];
        if (val === undefined) {
          val = null;
        }
        params.push(val);
      }
      pgSql += placeholder;
    } else {
      pgSql += char;
      i++;
    }
  }

  return { sql: pgSql, params };
}

export function translateDdl(sql: string): string {
  if (!isPostgres()) return sql;

  const statements = sql.split(";");
  const pgStatements = [];

  for (let stmt of statements) {
    stmt = stmt.trim();
    if (!stmt) continue;

    if (stmt.toUpperCase().includes("CREATE VIRTUAL TABLE") || stmt.toUpperCase().includes("STREAMS_FTS")) {
      continue;
    }

    let pgStmt = stmt;
    
    // Replace SQLite-specific AUTOINCREMENT keys
    pgStmt = pgStmt.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "SERIAL PRIMARY KEY");
    pgStmt = pgStmt.replace(/BIGINT\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "SERIAL PRIMARY KEY");
    
    // Replace types
    pgStmt = pgStmt.replace(/\bINTEGER\b/g, "BIGINT");
    pgStmt = pgStmt.replace(/\bREAL\b/g, "DOUBLE PRECISION");

    pgStatements.push(pgStmt);
  }

  return pgStatements.join(";\n") + ";";
}

export function translateSqlPostgres(sql: string): string {
  let res = sql;
  
  if (res.includes("INSERT OR IGNORE INTO stream_events")) {
    res = res.replace("INSERT OR IGNORE INTO stream_events", "INSERT INTO stream_events");
    // Ensure ON CONFLICT goes at the end of the query string.
    res += " ON CONFLICT (stream_id, event_type, ledger_sequence) WHERE ledger_sequence IS NOT NULL DO NOTHING";
  }
  
  if (res.includes("INSERT OR IGNORE INTO allowed_assets")) {
    res = res.replace("INSERT OR IGNORE INTO allowed_assets", "INSERT INTO allowed_assets");
    res += " ON CONFLICT (code) DO NOTHING";
  }

  return res;
}

class PostgresDatabase {
  private state: Int32Array;
  private buffer: Uint8Array;
  private worker: any;

  constructor(connectionString: string) {
    const { Worker } = require("worker_threads");

    // 20MB SharedArrayBuffer
    const sharedBuffer = new SharedArrayBuffer(20 * 1024 * 1024);
    this.state = new Int32Array(sharedBuffer, 0, 4);
    this.buffer = new Uint8Array(sharedBuffer, 16);

    this.state[0] = 0; // idle

    this.worker = new Worker(pgWorkerCode, {
      eval: true,
      workerData: {
        connectionString,
        state: this.state,
        buffer: this.buffer,
      },
    });

    this.worker.unref();
  }

  private querySync(sql: string, params: any = []): any {
    const translated = translateSqlAndParams(sql, params);
    let postgresSql = translateSqlPostgres(translated.sql);
    postgresSql = translateDdl(postgresSql);

    if (!postgresSql.trim()) {
      return { rows: [], rowCount: 0 };
    }

    const queryStr = JSON.stringify({ sql: postgresSql, params: translated.params });
    const encoder = new TextEncoder();
    const queryBytes = encoder.encode(queryStr);

    if (queryBytes.length > this.buffer.length) {
      throw new Error("Query too large for SharedArrayBuffer");
    }

    this.buffer.set(queryBytes);
    this.state[1] = queryBytes.length;
    this.state[0] = 1; // pending

    Atomics.notify(this.state, 0);
    Atomics.wait(this.state, 0, 1);

    const resultLen = this.state[1];
    const decoder = new TextDecoder();
    const resultStr = decoder.decode(this.buffer.subarray(0, resultLen));
    const result = JSON.parse(resultStr);

    this.state[0] = 0; // idle

    if (result.error) {
      throw new Error(`Postgres query error: ${result.error}\nQuery: ${postgresSql}\nParams: ${JSON.stringify(translated.params)}`);
    }

    return result;
  }

  public exec(sql: string): void {
    this.querySync(sql);
  }

  public prepare(sql: string): any {
    const dbInstance = this;
    return {
      run(...params: any[]): any {
        const paramObj = params.length === 1 && typeof params[0] === "object" && params[0] !== null && !Array.isArray(params[0]) ? params[0] : params;
        const res = dbInstance.querySync(sql, paramObj);
        return {
          changes: res.rowCount,
          lastInsertRowid: 0,
        };
      },
      get(...params: any[]): any {
        const paramObj = params.length === 1 && typeof params[0] === "object" && params[0] !== null && !Array.isArray(params[0]) ? params[0] : params;
        const res = dbInstance.querySync(sql, paramObj);
        return res.rows[0] || undefined;
      },
      all(...params: any[]): any {
        const paramObj = params.length === 1 && typeof params[0] === "object" && params[0] !== null && !Array.isArray(params[0]) ? params[0] : params;
        const res = dbInstance.querySync(sql, paramObj);
        return res.rows;
      },
    };
  }

  public transaction(fn: Function): any {
    const dbInstance = this;
    return (...args: any[]) => {
      dbInstance.exec("BEGIN");
      try {
        const result = fn(...args);
        dbInstance.exec("COMMIT");
        return result;
      } catch (error) {
        dbInstance.exec("ROLLBACK");
        throw error;
      }
    };
  }

  public pragma(stmt: string): any {
    return [];
  }

  public close(): void {
    if (this.worker) {
      this.worker.terminate();
    }
  }
}

export function syncFtsIndex(id: string, sender: string, recipient: string, assetCode: string): void {
  if (isPostgres()) return;
  // FTS index sync is currently a no-op; the streams_fts virtual table
  // is only created for SQLite and is handled separately if needed.
}

/**
 * Adds a column to a table if it doesn't already exist.
 * Safe for both SQLite and Postgres.
 */
function addColumnIfMissing(database: any, table: string, column: string, typeDef: string): void {
  try {
    const cols = database
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) return;
  } catch {
    // If PRAGMA fails (e.g. table does not exist), skip.
    return;
  }
  database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
}

/**
 * Records the schema check performed when the database is opened — the point
 * at which a restore from a prior point in time takes effect. Counts and state
 * only: the signal never carries the database path, migration names, or user
 * data, so it is safe to log, scrape, and paste into an incident channel.
 *
 * A database with no recorded schema yet (fresh install or empty volume) is
 * recorded as `transient_delay`, because startup still has migrations to
 * apply. This makes a fresh Compose volume observable without exposing paths
 * or configuration values.
 */
function recordSqliteRestoreOutcome(database: any): void {
  try {
    const signal = getLiveRestoreOutcomeSignal(database);
    recordRestoreOutcome(signal);
    refreshRestoreMetrics(signal);
    if (signal.outcome === "blocked") {
      logger.warn(
        { restoreOutcome: signal },
        "SQLite restore outcome: schema is ahead of the running code",
      );
    } else {
      logger.info({ restoreOutcome: signal }, "SQLite restore outcome recorded");
    }
  } catch (error) {
    logger.warn({ err: error }, "failed to record SQLite restore outcome");
  }
}

export function initDb(): void {
  if (isPostgres()) {
    db = new PostgresDatabase(process.env.DATABASE_URL!);
  } else {
    const dir = path.dirname(DB_PATH);
    const fs = require("fs");
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const resolvedDbPath = process.env.DB_PATH || DB_PATH;
    db = new Database(resolvedDbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("cache_size = -64000");

    // Capture the restored schema before any pending migration runs, so the
    // recorded outcome describes the snapshot the operator actually restored.
    recordSqliteRestoreOutcome(db);
  }

  runMigrations(db);

  // Incremental schema patches for columns added after the baseline.
  addColumnIfMissing(db, "streams", "cliff_seconds", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "stream_archive", "cliff_seconds", "INTEGER NOT NULL DEFAULT 0");

  db.exec(`
    CREATE TABLE IF NOT EXISTS allowed_assets (
      code TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS reconciliation_transactions (
      hash TEXT PRIMARY KEY,
      reference TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
      lease_token TEXT,
      lease_expires_at INTEGER NOT NULL,
      next_poll_at INTEGER NOT NULL,
      finalized_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS reconciliation_transactions_pending
      ON reconciliation_transactions (next_poll_at, reference)
      WHERE status = 'pending';
  `);

  if (!isPostgres()) {
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS streams_fts USING fts5(
          stream_id UNINDEXED,
          sender,
          recipient,
          asset_code,
          content=streams,
          content_rowid=rowid
        );
      `);
    } catch {
      // FTS table may already exist or not supported in environment
    }
  }

  seedAllowedAssets(db);
}

function seedAllowedAssets(database: any): void {
  if (process.env.NODE_ENV === "test") {
    database.exec("DELETE FROM allowed_assets");
  }
  const countRow = database.prepare("SELECT COUNT(*) as count FROM allowed_assets").get() as { count?: number } | undefined;
  const count = Number(countRow?.count ?? 0);
  if (count === 0) {
    const rawEnv = process.env.ALLOWED_ASSETS ?? "USDC,XLM";
    const { validAssets, signal } = evaluateAssetAllowlistConfig(rawEnv, { allowEmpty: false });
    if (signal.outcome === "blocked") {
      throw new Error(signal.detail);
    }
    const insert = database.prepare("INSERT OR IGNORE INTO allowed_assets (code) VALUES (?)");
    database.transaction((assets: string[]) => {
      for (const asset of assets) {
        insert.run(asset);
      }
    })(validAssets);
  }
}

/**
 * Returns the committed allowed asset list in canonical normalized sorted order:
 * trimmed, uppercased, deduplicated, and sorted lexicographically (`A–Z`, `0–9`).
 *
 * Consistency rule:
 * - Returned results always reflect the committed state in `allowed_assets`.
 * - Duplicate or mixed-case rows (even if inserted outside the normal write path)
 *   are collapsed to a single uppercase entry and sorted deterministically.
 */
export function getAllowedAssets(): string[] {
  try {
    const database = getDb();
    const rows = database.prepare("SELECT code FROM allowed_assets ORDER BY UPPER(TRIM(code)) ASC").all() as Array<{ code: string }>;
    return Array.from(
      new Set(
        rows
          .map((r) => (typeof r.code === "string" ? r.code.trim().toUpperCase() : ""))
          .filter((code) => code.length > 0),
      ),
    ).sort();
  } catch {
    return [];
  }
}

/**
 * Validates and persists a normalized asset code into `allowed_assets`, returning
 * the committed normalized sorted asset list.
 *
 * Consistency rule:
 * - Rejects empty or malformed asset codes before touching the database so a failed
 *   write never mutates committed state.
 * - Normalizes `code` via `trim().toUpperCase()` and inserts with `INSERT OR IGNORE`
 *   so duplicate or mixed-case additions are idempotent no-ops.
 * - Returns `getAllowedAssets()` after the statement commits so callers only ever
 *   observe committed state.
 */
export function addAllowedAsset(code: string): string[] {
  const cleanCode = typeof code === "string" ? code.trim().toUpperCase() : "";
  if (!/^[A-Za-z0-9]{1,12}$/.test(cleanCode)) {
    throw new Error("Asset code must be 1–12 alphanumeric characters.");
  }
  const database = getDb();
  database.prepare("INSERT OR IGNORE INTO allowed_assets (code) VALUES (?)").run(cleanCode);
  return getAllowedAssets();
}

/**
 * Removes a normalized asset code (case-insensitive) from `allowed_assets` and
 * returns the committed normalized sorted asset list.
 *
 * Consistency rule:
 * - Rejects empty or malformed asset codes before touching the database.
 * - Deletes any matching row (`UPPER(TRIM(code)) = ?`) so legacy mixed-case rows
 *   cannot survive a delete and reappear in subsequent reads.
 * - Returns `getAllowedAssets()` after the statement commits.
 */
export function removeAllowedAsset(code: string): string[] {
  const cleanCode = typeof code === "string" ? code.trim().toUpperCase() : "";
  if (!/^[A-Za-z0-9]{1,12}$/.test(cleanCode)) {
    throw new Error("Asset code must be 1–12 alphanumeric characters.");
  }
  const database = getDb();
  database.prepare("DELETE FROM allowed_assets WHERE UPPER(TRIM(code)) = ?").run(cleanCode);
  return getAllowedAssets();
}

export function searchStreamsFts(query: string): string[] {
  try {
    const database = getDb();
    const rows = database.prepare(
      `SELECT stream_id FROM streams_fts WHERE streams_fts MATCH ? ORDER BY rank`
    ).all(query) as Array<{ stream_id: string }>;
    return rows.map((row) => row.stream_id);
  } catch {
    return [];
  }
}
