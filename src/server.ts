import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AuditLogger } from "./audit/AuditLogger.js";
import { TIERS, type EnvironmentConfig, type EnvironmentManager } from "./config/EnvironmentManager.js";
import type { ScriptManager } from "./config/ScriptManager.js";
import { ReadOnlyError } from "./db/Db.js";
import { UnsafeRoleError } from "./db/roleGuard.js";
import { ToolError } from "./errors.js";
import { environmentTools } from "./tools/environment.js";
import { inspectTools } from "./tools/inspect.js";
import { profileTools } from "./tools/profile.js";
import { queryTools } from "./tools/query.js";
import { schemaTools } from "./tools/schema.js";
import { scriptTools } from "./tools/scripts.js";
import type { McpTool, ToolResult } from "./tools/tool.js";
import { batchTransactionTools, explicitTransactionTools, writeTools } from "./tools/write.js";
import { TransactionManager } from "./transactions/TransactionManager.js";

export interface AppOptions {
  envs: EnvironmentManager;
  scripts: ScriptManager;
  audit: Pick<AuditLogger, "logToolInvocation">;
  version: string;
  transactionMode?: string;
}

const TRANSACTION_TOOLS: Record<string, McpTool[]> = { explicit: explicitTransactionTools, batch: batchTransactionTools, none: [] };

export class App {
  readonly tools: McpTool[];
  private readonly transactions = new TransactionManager();
  private readonly sessionId = randomUUID();

  constructor(private readonly options: AppOptions) {
    const transactionTools = TRANSACTION_TOOLS[options.transactionMode ?? "explicit"];
    if (!transactionTools) throw new Error("TRANSACTION_MODE must be explicit, batch or none.");
    const environments = options.envs.list();
    const all = [...queryTools, ...schemaTools, ...profileTools, ...inspectTools, ...environmentTools, ...scriptTools, ...writeTools, ...transactionTools];
    // Offer a tool only if some environment could run it.
    this.tools = all.filter((tool) => environments.some((env) => TIERS.indexOf(tool.tier) <= TIERS.indexOf(env.tier) && !(tool.mutates && env.readonly)));
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const started = Date.now();
    let env: EnvironmentConfig | undefined;
    let result: ToolResult;
    try {
      env = this.options.envs.get(args.environment as string | undefined);
      const tool = this.tools.find((t) => t.name === name);
      if (!tool) throw new ToolError("UNKNOWN_TOOL", `Unknown tool, or not available here: ${name}`);
      authorize(tool, env, args);
      const { envs, scripts, version } = this.options;
      result = await tool.run(args, { env, envs, scripts, version, transactions: this.transactions, db: envs.getDb(env, args.database as string | undefined) });
    } catch (error) {
      result = toFailure(error);
    }
    this.options.audit.logToolInvocation(name, args, result, Date.now() - started, { sessionId: this.sessionId, environment: env?.name, auditLevel: env?.auditLevel });
    return result;
  }
}

function authorize(tool: McpTool, env: EnvironmentConfig, args: Record<string, unknown>): void {
  if (env.deniedTools?.includes(tool.name) || (env.allowedTools?.length && !env.allowedTools.includes(tool.name))) {
    throw new ToolError("TOOL_NOT_ALLOWED", `'${tool.name}' is not allowed in environment '${env.name}'.`);
  }
  if (tool.mutates && env.readonly) throw new ToolError("ENVIRONMENT_READONLY", `Environment '${env.name}' is read-only.`);
  if (TIERS.indexOf(tool.tier) > TIERS.indexOf(env.tier)) throw new ToolError("INSUFFICIENT_TIER", `'${tool.name}' needs tier '${tool.tier}' in environment '${env.name}'.`);
  // Ignoring it would run the tool against the wrong database.
  if (args.database !== undefined && !("database" in tool.inputSchema.properties)) throw new ToolError("INVALID_REQUEST", `'${tool.name}' does not take a 'database'.`);
  if (tool.mutates && env.requireApproval && args.confirm !== true) {
    throw new ToolError("CONFIRMATION_REQUIRED", `Environment '${env.name}' needs approval for '${tool.name}'. Review the arguments, then call again with confirm: true.`);
  }
}

const HINTS: Record<string, string> = {
  ECONNREFUSED: "Check the host and port, and that PostgreSQL is running.",
  ENOTFOUND: "The host name could not be found.",
  ETIMEDOUT: "The server did not answer. Check the network, VPN and firewall.",
  "28P01": "The username or password is wrong.",
  "28000": "The server refused this login. Check pg_hba.conf.",
  "3D000": "The database does not exist.",
  "42501": "The role lacks this privilege.",
  "57014": "The query took too long. Narrow it, or raise requestTimeout.",
};

function toFailure(error: unknown): ToolResult {
  const { message, code } = error as { message?: string; code?: string };
  if (error instanceof ToolError) return { success: false, error: error.code, message: error.message };
  if (error instanceof ReadOnlyError) return { success: false, error: "ENVIRONMENT_READONLY", message };
  if (error instanceof UnsafeRoleError) return { success: false, error: "UNSAFE_ROLE", message };
  const hint = message?.includes("does not support SSL")
    ? "Set PGSSLMODE=disable (or sslMode) only if you accept an unencrypted connection."
    : message?.includes("Query read timeout")
      ? "The server stopped answering. Check the network and VPN. If this was a write or a commit, look at the data first: it may still have been applied."
      : HINTS[code ?? ""];
  return { success: false, error: "QUERY_FAILED", message: message || String(error), code, hint };
}

export function createMcpServer(app: App, version: string): Server {
  const server = new Server({ name: "pg-mcp-server", version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: app.tools.map(({ name, description, inputSchema, mutates }) => ({
      name,
      description,
      inputSchema: { ...inputSchema, properties: mutates ? { confirm: { type: "boolean", description: "Approval, when the environment asks for it." }, ...inputSchema.properties } : inputSchema.properties },
      annotations: { readOnlyHint: !mutates && name !== "run_script", destructiveHint: mutates },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const result = await app.call(params.name, params.arguments);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: !result.success && result.error !== "CONFIRMATION_REQUIRED" };
  });
  return server;
}
