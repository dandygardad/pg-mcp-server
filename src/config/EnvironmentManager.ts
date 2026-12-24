import { existsSync, readFileSync } from "node:fs";
import type { AuditLevel } from "../audit/AuditLogger.js";
import type { AuditSinkConfig } from "../audit/sinks/AuditSink.js";
import { Db, type DbConfig } from "../db/Db.js";
import { ToolError } from "../errors.js";
import type { AccessPolicy } from "../security/accessPolicy.js";
import { createSecretResolver, SecretResolver, type SecretsConfig } from "./SecretResolver.js";

export const TIERS = ["reader", "writer", "admin"] as const;
export type TierLevel = (typeof TIERS)[number];
const SSL_MODES = ["disable", "require", "verify-full"] as const;

/** One entry of environments.json. */
export interface EnvironmentInput extends AccessPolicy {
  description?: string;
  server: string;
  database: string;
  port?: number;
  username: string;
  password?: string;
  sslMode?: DbConfig["sslMode"];
  /** Path to the PEM file of a private certificate authority, for verify-full. */
  sslRootCert?: string;
  /** Seconds. */
  connectionTimeout?: number;
  /** Seconds. */
  requestTimeout?: number;
  readonly?: boolean;
  readonlyRoleGuard?: boolean;
  tier?: TierLevel;
  allowedTools?: string[];
  deniedTools?: string[];
  maxRowsDefault?: number;
  requireApproval?: boolean;
  auditLevel?: AuditLevel;
  accessLevel?: "database" | "server";
  allowedDatabases?: string[] | "*";
  deniedDatabases?: string[];
  auditSinks?: AuditSinkConfig[];
}

/** An entry after validation, with its defaults filled in. */
export type EnvironmentConfig = EnvironmentInput &
  Required<Pick<EnvironmentInput, "port" | "sslMode" | "readonly" | "readonlyRoleGuard" | "tier" | "accessLevel" | "connectionTimeout" | "requestTimeout">>;

export interface EnvironmentsConfig {
  defaultEnvironment?: string;
  environments: EnvironmentInput[];
  scriptsPath?: string;
  secrets?: SecretsConfig;
  auditSinks?: AuditSinkConfig[];
}

export const isLocalHost = (host: string) => ["localhost", "127.0.0.1", "::1"].includes(host) || host.startsWith("/");

export class EnvironmentManager {
  private environments = new Map<string, EnvironmentConfig>();
  readonly defaultEnvironment: string;

  constructor(
    readonly raw: EnvironmentsConfig,
    readonly secrets: SecretResolver,
    private readonly serverTier: TierLevel,
  ) {
    if (!Array.isArray(raw.environments) || raw.environments.length === 0) throw new Error("No environments are configured.");
    this.resolveAll();
    if (this.environments.size !== raw.environments.length) throw new Error("Environment names must be unique.");
    this.defaultEnvironment = raw.defaultEnvironment ?? raw.environments[0].name;
    this.get(this.defaultEnvironment);

    const ttl = secrets.shortestTtlSeconds;
    if (ttl) setInterval(() => this.refreshSecrets(), Math.max(30, Math.min(ttl / 2, 300)) * 1000).unref();
  }

  get(name: string = this.defaultEnvironment): EnvironmentConfig {
    const env = this.environments.get(name);
    if (!env) {
      throw new ToolError("ENVIRONMENT_NOT_FOUND", `Environment '${name}' not found. Available: ${[...this.environments.keys()].join(", ")}.`);
    }
    return env;
  }

  list(): EnvironmentConfig[] {
    return [...this.environments.values()];
  }

  /** Why a database is off limits, or undefined when it is allowed. */
  databaseRefusal(env: EnvironmentConfig, database: string): string | undefined {
    if (database === env.database) return undefined;
    if (env.accessLevel !== "server") return `Environment '${env.name}' is restricted to database '${env.database}'.`;
    if (env.deniedDatabases?.some((d) => d.toLowerCase() === database.toLowerCase())) return `Database '${database}' is denied in environment '${env.name}'.`;
    if (Array.isArray(env.allowedDatabases) && !env.allowedDatabases.includes(database)) return `Database '${database}' is not in the allowed list of environment '${env.name}'.`;
    return undefined;
  }

  getDb(env: EnvironmentConfig, database: string = env.database): Db {
    const refusal = this.databaseRefusal(env, database);
    if (refusal) throw new ToolError("DATABASE_ACCESS_DENIED", refusal);
    return new Db({
      host: env.server,
      port: env.port,
      database,
      user: env.username,
      password: env.password,
      sslMode: env.sslMode,
      sslCa: env.sslRootCert ? readFileSync(env.sslRootCert, "utf8") : undefined,
      readonly: env.readonly,
      roleGuard: env.readonlyRoleGuard,
      statementTimeoutMs: env.requestTimeout * 1000,
      connectionTimeoutMs: env.connectionTimeout * 1000,
    });
  }

  private resolveAll(): void {
    this.environments = new Map(this.raw.environments.map((entry) => [entry.name, this.normalize(this.secrets.resolveObject(entry))]));
  }

  private async refreshSecrets(): Promise<void> {
    try {
      if (await this.secrets.refreshProviders()) this.resolveAll();
    } catch (error) {
      console.error(`Secret refresh failed, keeping the current settings: ${(error as Error).message}`);
    }
  }

  private normalize(env: EnvironmentInput): EnvironmentConfig {
    const fail = (message: string): never => {
      throw new Error(`Environment '${env.name ?? "(unnamed)"}': ${message}`);
    };
    for (const field of ["name", "server", "database", "username"] as const) {
      if (typeof env[field] !== "string" || !env[field].trim()) fail(`'${field}' is required.`);
    }
    for (const field of ["readonly", "readonlyRoleGuard", "requireApproval"] as const) {
      if (env[field] !== undefined && typeof env[field] !== "boolean") fail(`'${field}' must be true or false, without quotes.`);
    }
    const oneOf = (field: "sslMode" | "tier" | "accessLevel" | "auditLevel", values: readonly string[]) => {
      if (env[field] !== undefined && !values.includes(env[field])) fail(`'${field}' must be one of: ${values.join(", ")}.`);
    };
    oneOf("sslMode", SSL_MODES);
    oneOf("tier", TIERS);
    oneOf("accessLevel", ["database", "server"]);
    oneOf("auditLevel", ["none", "basic", "verbose"]);
    for (const field of ["port", "connectionTimeout", "requestTimeout", "maxRowsDefault"] as const) {
      if (env[field] !== undefined && (!Number.isInteger(env[field]) || env[field] < 1)) fail(`'${field}' must be a positive whole number.`);
    }
    for (const field of ["allowedTools", "deniedTools", "allowedSchemas", "deniedSchemas", "deniedDatabases"] as const) {
      if (env[field] !== undefined && !isTextList(env[field])) fail(`'${field}' must be a list of text values.`);
    }
    if (env.allowedDatabases !== undefined && env.allowedDatabases !== "*" && !isTextList(env.allowedDatabases)) fail(`'allowedDatabases' must be "*" or a list.`);
    for (const field of ["allowedColumns", "deniedColumns"] as const) {
      if (env[field] !== undefined && !Object.values(env[field]).every(isTextList)) fail(`'${field}' must map table patterns to lists of columns.`);
    }

    if (env.sslRootCert && env.sslMode !== "verify-full") fail("'sslRootCert' only works with sslMode 'verify-full'.");
    if (env.sslRootCert && !existsSync(env.sslRootCert)) fail(`'sslRootCert' file not found: ${env.sslRootCert}.`);

    // An environment can lower the server's tier but never raise it.
    const tier = TIERS[Math.min(TIERS.indexOf(env.tier ?? this.serverTier), TIERS.indexOf(this.serverTier))];
    return {
      ...env,
      tier,
      port: env.port ?? 5432,
      sslMode: env.sslMode ?? (isLocalHost(env.server) ? "disable" : "require"),
      readonly: tier === "reader" || env.readonly !== false,
      readonlyRoleGuard: env.readonlyRoleGuard !== false,
      accessLevel: env.accessLevel ?? "database",
      connectionTimeout: env.connectionTimeout ?? 30,
      requestTimeout: env.requestTimeout ?? 120,
    };
  }
}

const isTextList = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "");

const NAME = "ENVIRONMENTS_CONFIG_PATH";

export async function loadEnvironments(vars: NodeJS.ProcessEnv): Promise<EnvironmentManager> {
  const tier = (vars.MCP_TIER ?? "admin") as TierLevel;
  if (!TIERS.includes(tier)) throw new Error(`MCP_TIER must be one of: ${TIERS.join(", ")}.`);

  const raw: EnvironmentsConfig = vars[NAME] ? JSON.parse(readFileSync(vars[NAME], "utf8")) : { environments: [fromVars(vars)] };
  const secrets = raw.secrets ?? (vars.DOTENV_PATH ? { providers: [{ type: "env" }, { type: "dotenv", path: vars.DOTENV_PATH }] } : undefined);
  return new EnvironmentManager(raw, await createSecretResolver(secrets), tier);
}

function fromVars(vars: NodeJS.ProcessEnv): EnvironmentInput {
  if (!vars.PGHOST || !vars.PGDATABASE || !vars.PGUSER) throw new Error(`Set PGHOST, PGDATABASE and PGUSER, or ${NAME}.`);
  const flag = (name: string) => {
    const value = vars[name]?.toLowerCase();
    if (value !== undefined && value !== "true" && value !== "false") throw new Error(`${name} must be true or false.`);
    return value === undefined ? undefined : value === "true";
  };
  const number = (name: string) => (vars[name] ? Number(vars[name]) : undefined);
  return {
    name: "default",
    server: vars.PGHOST,
    port: number("PGPORT"),
    database: vars.PGDATABASE,
    username: vars.PGUSER,
    password: vars.PGPASSWORD,
    sslMode: vars.PGSSLMODE as DbConfig["sslMode"] | undefined,
    sslRootCert: vars.PGSSLROOTCERT,
    connectionTimeout: number("CONNECTION_TIMEOUT"),
    requestTimeout: number("REQUEST_TIMEOUT"),
    readonly: flag("READONLY"),
    readonlyRoleGuard: flag("READONLY_ROLE_GUARD"),
  };
}
