import { ToolError } from "../errors.js";
import { assertSqlAllowed } from "../security/accessPolicy.js";
import { clamp, DATABASE, flag, number, schema, text, type McpTool, type ToolContext } from "./tool.js";

const MAX_ROWS = 100_000;

export function rowLimit(ctx: ToolContext, requested?: unknown): number {
  const fallback = clamp(Number(process.env.MAX_ROWS_DEFAULT), 1000, MAX_ROWS);
  return Math.min(clamp(requested, fallback, MAX_ROWS), ctx.env.maxRowsDefault ?? MAX_ROWS);
}

function requireSql(query: unknown): string {
  if (typeof query !== "string" || !query.trim()) throw new ToolError("INVALID_REQUEST", "'query' must be SQL text.");
  return query;
}

const readData: McpTool = {
  name: "read_data",
  description: "Runs one SELECT query and returns its rows. PostgreSQL runs it in a read-only transaction, so it cannot change data. Repeated column names are numbered, such as id and id_2.",
  tier: "reader",
  mutates: false,
  inputSchema: schema(
    { query: text("One SELECT statement."), database: DATABASE, maxRows: number("Most rows to return (default 1000, at most 100000).") },
    ["query"],
  ),
  async run({ query, maxRows }, ctx) {
    const sql = requireSql(query);
    const limit = rowLimit(ctx, maxRows);
    const { rows, truncated } = await ctx.db.select(sql, [], limit, (q) => assertSqlAllowed(ctx.env, q, sql, []));
    return {
      success: true,
      message: `Retrieved ${rows.length} row(s)${truncated ? `. More exist, the limit is ${limit}` : ""}.`,
      recordCount: rows.length,
      truncated,
      data: rows,
    };
  },
};

const explainQuery: McpTool = {
  name: "explain_query",
  description: "Returns PostgreSQL's estimated plan for one statement without running it.",
  tier: "reader",
  mutates: false,
  inputSchema: schema(
    { query: text("One SELECT, INSERT, UPDATE or DELETE statement."), includePlan: flag("Return the full JSON plan (default true). False returns the summary only.") },
    ["query"],
  ),
  async run({ query, includePlan = true }, ctx) {
    const sql = requireSql(query);
    const plan = (await ctx.db.explain(sql, (q) => assertSqlAllowed(ctx.env, q, sql, []))) as any[];
    const top = plan[0].Plan;
    return {
      success: true,
      message: "Estimated plan. The statement was not run.",
      summary: { node: top["Node Type"], estimatedRows: top["Plan Rows"], totalCost: top["Total Cost"] },
      ...(includePlan ? { plan } : {}),
    };
  },
};

export const queryTools = [readData, explainQuery];
