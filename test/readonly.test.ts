import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReadOnlyError } from "../src/db/Db.js";
import { createSchema, dropSchema, exec, owner, ownerReadonly, reader, roUser, schema as s, withConfig } from "./live.js";

const ids = async () => (await owner.select(`SELECT id FROM ${s}.t ORDER BY id`, [], 100)).rows.map((r) => r.id);

beforeAll(async () => {
  await createSchema();
  await exec(
    `CREATE TABLE ${s}.t (id int)`,
    `INSERT INTO ${s}.t VALUES (1), (2), (3)`,
    `GRANT SELECT ON ${s}.t TO ${roUser}`,
    `CREATE SEQUENCE ${s}.seq`,
    `GRANT USAGE ON SEQUENCE ${s}.seq TO ${roUser}`,
    `CREATE FUNCTION ${s}.sneaky() RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN INSERT INTO ${s}.t VALUES (99); RETURN 1; END $$`,
    `CREATE FUNCTION ${s}.unlock() RETURNS int LANGUAGE plpgsql AS $$ BEGIN SET TRANSACTION READ WRITE; INSERT INTO ${s}.t VALUES (98); RETURN 1; END $$`,
    `CREATE VIEW ${s}.sneaky_view AS SELECT ${s}.sneaky() AS n`,
    `GRANT SELECT ON ${s}.sneaky_view TO ${roUser}`,
  );
});
afterAll(dropSchema);
const expectUnchanged = async () => expect(await ids()).toEqual([1, 2, 3]);

const attacks = {
  "writing function": `SELECT ${s}.sneaky()`,
  "writing function behind a view": `SELECT * FROM ${s}.sneaky_view`,
  "function that unlocks the transaction": `SELECT ${s}.unlock()`,
  "set_config with a write": `SELECT set_config('transaction_read_only', 'off', false), ${s}.sneaky()`,
  "second statement": `SELECT 1; DELETE FROM ${s}.t`,
  "second statement after COMMIT": `SELECT 1; COMMIT; DELETE FROM ${s}.t`,
  "hidden behind a comment": `SELECT 1 --\n; DELETE FROM ${s}.t`,
  "plain DELETE": `DELETE FROM ${s}.t`,
  "writing CTE": `WITH d AS (DELETE FROM ${s}.t RETURNING *) SELECT * FROM d`,
  "EXPLAIN ANALYZE": `EXPLAIN ANALYZE DELETE FROM ${s}.t`,
  "SELECT INTO": `SELECT * INTO ${s}.copy FROM ${s}.t`,
  "row locks": `SELECT * FROM ${s}.t FOR UPDATE`,
  nextval: `SELECT nextval('${s}.seq')`,
  COMMIT: "COMMIT",
  "DO block": `DO $$ BEGIN DELETE FROM ${s}.t; END $$`,
};

describe.each([
  ["owner role", ownerReadonly],
  ["SELECT-only role", reader],
  ["owner role with the guard off", withConfig(ownerReadonly, { roleGuard: false })],
])("read-only as %s", (_name, db) => {
  it.concurrent.each(Object.entries(attacks))("select() blocks %s", async (_attack, sql) => {
    await expect(db.select(sql, [], 10)).rejects.toThrow();
    await expectUnchanged();
  });

  it.concurrent.each([`ANALYZE DELETE FROM ${s}.t`, `SELECT 1; DELETE FROM ${s}.t`, `(ANALYZE) DELETE FROM ${s}.t`])(
    "explain() blocks %s",
    async (sql) => {
      await expect(db.explain(sql)).rejects.toThrow();
      await expectUnchanged();
    },
  );

  it("refuses the write path", async () => {
    await expect(db.writable(async (q) => q(`DELETE FROM ${s}.t`))).rejects.toThrow(ReadOnlyError);
    await expect(db.beginWritable()).rejects.toThrow(ReadOnlyError);
    await expectUnchanged();
  });
});

it("keeps no session state between calls", async () => {
  await reader.select("SELECT pg_advisory_lock(424242), set_config('default_transaction_read_only', 'off', false)", [], 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const locks = await owner.select("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 424242", [], 1);
  expect(locks.rows).toEqual([]);
});

it("serves more calls than there are connection slots", async () => {
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => reader.select("SELECT $1::int AS n", [i], 1)));
  expect(results.map((r) => r.rows[0].n)).toEqual(Array.from({ length: 25 }, (_, i) => i));
});

describe("select() results", () => {
  it("binds parameters", async () => {
    expect((await reader.select("SELECT $1::int AS n", [5], 10)).rows).toEqual([{ n: 5 }]);
  });
  it("limits rows and says so", async () => {
    const sql = `SELECT id FROM ${s}.t ORDER BY id`;
    expect(await reader.select(sql, [], 2)).toEqual({ rows: [{ id: 1 }, { id: 2 }], truncated: true });
    expect((await reader.select(sql, [], 3)).truncated).toBe(false);
  });
  it("accepts a trailing semicolon and comment", async () => {
    expect((await reader.select("SELECT 1 AS n; -- done", [], 1)).rows).toEqual([{ n: 1 }]);
  });
  it("keeps bigint, numeric and timestamps exact", async () => {
    const sql = "SELECT 9007199254740993::bigint AS b, 0.10::numeric AS n, '2026-01-02 03:04:05'::timestamp AS t";
    expect((await reader.select(sql, [], 1)).rows).toEqual([{ b: "9007199254740993", n: "0.10", t: "2026-01-02 03:04:05" }]);
  });
  it("explains a DELETE without running it", async () => {
    expect(JSON.stringify(await ownerReadonly.explain(`DELETE FROM ${s}.t`))).toContain("ModifyTable");
    await expectUnchanged();
  });
});

describe("writable()", () => {
  it("rolls back when a statement fails", async () => {
    await expect(
      owner.writable(async (q) => {
        await q(`DELETE FROM ${s}.t`);
        await q("SELECT 1/0");
      }),
    ).rejects.toThrow(/division by zero/);
    await expectUnchanged();
  });
  it("reports a commit that PostgreSQL turned into a rollback", async () => {
    const tx = await owner.beginWritable();
    await tx.q(`DELETE FROM ${s}.t`);
    await tx.q("SELECT 1/0").catch(() => {});
    await expect(tx.commit()).rejects.toThrow(/rolled back/);
    await expectUnchanged();
  });
});
