import { queryPlan, type Query } from "../db/Db.js";
import { ToolError } from "../errors.js";
import { quoteIdent } from "./sqlIdentifier.js";

export interface AccessPolicy {
  name: string;
  allowedSchemas?: string[];
  deniedSchemas?: string[];
  /** Keys are schema.table patterns. */
  allowedColumns?: Record<string, string[]>;
  deniedColumns?: Record<string, string[]>;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matches = (value: string, pattern: string) =>
  new RegExp(`^${pattern.split("*").map(escapeRegex).join(".*")}$`, "i").test(value);

export function isTableAllowed(policy: AccessPolicy, schema: string, table: string): boolean {
  const hit = (pattern: string) => matches(schema, pattern) || matches(`${schema}.${table}`, pattern);
  if (policy.deniedSchemas?.some(hit)) return false;
  return !policy.allowedSchemas?.length || policy.allowedSchemas.some(hit);
}

export function assertTableAllowed(policy: AccessPolicy, schema: string, table: string): void {
  if (!isTableAllowed(policy, schema, table)) {
    throw new ToolError("SCHEMA_ACCESS_DENIED", `'${schema}.${table}' is blocked by the schema policy of environment '${policy.name}'.`);
  }
}

export function isColumnAllowed(policy: AccessPolicy, tableRef: string, column: string): boolean {
  const listed = (map: Record<string, string[]> = {}) =>
    Object.entries(map).filter(([pattern]) => matches(tableRef, pattern)).flatMap(([, columns]) => columns.map((c) => c.toLowerCase()));
  const name = column.toLowerCase();
  const allowed = listed(policy.allowedColumns);
  return !listed(policy.deniedColumns).includes(name) && (allowed.length === 0 || allowed.includes(name));
}

export function assertColumnsAllowed(policy: AccessPolicy, tableRef: string, columns: string[]): void {
  const blocked = columns.filter((column) => !isColumnAllowed(policy, tableRef, column));
  if (blocked.length > 0) {
    throw new ToolError("COLUMN_ACCESS_DENIED", `Blocked by the column policy for '${tableRef}': ${blocked.join(", ")}.`);
  }
}

export function filterRow(policy: AccessPolicy, tableRef: string, row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([column]) => isColumnAllowed(policy, tableRef, column)));
}

export function hasPolicy(policy: AccessPolicy): boolean {
  return [policy.allowedSchemas, policy.deniedSchemas].some((list) => list?.length) ||
    [policy.allowedColumns, policy.deniedColumns].some((map) => map && Object.keys(map).length);
}

// Built-in functions that run SQL text or read files, which no plan shows.
const OPAQUE_BUILTINS = /^((query|cursor|table|schema|database)_to_xml.*|ts_stat|ts_rewrite|pg_read_.*|pg_ls_.*|lo_get|loread)$/;
// These hold samples of the data in other tables. The pg_stats view reads them.
const STATISTICS = ["pg_statistic", "pg_statistic_ext_data"];

/** Every name a piece of SQL could refer to, spelled the way PostgreSQL would look it up. */
function namesIn(sql: string): string[] {
  // Words are collected even inside quotes, and quoted names from every quote on, so a stray quote hides nothing.
  const words = sql.match(/[A-Za-z_\u0080-\u{10ffff}][\w$\u0080-\u{10ffff}]*/gu) ?? [];
  const quoted = [...sql.matchAll(/(?="((?:[^"]|"")+)")/g)].map((match) => match[1].replace(/""/g, '"'));
  // Only ASCII letters are folded, as in lower(... COLLATE "C") below. PostgreSQL cuts names at 63 bytes.
  const fold = (name: string) => Buffer.from(name.replace(/[A-Z]/g, (c) => c.toLowerCase())).subarray(0, 63).toString().replace(/\ufffd$/, "");
  return [...new Set([...words, ...quoted].map(fold))];
}

// User-defined code that SQL text can reach by function name, operator, cast or domain check.
const USER_CODE = `
  WITH code AS (
    SELECT p.oid, p.proname, l.lanname NOT IN ('internal', 'c') AS scripted
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
  )
  SELECT 'Function ' || proname AS what FROM code WHERE pg_catalog.lower(proname::text COLLATE "C") = ANY($1)
  UNION ALL
  SELECT 'Operator ' || o.oprname FROM pg_catalog.pg_operator o JOIN code ON code.oid = o.oprcode AND code.scripted
  WHERE pg_catalog.strpos($2, o.oprname::text) > 0
  UNION ALL
  -- An implicit cast leaves no trace in the SQL or in the plan, so its existence is enough.
  SELECT 'The cast function ' || code.proname FROM pg_catalog.pg_cast c JOIN code ON code.oid = c.castfunc AND code.scripted
  JOIN pg_catalog.pg_type t ON t.oid IN (c.castsource, c.casttarget)
  WHERE c.castcontext = 'i' OR pg_catalog.lower(t.typname::text COLLATE "C") = ANY($1)
  UNION ALL
  SELECT 'Domain ' || t.typname FROM pg_catalog.pg_type t JOIN pg_catalog.pg_constraint con ON con.contypid = t.oid
  JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass AND d.objid = con.oid AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
  JOIN code ON code.oid = d.refobjid WHERE pg_catalog.lower(t.typname::text COLLATE "C") = ANY($1)
  LIMIT 1`;

/**
 * Refuses code that may read tables the plan does not show. Any mention of a name counts.
 * Must run before the SQL is planned: planning already calls IMMUTABLE functions, and their errors can quote data.
 */
export async function assertNoHiddenReads(policy: AccessPolicy, q: Query, sql: string): Promise<void> {
  if (!hasPolicy(policy)) return;
  const refuse = (what: string) => {
    throw new ToolError("FUNCTION_ACCESS_DENIED", `${what} cannot be used while an access policy is active, because it may read tables the policy cannot check.`);
  };
  const seenViews: string[] = [];
  let text = sql;
  while (text) {
    if (/u&"/i.test(text)) refuse('The U&"" notation');
    const names = namesIn(text);
    const builtin = names.find((name) => OPAQUE_BUILTINS.test(name));
    if (builtin) refuse(`Function ${builtin}`);
    const code = await q(USER_CODE, [names, text]);
    if (code.rows.length > 0) refuse(code.rows[0].what);
    // Views can call functions too, so their definitions are checked the same way.
    const views = await q(
      `SELECT c.oid::text AS id, pg_catalog.pg_get_viewdef(c.oid) AS definition FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'v' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.oid::text <> ALL($2)
         AND pg_catalog.lower(c.relname::text COLLATE "C") = ANY($1)`,
      [names, seenViews],
    );
    seenViews.push(...views.rows.map((view) => view.id));
    text = views.rows.map((view) => view.definition).join("\n");
  }
}

/**
 * Policies name tables, so a write must target the table itself. Through a view or a single
 * partition it could reach a table that is blocked under its own name.
 */
export async function assertDirectTarget(policy: AccessPolicy, q: Query, schema: string, table: string): Promise<void> {
  if (!hasPolicy(policy)) return;
  const { rows } = await q(
    `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND (c.relkind IN ('v', 'm') OR c.relispartition)`,
    [schema, table],
  );
  if (rows.length > 0) throw new ToolError("SCHEMA_ACCESS_DENIED", `'${schema}.${table}' is a view or a partition. While an access policy is active, change the underlying table instead.`);
}

/** Applies the policy to free-form SQL, using the tables and columns PostgreSQL itself plans to read. */
export async function assertSqlAllowed(policy: AccessPolicy, q: Query, sql: string, params: unknown[]): Promise<void> {
  if (!hasPolicy(policy)) return;

  const tables: { schema: string; table: string }[] = [];
  const expressions: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") expressions.push(node);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === "object") {
      const plan = node as Record<string, unknown>;
      if (plan["Relation Name"]) tables.push({ schema: String(plan.Schema), table: String(plan["Relation Name"]) });
      Object.values(plan).forEach(visit);
    }
  };
  await assertNoHiddenReads(policy, q, sql);
  visit(await queryPlan(q, sql, params));
  if (tables.some((t) => t.schema === "pg_catalog" && STATISTICS.includes(t.table))) {
    throw new ToolError("SCHEMA_ACCESS_DENIED", "Column statistics contain sample values, so they are blocked while an access policy is active.");
  }

  // A partition is checked under its own name and under the name of the table it belongs to.
  const { rows } = await q(
    `SELECT n.nspname AS schema, c.relname AS table, rn.nspname AS root_schema, rc.relname AS root_table,
       ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
     FROM unnest($1::text[], $2::text[]) AS used(schema, name)
     JOIN pg_catalog.pg_namespace n ON n.nspname = used.schema
     JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = used.name
     JOIN pg_catalog.pg_class rc ON rc.oid = COALESCE(pg_catalog.pg_partition_root(c.oid), c.oid)
     JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace`,
    [tables.map((t) => t.schema), tables.map((t) => t.table)],
  );
  for (const row of rows) {
    for (const [schema, table] of [[row.schema, row.table], [row.root_schema, row.root_table]]) {
      assertTableAllowed(policy, schema, table);
      const blocked = row.columns.filter((column: string) => !isColumnAllowed(policy, `${schema}.${table}`, column));
      if (blocked.length === 0) continue;
      // "t.*" in a plan is a whole-row reference.
      const forbidden = new RegExp(`\\.\\*|(?<![\\w$])(${blocked.flatMap((c: string) => [c, quoteIdent(c)]).map(escapeRegex).join("|")})(?![\\w$])`, "i");
      if (expressions.some((text) => forbidden.test(text))) {
        throw new ToolError(
          "COLUMN_ACCESS_DENIED",
          `The query may read blocked columns of '${schema}.${table}' (${blocked.join(", ")}). Select only permitted columns by name.`,
        );
      }
    }
  }
}
