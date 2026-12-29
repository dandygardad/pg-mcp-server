import pg from "pg";
import { connectionSlots } from "./Slots.js";
import { resultTypes, uniqueNames } from "./resultTypes.js";
import { assertSafeRole } from "./roleGuard.js";

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  sslMode: "disable" | "require" | "verify-full";
  /** PEM text of a private certificate authority. */
  sslCa?: string;
  readonly: boolean;
  roleGuard: boolean;
  statementTimeoutMs: number;
  connectionTimeoutMs: number;
}

export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;

export interface WritableTransaction {
  q: Query;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export class ReadOnlyError extends Error {}

/** PostgreSQL enforces the statement timeout. This much later we stop waiting for an answer from a dead network. */
const NETWORK_GRACE_MS = 5000;

/** The only way to run SQL. Each operation gets its own connection, so no session state survives it. */
export class Db {
  constructor(readonly config: DbConfig) {}

  /** Runs trusted SQL in a transaction that PostgreSQL keeps read-only and that never commits. */
  async readOnly<T>(fn: (q: Query) => Promise<T>): Promise<T> {
    const client = await this.connect();
    try {
      const q = queryOn(client);
      await q("BEGIN READ ONLY");
      // Once a query has run, PostgreSQL refuses to switch the transaction back to read-write.
      await q("SELECT 1");
      if (this.config.readonly && this.config.roleGuard) await assertSafeRole(q);
      return await fn(q);
    } finally {
      await close(client);
    }
  }

  /**
   * Runs caller-supplied SQL. DECLARE CURSOR makes PostgreSQL accept a single SELECT and nothing else.
   * `check` runs first, in the same transaction, and may throw to refuse the query.
   */
  async select(
    sql: string,
    params: unknown[],
    maxRows: number,
    check?: (q: Query) => Promise<void>,
  ): Promise<{ rows: any[]; truncated: boolean }> {
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error("maxRows must be a positive integer.");
    return this.readOnly(async (q) => {
      await check?.(q);
      await q(`DECLARE mcp_cursor NO SCROLL CURSOR FOR ${sql}`, params);
      const { rows } = await q(`FETCH FORWARD ${maxRows + 1} FROM mcp_cursor`);
      return { rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    });
  }

  /** Plans a statement without running it. */
  async explain(sql: string, check?: (q: Query) => Promise<void>): Promise<unknown> {
    return this.readOnly(async (q) => {
      await check?.(q);
      return queryPlan(q, sql, []);
    });
  }

  async writable<T>(fn: (q: Query) => Promise<T>): Promise<T> {
    const tx = await this.beginWritable();
    let result: T;
    try {
      result = await fn(tx.q);
    } catch (error) {
      await tx.rollback();
      throw error;
    }
    await tx.commit();
    return result;
  }

  async beginWritable(): Promise<WritableTransaction> {
    if (this.config.readonly) throw new ReadOnlyError("This environment is read-only.");
    const client = await this.connect();
    const q = queryOn(client);
    try {
      await q("BEGIN READ WRITE");
    } catch (error) {
      await close(client);
      throw error;
    }
    return {
      q,
      commit: async () => {
        try {
          // PostgreSQL answers COMMIT with ROLLBACK when a statement in the transaction failed.
          const result = await client.query("COMMIT");
          if (result.command !== "COMMIT") throw new Error("Transaction was rolled back because a statement in it failed.");
        } finally {
          await close(client);
        }
      },
      // Closing the connection makes PostgreSQL roll back, even if the transaction already failed.
      rollback: () => close(client),
    };
  }

  private async connect(): Promise<pg.Client> {
    const { host, port, database, user, password, sslMode, sslCa } = this.config;
    const release = await connectionSlots.acquire(this.config.connectionTimeoutMs);
    const client = new pg.Client({
      host,
      port,
      database,
      user,
      password,
      types: resultTypes,
      ssl: sslMode === "disable" ? false : { rejectUnauthorized: sslMode === "verify-full", ca: sslCa },
      statement_timeout: this.config.statementTimeoutMs,
      query_timeout: this.config.statementTimeoutMs + NETWORK_GRACE_MS,
      keepAlive: true,
      connectionTimeoutMillis: this.config.connectionTimeoutMs,
      application_name: "pg-mcp-server",
    });
    // Without a listener, a dropped connection would crash the process.
    client.on("error", (error) => console.error(`PostgreSQL connection lost: ${error.message}`));
    client.once("end", release);
    try {
      await client.connect();
    } catch (error) {
      release();
      throw error;
    }
    return client;
  }
}

/** Says goodbye to PostgreSQL, or drops the connection when the network does not answer. */
async function close(client: pg.Client): Promise<void> {
  const timer = setTimeout(() => (client as any).connection.stream.destroy(), NETWORK_GRACE_MS);
  await client.end();
  clearTimeout(timer);
}

/** The parenthesised options leave no room for ANALYZE, so the statement never runs. */
export async function queryPlan(q: Query, sql: string, params: unknown[]): Promise<unknown> {
  return (await q(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, params)).rows[0]["QUERY PLAN"];
}

// The extended protocol makes PostgreSQL reject "COMMIT; DELETE ..." sent as one string.
function queryOn(client: pg.Client): Query {
  return async (text, values = []) => {
    const config = { text, values, queryMode: "extended", rowMode: "array" as const };
    const result = await client.query<unknown[]>(config);
    const names = uniqueNames(result.fields.map((field) => field.name));
    const rows = result.rows.map((row) => Object.fromEntries(row.map((value, i) => [names[i], value])));
    return { rows, rowCount: result.rowCount ?? 0 };
  };
}
