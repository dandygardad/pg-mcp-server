# PostgreSQL MCP Server

[![npm](https://img.shields.io/npm/v/@mirafune/pg-mcp-server)](https://www.npmjs.com/package/@mirafune/pg-mcp-server)

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI assistants explore and query PostgreSQL. It is read-only unless you decide otherwise, and PostgreSQL itself enforces that.

This is a PostgreSQL port of [mssql-mcp-server](https://github.com/ConnorBritain/mssql-mcp-server) and [mssql-mcp-core](https://github.com/ConnorBritain/mssql-mcp-core) by Connor England (MIT).

## Quick start

You need Node.js 20 or later and PostgreSQL 14 or later. It has been tested only on PostgreSQL 17.6. Versions 14 to 16 and 18 should work but are untested, and so are TLS connections, the real `dblink` extension and HashiCorp Vault.

1. Create a role that can only read. Run this as an administrator in the target database:

   ```sql
   CREATE ROLE mcp_reader LOGIN PASSWORD 'choose-a-password';
   GRANT USAGE ON SCHEMA public TO mcp_reader;
   GRANT SELECT ON ALL TABLES IN SCHEMA public TO mcp_reader;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mcp_reader;
   ```

   `ALTER DEFAULT PRIVILEGES` covers only tables created later by the role that runs it.

2. Add the server to your MCP client. In Claude Code:

   ```bash
   claude mcp add postgres \
     -e PGHOST=db.example.com \
     -e PGDATABASE=app \
     -e PGUSER=mcp_reader \
     -e PGPASSWORD=choose-a-password \
     -- npx -y @mirafune/pg-mcp-server
   ```

   In clients with a JSON config file, such as Claude Desktop:

   ```json
   {
     "mcpServers": {
       "postgres": {
         "command": "npx",
         "args": ["-y", "@mirafune/pg-mcp-server"],
         "env": {
           "PGHOST": "db.example.com",
           "PGDATABASE": "app",
           "PGUSER": "mcp_reader",
           "PGPASSWORD": "choose-a-password"
         }
       }
     }
   }
   ```

3. Ask the assistant to run `test_connection`. It reports the PostgreSQL version and any safety warnings.

### If it does not connect

- **"The server does not support SSL connections"**: the server has no TLS. Turn it on in PostgreSQL. On a trusted network or VPN you can set `PGSSLMODE=disable` instead, but then the password and data travel unencrypted.
- **"'sslMode' must be one of"**: `prefer` and `allow` are not supported, because they can silently fall back to an unencrypted connection. Use `disable`, `require` or `verify-full`.

### Run from source

```bash
git clone https://github.com/dandygardad/pg-mcp-server.git
cd pg-mcp-server
npm install
```

`npm install` also builds the server. In the client config, use `"command": "node"` and `"args": ["/absolute/path/to/pg-mcp-server/dist/index.js"]`.

## How read-only works

1. Each query runs in a `READ ONLY` transaction that is never committed. PostgreSQL rejects the write, even inside a function or view.
2. Your SQL is wrapped in `DECLARE CURSOR` and sent as one prepared statement, so only a single `SELECT` is accepted. `COMMIT; DELETE ...` fails.
3. Each call opens its own connection and closes it. No setting or lock carries over.
4. The role guard refuses a read-only environment whose role can act outside the transaction: superusers, roles that can become one, members of `pg_write_server_files` or `pg_execute_server_program`, and roles that can execute `dblink`, a function that writes server files, or a function in an untrusted language.
5. Write tools are not offered when every environment is read-only.

To switch the role guard off, set `READONLY_ROLE_GUARD=false`, or `"readonlyRoleGuard": false` for one environment. The other four protections stay on. An assistant cannot change this setting.

### What it does not cover

- C extension functions that write outside the transaction. Only `dblink` is recognised, and not when a `SECURITY DEFINER` function calls it for the role.
- Effects that are not data changes, such as `pg_terminate_backend` on sessions of the same role, or a heavy query. `requestTimeout` limits the latter.
- Anyone who can edit the server's configuration.

A SELECT-only role is a second, independent layer. Use both.

## Tools

| Tier | Tools |
|---|---|
| `reader` | `read_data`, `explain_query`, `list_tables`, `describe_table`, `search_schema`, `profile_table`, `inspect_relationships`, `inspect_dependencies`, `list_databases`, `list_environments`, `list_scripts`, `run_script`, `test_connection`, `validate_environment_config` |
| `writer` | reader, plus `insert_data`, `update_data`, `delete_data`, `begin_transaction`, `commit_transaction`, `rollback_transaction` or `execute_transaction` |
| `admin` | writer, plus `create_table`, `create_index`, `drop_table` |

`update_data` and `delete_data` show a preview first and need confirmation. `drop_table` needs confirmation too. `profile_table` reads the whole table, so take care with large ones.

## Settings

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PGHOST`, `PGDATABASE`, `PGUSER` | | Required without a config file |
| `PGPORT`, `PGPASSWORD` | `5432`, none | |
| `PGSSLMODE` | `disable` for localhost, otherwise `require` | `disable`, `require` or `verify-full` |
| `PGSSLROOTCERT` | | PEM file of a private certificate authority, with `verify-full` |
| `READONLY` | `true` | Only `false` allows writing |
| `READONLY_ROLE_GUARD` | `true` | Only `false` switches the role guard off |
| `MCP_TIER` | `admin` | `reader`, `writer` or `admin`. `reader` is always read-only |
| `TRANSACTION_MODE` | `explicit` | `explicit`, `batch` or `none` |
| `MAX_CONNECTIONS` | `10` | Most connections open at once. Further calls wait |
| `CONNECTION_TIMEOUT`, `REQUEST_TIMEOUT` | `30`, `120` | Seconds |
| `MAX_ROWS_DEFAULT` | `1000` | Rows returned when the caller sets no limit |
| `SEARCH_SCHEMA_DEFAULT_LIMIT` | `50` | Results per section of `search_schema` |
| `ENVIRONMENTS_CONFIG_PATH` | | Config file for several databases. Replaces the `PG*`, `READONLY*` and timeout variables |
| `SCRIPTS_PATH` | | Directory with `scripts.json` |
| `DOTENV_PATH` | | File with secrets for the config file |
| `AUDIT_LOGGING` | `true` | |
| `AUDIT_LOG_PATH` | `~/.pg-mcp-server/audit.jsonl` | |
| `AUDIT_REDACT_SENSITIVE` | `true` | Hide values whose name looks like a password, token or key, in arguments, filters and results. SQL text and aliases are not checked |

`require` encrypts the connection but does not check the server's certificate. `verify-full` does both.

### Several databases

Copy `examples/environments.json.example` and point `ENVIRONMENTS_CONFIG_PATH` at it. Each environment accepts:

| Field | Meaning |
|---|---|
| `name`, `server`, `database`, `username` | Required |
| `port`, `password`, `sslMode`, `sslRootCert`, `connectionTimeout`, `requestTimeout` | Connection. Timeouts are in seconds |
| `readonly`, `readonlyRoleGuard` | Both `true` by default |
| `tier` | Lowers the server's tier for this environment. It cannot raise it |
| `allowedTools`, `deniedTools` | Tool names |
| `allowedSchemas`, `deniedSchemas` | Patterns such as `hr.*` or `*.secret_*` |
| `allowedColumns`, `deniedColumns` | Table patterns with lists of columns |
| `accessLevel` | `server` allows other databases through the `database` argument, limited by `allowedDatabases` and `deniedDatabases` |
| `maxRowsDefault` | Upper limit on rows, whatever the caller asks for |
| `requireApproval` | Every write needs `confirm: true` |
| `auditLevel` | `none`, `basic` (default) or `verbose`, which also logs arguments and results |
| `auditSinks` | Replaces the global sinks for this environment |

Schema and column policies on free-form SQL use the tables in PostgreSQL's own plan, so subqueries, CTEs and views are covered. While a policy is active:

- Queries that mention a user-defined or extension function are refused, directly or inside a view, because the plan does not show what it reads. The same goes for operators, casts and domains backed by such functions, for built-ins that run SQL text, such as `query_to_xml`, and for `pg_stats`, which holds sample values.
- A query is also refused when a name in it, such as an alias, happens to match one of those functions.
- Writes must target the table itself, not a view or a single partition.
- Some harmless queries on a table with a column policy are refused, such as `count(*)`.

**These policies are an extra layer, not the main lock.** They judge SQL from the outside, and materialized views or copies of a table have names of their own. For data that must stay private, `GRANT` only what the role may see.

### Secrets

Write `${secret:NAME}` in the config file. Providers are tried in order:

| Provider | Fields |
|---|---|
| `env` | |
| `dotenv` | `path` |
| `file` | `directory`, with one file per secret |
| `hashicorp-vault` | `address`, `vaultPath`, `token` (or `VAULT_TOKEN`), optional `secrets` and `ttlSeconds` |

### Audit sinks

Set `auditSinks` in the config file. The types are `file` (`path`), `syslog` (`host`, `port`, `protocol`) and `http` (`url`, `headers`, `batchSize`). Every call is logged, refused ones included.

### Scripts

Put approved SQL in a directory with a `scripts.json`, as in `examples/scripts`. Refer to parameters as `@name`. They are bound, never pasted into the SQL. A script holds one statement. In a read-only environment it must be a `SELECT`, whatever its `readonly` label says.

## Production checklist

- Use a dedicated role with `SELECT` on only what is needed, and `REVOKE CONNECT` on other databases.
- Set `sslMode` to `verify-full`.
- Keep passwords in a secret provider.
- Set `MCP_TIER=reader`, so that no config mistake can allow writing.
- Set `requestTimeout` and `maxRowsDefault` to fit the database. Point heavy use at a replica.
- Send the audit log to a central place, and rotate the file sink with a tool such as `logrotate`.
- Run `validate_environment_config` and `test_connection`, and clear their warnings.

## Tests

The tests run against a real PostgreSQL database that must be named `mcp_test`. They read `~/.pg-mcp-test.env`:

```bash
PGHOST=localhost
PGPORT=5432
PGDATABASE=mcp_test
PGSSLMODE=disable
RW_USER=mcp_test_rw
RW_PASSWORD='...'
RO_USER=mcp_test_ro
RO_PASSWORD='...'
```

`RW_USER` owns the database. `RO_USER` needs no privileges. Each test file works in its own schema and drops it afterwards.

```bash
npm run build && npm test
```

## License

[MIT](LICENSE)
