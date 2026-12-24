import { ToolError } from "../errors.js";
import { assertSqlAllowed, isColumnAllowed } from "../security/accessPolicy.js";
import { quoteIdent } from "../security/sqlIdentifier.js";
import { clamp, flag, number, resolveTable, schema, TABLE, text, type McpTool } from "./tool.js";

const NUMERIC = ["int2", "int4", "int8", "numeric", "float4", "float8"];
const TEXT = ["text", "varchar", "bpchar"];
const DATES = ["date", "timestamp", "timestamptz"];
const COMPARABLE = [...NUMERIC, ...TEXT, ...DATES, "bool", "uuid", "time", "timetz", "interval", "jsonb", "money", "inet", "cidr", "name", "oid"];

function cardinality(distinct: number, rows: number): string {
  const ratio = distinct / rows;
  return ratio > 0.95 ? "unique" : ratio > 0.5 ? "high" : ratio > 0.1 ? "medium" : "low";
}

const profileTable: McpTool = {
  name: "profile_table",
  description: "Profiles a table: row count, and per column the nulls, distinct values, ranges, median, 90th percentile and most common values. Reads the whole table.",
  tier: "reader",
  mutates: false,
  inputSchema: schema(
    {
      tableName: TABLE,
      schemaName: text("Schema, when tableName has none (default public)."),
      columnsToProfile: { type: "array", items: { type: "string" }, description: "Columns to profile (default all)." },
      includeDistributions: flag("Include the most common values (default true)."),
      topValuesLimit: number("Common values per column (default 10, at most 50)."),
      includeSamples: flag("Include random sample rows (default false)."),
      sampleSize: number("Sample rows to return (default 10, at most 100)."),
    },
    ["tableName"],
  ),
  async run(args, ctx) {
    const target = resolveTable(ctx, args.tableName, args.schemaName);
    return ctx.db.readOnly(async (q) => {
      const meta = await q(
        `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
           COALESCE(base.typname, t.typname) AS base_type, t.typtype = 'e' AS is_enum
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
         LEFT JOIN pg_catalog.pg_type base ON base.oid = t.typbasetype
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f', 'v', 'm') ORDER BY a.attnum`,
        [target.schema, target.table],
      );
      if (meta.rows.length === 0) throw new ToolError("TABLE_NOT_FOUND", `Table '${target.ref}' not found.`);
      const wanted: string[] | undefined = args.columnsToProfile?.length ? args.columnsToProfile : undefined;
      const columns = meta.rows.filter((c) => (!wanted || wanted.includes(c.name)) && isColumnAllowed(ctx.env, target.ref, c.name));
      if (columns.length === 0) throw new ToolError("NO_COLUMNS", `No permitted column of '${target.ref}' matches the request.`);

      // The target can be a view or a partition, so check what it really reads.
      await assertSqlAllowed(ctx.env, q, `SELECT ${columns.map((c) => quoteIdent(c.name)).join(", ")} FROM ${target.sql}`, []);

      const rowCount: number = (await q(`SELECT count(*)::float8 AS n FROM ${target.sql}`)).rows[0].n;
      const percent = (n: number) => (rowCount ? Number(((n / rowCount) * 100).toFixed(2)) : 0);
      const topLimit = clamp(args.topValuesLimit, 10, 50);
      const profiles = [];

      for (const { name, type, nullable, base_type, is_enum } of columns) {
        const col = quoteIdent(name);
        const comparable = is_enum || COMPARABLE.includes(base_type);
        const stats = [`(count(*) - count(${col}))::float8 AS nulls`];
        if (comparable) stats.push(`count(DISTINCT ${col})::float8 AS distinct_count`);
        if ([...NUMERIC, ...DATES].includes(base_type)) stats.push(`min(${col})::text AS min`, `max(${col})::text AS max`);
        if (NUMERIC.includes(base_type)) {
          stats.push(`avg(${col})::float8 AS avg`, `percentile_cont(ARRAY[0.5, 0.9]) WITHIN GROUP (ORDER BY ${col}::float8) AS percentiles`);
        }
        if (TEXT.includes(base_type)) {
          stats.push(`min(length(${col})) AS min_length`, `max(length(${col})) AS max_length`, `avg(length(${col}))::float8 AS avg_length`, `(count(*) FILTER (WHERE ${col} = ''))::float8 AS empty_count`);
        }
        const s = (await q(`SELECT ${stats.join(", ")} FROM ${target.sql}`)).rows[0];

        const profile: Record<string, unknown> = { columnName: name, dataType: type, isNullable: nullable, nullCount: s.nulls, nullPercentage: percent(s.nulls) };
        if (comparable) Object.assign(profile, { distinctCount: s.distinct_count, cardinality: rowCount ? cardinality(s.distinct_count, rowCount) : "low" });
        if (s.nulls < rowCount) {
          if (NUMERIC.includes(base_type)) profile.numericStats = { min: s.min, max: s.max, avg: s.avg, median: s.percentiles[0], p90: s.percentiles[1] };
          if (DATES.includes(base_type)) profile.dateStats = { earliest: s.min, latest: s.max };
          if (TEXT.includes(base_type)) profile.stringStats = { minLength: s.min_length, maxLength: s.max_length, avgLength: s.avg_length, emptyCount: s.empty_count };
          if (comparable && args.includeDistributions !== false) {
            const top = await q(`SELECT ${col} AS value, count(*)::float8 AS count FROM ${target.sql} WHERE ${col} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT ${topLimit}`);
            profile.topValues = top.rows.map((r) => ({ ...r, percentage: percent(r.count) }));
          }
        }
        profiles.push(profile);
      }

      const samples = args.includeSamples
        ? (await q(`SELECT ${columns.map((c) => quoteIdent(c.name)).join(", ")} FROM ${target.sql} ORDER BY random() LIMIT ${clamp(args.sampleSize, 10, 100)}`)).rows
        : undefined;
      return { success: true, schemaName: target.schema, tableName: target.table, rowCount, columnCount: profiles.length, columns: profiles, samples };
    });
  },
};

export const profileTools = [profileTable];
