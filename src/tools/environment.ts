import { isLocalHost, type EnvironmentConfig } from "../config/EnvironmentManager.js";
import { SecretResolver } from "../config/SecretResolver.js";
import { findRoleRisks } from "../db/roleGuard.js";
import { flag, schema, USER_TABLES, type McpTool } from "./tool.js";

const listEnvironments: McpTool = {
  name: "list_environments",
  description: "Lists the configured database environments and whether each is read-only.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({ includeDetails: flag("Include the access policies (default false).") }),
  async run({ includeDetails = false }, { envs }) {
    const environments = envs.list().map((env) => {
      const basic = { name: env.name, description: env.description, server: env.server, database: env.database, readonly: env.readonly, tier: env.tier, accessLevel: env.accessLevel };
      if (!includeDetails) return basic;
      const { username, password, auditSinks, ...details } = env;
      return details;
    });
    return { success: true, defaultEnvironment: envs.defaultEnvironment, environments };
  },
};

const testConnection: McpTool = {
  name: "test_connection",
  description: "Checks that the database can be reached, and reports its version, latency and any safety warnings.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({}),
  async run(_args, { db, env, version }) {
    const started = Date.now();
    const info = await db.readOnly(async (q) => {
      const connectionMs = Date.now() - started;
      const { rows } = await q(
        `SELECT pg_catalog.current_setting('server_version') AS version, current_user AS role, pg_catalog.pg_is_in_recovery() AS replica,
           (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid()) AS encrypted,
           (SELECT count(*)::int ${USER_TABLES} AND c.relkind IN ('r', 'p', 'f')
              AND pg_catalog.has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')) AS writable_tables`,
      );
      return { ...rows[0], connectionMs, risks: await findRoleRisks(q) };
    });
    const warnings: string[] = [];
    if (!info.encrypted && !isLocalHost(env.server)) warnings.push("The connection is not encrypted, so queries and results can be read on the network.");
    if (env.readonly && info.writable_tables > 0) {
      warnings.push(`This environment is read-only, but its role may write to ${info.writable_tables} table(s). A SELECT-only role adds a second layer.`);
    }
    if (env.readonly && info.risks.length > 0) warnings.push(`The read-only role guard is off: ${info.risks.join("; ")}.`);
    return {
      success: true,
      message: `Connected to '${env.name}'.`,
      mcpServerVersion: version,
      server: { host: env.server, database: env.database, version: info.version, role: info.role, replica: info.replica, encrypted: info.encrypted },
      readonly: env.readonly,
      latency: { connectionMs: info.connectionMs, totalMs: Date.now() - started },
      warnings,
    };
  },
};

const MUTATING = ["insert_data", "update_data", "delete_data", "create_table", "create_index", "drop_table", "begin_transaction", "commit_transaction", "rollback_transaction", "execute_transaction"];

export function configWarnings(env: EnvironmentConfig, rawPassword?: string): string[] {
  const warnings: string[] = [];
  const both = (a: string[] = [], b: string[] = []) => a.filter((item) => b.includes(item));
  if (rawPassword && !rawPassword.startsWith("${secret:")) warnings.push("The password is stored as plain text. Use ${secret:NAME}.");
  if (!env.readonly) warnings.push("Writing is allowed (readonly is false).");
  if (env.readonly && !env.readonlyRoleGuard) warnings.push("The read-only role guard is off.");
  if (env.sslMode === "disable" && !isLocalHost(env.server)) warnings.push("The connection to a remote server is not encrypted.");
  if (env.sslMode === "require") warnings.push("sslMode 'require' encrypts but does not check the server's certificate. 'verify-full' does.");
  if (env.auditLevel === "none") warnings.push("Audit logging is off.");
  if (env.accessLevel === "server" && !env.allowedDatabases && !env.deniedDatabases) warnings.push("Every database on the server is reachable. Set allowedDatabases.");
  const blocked = env.readonly ? both(env.allowedTools, MUTATING) : [];
  if (blocked.length) warnings.push(`allowedTools lists write tools that read-only blocks: ${blocked.join(", ")}.`);
  const overlap = both(env.allowedTools, env.deniedTools);
  if (overlap.length) warnings.push(`Listed in both allowedTools and deniedTools, so denied: ${overlap.join(", ")}.`);
  return warnings;
}

const validateConfig: McpTool = {
  name: "validate_environment_config",
  description: "Reviews the loaded configuration: security warnings per environment, and secrets that cannot be found. Invalid settings already stop the server from starting.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({}),
  async run({ environment }, { envs }) {
    const selected = environment ? [envs.get(environment)] : envs.list();
    const entries = envs.raw.environments.filter((entry) => selected.some((env) => env.name === entry.name));
    const names = [...new Set(SecretResolver.extractSecretNames(JSON.stringify(entries)))];
    const { unresolved } = envs.secrets.checkResolvability(names);
    return {
      success: unresolved.length === 0,
      message: unresolved.length ? `Secrets not found: ${unresolved.join(", ")}.` : "Configuration is valid.",
      environments: selected.map((env) => ({
        name: env.name,
        // Environment variables are the usual place for a single password, so only the file is checked.
        warnings: configWarnings(env, process.env.ENVIRONMENTS_CONFIG_PATH ? entries.find((entry) => entry.name === env.name)?.password : undefined),
      })),
      secretProviders: envs.secrets.providerTypes,
      unresolvedSecrets: unresolved,
    };
  },
};

export const environmentTools = [listEnvironments, testConnection, validateConfig];
