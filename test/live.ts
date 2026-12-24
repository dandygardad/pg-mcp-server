import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { EnvironmentManager, type EnvironmentInput, type TierLevel } from "../src/config/EnvironmentManager.js";
import { ScriptManager } from "../src/config/ScriptManager.js";
import { SecretResolver } from "../src/config/SecretResolver.js";
import { Db, type DbConfig } from "../src/db/Db.js";
import { App, type AppOptions } from "../src/server.js";

const env = parseEnv(readFileSync(join(homedir(), ".pg-mcp-test.env"), "utf8")) as Record<string, string>;
if (env.PGDATABASE !== "mcp_test") throw new Error("Live tests only run against the mcp_test database.");

export const schema = `mcp_t_${process.pid}`;
export const roUser = env.RO_USER;

const base: DbConfig = {
  host: env.PGHOST,
  port: Number(env.PGPORT),
  database: env.PGDATABASE,
  user: env.RW_USER,
  password: env.RW_PASSWORD,
  sslMode: env.PGSSLMODE === "require" || env.PGSSLMODE === "verify-full" ? env.PGSSLMODE : "disable",
  readonly: false,
  roleGuard: true,
  statementTimeoutMs: 15000,
  connectionTimeoutMs: 10000,
};

/** Owner role, writes allowed. */
export const owner = new Db(base);
/** Owner role in a read-only environment: only the server stops it from writing. */
export const ownerReadonly = new Db({ ...base, readonly: true });
/** SELECT-only role in a read-only environment. */
export const reader = new Db({ ...base, user: env.RO_USER, password: env.RO_PASSWORD, readonly: true });
export const withConfig = (db: Db, change: Partial<DbConfig>) => new Db({ ...db.config, ...change });

export const exec = (...statements: string[]) =>
  owner.writable(async (q) => {
    for (const statement of statements) await q(statement);
  });
export const createSchema = () =>
  exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`, `CREATE SCHEMA ${schema}`, `GRANT USAGE ON SCHEMA ${schema} TO ${roUser}`);
export const dropSchema = () => exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);

/** An app over the live database. `changes` edits the single environment "test". */
export function makeApp(changes: Partial<EnvironmentInput> = {}, options: Partial<AppOptions> & { tier?: TierLevel } = {}) {
  const environment: EnvironmentInput = {
    name: "test",
    server: base.host,
    port: base.port,
    database: base.database,
    username: base.user,
    password: base.password,
    sslMode: base.sslMode,
    ...changes,
  };
  const envs = new EnvironmentManager({ environments: [environment] }, new SecretResolver([]), options.tier ?? "admin");
  return new App({ envs, scripts: new ScriptManager(), audit: { logToolInvocation: () => {} }, version: "test", ...options });
}
export const readerLogin = { username: env.RO_USER, password: env.RO_PASSWORD };
/** Settings for a server started as its own process. */
export const readerVars = {
  PGHOST: base.host,
  PGPORT: String(base.port),
  PGDATABASE: base.database,
  PGUSER: env.RO_USER,
  PGPASSWORD: env.RO_PASSWORD,
  PGSSLMODE: base.sslMode,
};
