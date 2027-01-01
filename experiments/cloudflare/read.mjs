import { child, direct } from "./columns.mjs";
import { check, id, object, member } from "./access.mjs";
import { normalize, utc } from "./values.mjs";

// Each statement enforces membership in the same D1 batch. The outer joins
// distinguish an authorized empty history (null ID) from denied access (no rows).
function historyStatements({ sql, ws, uid }, base, limit, token = null) {
  const { since, after } = base;
  // Uncorrelated lookup: a valid proof skips the ID list and both index ranges.
  const scope = "m.workspace_id=? AND m.user_id=?" + (token ? ` AND NOT EXISTS(
    SELECT 1 FROM subscription_history_versions WHERE workspace_id=? AND user_id=? AND version=?)` : "");
  const args = token ? [ws,uid,ws,uid,token] : [ws,uid];
  // Two disjoint index ranges avoid scanning every row sharing the last
  // timestamp. The global order and limit apply across all subscriptions.
  const page = `SELECT t.*,s.workspace_id FROM workspace_members m
    JOIN subscriptions s ON s.workspace_id=m.workspace_id
    CROSS JOIN subscription_occurrences t ON t.subscription_id=s.id
    WHERE ${scope}`;
  return [
    sql(`SELECT t.id FROM workspace_members m
      LEFT JOIN subscriptions s ON s.workspace_id=m.workspace_id
      LEFT JOIN subscription_occurrences t ON t.subscription_id=s.id
      WHERE ${scope}`, ...args),
    after === 0
      ? sql(`${page} AND t.updated_at>=? ORDER BY t.updated_at,t.id LIMIT ?`, ...args, since, limit + 1)
      : sql(`${page} AND t.updated_at=? AND t.id>?
          UNION ALL ${page} AND t.updated_at>?
          ORDER BY updated_at,id LIMIT ?`, ...args, since, after, ...args, since, limit + 1),
  ];
}

function historyPage([active, changes], base, limit, floor) {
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
  const live = path === "sync_live_ids";
  if (!live && !nested && path !== "pull_changes") {
    await member(ctx);
    check(false);
  }
  check(body.include_history === undefined || (path === "pull_changes" && typeof body.include_history === "boolean"));
  const { limit, cursors = {} } = body;
  check(object(cursors) && (live || (id(limit) && limit <= 1000)));
  const time = Date.now();
  const floor = utc(new Date(time - 120000).toISOString());
  const server_time = utc(new Date(time).toISOString());
  if (nested || live) check(body.history_token === undefined);
  if (nested) {
    const base = cursorBase(body.cursor);
    const results = await ctx.db.batch(historyStatements(ctx, base, limit));
    const page = historyPage(results, base, limit, floor);
    return { ...page, server_time };
  }
  const plan = planRead(ctx,body,live,floor,server_time);
  return plan.finish(await ctx.db.batch(plan.statements));
}

// Build parameterized statements before executing a write. Invalid cursors must
// never turn a valid insert into an ambiguous response after the commit.
export function planChanges(ctx,body) {
  check(body.include_history === true && object(body.cursors) && id(body.limit) && body.limit <= 1000);
  const time = Date.now();
  return planRead(ctx,body,false,utc(new Date(time-120000).toISOString()),utc(new Date(time).toISOString()));
}

function planRead(ctx,body,live,floor,server_time) {
  const { limit, cursors = {} } = body;
  const names = body.tables;
  check(Array.isArray(names) && names.length > 0 && names.length <= direct.length);
  check(new Set(names).size === names.length && names.every(t => direct.includes(t)));
  const tables = {};
  // Cold starts and older clients keep the separate history endpoint. The live-ID
  // query also tells us whether the caller still belongs to this workspace.
  const requested = body.history_token !== undefined;
  if (requested) check(body.include_history === true && (body.history_token === null ||
    (typeof body.history_token === "string" && /^[a-f0-9]{64}$/.test(body.history_token))));
  const versioned = requested && ctx.historyVersions;
  const history = versioned || (body.include_history && cursors[child]?.since != null) ? cursorBase(cursors[child]) : null;
  const sent = versioned && history.since ? body.history_token : null;
  const statements = [];
  if (versioned) {
    statements.push(ctx.sql(`SELECT v.version FROM workspace_members m
      JOIN subscription_history_versions v USING(workspace_id,user_id)
      WHERE m.workspace_id=? AND m.user_id=?`,ctx.ws,ctx.uid));
  }
  if (history) statements.push(...historyStatements(ctx,history,limit,sent));
  else statements.push(ctx.sql("SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?",ctx.ws,ctx.uid));
  const offset = statements.length;
  const bases = {};
  for (const table of names) {
    const own = table === "workspace_financial_goals";
    // Keep each query scoped even if membership is revoked before the batch.
    const scope = table + " t WHERE t.workspace_id=(SELECT workspace_id FROM workspace_members WHERE workspace_id=? AND user_id=?)"
      + (own ? " AND t.user_id=?" : "");
    const params = own ? [ctx.ws,ctx.uid,ctx.uid] : [ctx.ws,ctx.uid];
    if (live) {
      statements.push(ctx.sql("SELECT t.id FROM " + scope + " ORDER BY t.id", ...params));
      continue;
    }
    bases[table] = cursorBase(cursors[table]);
    const { since, after } = bases[table];
    statements.push(ctx.sql(`SELECT t.* FROM ${scope}
      AND (t.updated_at,t.id)>(?,?) ORDER BY t.updated_at,t.id LIMIT ?`, ...params, since, after, limit + 1));
  }
  function finish(results) {
    check(results[0].results.length, 403);
    for (const [i,table] of names.entries()) {
      const page = results[offset + i].results;
      tables[table] = live ? page.map(r => r.id) : changePage(table, page, bases[table], limit, floor);
    }
    if (live) return tables;
    const response = { server_time, tables };
    // SyncEngine consumes the first history page only after the last direct page.
    if (history && !Object.values(tables).some(page => page.has_more)) {
      const version = versioned ? results[0].results[0].version : null;
      if (sent && version === sent) {
        return { ...response, history_unchanged:true, history_token:version };
      }
      const page = historyPage(versioned ? results.slice(1,3) : results, history, limit, floor);
      response.subscription_history = { ...page, server_time };
      if (versioned) {
        response.history_unchanged = false;
        response.history_token = page.has_more ? null : version;
      }
    }
    return response;
  }
  return { statements, finish };
}
