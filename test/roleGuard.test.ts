import { afterAll, beforeAll, expect, it } from "vitest";
import { UnsafeRoleError } from "../src/db/roleGuard.js";
import { createSchema, dropSchema, exec, makeApp, owner, reader, readerLogin, roUser, schema as s, withConfig } from "./live.js";

beforeAll(async () => {
  await createSchema();
  await exec(
    `CREATE TABLE ${s}.t (id int)`,
    `CREATE FUNCTION ${s}.sneaky() RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN INSERT INTO ${s}.t VALUES (99); RETURN 1; END $$`,
    // A harmless stand-in: the real dblink extension is not installed on the test server.
    `CREATE FUNCTION ${s}.dblink_exec(text) RETURNS text LANGUAGE sql AS 'SELECT $1'`,
  );
});
afterAll(dropSchema);

it("refuses a role that can execute dblink", async () => {
  await expect(reader.select("SELECT 1", [], 1)).rejects.toThrow(UnsafeRoleError);
  await expect(reader.explain("SELECT 1")).rejects.toThrow(UnsafeRoleError);
  expect(await makeApp(readerLogin).call("list_tables")).toMatchObject({ success: false, error: "UNSAFE_ROLE" });
});
it("can be switched off, and writes stay blocked", async () => {
  const db = withConfig(reader, { roleGuard: false });
  expect((await db.select("SELECT 1 AS n", [], 1)).rows).toEqual([{ n: 1 }]);
  await expect(db.select(`SELECT ${s}.sneaky()`, [], 1)).rejects.toThrow(/read-only transaction/);
  const result: any = await makeApp({ ...readerLogin, readonlyRoleGuard: false }).call("test_connection");
  expect(result.success).toBe(true);
  expect(result.warnings.join()).toContain("role guard is off");
});
it("cannot be switched off by a tool argument", async () => {
  expect((await makeApp(readerLogin).call("read_data", { query: "SELECT 1", readonlyRoleGuard: false, readonly: false })).error).toBe("UNSAFE_ROLE");
});
it("accepts the role once EXECUTE is revoked", async () => {
  await exec(`REVOKE EXECUTE ON FUNCTION ${s}.dblink_exec(text) FROM PUBLIC`);
  expect((await reader.select("SELECT 1 AS n", [], 1)).rows).toEqual([{ n: 1 }]);
  await exec(`GRANT EXECUTE ON FUNCTION ${s}.dblink_exec(text) TO ${roUser}`);
  await expect(reader.select("SELECT 1", [], 1)).rejects.toThrow(UnsafeRoleError);
});
it("does not apply to a writable environment", async () => {
  expect((await owner.select("SELECT 1 AS n", [], 1)).rows).toEqual([{ n: 1 }]);
});

it("an implicit cast that runs user code blocks queries under a policy", async () => {
  await exec(
    `CREATE TYPE ${s}.quiet AS (a int)`,
    `CREATE FUNCTION ${s}.quiet_read(${s}.quiet) RETURNS text LANGUAGE plpgsql STABLE AS $$ BEGIN RETURN 'x'; END $$`,
    `CREATE CAST (${s}.quiet AS text) WITH FUNCTION ${s}.quiet_read(${s}.quiet) AS IMPLICIT`,
  );
  const query = { query: "SELECT 1 AS n" };
  expect((await makeApp({ deniedSchemas: ["hr"], readonlyRoleGuard: false }).call("read_data", query)).error).toBe("FUNCTION_ACCESS_DENIED");
  expect((await makeApp({ readonlyRoleGuard: false }).call("read_data", query)).success).toBe(true);
});
