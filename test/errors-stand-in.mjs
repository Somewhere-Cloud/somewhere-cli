/** What GET /v1/errors/recent answers for these rows (newest first): kind=exception leaves the other rows out before
 *  the limit and names the window it read. */
export function recentErrors(url, rows, now = Date.now()) {
  const query = new URL(url, 'http://platform').searchParams;
  const only = query.get('kind') === 'exception';
  const after = query.get('after') ? Date.parse(query.get('after')) : now - 24 * 3_600_000;
  const limit = Number(query.get('limit') ?? 10);
  const matching = only ? rows.filter((row) => row.kind !== 'refusal' && row.kind !== 'caller_left' && Date.parse(row.created_at) >= after) : rows;
  return {
    errors: matching.slice(0, limit), has_more: matching.length > limit,
    ...(only ? { window: { after: new Date(after).toISOString(), before: new Date(now).toISOString() } } : {}),
  };
}
