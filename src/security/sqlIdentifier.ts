import { ToolError } from "../errors.js";

/** PostgreSQL silently truncates longer names, which could then match another object. */
const MAX_IDENTIFIER_BYTES = 63;

/** Quotes an exact name, such as one read from the catalog. */
export function quoteIdent(name: string): string {
  if (Buffer.byteLength(name) > MAX_IDENTIFIER_BYTES) throw new ToolError("INVALID_REQUEST", `Names must have at most ${MAX_IDENTIFIER_BYTES} bytes: ${JSON.stringify(name)}.`);
  return `"${name.replace(/"/g, '""')}"`;
}

/** Splits `schema.table` into exact names. Dots inside double quotes do not split. */
export function parseName(raw: unknown): string[] {
  if (typeof raw !== "string") throw new ToolError("INVALID_REQUEST", "An identifier must be a string.");
  const parts = raw.trim().match(/(?:"(?:[^"]|"")*"|[^".])+|(?<=\.|^)(?=\.|$)/g) ?? [];
  if (parts.join(".") !== raw.trim()) throw new ToolError("INVALID_REQUEST", `Invalid identifier: ${raw}`);
  return parts.map((part) => {
    const name = /^"(?:[^"]|"")*"$/.test(part) ? part.slice(1, -1).replace(/""/g, '"') : part;
    if (!name || name.includes("\0") || Buffer.byteLength(name) > MAX_IDENTIFIER_BYTES) {
      throw new ToolError("INVALID_REQUEST", `Invalid identifier: ${JSON.stringify(raw)}. Names must have 1 to ${MAX_IDENTIFIER_BYTES} bytes.`);
    }
    return name;
  });
}

/** Column types are free-form DDL, so only block what could start a new statement. */
export function assertSafeTypeSpec(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || /;|--|\/\*|\*\//.test(raw)) {
    throw new ToolError("INVALID_REQUEST", "A column type must be non-empty text without ';' or comments.");
  }
  if (/[\\$]|u&/i.test(raw)) throw new ToolError("INVALID_REQUEST", "A column type must not contain backslashes, '$' or U& escapes.");
  const unquoted = raw.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, " ");
  if (/['"]/.test(unquoted)) throw new ToolError("INVALID_REQUEST", "A column type has an unmatched quote.");
  // An unmatched ")" would end the column list and let the text add table options.
  let depth = 0;
  for (const char of unquoted) {
    if (char === "(") depth++;
    if (char === ")" && --depth < 0) break;
  }
  if (depth !== 0) throw new ToolError("INVALID_REQUEST", "A column type must have matching parentheses.");
  return raw.trim();
}
