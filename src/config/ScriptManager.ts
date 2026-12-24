import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { ToolError } from "../errors.js";
import type { TierLevel } from "./EnvironmentManager.js";

export interface ScriptParameter {
  name: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
}

export interface Script {
  name: string;
  description: string;
  file: string;
  parameters?: ScriptParameter[];
  allowedEnvironments?: string[];
  deniedEnvironments?: string[];
  tier?: TierLevel;
  requiresApproval?: boolean;
  /** Runs on the read-only path even where writing is allowed. It never grants anything. */
  readonly?: boolean;
  sql: string;
}

export class ScriptManager {
  readonly scripts: Script[] = [];

  constructor(readonly path?: string) {
    if (!path) return;
    const root = resolve(path);
    const manifest = JSON.parse(readFileSync(join(root, "scripts.json"), "utf8"));
    this.scripts = manifest.scripts.map((script: Script) => {
      const file = resolve(root, script.file);
      if (!file.startsWith(root + sep)) throw new Error(`Script '${script.name}' points outside the scripts directory.`);
      return { ...script, sql: readFileSync(file, "utf8") };
    });
  }

  get(name: string): Script {
    const script = this.scripts.find((s) => s.name === name);
    if (!script) throw new ToolError("SCRIPT_NOT_FOUND", `Script '${name}' not found. Available: ${this.scripts.map((s) => s.name).join(", ") || "none"}.`);
    return script;
  }
}

export function isScriptAllowed(script: Script, environment: string): boolean {
  if (script.deniedEnvironments?.includes(environment)) return false;
  return !script.allowedEnvironments?.length || script.allowedEnvironments.includes(environment);
}

/** Turns the declared @name parameters into $1, $2. Text inside quotes and comments is left alone. */
export function bindScript(script: Script, given: Record<string, unknown>): { sql: string; params: unknown[] } {
  const declared = new Map((script.parameters ?? []).map((p) => [p.name, p]));
  const unknown = Object.keys(given).filter((name) => !declared.has(name));
  if (unknown.length > 0) throw new ToolError("PARAMETER_ERROR", `Unknown parameter: ${unknown.join(", ")}.`);
  for (const p of declared.values()) {
    const value = given[p.name] ?? p.default;
    if (value === undefined && p.required) throw new ToolError("PARAMETER_ERROR", `Parameter '${p.name}' is required.`);
    if (value !== undefined && typeof value !== p.type) throw new ToolError("PARAMETER_ERROR", `Parameter '${p.name}' must be a ${p.type}.`);
  }

  const params: unknown[] = [];
  const positions = new Map<string, number>();
  const sql = script.sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|@(\w+)/g, (match, name?: string) => {
    const parameter = name && declared.get(name);
    if (!parameter) return match;
    if (!positions.has(parameter.name)) positions.set(parameter.name, params.push(given[parameter.name] ?? parameter.default ?? null));
    return `$${positions.get(parameter.name)}`;
  });
  return { sql, params };
}
