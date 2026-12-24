# PostgreSQL MCP Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port mssql-mcp-core 0.7.0 to PostgreSQL as one package whose read-only mode is enforced by PostgreSQL.

**Architecture:** Tools receive a `Db` handle, never a pool. `Db.readOnly()` and `Db.writable()` are the only ways to run SQL. Files that do not touch the database are copied from upstream; every tool query is rewritten for `pg_catalog`.

**Tech Stack:** TypeScript, `pg`, `@modelcontextprotocol/sdk`, `vitest`.

**Spec:** `docs/superpowers/specs/2026-12-24-pg-mcp-server-design.md`

## Global Constraints

- No AWS or Azure code, dependency or option.
- Node >= 20, PostgreSQL >= 14, ESM, MIT with upstream credit.
- `readonly` is true unless exactly `false`.
- Only `src/db/` imports `pg`.
- Live tests read `~/.pg-mcp-test.env`, touch only database `mcp_test`, and work in a schema named `mcp_t_<pid>` that is dropped afterwards. Never print passwords.
- stdout carries the MCP protocol only. Logs go to stderr.

## Review Focus

- Mixed-case or quoted names (`"Order Items"`): every tool finds the table. Task 3.
- `bigint` and `numeric` values: returned as strings without precision loss. Task 1.
- Query ending in `;` or a `--` comment: runs normally. Task 1.
- Failed statement inside an explicit transaction: the error says to roll back. Task 4.
- Connection lost inside an explicit transaction: the server stays up and reports it. Task 4.

---

### Task 1: Read-only core

**Files:** Create `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`, `src/db/Db.ts`, `src/db/roleGuard.ts`, `test/live.ts`, `test/readonly.test.ts`

**Interfaces, produces:**

```ts
interface DbConfig { host: string; port: number; database: string; user: string; password?: string;
  sslMode: "disable" | "require" | "verify-full"; readonly: boolean; roleGuard: boolean; statementTimeoutMs: number }
type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
class ReadOnlyError extends Error {}
class UnsafeRoleError extends Error {}
class Db {
  constructor(config: DbConfig);
  readOnly<T>(fn: (q: Query) => Promise<T>): Promise<T>;        // our own catalog SQL
  select(sql: string, params: unknown[], maxRows: number): Promise<{ rows: any[]; truncated: boolean }>; // caller SQL
  explain(sql: string): Promise<unknown>;
  writable<T>(fn: (q: Query) => Promise<T>): Promise<T>;        // one transaction
  beginWritable(): Promise<{ q: Query; commit(): Promise<void>; rollback(): Promise<void> }>;
}
```

- [ ] Write live tests. After each attempt, a second connection asserts that the table is unchanged:
  - `select()` rejects a writing function, `COMMIT; INSERT`, a writing CTE, `set_config('transaction_read_only','off',false)` combined with a write, `nextval()`, `EXPLAIN ANALYZE DELETE`, and `SELECT INTO`.
  - `explain("ANALYZE DELETE ...")` and `explain("SELECT 1; DELETE ...")` change nothing.
  - `writable()` and `beginWritable()` throw `ReadOnlyError` when `readonly` is true.
  - After `select("select pg_advisory_lock(1)")` no advisory lock remains.
  - A role able to execute a function named `dblink_exec` (a harmless stand-in) gets `UnsafeRoleError`; with `roleGuard: false` it connects, and writes are still blocked.
  - `select("select $1::int as n", [5], 10)` returns `[{ n: 5 }]`; `maxRows` 2 over 3 rows gives 2 rows and `truncated: true`.
  - Trailing `;`, trailing `-- comment`, `bigint` 9007199254740993, behave as in Review Focus.
- [ ] Run `npx vitest run test/readonly.test.ts`. Expect failure: module not found.
- [ ] Implement `Db` following the spec's Read-only rules 1 to 5.
- [ ] Run again. Expect all to pass.

### Task 2: Config, policy and server

**Files:** Copy and adapt from upstream `src/config/`, `src/audit/`, `src/security/`, `src/server/`, `src/types.ts` and their tests. Create `src/index.ts`, `test/config.test.ts`

**Interfaces, produces:** `EnvironmentManager.getDb(env?: string, database?: string): Db`; `quoteName(name)` using `"`; `quoteQualified(name)` with default schema `public`; tools as `{ name, description, inputSchema, run(args, ctx: { db: Db; env: EnvironmentConfig }) }`.

- [ ] Write tests: missing `readonly` or `readonlyRoleGuard` gives true; `"false"` as a string stops startup; tier `reader` forces true over `readonly: false`; `database` without `accessLevel: "server"` is refused; `quoteName('a"b')` gives `"a""b"`; remote host without `PGSSLMODE` gives `require`.
- [ ] Adapt the copied upstream tests to PostgreSQL quoting and `$1` parameters.
- [ ] Run `npx vitest run`. Expect the new tests to fail, then implement until all pass.

### Task 3: Reader tools

**Files:** Create under `src/tools/`: `read_data`, `explain_query`, `list_table`, `describe_table`, `search_schema`, `profile_table`, `inspect_relationships`, `inspect_dependencies`, `list_databases`, `list_environments`, `list_scripts`, `run_script`, `test_connection`, `validate_environment_config`. Test: `test/readerTools.test.ts`

- [ ] Write one live test per tool on a fixture with `"Order Items"`, a foreign key, a view and an index. Also assert that a script labelled `readonly: true` containing a `DELETE` fails in a read-only environment and leaves the rows in place.
- [ ] Implement with `pg_catalog`; median and p90 use `percentile_cont`.
- [ ] Run `npx vitest run`. Expect all to pass.

### Task 4: Writer and admin tools

**Files:** Create under `src/tools/`: `insert_data`, `update_data`, `delete_data`, `create_table`, `create_index`, `drop_table`, `begin_transaction`, `commit_transaction`, `rollback_transaction`, `execute_transaction`. Create `src/transactions/TransactionManager.ts`. Test: `test/writerTools.test.ts`

- [ ] Write live tests: each tool works when `readonly` is false; each is refused when it is true; update and delete preview without `confirm`; injection cases ported from upstream `writeToolsInjection.test.ts`; rollback restores rows; a failed statement asks for a rollback.
- [ ] Implement through `writable()` and `beginWritable()` only.
- [ ] Run `npx vitest run`. Expect all to pass.

### Task 5: End to end and docs

**Files:** Create `test/server.test.ts`, `README.md`, `environments.example.json`, `examples/`

- [ ] Test over real stdio with the MCP client: the admin tier lists 24 tools in total across both transaction modes; the reader tier lists 14; `read_data` with a writing function returns an error and changes nothing.
- [ ] Test that `pg` is imported only under `src/db/`.
- [ ] Write the README: setup, client config, the SELECT-only role SQL, and the spec's "What this does not cover".
- [ ] Run `npm run build && npx vitest run`. Expect a clean build and all tests passing.
