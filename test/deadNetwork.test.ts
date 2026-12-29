import net from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// One slot: if a dead call kept it, the next call could not run.
vi.hoisted(() => {
  process.env.MAX_CONNECTIONS = "1";
});
import { createSchema, dropSchema, exec, makeApp, owner, reader, readerLogin, schema as s, withConfig } from "./live.js";

/** A network that can go silent: connections stay open, but nothing arrives any more. */
let silent = false;
const sockets: net.Socket[] = [];
const proxy = net.createServer((client) => {
  const server = net.connect(owner.config.port, owner.config.host);
  sockets.push(client, server);
  for (const [from, to] of [[client, server], [server, client]]) {
    from.on("error", () => {});
    from.on("data", (data) => silent || to.write(data));
    from.on("end", () => silent || to.end());
  }
});
let route: { host: string; port: number };

beforeAll(async () => {
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  route = { host: "127.0.0.1", port: (proxy.address() as net.AddressInfo).port };
  await createSchema();
  await exec(`CREATE TABLE ${s}.t (id int)`, `INSERT INTO ${s}.t VALUES (1)`);
});
beforeEach(() => {
  silent = false;
});
afterAll(async () => {
  sockets.forEach((socket) => socket.destroy());
  proxy.close();
  await dropSchema();
});

const through = (db: typeof owner, statementTimeoutMs = 1000) => withConfig(db, { ...route, statementTimeoutMs });
const expectSlotFree = async () => expect((await reader.select("SELECT 1 AS n", [], 1)).rows).toEqual([{ n: 1 }]);

describe("when the network goes silent", () => {
  it("a running query fails, and frees its slot", async () => {
    setTimeout(() => (silent = true), 300);
    await expect(through(reader).select("SELECT pg_sleep(0.9)", [], 1)).rejects.toThrow(/timeout/i);
    await expectSlotFree();
  });

  it("a finished call still returns its result, and frees its slot", async () => {
    const result = await through(reader).readOnly(async (q) => {
      const { rows } = await q("SELECT 7 AS n");
      silent = true;
      return rows;
    });
    expect(result).toEqual([{ n: 7 }]);
    await expectSlotFree();
  });

  it("a write fails and is not applied", async () => {
    const write = through(owner).writable(async (q) => {
      await q(`DELETE FROM ${s}.t`);
      silent = true;
      await q("SELECT 1");
    });
    await expect(write).rejects.toThrow(/timeout/i);
    sockets.forEach((socket) => socket.destroy());
    expect((await owner.select(`SELECT id FROM ${s}.t`, [], 5)).rows).toEqual([{ id: 1 }]);
  });

  it("a commit without an answer is reported as a failure", async () => {
    const tx = await through(owner).beginWritable();
    silent = true;
    await expect(tx.commit()).rejects.toThrow(/timeout/i);
    await expectSlotFree();
  });

  it("an open transaction can be rolled back", async () => {
    const tx = await through(owner).beginWritable();
    silent = true;
    await tx.rollback();
    await expectSlotFree();
  });

  it("the caller learns what happened and what to check", async () => {
    setTimeout(() => (silent = true), 300);
    const app = makeApp({ ...readerLogin, server: route.host, port: route.port, requestTimeout: 1 });
    const result = await app.call("read_data", { query: "SELECT pg_sleep(0.9)" });
    expect(result).toMatchObject({ success: false, error: "QUERY_FAILED", hint: expect.stringMatching(/network.*may still have been applied/s) });
  });
});

describe("when the network works", () => {
  it("a slow query gets PostgreSQL's own timeout, not ours", async () => {
    await expect(through(reader).select("SELECT pg_sleep(5)", [], 1)).rejects.toMatchObject({ code: "57014" });
    await expectSlotFree();
  });
  it("a query within the limit finishes", async () => {
    expect((await through(reader, 3000).select("SELECT 1 AS n FROM pg_sleep(2)", [], 1)).rows).toEqual([{ n: 1 }]);
  });
  it("the limit is per query, not per transaction", async () => {
    const tx = await through(owner).beginWritable();
    await new Promise((resolve) => setTimeout(resolve, 7000));
    expect((await tx.q("SELECT 1 AS n")).rows).toEqual([{ n: 1 }]);
    await tx.rollback();
  });
});
