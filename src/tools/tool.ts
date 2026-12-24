import type { EnvironmentConfig, EnvironmentManager, TierLevel } from "../config/EnvironmentManager.js";
import type { ScriptManager } from "../config/ScriptManager.js";
import type { Db } from "../db/Db.js";
import { ToolError } from "../errors.js";
import { assertTableAllowed } from "../security/accessPolicy.js";
import { parseName, quoteIdent } from "../security/sqlIdentifier.js";
import type { TransactionManager } from "../transactions/TransactionManager.js";

export interface ToolContext {
  env: EnvironmentConfig;
  db: Db;
  envs: EnvironmentManager;
  scripts: ScriptManager;
  transactions: TransactionManager;
  version: string;
}

export type ToolResult = { success: boolean } & Record<string, unknown>;

export interface McpTool {
  name: string;
  description: string;
  /** Lowest tier that may use the tool. */
  tier: TierLevel;
  /** Refused in read-only environments. */
  mutates: boolean;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[] };
  run(args: any, ctx: ToolContext): Promise<ToolResult>;
}

export const text = (description: string) => ({ type: "string", description });
export const number = (description: string) => ({ type: "number", description });
export const flag = (description: string) => ({ type: "boolean", description });
export const DATABASE = text("Another database on the same server. Needs accessLevel 'server'.");
export const TABLE = text("Table name, optionally with schema, such as public.orders. Names are case-sensitive.");

export function schema(properties: Record<string, unknown>, required: string[] = []): McpTool["inputSchema"] {
  return { type: "object", properties: { ...properties, environment: text("Environment to use. Defaults to the default environment.") }, required };
}

export interface TableTarget {
  schema: string;
  table: string;
  /** schema.table, for policies and messages. */
  ref: string;
  /** Quoted, for SQL. */
  sql: string;
}

/** Resolves a caller-supplied table name and applies the schema policy. Every tool that takes a name uses this. */
export function resolveTable(ctx: ToolContext, name: unknown, schemaName?: unknown): TableTarget {
  const parts = parseName(name);
  if (parts.length > 2) throw new ToolError("INVALID_REQUEST", "Use 'table' or 'schema.table'. To reach another database, use the 'database' argument.");
  const table = parts[parts.length - 1];
  const schema = parts.length === 2 ? parts[0] : schemaName === undefined ? "public" : parseName(schemaName)[0];
  assertTableAllowed(ctx.env, schema, table);
  return { schema, table, ref: `${schema}.${table}`, sql: `${quoteIdent(schema)}.${quoteIdent(table)}` };
}

export function clamp(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && value >= 1 ? Math.min(Math.floor(value), max) : fallback;
}

/** Tables, partitioned tables and foreign tables the role can use, without the system schemas. */
export const USER_TABLES = `
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
    AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')`;
