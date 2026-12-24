import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptManager } from "../src/config/ScriptManager.js";
import { createSchema, dropSchema, exec, makeApp, owner, readerLogin, roUser, schema as s } from "./live.js";

const LONG_NAME = "f".repeat(63);
const app = makeApp(readerLogin);
const call = (name: string, args?: Record<string, unknown>): Promise<any> => app.call(name, args);

beforeAll(async () => {
  await createSchema();
  await exec(
    `CREATE TABLE ${s}.customers (id int PRIMARY KEY, name text NOT NULL, ssn text, joined date)`,
    `COMMENT ON COLUMN ${s}.customers.ssn IS 'private'`,
    `INSERT INTO ${s}.customers SELECT i, 'c' || i, 'ssn-' || i, date '2026-01-01' + i FROM generate_series(1, 10) i`,
    `CREATE TABLE ${s}."Order Items" (id bigint PRIMARY KEY, customer_id int REFERENCES ${s}.customers(id) ON DELETE CASCADE, "Unit Price" numeric(10,2), tags text[], extra json)`,
    `INSERT INTO ${s}."Order Items" SELECT i, i, i * 1.5, ARRAY['a'], '{"k":1}' FROM generate_series(1, 10) i`,
    `CREATE VIEW ${s}.customer_view AS SELECT id, name, ssn FROM ${s}.customers`,
    `CREATE TABLE ${s}.secret_pay (id int, amount int)`,
    `INSERT INTO ${s}.secret_pay VALUES (1, 100)`,
    `CREATE VIEW ${s}.pay_view AS SELECT * FROM ${s}.secret_pay`,
    `CREATE TABLE ${s}.secret_log (id int, day date) PARTITION BY RANGE (day)`,
    `CREATE TABLE ${s}.log_2026 PARTITION OF ${s}.secret_log FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`,
    `CREATE TABLE ${s}.empty_table (id int, note text)`,
    `CREATE FUNCTION ${s}.count_customers() RETURNS bigint LANGUAGE plpgsql STABLE AS $$ BEGIN RETURN (SELECT count(*) FROM ${s}.customers); END $$`,
    `CREATE FUNCTION ${s}.peek() RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN (SELECT max(ssn) FROM ${s}.customers); END $$`,
    `CREATE FUNCTION ${s}.${LONG_NAME}() RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN (SELECT max(ssn) FROM ${s}.customers); END $$`,
    ...['"\u212Aelvin"()', '"em😀ji"()', "op_read(int, int)"].map((f) => `CREATE FUNCTION ${s}.${f} RETURNS text LANGUAGE plpgsql STABLE AS $$ BEGIN RETURN (SELECT max(ssn) FROM ${s}.customers); END $$`),
    `CREATE OPERATOR ${s}.<<<< (LEFTARG = int, RIGHTARG = int, FUNCTION = ${s}.op_read)`,
    `CREATE TYPE ${s}.wrapped AS (a int)`,
    `CREATE FUNCTION ${s}.cast_read(${s}.wrapped) RETURNS text LANGUAGE plpgsql STABLE AS $$ BEGIN RETURN (SELECT max(ssn) FROM ${s}.customers); END $$`,
    `CREATE CAST (${s}.wrapped AS text) WITH FUNCTION ${s}.cast_read(${s}.wrapped)`,
    `CREATE FUNCTION ${s}.domain_read(text) RETURNS boolean LANGUAGE plpgsql STABLE AS $$ BEGIN RAISE EXCEPTION '%', (SELECT max(ssn) FROM ${s}.customers); END $$`,
    `CREATE DOMAIN ${s}.checked AS text CHECK (${s}.domain_read(VALUE))`,
    `CREATE VIEW ${s}.lazy_view AS SELECT 1 AS n, CASE WHEN false THEN ${s}.peek() END AS v`,
    `CREATE VIEW ${s}.outer_view AS SELECT v FROM ${s}.lazy_view`,
    `CREATE FUNCTION ${s}.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
    `CREATE TRIGGER customers_touch BEFORE UPDATE ON ${s}.customers FOR EACH ROW EXECUTE FUNCTION ${s}.touch()`,
    `GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${roUser}`,
  );
});
afterAll(dropSchema);

describe.concurrent("each reader tool", () => {
  it("read_data", async () => {
    const result = await call("read_data", { query: `SELECT id, name FROM ${s}.customers ORDER BY id`, maxRows: 2 });
    expect(result).toMatchObject({ success: true, recordCount: 2, truncated: true, data: [{ id: 1, name: "c1" }, { id: 2, name: "c2" }] });
  });
  it("read_data reports PostgreSQL's own error", async () => {
    expect(await call("read_data", { query: "SELECT * FROM nope" })).toMatchObject({ success: false, code: "42P01", message: expect.stringContaining("nope") });
  });
  it("maxRowsDefault caps what the caller asks for", async () => {
    expect((await makeApp({ ...readerLogin, maxRowsDefault: 3 }).call("read_data", { query: "SELECT generate_series(1, 50)", maxRows: 50 })).recordCount).toBe(3);
  });
  it("explain_query", async () => {
    expect(await call("explain_query", { query: `SELECT * FROM ${s}.customers` })).toMatchObject({ success: true, summary: { node: "Seq Scan" } });
  });
  it("list_tables", async () => {
    const { tables } = await call("list_tables", { schemas: [s] });
    expect(tables.map((t: any) => t.name)).toEqual(["Order Items", "customers", "empty_table", "log_2026", "secret_log", "secret_pay"]);
    expect(tables.find((t: any) => t.name === "secret_log").type).toBe("partitioned table");
  });
  it("describe_table", async () => {
    const { columns } = await call("describe_table", { tableName: `${s}.customers` });
    expect(columns[0]).toMatchObject({ name: "id", type: "integer", nullable: false, primary_key: true });
    expect(columns[2]).toMatchObject({ name: "ssn", nullable: true, primary_key: false, comment: "private" });
    expect((await call("describe_table", { tableName: `${s}."Order Items"` })).columnCount).toBe(5);
    expect((await call("describe_table", { tableName: `${s}.nope` })).error).toBe("TABLE_NOT_FOUND");
  });
  it("search_schema", async () => {
    const found = await call("search_schema", { tablePattern: "ORDER it", columnPattern: "price" });
    expect(found.tables).toContainEqual({ schema: s, name: "Order Items" });
    expect(found.columns).toContainEqual({ schema: s, table: "Order Items", name: "Unit Price", type: "numeric(10,2)" });
    const typo = await call("search_schema", { tablePattern: "custmers" });
    expect(typo.suggestions).toContainEqual(expect.objectContaining({ schema: s, name: "customers" }));
    const paged = await call("search_schema", { tablePattern: "secret", limit: 1 });
    expect(paged.tablesPage).toMatchObject({ limit: 1, hasMore: true });
  });
  it("profile_table", async () => {
    const result = await call("profile_table", { tableName: "Order Items", schemaName: s, includeSamples: true, sampleSize: 3 });
    expect(result).toMatchObject({ success: true, rowCount: 10, columnCount: 5 });
    expect(result.samples).toHaveLength(3);
    const price = result.columns.find((c: any) => c.columnName === "Unit Price");
    expect(price).toMatchObject({ nullCount: 0, distinctCount: 10, cardinality: "unique", numericStats: { min: "1.50", max: "15.00", avg: 8.25, median: 8.25 } });
    expect(price.numericStats.p90).toBeCloseTo(13.65);
    const customers = await call("profile_table", { tableName: `${s}.customers` });
    expect(customers.columns[1].stringStats).toMatchObject({ minLength: 2, maxLength: 3, emptyCount: 0 });
    expect(customers.columns[3].dateStats).toEqual({ earliest: "2026-01-02", latest: "2026-01-11" });
    expect((await call("profile_table", { tableName: `${s}.empty_table` }))).toMatchObject({ success: true, rowCount: 0 });
  });
  it("inspect_relationships", async () => {
    const key = { from: `${s}.Order Items`, to: `${s}.customers`, onDelete: "CASCADE", onUpdate: "NO ACTION", columns: [{ from: "customer_id", to: "id" }] };
    expect((await call("inspect_relationships", { tableName: `${s}.Order Items` })).outbound).toMatchObject([key]);
    expect(await call("inspect_relationships", { tableName: "customers", schemaName: s })).toMatchObject({ outbound: [], inbound: [key] });
  });
  it("inspect_dependencies", async () => {
    const { referencedBy } = await call("inspect_dependencies", { objectName: `${s}.customers` });
    expect(referencedBy.views).toEqual([{ schema: s, name: "customer_view" }]);
    expect(referencedBy.functions).toContainEqual(expect.objectContaining({ schema: s, name: "count_customers" }));
    expect(referencedBy.triggers).toMatchObject([{ name: "customers_touch" }]);
    expect(referencedBy.foreignKeys).toMatchObject([{ table: `${s}.Order Items` }]);
    expect((await call("inspect_dependencies", { objectName: `${s}.customer_view` })).references).toEqual([{ schema: s, name: "customers", type: "table" }]);
    expect((await call("inspect_dependencies", { objectName: `${s}.touch` })).referencedBy.triggers).toHaveLength(1);
  });
  it("list_databases", async () => {
    expect((await call("list_databases")).error).toBe("ACCESS_LEVEL_DENIED");
    const { databases }: any = await makeApp({ ...readerLogin, accessLevel: "server", allowedDatabases: ["mcp_test"] }).call("list_databases");
    expect(databases.filter((d: any) => d.accessible).map((d: any) => d.name)).toEqual(["mcp_test"]);
  });
  it("list_environments hides the login", async () => {
    const result = await call("list_environments", { includeDetails: true });
    expect(result.environments[0]).toMatchObject({ name: "test", readonly: true, readonlyRoleGuard: true });
    expect(JSON.stringify(result)).not.toContain(readerLogin.password);
    expect(result.environments[0].password).toBeUndefined();
  });
  it("test_connection", async () => {
    expect(await call("test_connection")).toMatchObject({ success: true, readonly: true, server: { role: roUser } });
    const asOwner: any = await makeApp().call("test_connection");
    expect(asOwner.warnings.join()).toContain("its role may write to");
  });
  it("validate_environment_config", async () => {
    expect(await call("validate_environment_config")).toMatchObject({ success: true, unresolvedSecrets: [] });
  });
});

describe.concurrent("access policies on free-form SQL", () => {
  const blocked = (query: string, policy: object, tool = "read_data"): Promise<any> => makeApp({ ...readerLogin, ...policy }).call(tool, { query });
  const noPay = { deniedSchemas: [`${s}.secret_*`] };
  const noSsn = { deniedColumns: { [`${s}.customers`]: ["ssn"] } };

  it.each([
    ["directly", `SELECT * FROM ${s}.secret_pay`],
    ["in a subquery", `SELECT id FROM ${s}.customers WHERE id IN (SELECT id FROM ${s}.secret_pay)`],
    ["in a CTE", `WITH x AS (SELECT * FROM ${s}.secret_pay) SELECT * FROM x`],
    ["through a view", `SELECT * FROM ${s}.pay_view`],
    ["through a partition", `SELECT * FROM ${s}.log_2026`],
    ["in a scalar subquery", `SELECT (SELECT max(amount) FROM ${s}.secret_pay)`],
  ])("blocks a denied table %s", async (_how, query) => {
    expect((await blocked(query, noPay)).error).toBe("SCHEMA_ACCESS_DENIED");
    expect((await blocked(query, noPay, "explain_query")).error).toBe("SCHEMA_ACCESS_DENIED");
  });
  it("applies an allow list and leaves other tables usable", async () => {
    const only = { allowedSchemas: [`${s}.customers`] };
    expect((await blocked(`SELECT id FROM ${s}.customers`, only)).success).toBe(true);
    expect((await blocked(`SELECT id FROM ${s}.empty_table`, only)).error).toBe("SCHEMA_ACCESS_DENIED");
    expect((await blocked(`SELECT id FROM ${s}.customers`, noPay)).recordCount).toBe(10);
  });
  it.each([
    ["by name", `SELECT ssn FROM ${s}.customers`],
    ["with *", `SELECT * FROM ${s}.customers`],
    ["as a whole row", `SELECT c FROM ${s}.customers c`],
    ["as JSON", `SELECT row_to_json(c) FROM ${s}.customers c`],
    ["in a filter", `SELECT id FROM ${s}.customers WHERE ssn LIKE 'ssn-1%'`],
    ["renamed in a CTE", `WITH x AS (SELECT ssn AS a FROM ${s}.customers) SELECT a FROM x`],
    ["through a view", `SELECT ssn AS a FROM ${s}.customer_view`],
    ["when sorting", `SELECT id FROM ${s}.customers ORDER BY ssn`],
  ])("blocks a denied column %s", async (_how, query) => {
    expect((await blocked(query, noSsn)).error).toBe("COLUMN_ACCESS_DENIED");
    expect((await blocked(query, { allowedColumns: { [`${s}.customers`]: ["id", "name", "joined"] } })).error).toBe("COLUMN_ACCESS_DENIED");
  });
  it.each([
    ["a user function", `SELECT ${s}.count_customers()`],
    ["a function the planner folds away", `SELECT ${s}.peek()`],
    ["a quoted function name", `SELECT ${s}."peek" ()`],
    ["query_to_xml", `SELECT query_to_xml('SELECT * FROM ${s}.secret_pay', true, true, '')`],
    ["query_to_xml between stray quotes", `SELECT '"', query_to_xml('SELECT * FROM ${s}.secret_pay', true, true, ''), '"'`],
    ["a folded function between stray quotes", `SELECT '"', ${s}.peek(), '"'`],
    ["a name PostgreSQL shortens", `SELECT ${s}.${LONG_NAME}_extra()`],
    ["an error raised while planning", `SELECT ${s}.peek()::int`],
    ["a name with a Unicode look-alike", `SELECT ${s}."\u212Aelvin"()`],
    ["a name with an emoji", `SELECT ${s}.em😀ji()`],
    ["a user operator", `SELECT 1 OPERATOR(${s}.<<<<) 2`],
    ["a user cast", `SELECT ROW(1)::${s}.wrapped::text`],
    ["a domain check", `SELECT 'x'::${s}.checked`],
    ["a view", `SELECT * FROM ${s}.lazy_view`],
    ["a view on a view", `SELECT * FROM ${s}.outer_view`],
    ["table_to_xml", `SELECT table_to_xml('${s}.customers', true, true, '')`],
    ["ts_stat", `SELECT * FROM ts_stat('SELECT to_tsvector(ssn) FROM ${s}.customers')`],
    ["an escaped name", `SELECT ${s}.U&"p\\0065ek"()`],
  ])("blocks reads hidden in %s", async (_how, query) => {
    for (const result of [await blocked(query, noSsn), await blocked(query, noPay), await blocked(query, noSsn, "explain_query")]) {
      expect(result.error).toBe("FUNCTION_ACCESS_DENIED");
      expect(JSON.stringify(result)).not.toContain("ssn-");
    }
  });
  it("blocks sample values in pg_stats", async () => {
    expect((await blocked(`SELECT most_common_vals, histogram_bounds FROM pg_stats WHERE tablename = 'customers'`, noSsn)).error).toBe("SCHEMA_ACCESS_DENIED");
  });
  it("still allows ordinary built-in functions", async () => {
    expect((await blocked(`SELECT upper(name) AS n, now() IS NOT NULL AS t FROM ${s}.customers WHERE id = 1`, noSsn)).data).toEqual([{ n: "C1", t: true }]);
  });
  it("profile_table cannot go around a policy through a view or partition", async () => {
    const profile = async (tableName: string, policy: object) => (await makeApp({ ...readerLogin, ...policy }).call("profile_table", { tableName: `${s}.${tableName}`, includeSamples: true })).error;
    expect(await profile("pay_view", noPay)).toBe("SCHEMA_ACCESS_DENIED");
    expect(await profile("log_2026", noPay)).toBe("SCHEMA_ACCESS_DENIED");
    expect(await profile("customer_view", noSsn)).toBe("COLUMN_ACCESS_DENIED");
  });
  it("allows permitted columns", async () => {
    expect((await blocked(`SELECT id, name FROM ${s}.customers WHERE name = 'c1' ORDER BY joined`, noSsn)).data).toEqual([{ id: 1, name: "c1" }]);
  });
  it("covers the other tools", async () => {
    const policed = makeApp({ ...readerLogin, ...noPay, ...noSsn });
    const run = (name: string, args: object): Promise<any> => policed.call(name, args as any);
    for (const [name, args] of [["describe_table", { tableName: `${s}.secret_pay` }], ["profile_table", { tableName: "secret_pay", schemaName: s }], ["inspect_dependencies", { objectName: `${s}.secret_pay` }]] as const) {
      expect((await run(name, args)).error).toBe("SCHEMA_ACCESS_DENIED");
    }
    const outputs = [
      await run("describe_table", { tableName: `${s}.customers` }),
      await run("profile_table", { tableName: `${s}.customers`, includeSamples: true }),
      await run("list_tables", { schemas: [s] }),
      await run("search_schema", { tablePattern: "customers" }),
    ];
    expect(outputs.every((o) => o.success)).toBe(true);
    expect(JSON.stringify(outputs)).not.toMatch(/ssn|secret_/);
  });
});

describe("run_script", () => {
  const dir = mkdtempSync(join(tmpdir(), "pgmcp-"));
  writeFileSync(join(dir, "find.sql"), `SELECT id FROM ${s}.customers WHERE name = @name AND id < @max;`);
  writeFileSync(join(dir, "purge.sql"), `DELETE FROM ${s}.empty_table WHERE id = @id`);
  writeFileSync(
    join(dir, "scripts.json"),
    JSON.stringify({
      scripts: [
        { name: "find", description: "d", file: "find.sql", readonly: true, parameters: [{ name: "name", type: "string", required: true }, { name: "max", type: "number", default: 100 }] },
        { name: "liar", description: "says it is read-only", file: "purge.sql", readonly: true, parameters: [{ name: "id", type: "number" }] },
        { name: "purge", description: "d", file: "purge.sql", tier: "writer", requiresApproval: true, parameters: [{ name: "id", type: "number" }] },
      ],
    }),
  );
  const scripts = new ScriptManager(dir);
  const count = async () => (await owner.select(`SELECT count(*)::int AS n FROM ${s}.empty_table`, [], 1)).rows[0].n;
  beforeAll(() => exec(`INSERT INTO ${s}.empty_table VALUES (1), (2)`));

  it("runs with bound parameters", async () => {
    expect(await makeApp(readerLogin, { scripts }).call("run_script", { scriptName: "find", parameters: { name: "c3" } })).toMatchObject({ success: true, data: [{ id: 3 }] });
    expect(await makeApp(readerLogin, { scripts }).call("run_script", { scriptName: "find", parameters: { name: "' OR '1'='1" } })).toMatchObject({ success: true, data: [] });
  });
  it("does not trust a script that claims to be read-only", async () => {
    for (const readonly of [true, false]) {
      expect((await makeApp({ readonly }, { scripts }).call("run_script", { scriptName: "liar", parameters: { id: 1 } })).success).toBe(false);
    }
    expect(await makeApp({}, { scripts }).call("run_script", { scriptName: "purge", parameters: { id: 1 }, confirm: true })).toMatchObject({ success: false });
    expect(await count()).toBe(2);
  });
  it("writes only where allowed, and after approval", async () => {
    const writable = makeApp({ readonly: false }, { scripts });
    expect((await writable.call("run_script", { scriptName: "purge", parameters: { id: 1 } })).error).toBe("CONFIRMATION_REQUIRED");
    expect(await writable.call("run_script", { scriptName: "purge", parameters: { id: 1 }, confirm: true })).toMatchObject({ success: true, rowsAffected: 1 });
    expect(await count()).toBe(1);
  });
  it("list_scripts shows what the tier may run", async () => {
    const names = async (tier: "reader" | "admin") => ((await makeApp(readerLogin, { scripts, tier }).call("list_scripts")) as any).scripts.map((x: any) => x.name);
    expect(await names("reader")).toEqual(["find", "liar"]);
    expect(await names("admin")).toEqual(["find", "liar", "purge"]);
  });
});
