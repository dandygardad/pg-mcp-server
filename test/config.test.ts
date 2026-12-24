import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EnvironmentManager, loadEnvironments, type EnvironmentInput, type TierLevel } from "../src/config/EnvironmentManager.js";
import { bindScript, type Script } from "../src/config/ScriptManager.js";
import { createSecretResolver, SecretResolver } from "../src/config/SecretResolver.js";
import { Slots } from "../src/db/Slots.js";
import { assertSafeTypeSpec, parseName, quoteIdent } from "../src/security/sqlIdentifier.js";
import { buildWhereClause } from "../src/security/whereFilter.js";

const vars = { PGHOST: "db.example.com", PGDATABASE: "app", PGUSER: "u", PGPASSWORD: "p" };
const load = async (extra: Record<string, string> = {}) => (await loadEnvironments({ ...vars, ...extra })).get();
const manager = (change: Partial<EnvironmentInput>, tier: TierLevel = "admin") =>
  new EnvironmentManager({ environments: [{ name: "e", server: "localhost", database: "app", username: "u", ...change }] }, new SecretResolver([]), tier);

describe("read-only is the default", () => {
  it.each([[{}], [{ READONLY: "true" }], [{ READONLY: "TRUE" }]])("with %j", async (extra) => expect((await load(extra)).readonly).toBe(true));
  it("only an explicit false allows writing", async () => expect((await load({ READONLY: "false" })).readonly).toBe(false));
  it.each(["no", "0", ""])("refuses to start with READONLY=%j", async (value) => {
    await expect(load({ READONLY: value })).rejects.toThrow("READONLY must be true or false");
  });
  it.each(["false", 0, null])("refuses the JSON value %j", (value) => expect(() => manager({ readonly: value as any })).toThrow("must be true or false"));
  it("the reader tier wins over readonly: false", async () => {
    expect((await load({ READONLY: "false", MCP_TIER: "reader" })).readonly).toBe(true);
    expect(manager({ readonly: false, tier: "reader" }).get().readonly).toBe(true);
  });
  it("an environment cannot raise the server's tier", () => expect(manager({ readonly: false, tier: "admin" }, "reader").get()).toMatchObject({ tier: "reader", readonly: true }));
});

describe("role guard toggle", () => {
  it("is on by default", async () => expect((await load()).readonlyRoleGuard).toBe(true));
  it("goes off with an explicit false", async () => {
    expect((await load({ READONLY_ROLE_GUARD: "false" })).readonlyRoleGuard).toBe(false);
    expect(manager({ readonlyRoleGuard: false }).get()).toMatchObject({ readonlyRoleGuard: false, readonly: true });
  });
  it("refuses other values", async () => await expect(load({ READONLY_ROLE_GUARD: "off" })).rejects.toThrow("READONLY_ROLE_GUARD must be"));
});

describe("connection settings", () => {
  it("requires TLS for a remote host and not for localhost", async () => {
    expect((await load()).sslMode).toBe("require");
    expect((await load({ PGHOST: "localhost" })).sslMode).toBe("disable");
  });
  it("refuses unknown values", async () => {
    await expect(load({ PGSSLMODE: "prefer" })).rejects.toThrow("sslMode");
    await expect(load({ PGPORT: "abc" })).rejects.toThrow("port");
    await expect(load({ MCP_TIER: "root" })).rejects.toThrow("MCP_TIER");
  });
  it("accepts a private CA only for verify-full", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pgmcp-")), "ca.pem");
    writeFileSync(file, "PEM");
    const m = await loadEnvironments({ ...vars, PGSSLMODE: "verify-full", PGSSLROOTCERT: file });
    expect(m.getDb(m.get()).config).toMatchObject({ sslMode: "verify-full", sslCa: "PEM" });
    await expect(load({ PGSSLROOTCERT: file })).rejects.toThrow("verify-full");
    await expect(load({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "/nope" })).rejects.toThrow("not found");
  });
  it("does not fall back to other settings when the config file is broken", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pgmcp-")), "environments.json");
    writeFileSync(file, "{ broken");
    await expect(load({ ENVIRONMENTS_CONFIG_PATH: file })).rejects.toThrow();
  });
  it.each(["azure-keyvault", "aws-secrets-manager"])("has no %s provider", async (type) => {
    await expect(createSecretResolver({ providers: [{ type }] })).rejects.toThrow("Unknown secret provider");
  });
});

describe("other databases", () => {
  it("need accessLevel server and respect the lists", () => {
    const refusal = (change: Partial<EnvironmentInput>, database: string) => {
      const m = manager(change);
      return m.databaseRefusal(m.get(), database);
    };
    expect(refusal({}, "hr")).toContain("restricted");
    expect(refusal({}, "app")).toBeUndefined();
    expect(refusal({ accessLevel: "server" }, "hr")).toBeUndefined();
    expect(refusal({ accessLevel: "server", deniedDatabases: ["HR"] }, "hr")).toContain("denied");
    expect(refusal({ accessLevel: "server", allowedDatabases: ["crm"] }, "hr")).toContain("not in the allowed");
  });
});

describe("identifiers", () => {
  it("parses qualified and quoted names", () => {
    expect(parseName("orders")).toEqual(["orders"]);
    expect(parseName("sales.orders")).toEqual(["sales", "orders"]);
    expect(parseName('sales."Order.Items"')).toEqual(["sales", "Order.Items"]);
    expect(parseName("Order Items")).toEqual(["Order Items"]);
  });
  it.each(["", ".", "a.", ".a", "a..b", '"a', "x".repeat(64), "a\0b", 5, null])("refuses %j", (name) => expect(() => parseName(name)).toThrow());
  it("quotes names so they cannot break out", () => expect(quoteIdent('a" ; DROP TABLE t --')).toBe('"a"" ; DROP TABLE t --"'));
  it("refuses to quote names PostgreSQL would shorten", () => expect(() => quoteIdent("x".repeat(64))).toThrow());
  it("refuses column types that start a new statement", () => {
    expect(assertSafeTypeSpec(" numeric(10,2) NOT NULL ")).toBe("numeric(10,2) NOT NULL");
    expect(assertSafeTypeSpec("text DEFAULT ':)' CHECK (length(\"a)\") > 0)")).toContain("DEFAULT ':)'");
    for (const type of ["int; DROP TABLE t", "int -- x", "int /* x", "int) INHERITS (hr.pay", "int) TABLESPACE x", "numeric(10", "int DEFAULT '(') INHERITS (hr.pay", "int DEFAULT $$($$) TABLESPACE x", "int DEFAULT E'\\'('", "text DEFAULT 'a", "", 5]) expect(() => assertSafeTypeSpec(type)).toThrow();
  });
});

describe("filters", () => {
  it("binds every value", () => {
    const params: unknown[] = ["first"];
    const sql = buildWhereClause([{ column: "a", operator: "=", value: "x'; DROP" }, { column: 'b"', operator: "IN", value: [1, 2] }, { column: "c", operator: "IS NULL" }], "any", params);
    expect(sql).toBe('"a" = $2 OR "b""" IN ($3, $4) OR "c" IS NULL');
    expect(params).toEqual(["first", "x'; DROP", 1, 2]);
  });
  it.each([[[]], [undefined], [[{ column: "a", operator: "= 1 OR 1 =", value: 1 }]], [[{ column: "a", operator: "=" }]], [[{ column: "a", operator: "IN", value: [] }]], [[{ operator: "=", value: 1 }]], [[null]]])(
    "refuses %j",
    (filters) => expect(() => buildWhereClause(filters, "all", [])).toThrow(),
  );
});

describe("script parameters", () => {
  const script = { name: "s", parameters: [{ name: "email", type: "string", required: true }, { name: "n", type: "number", default: 5 }] } as Script;
  it("are bound, and text and comments are left alone", () => {
    const sql = "SELECT '@email', \"@email\" /* @email */ FROM t WHERE e = @email OR x = @email AND n < @n AND j @> '{}' -- @n";
    expect(bindScript({ ...script, sql }, { email: "a'b" })).toEqual({
      sql: "SELECT '@email', \"@email\" /* @email */ FROM t WHERE e = $1 OR x = $1 AND n < $2 AND j @> '{}' -- @n",
      params: ["a'b", 5],
    });
  });
  it.each([[{}], [{ email: 5 }], [{ email: "a", extra: 1 }]])("refuses %j", (given) => expect(() => bindScript({ ...script, sql: "" }, given)).toThrow());
});

describe("connection limit", () => {
  it("queues callers in order and frees each slot once", async () => {
    const slots = new Slots(1);
    const release = await slots.acquire(1000);
    const order: string[] = [];
    const second = slots.acquire(1000).then((r) => (order.push("second"), r));
    const third = slots.acquire(1000).then((r) => (order.push("third"), r));
    release();
    release();
    (await second)();
    (await third)();
    expect(order).toEqual(["second", "third"]);
    (await slots.acquire(10))();
  });
  it("gives up after the timeout and does not leak the slot", async () => {
    const slots = new Slots(1);
    const release = await slots.acquire(1000);
    await expect(slots.acquire(20)).rejects.toThrow("MAX_CONNECTIONS");
    release();
    (await slots.acquire(20))();
  });
});
