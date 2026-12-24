import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSchema, dropSchema, exec, makeApp, owner, readerVars, roUser, schema as s } from "./live.js";

const auditLog = join(mkdtempSync(join(tmpdir(), "pgmcp-")), "audit.jsonl");
const client = new Client({ name: "test", version: "1" });

beforeAll(async () => {
  await createSchema();
  await exec(
    `CREATE TABLE ${s}.t (id int)`,
    `INSERT INTO ${s}.t VALUES (1)`,
    `CREATE FUNCTION ${s}.sneaky() RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN DELETE FROM ${s}.t; RETURN 1; END $$`,
    `GRANT SELECT ON ${s}.t TO ${roUser}`,
  );
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...readerVars, AUDIT_LOG_PATH: auditLog }, stderr: "ignore" }));
});
afterAll(async () => {
  await client.close();
  await dropSchema();
});

const call = async (name: string, args: Record<string, unknown>) => {
  const result: any = await client.callTool({ name, arguments: args });
  return { isError: result.isError, ...JSON.parse(result.content[0].text) };
};

describe("the built server over stdio", () => {
  it("is read-only without any setting, and offers only reader tools", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(14);
    expect(tools.map((t) => t.name)).not.toContain("insert_data");
  });
  it("reads", async () => expect(await call("read_data", { query: `SELECT * FROM ${s}.t` })).toMatchObject({ success: true, data: [{ id: 1 }] }));
  it("does not write", async () => {
    for (const query of [`SELECT ${s}.sneaky()`, `COMMIT; SELECT ${s}.sneaky()`, `DELETE FROM ${s}.t`]) {
      expect(await call("read_data", { query })).toMatchObject({ success: false, isError: true });
    }
    expect((await call("insert_data", { tableName: `${s}.t`, data: { id: 2 } })).error).toBe("UNKNOWN_TOOL");
    expect((await owner.select(`SELECT id FROM ${s}.t`, [], 5)).rows).toEqual([{ id: 1 }]);
  });
  it("audits calls, refused ones included", () => {
    const entries = readFileSync(auditLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(entries.map((e) => [e.toolName, e.result.success])).toContainEqual(["insert_data", false]);
    expect(entries.map((e) => [e.toolName, e.result.success])).toContainEqual(["read_data", true]);
  });
});

it("offers the 24 tools of the original across both transaction modes", () => {
  const names = (transactionMode: string) => makeApp({ readonly: false }, { transactionMode }).tools.map((t) => t.name);
  expect(new Set([...names("explicit"), ...names("batch")]).size).toBe(24);
  expect(makeApp({ readonly: false }, { tier: "reader" }).tools).toHaveLength(14);
});

it("only src/db talks to PostgreSQL", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.startsWith("db"));
  expect(files.filter((file) => /from "pg"/.test(readFileSync(join("src", file), "utf8")))).toEqual([]);
});
