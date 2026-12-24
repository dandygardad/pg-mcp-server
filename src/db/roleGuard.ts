import type { Query } from "./Db.js";

export class UnsafeRoleError extends Error {}

const SQL = `
SELECT r.rolname, r.rolsuper,
  ARRAY(SELECT g.rolname::text FROM pg_catalog.pg_roles g
        WHERE g.rolname IN ('pg_write_server_files', 'pg_execute_server_program')
          AND pg_catalog.pg_has_role(r.oid, g.oid, 'MEMBER')) AS groups,
  ARRAY(SELECT p.oid::pg_catalog.regprocedure::text
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
        WHERE (p.proname LIKE 'dblink%' OR (NOT l.lanpltrusted AND l.lanname NOT IN ('internal', 'c')))
          AND pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
        LIMIT 5) AS functions
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;

/** Why this role could write from inside a READ ONLY transaction. Empty means it cannot. */
export async function findRoleRisks(q: Query): Promise<string[]> {
  const { rows } = await q(SQL);
  const role = rows[0];
  if (role.rolsuper) return [`role "${role.rolname}" is a superuser`];
  return [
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
