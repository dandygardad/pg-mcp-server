# PostgreSQL MCP Server: Design

## Intent

Port [mssql-mcp-server](https://github.com/ConnorBritain/mssql-mcp-server) to PostgreSQL.
Its logic lives in [mssql-mcp-core](https://github.com/ConnorBritain/mssql-mcp-core) 0.7.0
(commit `2643139`), so that is what gets ported. Added requirement from the owner:
read-only must not be bypassable.

## Approaches

| Approach | Trade-off |
|---|---|
| **One TypeScript package (picked)** | One build, one place for the read-only path. Tiers become a setting. |
| Keep upstream core, swap the driver | Not possible. Core calls `mssql` and T-SQL directly in its tools. |
| Core + reader + writer + server packages | Same code published four times. No need for it yet. |

## Goals

- The same 24 tool names as upstream core, with reader, writer and admin tiers.
- Multi-environment config, secret providers, audit log and sinks, named scripts, preview and confirm.
- Password login with TLS. PostgreSQL 14 or later. Node 20 or later.
- MIT licence, crediting the upstream author.

## Non-goals

.NET version, Windows login, everything AWS and Azure (login, secret providers, audit sinks), the upstream `IntentRouter` (built but never
exposed), the `SlowBuffer` shim, npm publishing.

## Read-only

### What was tested

Run on 2026-12-24 against PostgreSQL 17.6 with throwaway objects.

| Attempt | Result |
|---|---|
| Function that writes, SELECT-only role, no read-only transaction | **Wrote the row** (`SECURITY DEFINER`) |
| Same function inside `BEGIN READ ONLY` | Blocked |
| `set_config('transaction_read_only','off')`, before or after the first query | Blocked |
| Function running `SET TRANSACTION READ WRITE` | Blocked |
| `COMMIT; INSERT ...` as one string, simple protocol | **Wrote the row** |
| Same string, extended protocol | Blocked |
| `DECLARE CURSOR` for a writing CTE, `COMMIT`, or `EXPLAIN ANALYZE DELETE` | Blocked |
| `nextval()` | Blocked |
| Advisory lock after `ROLLBACK` | **Leaked** into the session |
| `dblink` | Not tested, extension not installed |

Upstream also has a hole that is not ported: `run_script` trusts `"readonly": true` in
`scripts.json` and then runs the SQL without restriction.

### Rules

1. **One path.** Every tool that reads uses `readOnly()`. Every tool that writes uses
   `writable()`, which throws when the environment is read-only. Tools never see a raw pool.
2. **PostgreSQL enforces it.** `readOnly()` opens `BEGIN READ ONLY`, runs the role guard
   (which also takes the snapshot), and never commits.
3. **Caller SQL is one SELECT.** It runs as `DECLARE ... CURSOR FOR <sql>` over the extended
   protocol. No keyword list. The row limit is the `FETCH` count.
4. **No state survives.** Every operation opens its own connection and closes it. There is no pool.
5. **Role guard, fail closed.** Refuse a read-only environment whose role can act outside
   the transaction: superuser, able to become one, member of `pg_write_server_files` or
   `pg_execute_server_program`, or able to execute a `dblink*` function or a function in an
   untrusted language. The owner can switch this guard off with `READONLY_ROLE_GUARD=false`
   or `"readonlyRoleGuard": false` per environment. It is on by default, is not a tool
   argument, and switching it off leaves every other rule in place.
6. **Read-only by default.** `readonly` is true unless set to exactly `false`. Any other
   value stops startup. The reader tier forces it on for every environment.
7. **Scripts and `explain_query`** in a read-only environment use the same path. The
   `readonly` label in the manifest grants nothing.
8. **Other databases** need `accessLevel: "server"` and are opened as separate connections
   through the same path.

### What this does not cover

- A C extension function that writes outside the transaction. Only `dblink` is recognised,
  and not when a `SECURITY DEFINER` function calls it on the role's behalf.
- Anything the role guard would have refused, once the guard is switched off.
- Non-data side effects, such as `pg_terminate_backend` on sessions of the same role, or a
  slow query. `statement_timeout` limits the latter.
- Someone who can edit the server's config or environment variables.

The README recommends a dedicated SELECT-only role as a further layer. `test_connection`
warns when a read-only environment's role holds write privileges.

## Connection settings

Standard names: `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSLMODE`
(`disable`, `require`, `verify-full`). The default is `disable` for localhost and `require`
elsewhere, so an unencrypted remote connection has to be chosen explicitly.

## Builder's calls

- Schema and column policies on free-form SQL read the tables from PostgreSQL's own plan
  (`EXPLAIN VERBOSE`), not from upstream's parser, which misses subqueries. Views, CTEs and
  subqueries are covered. User-defined functions, built-ins that run SQL text and column
  statistics are refused while a policy is active. `GRANT`s remain the stronger control. Some harmless queries on a table with a column policy
  are refused, such as `count(*)`.
- Write tools are hidden when every environment is read-only.
- `drop_table` needs `confirm: true`.
- `explain_query` returns `EXPLAIN (VERBOSE, FORMAT JSON)` and never uses `ANALYZE`.
