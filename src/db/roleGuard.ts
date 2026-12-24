import type { Query } from "./Db.js";

export class UnsafeRoleError extends Error {}

const SQL = `
-- A query can switch to any role this one is a member of, so those roles count as well.
WITH reachable AS (
  SELECT g.oid, g.rolname::text AS name, g.rolsuper FROM pg_catalog.pg_roles g WHERE pg_catalog.pg_has_role(current_user, g.oid, 'MEMBER')
)
SELECT r.rolname, r.rolsuper,
  ARRAY(SELECT name FROM reachable WHERE rolsuper) AS superusers,
  ARRAY(SELECT name FROM reachable WHERE name IN ('pg_write_server_files', 'pg_execute_server_program')) AS groups,
  ARRAY(SELECT p.oid::pg_catalog.regprocedure::text
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
        WHERE (p.proname LIKE 'dblink%' OR p.proname IN ('lo_export', 'pg_file_write', 'pg_file_rename', 'pg_file_unlink') OR (NOT l.lanpltrusted AND l.lanname NOT IN ('internal', 'c')))
          AND EXISTS (SELECT 1 FROM reachable WHERE pg_catalog.has_function_privilege(reachable.oid, p.oid, 'EXECUTE'))
        LIMIT 5) AS functions
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;

/** Why this role could write from inside a READ ONLY transaction. Empty means it cannot. */
export async function findRoleRisks(q: Query): Promise<string[]> {
  const { rows } = await q(SQL);
  const role = rows[0];
  if (role.rolsuper) return [`role "${role.rolname}" is a superuser`];
  return [
    ...role.superusers.map((s: string) => `role "${role.rolname}" can become the superuser "${s}"`),
    ...role.groups.map((g: string) => `role "${role.rolname}" is a member of ${g}`),
    ...role.functions.map((f: string) => `role "${role.rolname}" can execute ${f}`),
  ];
}

export async function assertSafeRole(q: Query): Promise<void> {
  const risks = await findRoleRisks(q);
  if (risks.length > 0) {
    throw new UnsafeRoleError(
      `Refusing read-only access: ${risks.join("; ")}. This can write outside a READ ONLY transaction. ` +
        `Use a restricted role, or have the server owner set READONLY_ROLE_GUARD=false.`,
    );
  }
}
