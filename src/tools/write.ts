import type { Query } from "../db/Db.js";
import { ToolError } from "../errors.js";
import { assertColumnsAllowed, assertDirectTarget, assertNoHiddenReads, filterRow, hasPolicy } from "../security/accessPolicy.js";
import { assertSafeTypeSpec, parseName, quoteIdent } from "../security/sqlIdentifier.js";
import { buildWhereClause, SUPPORTED_OPERATORS } from "../security/whereFilter.js";
import { clamp, flag, number, resolveTable, schema, TABLE, text, type McpTool, type TableTarget, type ToolContext, type ToolResult } from "./tool.js";

const DATA = {
  description: "One record as an object, or several as an array. All records need the same columns.",
  oneOf: [{ type: "object" }, { type: "array", items: { type: "object" } }],
};
const UPDATES = { type: "object", description: "Columns and their new values, such as { status: 'active' }." };
const FILTERS = {
  type: "array",
  description: "Which rows to change. At least one is required. Values are sent separately from the SQL.",
  items: {
    type: "object",
    properties: {
      column: text("Column name."),
      operator: { type: "string", enum: SUPPORTED_OPERATORS },
      value: { description: "Value to compare with. An array for IN. Leave out for IS NULL and IS NOT NULL." },
    },
    required: ["column", "operator"],
  },
};
const MATCH = { type: "string", enum: ["all", "any"], description: "Match all filters (default) or any of them." };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;

/** Runs in the open transaction of the environment if there is one, otherwise in its own. */
export async function write(ctx: ToolContext, fn: (q: Query) => Promise<ToolResult>): Promise<ToolResult> {
  const active = ctx.transactions.get(ctx.env.name);
  if (!active) return ctx.db.writable(fn);
  try {
    const result = await fn(active.tx.q);
    if (result.success) active.operations++;
    return { ...result, inTransaction: true };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("TRANSACTION_ABORTED", `${(error as Error).message}. PostgreSQL has cancelled the open transaction. Call rollback_transaction, then start again.`);
  }
}

/** A validated change. Building it touches no database, so bad input fails before anything runs. */
interface Change {
  target: TableTarget;
  run(q: Query): Promise<number>;
}

// PostgreSQL converts the JSON to the table's own column types, so arrays and jsonb both work.
function buildInsert(ctx: ToolContext, tableName: unknown, data: unknown): Change {
  const target = resolveTable(ctx, tableName);
  const records = Array.isArray(data) ? data : [data];
  if (records.length === 0 || !records.every(isRecord)) throw new ToolError("INVALID_REQUEST", "'data' must be an object or a non-empty array of objects.");
  const columns = Object.keys(records[0]).sort();
  const odd = records.findIndex((record) => Object.keys(record).sort().join("\0") !== columns.join("\0"));
  if (odd !== -1) throw new ToolError("INVALID_REQUEST", `Record ${odd + 1} does not have the same columns as the first one (${columns.join(", ")}).`);
  assertColumnsAllowed(ctx.env, target.ref, columns);
  const names = columns.map(quoteIdent).join(", ");
  return {
    target,
    run: async (q) => {
      await assertDirectTarget(ctx.env, q, target.schema, target.table);
      return (await q(`INSERT INTO ${target.sql} (${names}) SELECT ${names} FROM jsonb_populate_recordset(NULL::${target.sql}, $1::jsonb)`, [JSON.stringify(records)])).rowCount;
    },
  };
}

interface RowChange extends Change {
  count(q: Query): Promise<number>;
  preview(q: Query): Promise<Record<string, unknown>[]>;
}

function buildRowChange(ctx: ToolContext, tableName: unknown, filters: any, matchType: unknown, updates?: unknown): RowChange {
  const target = resolveTable(ctx, tableName);
  const params: unknown[] = [];
  const where = buildWhereClause(filters, matchType ?? "all", params);
  let sql = `DELETE FROM ${target.sql} WHERE ${where}`;
  let changeParams = params;
  const columns = filters.map((filter: any) => filter.column);
  if (updates !== undefined) {
    if (!isRecord(updates)) throw new ToolError("INVALID_REQUEST", "'updates' must be an object with at least one column.");
    columns.push(...Object.keys(updates));
    const names = Object.keys(updates).map(quoteIdent);
    changeParams = [...params, JSON.stringify(updates)];
    sql = `UPDATE ${target.sql} SET (${names.join(", ")}) = (SELECT ${names.map((name) => `r.${name}`).join(", ")}
      FROM jsonb_populate_record(NULL::${target.sql}, $${changeParams.length}::jsonb) r) WHERE ${where}`;
  }
  assertColumnsAllowed(ctx.env, target.ref, columns);
  return {
    target,
    run: async (q) => {
      await assertDirectTarget(ctx.env, q, target.schema, target.table);
      return (await q(sql, changeParams)).rowCount;
    },
    count: async (q) => (await q(`SELECT count(*)::float8 AS n FROM ${target.sql} WHERE ${where}`, params)).rows[0].n,
    preview: async (q) => (await q(`SELECT * FROM ${target.sql} WHERE ${where} LIMIT 10`, params)).rows.map((row) => filterRow(ctx.env, target.ref, row)),
  };
}

function changeRows(ctx: ToolContext, change: RowChange, verb: "update" | "delete", confirmed: boolean, maxRows: unknown): Promise<ToolResult> {
  const limit = clamp(maxRows, 1000, Number.MAX_SAFE_INTEGER);
  const confirmArgument = verb === "update" ? "confirmUpdate" : "confirmDelete";
  return write(ctx, async (q) => {
    await assertDirectTarget(ctx.env, q, change.target.schema, change.target.table);
    const affectedRows = await change.count(q);
    if (affectedRows === 0) return { success: false, error: "NO_ROWS_MATCHED", message: "No rows match the filters. Nothing was changed.", affectedRows };
    if (affectedRows > limit) {
      return { success: false, error: "TOO_MANY_ROWS", message: `This would ${verb} ${affectedRows} rows, more than the limit of ${limit}. Narrow the filters or raise maxRows.`, affectedRows };
    }
    if (!confirmed) {
      return {
        success: false,
        error: "CONFIRMATION_REQUIRED",
        message: `This will ${verb} ${affectedRows} row(s) in ${change.target.ref}. Nothing has changed yet. Review the preview, then call again with ${confirmArgument}: true.`,
        affectedRows,
        preview: await change.preview(q),
      };
    }
    const rowsAffected = await change.run(q);
    return { success: true, message: `${verb === "update" ? "Updated" : "Deleted"} ${rowsAffected} row(s) in ${change.target.ref}.`, rowsAffected };
  });
}

const insertData: McpTool = {
  name: "insert_data",
  description: "Inserts one or more records into a table.",
  tier: "writer",
  mutates: true,
  inputSchema: schema({ tableName: TABLE, data: DATA }, ["tableName", "data"]),
  async run({ tableName, data }, ctx) {
    const change = buildInsert(ctx, tableName, data);
    return write(ctx, async (q) => {
      const rowsAffected = await change.run(q);
      return { success: true, message: `Inserted ${rowsAffected} record(s) into ${change.target.ref}.`, rowsAffected };
    });
  },
};

const updateData: McpTool = {
  name: "update_data",
  description: "Updates the rows that match the filters. The first call only shows a preview. Call again with confirmUpdate: true to apply it.",
  tier: "writer",
  mutates: true,
  inputSchema: schema(
    { tableName: TABLE, updates: UPDATES, filters: FILTERS, matchType: MATCH, confirmUpdate: flag("Apply the update after reviewing the preview."), maxRows: number("Refuse to change more rows than this (default 1000).") },
    ["tableName", "updates", "filters"],
  ),
  async run({ tableName, updates, filters, matchType, confirmUpdate, maxRows }, ctx) {
    return changeRows(ctx, buildRowChange(ctx, tableName, filters, matchType, updates ?? null), "update", confirmUpdate === true, maxRows);
  },
};

const deleteData: McpTool = {
  name: "delete_data",
  description: "Deletes the rows that match the filters. The first call only shows a preview. Call again with confirmDelete: true to apply it.",
  tier: "writer",
  mutates: true,
  inputSchema: schema(
    { tableName: TABLE, filters: FILTERS, matchType: MATCH, confirmDelete: flag("Delete after reviewing the preview."), maxRows: number("Refuse to delete more rows than this (default 1000).") },
    ["tableName", "filters"],
  ),
  async run({ tableName, filters, matchType, confirmDelete, maxRows }, ctx) {
    return changeRows(ctx, buildRowChange(ctx, tableName, filters, matchType), "delete", confirmDelete === true, maxRows);
  },
};

/** A foreign key reveals which values exist in the table it points to, so that table must be permitted. */
function assertReferencesAllowed(ctx: ToolContext, type: string): void {
  const count = type.match(/references/gi)?.length ?? 0;
  if (count === 0 || !hasPolicy(ctx.env)) return;
  const NAME = '("(?:[^"]|"")+"|[A-Za-z_]\\w*)';
  const found = [...type.matchAll(new RegExp(`\\breferences\\s+${NAME}\\.${NAME}(?:\\s*\\(\\s*${NAME}\\s*\\))?`, "gi"))];
  if (found.length !== count) throw new ToolError("INVALID_REQUEST", "While an access policy is active, write foreign keys as REFERENCES schema.table (column).");
  const fold = (name: string) => (name.startsWith('"') ? name : name.toLowerCase());
  for (const [, schemaName, table, column] of found) {
    const target = resolveTable(ctx, `${fold(schemaName)}.${fold(table)}`);
    if (column) assertColumnsAllowed(ctx.env, target.ref, parseName(fold(column)));
  }
}

const createTable: McpTool = {
  name: "create_table",
  description: "Creates a table.",
  tier: "admin",
  mutates: true,
  inputSchema: schema(
    {
      tableName: TABLE,
      columns: {
        type: "array",
        description: "Columns, such as [{ name: 'id', type: 'bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY' }].",
        items: { type: "object", properties: { name: text("Column name."), type: text("Type and constraints.") }, required: ["name", "type"] },
      },
    },
    ["tableName", "columns"],
  ),
  async run({ tableName, columns }, ctx) {
    const target = resolveTable(ctx, tableName);
    if (!Array.isArray(columns) || columns.length === 0) throw new ToolError("INVALID_REQUEST", "'columns' must be a non-empty array.");
    const definitions = columns.map((column) => `${quoteIdent(parseName(column?.name)[0])} ${assertSafeTypeSpec(column.type)}`).join(", ");
    for (const column of columns) assertReferencesAllowed(ctx, column.type);
    return write(ctx, async (q) => {
      await assertNoHiddenReads(ctx.env, q, columns.map((column) => column.type).join("\n"));
      await q(`CREATE TABLE ${target.sql} (${definitions})`);
      return { success: true, message: `Created table ${target.ref}.` };
    });
  },
};

const createIndex: McpTool = {
  name: "create_index",
  description: "Creates an index on one or more columns. Writes to the table wait until it is built.",
  tier: "admin",
  mutates: true,
  inputSchema: schema(
    {
      tableName: TABLE,
      schemaName: text("Schema, when tableName has none (default public)."),
      indexName: text("Name of the new index."),
      columns: { type: "array", items: { type: "string" }, description: "Columns to index, in order." },
      isUnique: flag("Refuse duplicate values (default false)."),
    },
    ["tableName", "indexName", "columns"],
  ),
  async run({ tableName, schemaName, indexName, columns, isUnique }, ctx) {
    const target = resolveTable(ctx, tableName, schemaName);
    if (!Array.isArray(columns) || columns.length === 0 || !columns.every((c) => typeof c === "string" && c)) throw new ToolError("INVALID_REQUEST", "'columns' must be a non-empty array of names.");
    assertColumnsAllowed(ctx.env, target.ref, columns);
    const name = parseName(indexName);
    if (name.length !== 1) throw new ToolError("INVALID_REQUEST", "An index is created in the schema of its table, so give its name without a schema.");
    return write(ctx, async (q) => {
      await assertDirectTarget(ctx.env, q, target.schema, target.table);
      await q(`CREATE ${isUnique === true ? "UNIQUE " : ""}INDEX ${quoteIdent(name[0])} ON ${target.sql} (${columns.map(quoteIdent).join(", ")})`);
      return { success: true, message: `Created index ${name[0]} on ${target.ref}.` };
    });
  },
};

const dropTable: McpTool = {
  name: "drop_table",
  description: "Drops a table and all its data. Needs confirm: true. Fails if other objects depend on the table.",
  tier: "admin",
  mutates: true,
  inputSchema: schema({ tableName: TABLE, confirm: flag("Must be true to drop the table.") }, ["tableName"]),
  async run({ tableName, confirm }, ctx) {
    const target = resolveTable(ctx, tableName);
    if (confirm !== true) {
      return { success: false, error: "CONFIRMATION_REQUIRED", message: `This will permanently drop ${target.ref} and its data. Call again with confirm: true.` };
    }
    return write(ctx, async (q) => {
      await assertDirectTarget(ctx.env, q, target.schema, target.table);
      await q(`DROP TABLE ${target.sql}`);
      return { success: true, message: `Dropped table ${target.ref}.` };
    });
  },
};

const executeTransaction: McpTool = {
  name: "execute_transaction",
  description: "Runs several inserts, updates and deletes as one unit. If any fails, none is applied. There is no preview.",
  tier: "writer",
  mutates: true,
  inputSchema: schema(
    {
      operations: {
        type: "array",
        description: "Operations, run in order.",
        items: {
          type: "object",
          properties: { type: { type: "string", enum: ["insert", "update", "delete"] }, tableName: TABLE, data: DATA, updates: UPDATES, filters: FILTERS, matchType: MATCH },
          required: ["type", "tableName"],
        },
      },
    },
    ["operations"],
  ),
  async run({ operations }, ctx) {
    if (!Array.isArray(operations) || operations.length === 0) throw new ToolError("INVALID_REQUEST", "'operations' must be a non-empty array.");
    const changes = operations.map((op, i) => {
      try {
        if (op?.type === "insert") return buildInsert(ctx, op.tableName, op.data);
        if (op?.type === "update") return buildRowChange(ctx, op.tableName, op.filters, op.matchType, op.updates ?? null);
        if (op?.type === "delete") return buildRowChange(ctx, op.tableName, op.filters, op.matchType);
        throw new ToolError("INVALID_REQUEST", "type must be insert, update or delete.");
      } catch (error) {
        throw error instanceof ToolError ? new ToolError(error.code, `Operation ${i + 1}: ${error.message}`) : error;
      }
    });
    return ctx.db.writable(async (q) => {
      const results = [];
      for (const [i, change] of changes.entries()) {
        const rowsAffected = await change.run(q).catch((error) => {
          throw new ToolError("OPERATION_FAILED", `Operation ${i + 1} (${operations[i].type} on ${change.target.ref}) failed: ${error.message} Nothing was applied.`);
        });
        results.push({ type: operations[i].type, table: change.target.ref, rowsAffected });
      }
      return { success: true, message: `Applied ${results.length} operation(s).`, results };
    });
  },
};

const transactionTool = (name: string, description: string, run: McpTool["run"]): McpTool => ({ name, description, tier: "writer", mutates: true, inputSchema: schema({}), run });

export const writeTools = [insertData, updateData, deleteData, createTable, createIndex, dropTable];
export const batchTransactionTools = [executeTransaction];
export const explicitTransactionTools = [
  transactionTool("begin_transaction", "Opens a transaction. Later write tools run inside it until commit or rollback. It is rolled back after 5 minutes. Read tools do not see its changes.", async (_args, ctx) => {
    await ctx.transactions.begin(ctx.env.name, ctx.db);
    return { success: true, message: `Transaction opened in '${ctx.env.name}'. Finish with commit_transaction or rollback_transaction.` };
  }),
  transactionTool("commit_transaction", "Applies the open transaction.", async (_args, ctx) => {
    const operationCount = await ctx.transactions.commit(ctx.env.name);
    return { success: true, message: `Committed ${operationCount} operation(s).`, operationCount };
  }),
  transactionTool("rollback_transaction", "Discards the open transaction.", async (_args, ctx) => {
    const operationCount = await ctx.transactions.rollback(ctx.env.name);
    return { success: true, message: `Rolled back ${operationCount} operation(s).`, operationCount };
  }),
];
