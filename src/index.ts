#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLogger } from "./audit/AuditLogger.js";
import { createAuditSink, FileSink, type AuditSinkConfig } from "./audit/sinks/index.js";
import { loadEnvironments, type EnvironmentManager } from "./config/EnvironmentManager.js";
import { ScriptManager } from "./config/ScriptManager.js";
import { App, createMcpServer } from "./server.js";

function createAudit(envs: EnvironmentManager): AuditLogger {
  const audit = new AuditLogger();
  if (process.env.AUDIT_LOGGING === "false") return audit;
  const build = (configs: AuditSinkConfig[] = []) => configs.map((config) => createAuditSink(envs.secrets.resolveObject(config)));
  const global = build(envs.raw.auditSinks);
  const perEnvironment = new Map(envs.raw.environments.filter((env) => env.auditSinks?.length).map((env) => [env.name, build(env.auditSinks)]));
  audit.configureSinks(global.length ? global : [new FileSink(process.env.AUDIT_LOG_PATH)], perEnvironment);
  return audit;
}

async function main(): Promise<void> {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const envs = await loadEnvironments(process.env);
  const audit = createAudit(envs);
  const app = new App({ envs, scripts: new ScriptManager(process.env.SCRIPTS_PATH ?? envs.raw.scriptsPath), audit, version, transactionMode: process.env.TRANSACTION_MODE });
  await createMcpServer(app, version).connect(new StdioServerTransport());

  const stop = async () => {
    await audit.close();
    process.exit(0);
  };
  process.stdin.on("end", stop);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  for (const env of envs.list()) console.error(`${env.name}: ${env.readonly ? "read-only" : "WRITABLE"}`);
}

main().catch((error) => {
  console.error(`pg-mcp-server could not start: ${error.message}`);
  process.exit(1);
});
