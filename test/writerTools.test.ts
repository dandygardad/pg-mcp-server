import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSchema, dropSchema, exec, makeApp, owner, schema as s } from "./live.js";

const app = makeApp({ readonly: false });
const call = (name: string, args?: Record<string, unknown>): Promise<any> => app.call(name, args);
const rows = async (sql = `SELECT id, name FROM ${s}.items ORDER BY id`) => (await owner.select(sql, [], 100)).rows;
const T = `${s}.items`;
const start = [{ id: 1, name: "a" }, { id: 2, name: "b" }, { id: 3, name: "c" }];
const byId = (value: number) => [{ column: "id", operator: "=", value }];

beforeAll(async () => {
  await createSchema();
  await exec(`CREATE TABLE ${T} (id int PRIMARY KEY, name text DEFAULT 'none', tags text[], doc jsonb, at timestamptz, big bigint)`);
});
beforeEach(() => exec(`TRUNCATE ${T}`, `INSERT INTO ${T} (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')`));
afterAll(dropSchema);

const writes: [string, Record<string, unknown>][] = [
  ["insert_data", { tableName: T, data: { id: 9 } }],
  ["update_data", { tableName: T, updates: { name: "x" }, filters: byId(1), confirmUpdate: true }],
  ["delete_data", { tableName: T, filters: byId(1), confirmDelete: true }],
  ["create_table", { tableName: `${s}.made`, columns: [{ name: "id", type: "int" }] }],
  ["create_index", { tableName: T, indexName: "i", columns: ["name"] }],
  ["drop_table", { tableName: T, confirm: true }],
  ["begin_transaction", {}],
];

describe("read-only environments", () => {
  // The second environment keeps the write tools registered, so this tests the refusal and not just a missing tool.
  it.each(writes)("refuse %s", async (name, args) => {
    const hidden = makeApp();
    expect(hidden.tools.some((tool) => tool.name === name)).toBe(false);
    expect((await hidden.call(name, args)).error).toBe("UNKNOWN_TOOL");
    hidden.tools.push(app.tools.find((tool) => tool.name === name)!);
    expect((await hidden.call(name, args)).error).toBe("ENVIRONMENT_READONLY");
    expect(await rows()).toEqual(start);
  });
});

describe("insert_data", () => {
  it("inserts one or many, with arrays, jsonb and defaults", async () => {
    expect(await call("insert_data", { tableName: T, data: { id: 4, tags: ["x", "y"], doc: [1, { k: null }], at: "2026-01-02T03:04:05Z", big: "9007199254740993" } })).toMatchObject({ success: true, rowsAffected: 1 });
    expect(await rows(`SELECT name, tags, doc, big FROM ${T} WHERE id = 4`)).toEqual([{ name: "none", tags: ["x", "y"], doc: [1, { k: null }], big: "9007199254740993" }]);
    expect((await call("insert_data", { tableName: T, data: [{ id: 5, name: "e" }, { name: "f", id: 6 }] })).rowsAffected).toBe(2);
  });
  it("inserts all records or none", async () => {
    expect((await call("insert_data", { tableName: T, data: [{ id: 7 }, { id: 1 }] })).code).toBe("23505");
    expect((await call("insert_data", { tableName: T, data: [{ id: 7 }, { id: 8, name: "x" }] })).error).toBe("INVALID_REQUEST");
    expect(await rows()).toEqual(start);
  });
});

describe("update_data and delete_data", () => {
  it("preview first, then apply", async () => {
    const update = { tableName: T, updates: { name: "z", doc: { a: [1] } }, filters: byId(1) };
    expect(await call("update_data", update)).toMatchObject({ error: "CONFIRMATION_REQUIRED", affectedRows: 1, preview: [{ id: 1, name: "a" }] });
    expect(await rows()).toEqual(start);
    expect(await call("update_data", { ...update, confirmUpdate: true })).toMatchObject({ success: true, rowsAffected: 1 });
    expect(await rows(`SELECT name, doc FROM ${T} WHERE id = 1`)).toEqual([{ name: "z", doc: { a: [1] } }]);

    const remove = { tableName: T, filters: [{ column: "id", operator: "IN", value: [2, 3] }] };
    expect(await call("delete_data", remove)).toMatchObject({ error: "CONFIRMATION_REQUIRED", affectedRows: 2 });
    expect(await rows()).toHaveLength(3);
    expect(await call("delete_data", { ...remove, confirmDelete: true })).toMatchObject({ success: true, rowsAffected: 2 });
    expect(await rows()).toEqual([{ id: 1, name: "z" }]);
  });
  it("refuse too many rows, no rows and no filters", async () => {
    const all = [{ column: "id", operator: ">", value: 0 }];
    expect((await call("delete_data", { tableName: T, filters: all, maxRows: 2, confirmDelete: true })).error).toBe("TOO_MANY_ROWS");
    expect((await call("delete_data", { tableName: T, filters: byId(99), confirmDelete: true })).error).toBe("NO_ROWS_MATCHED");
    expect((await call("delete_data", { tableName: T, confirmDelete: true })).error).toBe("INVALID_REQUEST");
    expect((await call("update_data", { tableName: T, filters: all, confirmUpdate: true })).error).toBe("INVALID_REQUEST");
    expect(await rows()).toEqual(start);
  });
  it("obey the column policy", async () => {
    const policed = makeApp({ readonly: false, deniedColumns: { [T]: ["name"] } });
    expect((await policed.call("insert_data", { tableName: T, data: { id: 9, name: "x" } })).error).toBe("COLUMN_ACCESS_DENIED");
    expect((await policed.call("update_data", { tableName: T, updates: { id: 9 }, filters: [{ column: "name", operator: "=", value: "a" }] })).error).toBe("COLUMN_ACCESS_DENIED");
    const preview: any = await policed.call("delete_data", { tableName: T, filters: byId(1) });
    expect(preview.preview[0]).toMatchObject({ id: 1 });
    expect(preview.preview[0]).not.toHaveProperty("name");
  });
});

it("writes cannot go around a policy through a view or partition", async () => {
  await exec(
    `CREATE VIEW ${s}.items_view AS SELECT * FROM ${T}`,
    `CREATE TABLE ${s}.parted (id int) PARTITION BY LIST (id)`,
    `CREATE TABLE ${s}.part_1 PARTITION OF ${s}.parted FOR VALUES IN (1)`,
  );
  const policed = makeApp({ readonly: false, deniedSchemas: [T, `${s}.parted`] });
  const attempts: [string, Record<string, unknown>][] = [
    ["insert_data", { tableName: `${s}.items_view`, data: { id: 9 } }],
    ["update_data", { tableName: `${s}.items_view`, updates: { name: "x" }, filters: byId(1), confirmUpdate: true }],
    ["delete_data", { tableName: `${s}.items_view`, filters: byId(1) }],
    ["insert_data", { tableName: `${s}.part_1`, data: { id: 1 } }],
    ["drop_table", { tableName: `${s}.part_1`, confirm: true }],
  ];
  for (const [name, args] of attempts) expect((await policed.call(name, args)).error).toBe("SCHEMA_ACCESS_DENIED");
  expect(await rows()).toEqual(start);
  // Without a policy, writing through a view stays possible.
  expect((await call("insert_data", { tableName: `${s}.items_view`, data: { id: 9 } })).success).toBe(true);
});

it("create_table cannot go around a policy", async () => {
  await exec(`CREATE TABLE ${s}.hidden (id int PRIMARY KEY, code text UNIQUE)`, `CREATE TABLE ${s}."Open" (id int PRIMARY KEY, code text UNIQUE)`);
  const policed = makeApp({ readonly: false, deniedSchemas: [`${s}.hidden`], deniedColumns: { [`${s}.Open`]: ["code"] } });
  const create = async (type: string) => (await policed.call("create_table", { tableName: `${s}.trap`, columns: [{ name: "x", type }] })).error;
  expect(await create(`text DEFAULT query_to_xml('SELECT * FROM ${s}.hidden', true, true, '')::text`)).toBe("FUNCTION_ACCESS_DENIED");
  expect(await create(`int REFERENCES ${s}.hidden(id)`)).toBe("SCHEMA_ACCESS_DENIED");
  expect(await create(`int REFERENCES ${s}.HIDDEN (ID)`)).toBe("SCHEMA_ACCESS_DENIED");
  expect(await create(`int CHECK (x > 0) references "${s}"."hidden" ( id )`)).toBe("SCHEMA_ACCESS_DENIED");
  // Without a column the primary key is used, and the policy could not check it.
  for (const target of ["hidden", "hidden (id)", `${s}.hidden`, `${s}."Open"`, `mcp_test.${s}.hidden (id)`, `${s}.hiddené (id)`]) {
    expect(await create(`int REFERENCES ${target}`)).toBe("INVALID_REQUEST");
  }
  expect(await create(`text REFERENCES ${s}."Open" (code)`)).toBe("COLUMN_ACCESS_DENIED");
  expect(await create(`int DEFAULT 1 REFERENCES ${s}."Open" (id)`)).toBeUndefined();
});

describe("injection attempts change nothing", () => {
  const evil = `x"; DROP TABLE ${T}; --`;
  it.each([
    ["insert_data", { tableName: evil, data: { id: 9 } }],
    ["insert_data", { tableName: T, data: { [evil]: 1 } }],
    ["insert_data", { tableName: T, data: { [`id) VALUES (9); DROP TABLE ${T}; --`]: 1 } }],
    ["update_data", { tableName: T, updates: { [evil]: 1 }, filters: byId(1), confirmUpdate: true }],
    ["update_data", { tableName: T, updates: { name: "x" }, filters: [{ column: evil, operator: "=", value: 1 }], confirmUpdate: true }],
    ["delete_data", { tableName: T, filters: [{ column: "name", operator: "=", value: "x' OR '1'='1" }], confirmDelete: true }],
    ["delete_data", { tableName: T, filters: [{ column: "id", operator: "= 1 OR 1 =", value: 1 }], confirmDelete: true }],
    ["create_table", { tableName: `${s}.made`, columns: [{ name: "id", type: `int); DROP TABLE ${T}; --` }] }],
    ["create_index", { tableName: T, indexName: evil, columns: [evil] }],
    ["drop_table", { tableName: `${T}; DROP SCHEMA ${s} CASCADE`, confirm: true }],
  ])("%s %j", async (name, args) => {
    expect((await call(name, args)).success).toBe(false);
    expect(await rows()).toEqual(start);
  });
});

it("create_table, create_index and drop_table work", async () => {
  const name = `${s}."New Table"`;
  expect((await call("create_table", { tableName: name, columns: [{ name: "id", type: "int PRIMARY KEY" }, { name: "Full Name", type: "varchar(20) NOT NULL" }] })).success).toBe(true);
  expect((await call("create_index", { tableName: name, indexName: "New Index", columns: ["Full Name"], isUnique: true })).success).toBe(true);
  expect(await rows(`SELECT indexdef LIKE 'CREATE UNIQUE INDEX%' AS ok FROM pg_indexes WHERE schemaname = '${s}' AND indexname = 'New Index'`)).toEqual([{ ok: true }]);
  expect((await call("drop_table", { tableName: name })).error).toBe("CONFIRMATION_REQUIRED");
  expect((await call("drop_table", { tableName: name, confirm: true })).success).toBe(true);
  expect((await call("drop_table", { tableName: name, confirm: true })).code).toBe("42P01");
});

describe("transactions", () => {
  const insert = (id: number) => call("insert_data", { tableName: T, data: { id, name: "t" } });

  it("commit and roll back", async () => {
    await call("begin_transaction");
    expect((await call("begin_transaction")).error).toBe("TRANSACTION_ACTIVE");
    expect((await insert(10)).inTransaction).toBe(true);
    expect(await rows()).toEqual(start);
    expect((await call("rollback_transaction")).operationCount).toBe(1);
    expect(await rows()).toEqual(start);
    await call("begin_transaction");
    await insert(11);
    expect((await call("commit_transaction")).success).toBe(true);
    expect(await rows()).toHaveLength(4);
    expect((await call("commit_transaction")).error).toBe("NO_TRANSACTION");
  });
  it("say what to do after a failed statement", async () => {
    await call("begin_transaction");
    await insert(10);
    expect(await insert(1)).toMatchObject({ error: "TRANSACTION_ABORTED", message: expect.stringContaining("rollback_transaction") });
    expect(await call("commit_transaction")).toMatchObject({ success: false, message: expect.stringContaining("rolled back") });
    expect(await rows()).toEqual(start);
  });
  it("survive a lost connection", async () => {
    await call("begin_transaction");
    await insert(10);
    await owner.writable((q) => q("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = current_user AND state = 'idle in transaction' AND query LIKE $1 AND pid <> pg_backend_pid()", [`%${s}%`]));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await insert(12)).success).toBe(false);
    expect((await call("rollback_transaction")).success).toBe(true);
    expect(await rows()).toEqual(start);
  });
  it("execute_transaction applies all or nothing", async () => {
    const batch = makeApp({ readonly: false }, { transactionMode: "batch" });
    const operations = [
      { type: "insert", tableName: T, data: { id: 20, name: "n" } },
      { type: "update", tableName: T, updates: { name: "u" }, filters: byId(1) },
      { type: "delete", tableName: T, filters: byId(2) },
    ];
    expect((await batch.call("execute_transaction", { operations: [...operations, { type: "insert", tableName: T, data: { id: 3 } }] })).error).toBe("OPERATION_FAILED");
    expect(await rows()).toEqual(start);
    expect((await batch.call("execute_transaction", { operations })).success).toBe(true);
    expect(await rows()).toEqual([{ id: 1, name: "u" }, { id: 3, name: "c" }, { id: 20, name: "n" }]);
    const denied = makeApp({ readonly: false, deniedSchemas: [T] }, { transactionMode: "batch" });
    expect((await denied.call("execute_transaction", { operations })).error).toBe("SCHEMA_ACCESS_DENIED");
  });
});

it("requireApproval, allowedTools and tiers are enforced", async () => {
  const data = { tableName: T, data: { id: 30 } };
  expect((await makeApp({ readonly: false, requireApproval: true }).call("insert_data", data)).error).toBe("CONFIRMATION_REQUIRED");
  expect((await makeApp({ readonly: false, deniedTools: ["insert_data"] }).call("insert_data", data)).error).toBe("TOOL_NOT_ALLOWED");
  expect((await makeApp({ readonly: false, allowedTools: ["read_data"] }).call("insert_data", data)).error).toBe("TOOL_NOT_ALLOWED");
  expect(makeApp({ readonly: false }, { tier: "writer" }).tools.map((t) => t.name)).not.toContain("drop_table");
  expect((await call("insert_data", { ...data, database: "other" })).error).toBe("INVALID_REQUEST");
  expect(await rows()).toEqual(start);
});
