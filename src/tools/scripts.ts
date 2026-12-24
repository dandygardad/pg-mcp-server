import { TIERS } from "../config/EnvironmentManager.js";
import { bindScript, isScriptAllowed } from "../config/ScriptManager.js";
import { ToolError } from "../errors.js";
import { assertSqlAllowed } from "../security/accessPolicy.js";
import { rowLimit } from "./query.js";
import { flag, schema, text, type McpTool } from "./tool.js";
import { write } from "./write.js";

const listScripts: McpTool = {
  name: "list_scripts",
  description: "Lists the approved SQL scripts that run_script can run in an environment.",
  tier: "reader",
  mutates: false,
  inputSchema: schema({}),
  async run(_args, { scripts, env }) {
    if (!scripts.path) return { success: true, message: "No scripts are configured. Set SCRIPTS_PATH or scriptsPath.", scripts: [] };
    const available = scripts.scripts.filter((script) => isScriptAllowed(script, env.name) && TIERS.indexOf(script.tier ?? "reader") <= TIERS.indexOf(env.tier));
    return { success: true, scripts: available.map(({ sql, file, allowedEnvironments, deniedEnvironments, ...script }) => script) };
  },
};

const runScript: McpTool = {
  name: "run_script",
  description: "Runs an approved SQL script with parameters. In a read-only environment only a single SELECT can run.",
  tier: "reader",
  mutates: false,
  inputSchema: schema(
    {
      scriptName: text("Name from list_scripts."),
      parameters: { type: "object", description: "Parameter values by name.", additionalProperties: true },
      preview: flag("Show the SQL and parameters without running them (default false)."),
      confirm: flag("Needed for scripts that require approval."),
    },
    ["scriptName"],
  ),
  async run({ scriptName, parameters = {}, preview = false, confirm }, ctx) {
    const { env } = ctx;
    const script = ctx.scripts.get(scriptName);
    if (!isScriptAllowed(script, env.name)) throw new ToolError("SCRIPT_NOT_ALLOWED", `Script '${script.name}' may not run in '${env.name}'.`);
    if (TIERS.indexOf(script.tier ?? "reader") > TIERS.indexOf(env.tier)) throw new ToolError("INSUFFICIENT_TIER", `Script '${script.name}' needs tier '${script.tier}'.`);
    const { sql, params } = bindScript(script, parameters);
    if (preview) return { success: true, preview: true, sql, params };

    // Decided by the environment. The script's own label can only make it stricter.
    const readOnly = env.readonly || script.readonly === true;
    if ((script.requiresApproval || (env.requireApproval && !readOnly)) && confirm !== true) {
      return { success: false, error: "CONFIRMATION_REQUIRED", message: `Script '${script.name}' needs approval. Review it, then call again with confirm: true.`, sql, params };
    }
    if (readOnly) {
      const { rows, truncated } = await ctx.db.select(sql, params, rowLimit(ctx), (q) => assertSqlAllowed(env, q, sql, params));
      return { success: true, script: script.name, recordCount: rows.length, truncated, data: rows };
    }
    return write(ctx, async (q) => {
      await assertSqlAllowed(env, q, sql, params);
      const { rows, rowCount } = await q(sql, params);
      const data = rows.slice(0, rowLimit(ctx));
      return { success: true, script: script.name, rowsAffected: rowCount, recordCount: data.length, truncated: data.length < rows.length, data };
    });
  },
};

export const scriptTools = [listScripts, runScript];
