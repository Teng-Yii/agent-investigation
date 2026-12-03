import type { Pool } from "pg";
/** Advisory planning snapshot; claimDispatch remains the atomic authority. */
export async function remainingCalls(
  pool: Pick<Pool, "query">,
  id: string,
): Promise<number> {
  const rows = (
    await pool.query(
      `SELECT b.id,b.max_calls,b.closed,b.frozen,b.authorization_expires_at,
 (SELECT count(*)::int FROM budget_attempts a WHERE a.dispatched_at IS NOT NULL AND a.account_id=b.id) direct_calls,
 (SELECT count(*)::int FROM budget_attempts a WHERE a.dispatched_at IS NOT NULL AND (a.account_id=b.id OR a.account_id IN(SELECT c.id FROM budget_accounts c WHERE c.parent_id=b.id))) total_calls
 FROM budget_accounts b WHERE b.id=$1 OR b.id=(SELECT parent_id FROM budget_accounts WHERE id=$1)`,
      [id],
    )
  ).rows;
  if (
    !rows.some((r) => r.id === id) ||
    rows.some(
      (r) =>
        r.closed ||
        r.frozen ||
        (r.authorization_expires_at &&
          new Date(r.authorization_expires_at).getTime() <= Date.now()),
    )
  )
    return 0;
  return Math.max(
    0,
    Math.min(
      ...rows.flatMap((r) => [
        ...(r.id === id
          ? [Number(r.max_calls ?? 12) - Number(r.direct_calls)]
          : []),
        ...(r.max_calls != null
          ? [Number(r.max_calls) - Number(r.total_calls)]
          : []),
      ]),
    ),
  );
}
