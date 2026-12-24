import { ToolError } from "../errors.js";
import { isColumnAllowed, isTableAllowed } from "../security/accessPolicy.js";
import { flag, resolveTable, schema, TABLE, text, type McpTool } from "./tool.js";

const ACTION = (column: string) =>
  `CASE ${column} WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' ELSE 'SET DEFAULT' END`;

// conparentid = 0 leaves out the copies PostgreSQL keeps for each partition.
const FOREIGN_KEYS = `
  SELECT con.conname AS constraint, fn.nspname AS from_schema, fc.relname AS from_table, tn.nspname AS to_schema, tc.relname AS to_table,
    ${ACTION("con.confupdtype")} AS on_update, ${ACTION("con.confdeltype")} AS on_delete,
    (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('from', fa.attname, 'to', ta.attname) ORDER BY k.i)
     FROM unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(f, t, i)
     JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.conrelid AND fa.attnum = k.f
     JOIN pg_catalog.pg_attribute ta ON ta.attrelid = con.confrelid AND ta.attnum = k.t) AS columns
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class fc ON fc.oid = con.conrelid JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
  JOIN pg_catalog.pg_class tc ON tc.oid = con.confrelid JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
  WHERE con.contype = 'f' AND con.conparentid = 0`;

const inspectRelationships: McpTool = {
  name: "inspect_relationships",
  description: "Lists the foreign keys from and to a table, with column pairs and update and delete rules.",
  tier: "reader",
  mutates: false,
  inputSchema: schema(
    {
      tableName: TABLE,
      schemaName: text("Schema, when tableName has none (default public)."),
      includeOutbound: flag("Include keys from this table to others (default true)."),
      includeInbound: flag("Include keys from other tables to this one (default true)."),
    },
    ["tableName"],
  ),
  async run({ tableName, schemaName, includeOutbound = true, includeInbound = true }, ctx) {
    const target = resolveTable(ctx, tableName, schemaName);
    const { exists, rows } = await ctx.db.readOnly(async (q) => ({
      exists: (await q("SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2", [target.schema, target.table])).rowCount > 0,
      rows: (await q(`${FOREIGN_KEYS} AND ((fn.nspname = $1 AND fc.relname = $2) OR (tn.nspname = $1 AND tc.relname = $2)) ORDER BY 2, 3, 1`, [target.schema, target.table])).rows,
    }));
    if (!exists) throw new ToolError("TABLE_NOT_FOUND", `Table '${target.ref}' not found.`);
    const keys = rows
      .filter((k) => isTableAllowed(ctx.env, k.from_schema, k.from_table) && isTableAllowed(ctx.env, k.to_schema, k.to_table))
      .map((k) => ({
        constraintName: k.constraint,
        from: `${k.from_schema}.${k.from_table}`,
        to: `${k.to_schema}.${k.to_table}`,
        onUpdate: k.on_update,
        onDelete: k.on_delete,
        columns: k.columns,
      }))
      .filter((k) => k.columns.every((c: any) => isColumnAllowed(ctx.env, k.from, c.from) && isColumnAllowed(ctx.env, k.to, c.to)));
    return {
      success: true,
      table: target.ref,
      outbound: includeOutbound ? keys.filter((k) => k.from === target.ref) : undefined,
      inbound: includeInbound ? keys.filter((k) => k.to === target.ref) : undefined,
    };
  },
};

const inspectDependencies: McpTool = {
  name: "inspect_dependencies",
  description: "Shows what depends on a table, view or function, and what it depends on. Use it before changing or dropping something.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({ objectName: text("Table, view or function, such as public.orders.") }, ["objectName"]),
  async run({ objectName }, ctx) {
    const target = resolveTable(ctx, objectName);
    // PostgreSQL does not record what most functions use, so their source text is searched for the name.
    const word = `\\m${target.table.replace(/[^\w]/g, "\\$&")}\\M`;
    const found = await ctx.db.readOnly(async (q) => {
      const objects = await q(
        `SELECT 'pg_catalog.pg_class'::regclass::oid AS class, c.oid,
           CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'i' THEN 'index' ELSE 'table' END AS type
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2
         UNION ALL
         SELECT 'pg_catalog.pg_proc'::regclass::oid, p.oid, CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END
         FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`,
        [target.schema, target.table],
      );
      if (objects.rows.length === 0) throw new ToolError("OBJECT_NOT_FOUND", `Object '${target.ref}' not found.`);
      const { class: classId, type } = objects.rows[0];
      const oids = objects.rows.map((o) => o.oid);
      const list = async (sql: string, params: unknown[]) => (await q(sql, params)).rows;
      return {
        type,
        views: await list(
          `SELECT DISTINCT n.nspname AS schema, c.relname AS name FROM pg_catalog.pg_depend d
           JOIN pg_catalog.pg_rewrite r ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND r.oid = d.objid
           JOIN pg_catalog.pg_class c ON c.oid = r.ev_class JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE d.refclassid = $1 AND d.refobjid = ANY($2::oid[]) AND c.oid <> ALL($2::oid[]) ORDER BY 1, 2`,
          [classId, oids],
        ),
        functions: await list(
          `SELECT n.nspname AS schema, p.proname AS name, 'name appears in its source' AS evidence FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
           WHERE l.lanname NOT IN ('internal', 'c') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND p.oid <> ALL($1::oid[]) AND COALESCE(p.prosqlbody::text, '') || p.prosrc ~* $2 ORDER BY 1, 2`,
          [oids, word],
        ),
        triggers: await list(
          `SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name, t.tgfoid::regproc::text AS function FROM pg_catalog.pg_trigger t
           JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE NOT t.tgisinternal AND (t.tgrelid = ANY($1::oid[]) OR t.tgfoid = ANY($1::oid[])) ORDER BY 1, 2, 3`,
          [oids],
        ),
        foreignKeys: await list(`${FOREIGN_KEYS} AND con.confrelid = ANY($1::oid[]) ORDER BY 2, 3, 1`, [oids]),
        references: await list(
          `SELECT DISTINCT n.nspname AS schema, c.relname AS name, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'table' END AS type
           FROM pg_catalog.pg_rewrite r
           JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.oid AND d.refclassid = 'pg_catalog.pg_class'::regclass
           JOIN pg_catalog.pg_class c ON c.oid = d.refobjid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE r.ev_class = ANY($1::oid[]) AND c.oid <> ALL($1::oid[])
           UNION
           SELECT n.nspname, c.relname, 'table' FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class c ON c.oid = con.confrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE con.contype = 'f' AND con.conrelid = ANY($1::oid[]) AND con.confrelid <> con.conrelid ORDER BY 1, 2`,
          [oids],
        ),
      };
    });
    const visible = (row: any) => isTableAllowed(ctx.env, row.schema, row.name);
    const referencedBy = {
      views: found.views.filter(visible),
      functions: found.functions.filter(visible),
      triggers: found.triggers.filter((t) => isTableAllowed(ctx.env, t.schema, t.table)),
      foreignKeys: found.foreignKeys
        .filter((k) => isTableAllowed(ctx.env, k.from_schema, k.from_table))
        .map((k) => ({ constraint: k.constraint, table: `${k.from_schema}.${k.from_table}` })),
    };
    const dependents = Object.values(referencedBy).reduce((sum, items) => sum + items.length, 0);
    return {
      success: true,
      object: target.ref,
      objectType: found.type,
      message: `${dependents} object(s) depend on this ${found.type}.`,
      referencedBy,
      references: found.references.filter(visible),
    };
  },
};

export const inspectTools = [inspectRelationships, inspectDependencies];
