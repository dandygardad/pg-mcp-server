import * as fs from "fs";
import * as path from "path";

export interface SecretProvider {
  type: string;
  resolve(name: string): string | undefined;
  initialize?(): Promise<void>;
  /** Re-fetch secrets from the backing store. Returns true if any values changed. */
  refresh?(): Promise<boolean>;
  /** TTL in seconds. If set, the provider's cache expires after this duration. */
  ttlSeconds?: number;
  /** Timestamp of last successful initialization or refresh. */
  lastRefreshedAt?: number;
}

export interface SecretProviderConfig {
  type: string;
  path?: string;
  directory?: string;
  // HashiCorp Vault
  address?: string;
  token?: string;
  vaultPath?: string;
  // Common: explicit list of secrets to pre-fetch
  secrets?: string[];
  // TTL: how long cached secrets remain valid (seconds). 0 or omitted = no expiry.
  ttlSeconds?: number;
  [key: string]: any;
}

export interface SecretsConfig {
  providers: SecretProviderConfig[];
}

/**
 * Resolves secrets from environment variables.
 */
class EnvProvider implements SecretProvider {
  type = "env";

  resolve(name: string): string | undefined {
    return process.env[name];
  }
}

/**
 * Resolves secrets from a .env file at an explicit absolute path.
 * Parses key=value lines, caches in memory.
 */
class DotenvProvider implements SecretProvider {
  type = "dotenv";
  private readonly cache: Map<string, string>;

  constructor(filePath: string) {
    this.cache = new Map();
    this.loadFile(filePath);
  }

  private loadFile(filePath: string): void {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        // Skip empty lines and comments
        if (!trimmed || trimmed.startsWith("#")) continue;

        const eqIndex = trimmed.indexOf("=");
        if (eqIndex === -1) continue;

        const key = trimmed.substring(0, eqIndex).trim();
        let value = trimmed.substring(eqIndex + 1).trim();

        // Strip surrounding quotes (single or double)
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }

        if (key) {
          this.cache.set(key, value);
        }
      }
      console.error(`Loaded ${this.cache.size} secret(s) from dotenv file: ${filePath}`);
    } catch (error) {
      console.warn(`Failed to read dotenv file at ${filePath}: ${error}`);
    }
  }

  resolve(name: string): string | undefined {
    return this.cache.get(name);
  }
}

/**
 * Resolves secrets by reading individual files from a directory.
 * Looks for a file named `NAME` inside the configured directory.
 */
class FileProvider implements SecretProvider {
  type = "file";
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  resolve(name: string): string | undefined {
    // Prevent path traversal
    const safeName = path.basename(name);
    if (safeName !== name) {
      console.warn(`Secret name '${name}' contains path separators — rejected for safety`);
      return undefined;
    }

    const filePath = path.join(this.directory, safeName);
    try {
      return fs.readFileSync(filePath, "utf-8").trim();
    } catch {
      return undefined;
    }
  }
}

/**
 * Resolves secrets from HashiCorp Vault (KV v2 engine).
 * Pre-fetches configured secrets during initialize() via the Vault HTTP API.
 * No external dependencies — uses Node's built-in fetch (Node 18+).
 */
class HashiCorpVaultProvider implements SecretProvider {
  type = "hashicorp-vault";
  ttlSeconds?: number;
  lastRefreshedAt?: number;
  private cache = new Map<string, string>();
  private readonly address: string;
  private readonly vaultPath: string;
  private readonly token: string;
  private readonly secretNames?: string[];

  constructor(config: { address: string; token?: string; path: string; secrets?: string[]; ttlSeconds?: number }) {
    this.address = config.address.replace(/\/+$/, ""); // strip trailing slash
    this.vaultPath = config.path;
    this.secretNames = config.secrets;
    this.ttlSeconds = config.ttlSeconds;

    // Resolve token: config > VAULT_TOKEN env > ~/.vault-token file
    this.token = config.token || process.env.VAULT_TOKEN || "";
    if (!this.token) {
      try {
        const homeDir = process.env.HOME || process.env.USERPROFILE || "";
        const tokenPath = path.join(homeDir, ".vault-token");
        this.token = fs.readFileSync(tokenPath, "utf-8").trim();
      } catch {
        // Token will be empty — initialize() will fail with a clear error
      }
    }
  }

  async initialize(): Promise<void> {
    if (!this.token) {
      throw new Error(
        "[hashicorp-vault] No Vault token found. Provide 'token' in config, " +
        "set VAULT_TOKEN env var, or create ~/.vault-token"
      );
    }
    await this.fetchSecrets();
  }

  async refresh(): Promise<boolean> {
    const oldCache = new Map(this.cache);
    await this.fetchSecrets();
    if (oldCache.size !== this.cache.size) return true;
    for (const [key, value] of this.cache) {
      if (oldCache.get(key) !== value) return true;
    }
    return false;
  }

  private async fetchSecrets(): Promise<void> {
    try {
      const url = `${this.address}/v1/${this.vaultPath}`;
      const response = await fetch(url, {
        headers: {
          "X-Vault-Token": this.token,
        },
      });

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`HTTP ${response.status}: ${body}`);
      }

      const json = await response.json() as any;
      const secretData: Record<string, any> = json.data?.data ?? json.data ?? {};
      const newCache = new Map<string, string>();

      if (this.secretNames && this.secretNames.length > 0) {
        for (const name of this.secretNames) {
          const value = secretData[name];
          if (value !== undefined) {
            newCache.set(name, String(value));
          } else {
            console.warn(`[hashicorp-vault] Secret '${name}' not found at path '${this.vaultPath}'`);
          }
        }
      } else {
        for (const [key, value] of Object.entries(secretData)) {
          newCache.set(key, String(value));
        }
      }

      this.cache = newCache;
      this.lastRefreshedAt = Date.now();
      console.error(`[hashicorp-vault] Loaded ${this.cache.size} secret(s) from ${this.address}`);
    } catch (error: any) {
      console.error(`[hashicorp-vault] Failed to fetch secrets: ${error.message}`);
      throw error;
    }
  }

  resolve(name: string): string | undefined {
    return this.cache.get(name);
  }
}

/**
 * Resolves ${secret:NAME} placeholders by querying an ordered list of providers.
 * First provider to return a value wins.
 */
export class SecretResolver {
  private readonly providers: SecretProvider[];

  constructor(providers: SecretProvider[]) {
    this.providers = providers;
  }

  /**
   * Resolve a single secret by name, trying each provider in order.
   */
  resolve(name: string): string | undefined {
    for (const provider of this.providers) {
      const value = provider.resolve(name);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /**
   * Replace all ${secret:NAME} placeholders in a string.
   */
  resolveString(value: string | undefined): string | undefined {
    if (!value) return value;

    const secretPattern = /\$\{secret:([^}]+)\}/g;
    return value.replace(secretPattern, (match, secretName) => {
      const resolved = this.resolve(secretName);
      if (resolved === undefined) {
        console.warn(`Secret '${secretName}' not found in any configured provider`);
        return match;
      }
      return resolved;
    });
  }

  /**
   * Recursively resolve secret placeholders in all string values of an object.
   */
  resolveObject<T extends Record<string, any>>(config: T): T {
    const resolved = { ...config };
    for (const [key, value] of Object.entries(resolved)) {
      if (typeof value === "string") {
        (resolved as any)[key] = this.resolveString(value);
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        (resolved as any)[key] = this.resolveObject(value);
      }
    }
    return resolved;
  }

  /**
   * Extract all ${secret:NAME} references from a string.
   */
  static extractSecretNames(value: string): string[] {
    const names: string[] = [];
    const pattern = /\$\{secret:([^}]+)\}/g;
    let match;
    while ((match = pattern.exec(value)) !== null) {
      names.push(match[1]);
    }
    return names;
  }

  /**
   * Check which secret names are resolvable and which are not.
   */
  checkResolvability(names: string[]): { resolved: string[]; unresolved: string[] } {
    const resolved: string[] = [];
    const unresolved: string[] = [];
    for (const name of names) {
      if (this.resolve(name) !== undefined) {
        resolved.push(name);
      } else {
        unresolved.push(name);
      }
    }
    return { resolved, unresolved };
  }

  /**
   * Refresh any providers whose TTL has expired.
   * Returns true if any secret values changed (callers should re-resolve configs).
   */
  async refreshProviders(): Promise<boolean> {
    let anyChanged = false;
    const now = Date.now();

    for (const provider of this.providers) {
      if (!provider.refresh || !provider.ttlSeconds) continue;

      const elapsed = provider.lastRefreshedAt
        ? (now - provider.lastRefreshedAt) / 1000
        : Infinity;

      if (elapsed >= provider.ttlSeconds) {
        try {
          const changed = await provider.refresh();
          if (changed) {
            console.error(`[secret-refresh] Provider '${provider.type}' returned updated secrets`);
            anyChanged = true;
          }
        } catch (error: any) {
          // Log but don't throw — stale secrets are better than crashing
          console.error(`[secret-refresh] Failed to refresh '${provider.type}': ${error.message}`);
        }
      }
    }

    return anyChanged;
  }

  /**
   * Returns the shortest TTL among all providers that have one, or undefined if none.
   */
  get shortestTtlSeconds(): number | undefined {
    let shortest: number | undefined;
    for (const provider of this.providers) {
      if (provider.ttlSeconds && provider.ttlSeconds > 0) {
        if (shortest === undefined || provider.ttlSeconds < shortest) {
          shortest = provider.ttlSeconds;
        }
      }
    }
    return shortest;
  }

  get providerCount(): number {
    return this.providers.length;
  }

  get providerTypes(): string[] {
    return this.providers.map((p) => p.type);
  }
}

/**
 * Create a SecretResolver from configuration.
 * Defaults to [{ type: "env" }] if no config provided.
 * Now async to support vault providers that need initialization.
 */
export async function createSecretResolver(config?: SecretsConfig): Promise<SecretResolver> {
  const providerConfigs = config?.providers ?? [{ type: "env" }];
  const providers: SecretProvider[] = [];

  for (const pc of providerConfigs) {
    switch (pc.type) {
      case "env":
        providers.push(new EnvProvider());
        break;

      case "dotenv":
        if (!pc.path) {
          console.warn("Dotenv provider requires a 'path' — skipping");
          break;
        }
        providers.push(new DotenvProvider(pc.path));
        break;

      case "file":
        if (!pc.directory) {
          console.warn("File provider requires a 'directory' — skipping");
          break;
        }
        providers.push(new FileProvider(pc.directory));
        break;

      case "hashicorp-vault": {
        if (!pc.address) {
          console.warn("HashiCorp Vault provider requires 'address' — skipping");
          break;
        }
        if (!pc.vaultPath) {
          console.warn("HashiCorp Vault provider requires 'vaultPath' — skipping");
          break;
        }
        providers.push(new HashiCorpVaultProvider({
          address: pc.address,
          token: pc.token,
          path: pc.vaultPath,
          secrets: pc.secrets,
          ttlSeconds: pc.ttlSeconds,
        }));
        break;
      }

      default:
        throw new Error(`Unknown secret provider type '${pc.type}'. Use env, dotenv, file or hashicorp-vault.`);
    }
  }

  // If no providers were successfully created, fall back to env
  if (providers.length === 0) {
    providers.push(new EnvProvider());
  }

  // Initialize any providers that need async setup (vault providers)
  for (const provider of providers) {
    if (provider.initialize) {
      await provider.initialize();
    }
  }

  return new SecretResolver(providers);
}
