import { child, direct } from "./columns.mjs";
import { check, id, object, member } from "./access.mjs";
import { normalize, utc } from "./values.mjs";

// Each statement enforces membership in the same D1 batch. The outer joins
// distinguish an authorized empty history (null ID) from denied access (no rows).
async function subscriptionHistory({ sql, db, ws, uid }, base, limit, floor) {
  const { since, after } = base;
  // Two disjoint index ranges avoid scanning every row sharing the last
  // timestamp. The global order and limit apply across all subscriptions.
  const page = `SELECT t.*,s.workspace_id FROM workspace_members m
    JOIN subscriptions s ON s.workspace_id=m.workspace_id
    CROSS JOIN subscription_occurrences t ON t.subscription_id=s.id
    WHERE m.workspace_id=? AND m.user_id=?`;
  const [active, changes] = await db.batch([
    sql(`SELECT t.id FROM workspace_members m
      LEFT JOIN subscriptions s ON s.workspace_id=m.workspace_id
      LEFT JOIN subscription_occurrences t ON t.subscription_id=s.id
      WHERE m.workspace_id=? AND m.user_id=?`, ws, uid),
    after === 0
      ? sql(`${page} AND t.updated_at>=? ORDER BY t.updated_at,t.id LIMIT ?`, ws, uid, since, limit + 1)
      : sql(`${page} AND t.updated_at=? AND t.id>?
          UNION ALL ${page} AND t.updated_at>?
          ORDER BY updated_at,id LIMIT ?`, ws, uid, since, after, ws, uid, since, limit + 1),
  ]);
  check(active.results.length, 403);
  // Sort IDs without a temporary SQL table. IDs are positive safe integers.
  const live_ids = active.results.filter(r => r.id != null).map(r => r.id).sort((a,b) => a-b);
  return { ...changePage(child, changes.results, base, limit, floor), live_ids };
}

function cursorBase(cursor) {
  check(cursor == null || object(cursor));
  const since = cursor?.since == null ? "" : utc(cursor.since);
  const after = cursor?.after_id ?? 0;
  check(after === 0 || id(after));
  return { since, after };
}

function changePage(table, page, base, limit, floor) {
  const rows = page.slice(0, limit).map(row => normalize(table, row));
  const more = page.length > limit;
  const last = rows.at(-1);
  const since = last?.updated_at ?? base.since;
  const next = !more && since < floor ? { since: floor, after_id: 0 }
    : { since, after_id: last?.id ?? base.after };
  return { rows, has_more: more, next };
}

export async function read(ctx, path, body) {
  const nested = path === "pull_subscription_occurrences";
  if (!nested) await member(ctx);
  const live = path === "sync_live_ids";
  check(live || nested || path === "pull_changes");
  const { limit, cursors = {} } = body;
  check(object(cursors) && (live || (id(limit) && limit <= 1000)));
  const time = Date.now();
  const floor = utc(new Date(time - 120000).toISOString());
  const server_time = utc(new Date(time).toISOString());
  if (nested) {
    const page = await subscriptionHistory(ctx, cursorBase(body.cursor), limit, floor);
    return { ...page, server_time };
  }
  const names = body.tables;
  check(Array.isArray(names) && names.length > 0 && names.length <= direct.length);
  check(new Set(names).size === names.length && names.every(t => direct.includes(t)));
  const tables = {};
  const statements = [];
  const bases = {};
  for (const table of names) {
    const own = table === "workspace_financial_goals";
    const scope = table + " t WHERE t.workspace_id=?" + (own ? " AND t.user_id=?" : "");
    const params = own ? [ctx.ws,ctx.uid] : [ctx.ws];
    if (live) {
      statements.push(ctx.sql("SELECT t.id FROM " + scope + " ORDER BY t.id", ...params));
      continue;
    }
    bases[table] = cursorBase(cursors[table]);
    const { since, after } = bases[table];
    statements.push(ctx.sql(`SELECT t.* FROM ${scope}
      AND (t.updated_at,t.id)>(?,?) ORDER BY t.updated_at,t.id LIMIT ?`, ...params, since, after, limit + 1));
  }
  const results = await ctx.db.batch(statements);
  for (const [i,table] of names.entries()) {
    const page = results[i].results;
    tables[table] = live ? page.map(r => r.id) : changePage(table, page, bases[table], limit, floor);
  }
  return live ? tables : { server_time, tables };
}
