import { ToolError } from "../errors.js";
import { isColumnAllowed, isTableAllowed } from "../security/accessPolicy.js";
import { clamp, DATABASE, flag, number, resolveTable, schema, TABLE, text, USER_TABLES, type McpTool } from "./tool.js";

const listTables: McpTool = {
  name: "list_tables",
  description: "Lists the tables this role can use, optionally limited to some schemas.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({ schemas: { type: "array", items: { type: "string" }, description: "Schemas to include." }, database: DATABASE }),
  async run({ schemas }, ctx) {
    const { rows } = await ctx.db.readOnly((q) =>
      q(
        `SELECT n.nspname AS schema, c.relname AS name,
           CASE c.relkind WHEN 'p' THEN 'partitioned table' WHEN 'f' THEN 'foreign table' ELSE 'table' END AS type
         ${USER_TABLES} AND c.relkind IN ('r', 'p', 'f') AND ($1::text[] IS NULL OR n.nspname = ANY($1))
         ORDER BY 1, 2`,
        [schemas?.length ? schemas : null],
      ),
    );
    const tables = rows.filter((row) => isTableAllowed(ctx.env, row.schema, row.name));
    return { success: true, message: `Found ${tables.length} table(s).`, tableCount: tables.length, tables };
  },
};

const describeTable: McpTool = {
  name: "describe_table",
  description: "Describes the columns of a table or view: type, nullability, default, primary key and comment.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({ tableName: TABLE, database: DATABASE }, ["tableName"]),
  async run({ tableName }, ctx) {
    const target = resolveTable(ctx, tableName);
    const { rows } = await ctx.db.readOnly((q) =>
      q(
        `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
           a.attidentity <> '' AS identity, a.attgenerated <> '' AS generated,
           EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS primary_key,
           pg_catalog.col_description(c.oid, a.attnum) AS comment
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
         ORDER BY a.attnum`,
        [target.schema, target.table],
      ),
    );
    if (rows.length === 0) throw new ToolError("TABLE_NOT_FOUND", `Table '${target.ref}' not found.`);
    const columns = rows.filter((row) => isColumnAllowed(ctx.env, target.ref, row.name));
    return { success: true, schema: target.schema, tableName: target.table, columnCount: columns.length, columns };
  },
};

const page = <T>(all: T[], offset: unknown, limit: number) => {
  const start = typeof offset === "number" && offset > 0 ? Math.floor(offset) : 0;
  const items = all.slice(start, start + limit);
  return { items, page: { offset: start, limit, total: all.length, hasMore: start + items.length < all.length } };
};

/** Share of matching letter pairs, from 0 to 1. */
export function similarity(a: string, b: string): number {
  const pairs = (value: string) => new Set(Array.from({ length: value.length + 1 }, (_, i) => ` ${value.toLowerCase()} `.slice(i, i + 2)));
  const [left, right] = [pairs(a), pairs(b)];
  return (2 * [...left].filter((pair) => right.has(pair)).length) / (left.size + right.size);
}

const searchSchema: McpTool = {
  name: "search_schema",
  description: "Finds tables, views and columns by name. Ignores case, matches anywhere in the name, and accepts % and _ as wildcards.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({
    tablePattern: text("Part of a table name."),
    columnPattern: text("Part of a column name."),
    limit: number("Most results per section (default 50, at most 200)."),
    tableOffset: number("Tables to skip."),
    columnOffset: number("Columns to skip."),
  }),
  async run({ tablePattern, columnPattern, limit, tableOffset, columnOffset }, ctx) {
    if (!tablePattern && !columnPattern) throw new ToolError("INVALID_REQUEST", "Give tablePattern, columnPattern or both.");
    const pageSize = clamp(limit, clamp(Number(process.env.SEARCH_SCHEMA_DEFAULT_LIMIT), 50, 200), 200);
    const like = (pattern?: string) => (pattern ? `%${pattern}%` : null);
    const found = await ctx.db.readOnly(async (q) => ({
      tables: (await q(`SELECT n.nspname AS schema, c.relname AS name ${USER_TABLES} AND c.relkind IN ('r', 'p', 'f', 'v', 'm') ORDER BY 1, 2`)).rows,
      columns: (
        await q(
          `SELECT n.nspname AS schema, c.relname AS table, a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
           ${USER_TABLES.replace("WHERE", "JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped WHERE")}
             AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
             AND ($1::text IS NULL OR c.relname ILIKE $1) AND ($2::text IS NULL OR a.attname ILIKE $2)
           ORDER BY 1, 2, a.attnum`,
          [like(tablePattern), like(columnPattern)],
        )
      ).rows,
      matching: tablePattern ? (await q(`SELECT n.nspname AS schema, c.relname AS name ${USER_TABLES} AND c.relkind IN ('r', 'p', 'f', 'v', 'm') AND c.relname ILIKE $1 ORDER BY 1, 2`, [like(tablePattern)])).rows : [],
    }));
    const visible = (row: any) => isTableAllowed(ctx.env, row.schema, row.name);
    const tables = page(found.matching.filter(visible), tableOffset, pageSize);
    const columns = page(
      found.columns.filter((row) => isTableAllowed(ctx.env, row.schema, row.table) && isColumnAllowed(ctx.env, `${row.schema}.${row.table}`, row.name)),
      columnOffset,
      pageSize,
    );
    const result = { success: true, tables: tables.items, tablesPage: tables.page, columns: columns.items, columnsPage: columns.page };
    if (!tablePattern || tables.page.total > 0) return result;
    const term = tablePattern.replace(/[%_]/g, "");
    const suggestions = found.tables
      .filter(visible)
      .map((row) => ({ ...row, similarity: Number(similarity(row.name, term).toFixed(2)) }))
      .filter((row) => row.similarity >= 0.4)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 10);
    return { ...result, suggestions };
  },
};

const listDatabases: McpTool = {
  name: "list_databases",
  description: "Lists the databases on the server and whether this environment may use them. Needs accessLevel 'server'.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({ includeSystemDbs: flag("Include postgres and the templates (default false).") }),
  async run({ includeSystemDbs = false }, ctx) {
    if (ctx.env.accessLevel !== "server") throw new ToolError("ACCESS_LEVEL_DENIED", `list_databases needs accessLevel 'server' in environment '${ctx.env.name}'.`);
    const { rows } = await ctx.db.readOnly((q) =>
      q(
        `SELECT datname AS name, pg_catalog.pg_get_userbyid(datdba) AS owner, pg_catalog.pg_encoding_to_char(encoding) AS encoding, datcollate AS collation,
           datallowconn AND pg_catalog.has_database_privilege(oid, 'CONNECT') AS can_connect,
           CASE WHEN pg_catalog.has_database_privilege(oid, 'CONNECT') THEN pg_catalog.pg_size_pretty(pg_catalog.pg_database_size(oid)) END AS size
         FROM pg_catalog.pg_database WHERE $1 OR (NOT datistemplate AND datname <> 'postgres') ORDER BY 1`,
        [includeSystemDbs === true],
      ),
    );
    const databases = rows.map(({ can_connect, ...row }) => {
      const restriction = ctx.envs.databaseRefusal(ctx.env, row.name) ?? (can_connect ? undefined : "The role may not connect to it.");
      return { ...row, accessible: !restriction, restriction };
    });
    return { success: true, message: `Found ${databases.length} database(s), ${databases.filter((d) => d.accessible).length} accessible.`, databases };
  },
};

export const schemaTools = [listTables, describeTable, searchSchema, listDatabases];
