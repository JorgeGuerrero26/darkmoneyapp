import { child, direct } from "./columns.mjs";
import { check, id, object, member } from "./access.mjs";
import { normalize, utc } from "./values.mjs";

export async function read(ctx, path, body) {
  await member(ctx);
  const nested = path === "pull_subscription_occurrences";
  const live = path === "sync_live_ids";
  check(live || nested || path === "pull_changes");
  const { limit, cursors = {} } = body;
  const names = nested ? [child] : body.tables;
  check(Array.isArray(names) && names.length > 0 && names.length <= direct.length);
  check(new Set(names).size === names.length && (nested || names.every(t => direct.includes(t))));
  check(object(cursors) && (live || (id(limit) && limit <= 1000)));
  const time = Date.now();
  const floor = utc(new Date(time - 120000).toISOString());
  const tables = {};
  const statements = [];
  const bases = {};
  for (const table of names) {
    const from = nested ? "subscription_occurrences t JOIN subscriptions s ON t.subscription_id=s.id WHERE s.workspace_id=?"
      : table + " t WHERE t.workspace_id=?";
    const own = table === "workspace_financial_goals";
    const scope = from + (own ? " AND t.user_id=?" : "");
    const params = own ? [ctx.ws,ctx.uid] : [ctx.ws];
    if (live || nested) statements.push(ctx.sql("SELECT t.id FROM " + scope + " ORDER BY t.id", ...params));
    if (live) continue;
    const cursor = nested ? body.cursor : cursors[table];
    check(cursor == null || object(cursor));
    const since = cursor?.since == null ? "" : utc(cursor.since);
    const after = cursor?.after_id ?? 0;
    check(after === 0 || id(after));
    bases[table] = { since, after };
    statements.push(ctx.sql(`SELECT t.* ${nested ? ",s.workspace_id" : ""} FROM ${scope}
      AND (t.updated_at,t.id)>(?,?) ORDER BY t.updated_at,t.id LIMIT ?`, ...params, since, after, limit + 1));
  }
  const results = await ctx.db.batch(statements);
  for (const table of names) {
    const ids = live || nested ? results.shift().results.map(r => r.id) : undefined;
    if (live) { tables[table] = ids; continue; }
    const page = results.shift().results;
    const rows = page.slice(0, limit).map(row => normalize(table, row));
    const more = page.length > limit;
    const last = rows.at(-1);
    const since = last?.updated_at ?? bases[table].since;
    const next = !more && since < floor ? { since: floor, after_id: 0 }
      : { since, after_id: last?.id ?? bases[table].after };
    tables[table] = { rows, has_more: more, next, live_ids: ids };
  }
  if (nested) return { ...tables[child], server_time: utc(new Date(time).toISOString()) };
  return live ? tables : { server_time: utc(new Date(time).toISOString()), tables };
}
