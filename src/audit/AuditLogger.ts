import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AuditSink } from "./sinks/AuditSink.js";
import { FileSink } from "./sinks/FileSink.js";

export type AuditLevel = "none" | "basic" | "verbose";

export interface AuditLogEntry {
  timestamp: string;
  toolName: string;
  environment?: string;
  arguments?: Record<string, any>;
  result?: {
    success: boolean;
    recordCount?: number;
    error?: string;
    data?: any; // Only included in verbose mode
  };
  durationMs?: number;
  sessionId?: string;
  userId?: string;
}

export class AuditLogger {
  private readonly logFilePath: string;
  private readonly enabled: boolean;
  private readonly redactSensitiveData: boolean;

  /** environment name → sinks. Key "*" is global/default. */
  private sinks: Map<string, AuditSink[]> | undefined;
  private sinksConfigured = false;

  constructor() {
    // Read config from env vars
    const logPath = process.env.AUDIT_LOG_PATH;
    this.enabled = process.env.AUDIT_LOGGING !== "false"; // Enabled by default
    this.redactSensitiveData = process.env.AUDIT_REDACT_SENSITIVE !== "false"; // Redact by default

    if (this.enabled && logPath) {
      this.logFilePath = path.resolve(logPath);
      this.ensureLogDirectory();
    } else if (this.enabled) {
      // MCP clients may start the server in "/", where a relative path cannot be written.
      this.logFilePath = path.join(os.homedir(), ".pg-mcp-server", "audit.jsonl");
      this.ensureLogDirectory();
    } else {
      this.logFilePath = "";
    }
  }

  /**
   * Configure audit sinks for dispatching log entries.
   * Once called, log entries are routed to sinks instead of direct file writes.
   *
   * @param globalSinks - Default sinks used when an environment has no specific sinks
   * @param perEnvSinks - Environment-specific sinks (environment name → sink array)
   */
  configureSinks(globalSinks: AuditSink[], perEnvSinks: Map<string, AuditSink[]>): void {
    this.sinks = new Map();
    this.sinks.set("*", globalSinks);
    for (const [envName, envSinks] of perEnvSinks) {
      this.sinks.set(envName, envSinks);
    }
    this.sinksConfigured = true;
  }

  private ensureLogDirectory() {
    if (!this.logFilePath) return;

    const dir = path.dirname(this.logFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private redact(input: any): any {
    if (!this.redactSensitiveData) {
      return input;
    }

    const sensitiveKeys = ["password", "secret", "token", "key", "authorization", "auth", "credential"];
    const isSensitive = (name: string) => sensitiveKeys.some((sensitive) => name.toLowerCase().includes(sensitive));
    const redact = (value: any, name = ""): any => {
      if (isSensitive(name)) return "[REDACTED]";
      if (typeof value === "string") return value.length > 500 ? value.substring(0, 500) + "... [TRUNCATED]" : value;
      if (Array.isArray(value)) return value.map((item) => redact(item));
      if (value && typeof value === "object") {
        // In a filter, { column: "token", value: "..." }, the name of the value is in 'column'.
        const nameOf = (key: string) => (key === "value" && typeof value.column === "string" && isSensitive(value.column) ? value.column : key);
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, nameOf(key))]));
      }
      return value;
    };
    return redact(input);
  }

  /**
   * Get the sink array for a given environment name.
   * Falls back to global sinks ("*") if no environment-specific sinks are configured.
   */
  private getSinksForEnvironment(environment?: string): AuditSink[] | undefined {
    if (!this.sinks) return undefined;
    if (environment && this.sinks.has(environment)) {
      return this.sinks.get(environment);
    }
    return this.sinks.get("*");
  }

  log(entry: AuditLogEntry): void {
    if (!this.enabled) {
      return;
    }

    try {
      const logEntry = {
        ...entry,
        arguments: entry.arguments ? this.redact(entry.arguments) : undefined,
      };

      // If sinks are configured, dispatch to the appropriate sinks
      if (this.sinksConfigured) {
        const sinks = this.getSinksForEnvironment(logEntry.environment);
        if (sinks) {
          for (const sink of sinks) {
            try {
              const result = sink.send(logEntry);
              // If send returns a promise, catch errors without blocking
              if (result && typeof (result as Promise<void>).catch === "function") {
                (result as Promise<void>).catch((err) => {
                  console.error(`Audit sink '${sink.type}' failed:`, err);
                });
              }
            } catch (err) {
              console.error(`Audit sink '${sink.type}' failed:`, err);
            }
          }
        }
        return;
      }

      // Legacy behavior: direct file write when no sinks configured
      if (!this.logFilePath) return;
      const logLine = JSON.stringify(logEntry) + "\n";
      fs.appendFileSync(this.logFilePath, logLine, { encoding: "utf-8", mode: 0o600 });
    } catch (error) {
      console.error("Failed to write audit log:", error);
    }
  }

  logToolInvocation(
    toolName: string,
    args: any,
    result: any,
    durationMs: number,
    options?: {
      sessionId?: string;
      userId?: string;
      environment?: string;
      auditLevel?: AuditLevel;
    }
  ): void {
    const auditLevel = options?.auditLevel ?? "basic";

    // Skip logging entirely for 'none' level
    if (auditLevel === "none") {
      return;
    }

    // Basic level: minimal info (tool name, success, timing, environment)
    if (auditLevel === "basic") {
      const entry: AuditLogEntry = {
        timestamp: new Date().toISOString(),
        toolName,
        environment: options?.environment,
        result: {
          success: result?.success ?? false,
          recordCount: result?.recordCount ?? result?.rowsAffected,
          error: result?.error,
        },
        durationMs: Math.round(durationMs),
        sessionId: options?.sessionId,
        userId: options?.userId,
      };
      this.log(entry);
      return;
    }

    // Verbose level: full arguments and result data
    const entry: AuditLogEntry = {
      timestamp: new Date().toISOString(),
      toolName,
      environment: options?.environment,
      arguments: args || {},
      result: {
        success: result?.success ?? false,
        recordCount: result?.recordCount ?? result?.rowsAffected,
        error: result?.error,
        data: this.truncateResultData(result?.data),
      },
      durationMs: Math.round(durationMs),
      sessionId: options?.sessionId,
      userId: options?.userId,
    };

    this.log(entry);
  }

  /**
   * Flush all buffered entries in batching sinks.
   */
  async flush(): Promise<void> {
    if (!this.sinks) return;
    const promises: Promise<void>[] = [];
    const seen = new Set<AuditSink>();
    for (const sinkList of this.sinks.values()) {
      for (const sink of sinkList) {
        if (!seen.has(sink) && sink.flush) {
          seen.add(sink);
          promises.push(sink.flush().catch((err) => {
            console.error(`Audit sink '${sink.type}' flush failed:`, err);
          }));
        }
      }
    }
    await Promise.all(promises);
  }

  /**
   * Close all sinks and release resources.
   */
  async close(): Promise<void> {
    if (!this.sinks) return;
    const promises: Promise<void>[] = [];
    const seen = new Set<AuditSink>();
    for (const sinkList of this.sinks.values()) {
      for (const sink of sinkList) {
        if (!seen.has(sink) && sink.close) {
          seen.add(sink);
          promises.push(sink.close().catch((err) => {
            console.error(`Audit sink '${sink.type}' close failed:`, err);
          }));
        }
      }
    }
    await Promise.all(promises);
  }

  /**
   * Redact and truncate result data for verbose logging to prevent huge log entries
   */
  private truncateResultData(data: any): any {
    if (!data) return undefined;

    // If it's an array, limit to first 10 items
    if (Array.isArray(data)) {
      if (data.length > 10) {
        return {
          _truncated: true,
          _totalCount: data.length,
          items: this.redact(data.slice(0, 10)),
        };
      }
      return this.redact(data);
    }

    // If it's a large object (stringified > 10KB), truncate
    const redacted = this.redact(data);
    const stringified = JSON.stringify(redacted);
    if (stringified.length > 10000) {
      return {
        _truncated: true,
        _originalSize: stringified.length,
        preview: stringified.substring(0, 1000) + "...",
      };
    }

    return redacted;
  }
}
