import { ToolError } from "../errors.js";
import { quoteIdent } from "./sqlIdentifier.js";

const VALUE_OPERATORS = ["=", "<>", "!=", "<", "<=", ">", ">=", "LIKE", "ILIKE"];
const NULL_OPERATORS = ["IS NULL", "IS NOT NULL"];
export const SUPPORTED_OPERATORS = [...VALUE_OPERATORS, ...NULL_OPERATORS, "IN"];

const invalid = (message: string) => new ToolError("INVALID_REQUEST", message);

/** Compiles filters into a WHERE body. Every value is appended to `params`, never put in the SQL text. */
export function buildWhereClause(filters: unknown, matchType: unknown, params: unknown[]): string {
  if (!Array.isArray(filters) || filters.length === 0) {
    throw invalid("At least one filter is required, for example { column: 'id', operator: '=', value: 1 }.");
  }
  if (matchType !== "all" && matchType !== "any") throw invalid("matchType must be 'all' or 'any'.");
  const bind = (value: unknown) => `$${params.push(value)}`;

  return filters
    .map((filter, i) => {
      const { column, operator, value } = filter ?? {};
      if (typeof column !== "string" || !column) throw invalid(`Filter ${i}: 'column' is required.`);
      if (!SUPPORTED_OPERATORS.includes(operator)) {
        throw invalid(`Filter ${i}: unsupported operator. Use one of: ${SUPPORTED_OPERATORS.join(", ")}.`);
      }
      const name = quoteIdent(column);
      if (NULL_OPERATORS.includes(operator)) return `${name} ${operator}`;
      if (operator === "IN") {
        if (!Array.isArray(value) || value.length === 0) throw invalid(`Filter ${i}: IN needs a non-empty array.`);
        return `${name} IN (${value.map(bind).join(", ")})`;
      }
      if (value === undefined || value === null) throw invalid(`Filter ${i}: '${operator}' needs a value. Use IS NULL to match nulls.`);
      return `${name} ${operator} ${bind(value)}`;
    })
    .join(matchType === "any" ? " OR " : " AND ");
}
