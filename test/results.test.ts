import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptManager } from "../src/config/ScriptManager.js";
import { createSchema, dropSchema, exec, makeApp, owner, reader, readerLogin, schema as s } from "./live.js";

const one = async (sql: string) => (await reader.select(sql, [], 1)).rows[0];
/** What the client receives: the row after a trip through JSON. */
const sent = async (sql: string) => JSON.parse(JSON.stringify(await one(sql)));

beforeAll(async () => {
  await createSchema();
  await exec(`CREATE TABLE ${s}.t (id int, name text)`, `INSERT INTO ${s}.t VALUES (1, 'a')`);
});
afterAll(dropSchema);

describe.concurrent("repeated column names", () => {
  it("keeps both sides of a join", async () => {
    const sql = "SELECT * FROM (SELECT 1 AS id, 'order' AS name) a JOIN (SELECT 77 AS id, 'user' AS name) b ON true";
    expect(await one(sql)).toEqual({ id: 1, name: "order", id_2: 77, name_2: "user" });
  });
  it("numbers three or more", async () => expect(await one("SELECT 1 AS n, 2 AS n, 3 AS n")).toEqual({ n: 1, n_2: 2, n_3: 3 }));
  it("covers unnamed expressions", async () => expect(await one("SELECT count(1), count(NULL)")).toEqual({ count: "1", count_2: "0" }));
  it("never renames or overwrites a column that is really called id_2", async () => {
    expect(await one("SELECT 1 AS id, 2 AS id, 3 AS id_2")).toEqual({ id: 1, id_3: 2, id_2: 3 });
    expect(await one("SELECT 3 AS id_2, 1 AS id, 2 AS id")).toEqual({ id_2: 3, id: 1, id_3: 2 });
  });
  it("leaves names that differ only in case alone", async () => expect(await one(`SELECT 1 AS id, 2 AS "ID"`)).toEqual({ id: 1, ID: 2 }));
  it("keeps a column called __proto__", async () => expect(Object.entries(await one(`SELECT 1 AS "__proto__"`))).toEqual([["__proto__", 1]]));
  it("applies to every row, and an empty result stays empty", async () => {
    const twice = (from: string) => reader.select(`SELECT g AS n, g * 10 AS n FROM ${from}`, [], 10);
    expect((await twice("generate_series(1, 2) g")).rows).toEqual([{ n: 1, n_2: 10 }, { n: 2, n_2: 20 }]);
    expect((await twice("generate_series(1, 0) g")).rows).toEqual([]);
  });
  it("reaches the caller of read_data", async () => {
    const result = await makeApp(readerLogin).call("read_data", { query: "SELECT 1 AS id, 2 AS id" });
    expect(result).toMatchObject({ success: true, data: [{ id: 1, id_2: 2 }] });
  });
  it("covers a script that writes, and its change is kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pgmcp-"));
    writeFileSync(join(dir, "w.sql"), `INSERT INTO ${s}.t VALUES (2, 'b') RETURNING id, name AS id`);
    writeFileSync(join(dir, "scripts.json"), JSON.stringify({ scripts: [{ name: "w", description: "", file: "w.sql" }] }));
    const result = await makeApp({ readonly: false }, { scripts: new ScriptManager(dir) }).call("run_script", { scriptName: "w" });
    expect(result).toMatchObject({ success: true, rowsAffected: 1, data: [{ id: 2, id_2: "b" }] });
    expect((await owner.select(`SELECT name FROM ${s}.t WHERE id = 2`, [], 5)).rows).toEqual([{ name: "b" }]);
  });
});

describe.concurrent("values arrive as PostgreSQL holds them", () => {
  it.each([
    ["timestamp[]", "ARRAY['2026-01-02 03:04:05'::timestamp]", ["2026-01-02 03:04:05"]],
    ["timestamptz[]", "ARRAY['2026-01-02 03:04:05+00'::timestamptz]", ["2026-01-02 03:04:05+00"]],
    ["date[]", "ARRAY['2026-01-02'::date, NULL]", ["2026-01-02", null]],
    ["infinite date", "'infinity'::date", "infinity"],
    ["numeric[]", "ARRAY[12345678901234567.89, 0.10]::numeric[]", ["12345678901234567.89", "0.10"]],
    ["nested numeric[]", "ARRAY[[1.10, 2], [3, NULL]]::numeric[]", [["1.10", "2"], ["3", null]]],
    ["bigint[]", "ARRAY[9007199254740993]::bigint[]", ["9007199254740993"]],
    ["empty array", "'{}'::numeric[]", []],
    ["null array", "NULL::numeric[]", null],
    ["bytea", "'abc'::bytea", "\\x616263"],
    ["empty bytea", "''::bytea", "\\x"],
    ["bytea[]", "ARRAY['abc'::bytea, NULL]", ["\\x616263", null]],
    ["float8", "1.5::float8", 1.5],
    ["float8 NaN", "'NaN'::float8", "NaN"],
    ["float8 Infinity", "'Infinity'::float8", "Infinity"],
    ["float8 -Infinity", "'-Infinity'::float8", "-Infinity"],
    ["float8 null", "NULL::float8", null],
    ["float4 NaN", "'NaN'::float4", "NaN"],
    ["float8[]", "ARRAY[1.5, 'NaN', NULL]::float8[]", [1.5, "NaN", null]],
    ["nested float4[]", "ARRAY[[1.5], ['-Infinity']]::float4[]", [[1.5], ["-Infinity"]]],
    ["int, bool and text[]", "json_build_array(1, true, ARRAY['a'])", [1, true, ["a"]]],
  ])("%s", async (_type, sql, expected) => expect((await sent(`SELECT ${sql} AS v`)).v).toEqual(expected));

  it("does not depend on the time zone of this machine", async () => {
    const before = process.env.TZ;
    try {
      for (const zone of ["Asia/Jakarta", "America/New_York"]) {
        process.env.TZ = zone;
        expect((await sent("SELECT ARRAY['2026-01-02'::date] AS v")).v).toEqual(["2026-01-02"]);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe.concurrent.each(["json", "jsonb"])("%s", (type) => {
  const parsed = async (text: string) => (await reader.select(`SELECT $1::${type} AS v`, [text], 1)).rows[0].v;

  it("turns only the numbers JavaScript cannot hold into text", async () => {
    expect(await parsed('{"big": 9007199254740993, "neg": -9007199254740993, "pi": 3.14159265358979323846}')).toEqual({ big: "9007199254740993", neg: "-9007199254740993", pi: "3.14159265358979323846" });
    expect(await parsed('{"id": 1, "max": 9007199254740991, "micros": 1735550000000001, "price": 1.50, "neg": -0.25, "sum": 0.30000000000000004}')).toEqual({ id: 1, max: 9007199254740991, micros: 1735550000000001, price: 1.5, neg: -0.25, sum: 0.30000000000000004 });
  });
  it("does not lose a number too large for a float", async () => expect(typeof (await parsed("[1e400]"))[0]).toBe("string"));
  it("leaves digits inside keys and strings alone", async () => {
    const value = { "9007199254740993": "id 9007199254740993", quote: 'say "9007199254740993" \\', 'k"1': "\\", "é😀": "\n9007199254740993" };
    expect(await parsed(JSON.stringify(value))).toEqual(value);
  });
  it("handles scalars, null and empty values", async () => {
    for (const value of [1, "a", true, null, [], {}, "", [[], [{}]]]) expect(await parsed(JSON.stringify(value))).toEqual(value);
    expect((await one(`SELECT NULL::${type} AS v`)).v).toBeNull();
  });
  it("handles arrays of documents", async () => {
    expect((await one(`SELECT ARRAY['{"id": 9007199254740993}', NULL, '{"a": [1]}']::${type}[] AS v`)).v).toEqual([{ id: "9007199254740993" }, null, { a: [1] }]);
  });
  it("handles a string of several megabytes", async () => {
    expect((await one(`SELECT ${type === "json" ? "to_json" : "to_jsonb"}(repeat('a"1', 2000000)) AS v`)).v).toHaveLength(6_000_000);
  });
});

it("profile_table still gets numbers, and shows NaN", async () => {
  await exec(`CREATE TABLE ${s}.floats (ok float8, odd float8)`, `INSERT INTO ${s}.floats VALUES (1, 1), (3, 'NaN')`);
  const { columns }: any = await makeApp().call("profile_table", { tableName: `${s}.floats` });
  expect(columns[0].numericStats).toMatchObject({ avg: 2, median: 2 });
  expect(columns[1].numericStats).toMatchObject({ avg: "NaN" });
});
