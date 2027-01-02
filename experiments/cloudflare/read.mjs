import { child, columns, direct } from "./columns.mjs";
import { check, id, object, member } from "./access.mjs";
import { normalize, utc } from "./values.mjs";

// Seek the first visible ID with the existing (workspace_id,id) index.
// Each range admits <=16K distinct keys, even at the 16-digit safe limit.
// Cap the number of probes for sparse IDs and read the tail as ordinary
// rows. GROUP BY on an expression would scan a second, temporary table.
function movementBlocks({sql, ws, uid}) {
  return sql(`WITH RECURSIVE scope AS MATERIALIZED (
      SELECT workspace_id AS ws,
        (SELECT id FROM movements WHERE workspace_id=m.workspace_id ORDER BY id LIMIT 1) AS first_id,
        (SELECT id FROM movements WHERE workspace_id=m.workspace_id ORDER BY id DESC LIMIT 1) AS last_id
      FROM workspace_members m WHERE m.workspace_id=? AND m.user_id=?
    ), blocks(ws,lo,last_id,n) AS (
      SELECT ws,first_id,last_id,1 FROM scope WHERE first_id IS NOT NULL
      UNION ALL SELECT ws,lo+16384,last_id,n+1 FROM blocks WHERE n<16 AND lo+16384<=last_id
    )
    SELECT (SELECT json_group_array(id) FROM movements WHERE workspace_id=b.ws
      AND id BETWEEN b.lo AND b.lo+16383) AS id_block, NULL AS id FROM blocks b
    UNION ALL
    SELECT NULL,t.id FROM scope s CROSS JOIN movements t
      WHERE t.workspace_id=s.ws AND t.id>=s.first_id+262144`,ws,uid);
}

function movementIds(rows) {
  const ids = [];
  for (const row of rows) {
    if (row.id_block == null) ids.push(row.id);
    else for (const value of JSON.parse(row.id_block)) ids.push(value);
  }
  return ids.sort((a,b) => a-b);
}

// Each statement enforces membership in the same D1 batch. The outer joins
// distinguish an authorized empty history (null ID) from denied access (no rows).
function historyStatements({ sql, ws, uid }, base, limit, token = null, deltas = false) {
  const { since, after } = base;
  // Uncorrelated lookup: a valid proof skips the ID list and both index ranges.
  const match = deltas ? ` OR EXISTS(SELECT 1 FROM json_each(v.recent) WHERE value->>'base'=?)` : "";
  const scope = "m.workspace_id=? AND m.user_id=?" + (token ? ` AND NOT EXISTS(
    SELECT 1 FROM subscription_history_versions v WHERE workspace_id=? AND user_id=? AND (version=?${match}))` : "");
  const args = token ? [ws,uid,ws,uid,token] : [ws,uid];
  if (deltas) args.push(token);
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

// Re-read each changed ID once in the same snapshot, even for an old timestamp.
// An ID absent from the authorized join is a deletion in this workspace.
function recentPayments({ sql, ws, uid }, sent) {
  return sql(`WITH state AS MATERIALIZED (
    SELECT v.recent,(SELECT key FROM json_each(v.recent) WHERE value->>'base'=?) first_event
    FROM workspace_members m JOIN subscription_history_versions v USING(workspace_id,user_id)
    WHERE m.workspace_id=? AND m.user_id=? AND v.version<>?
  ), changed AS (
    SELECT DISTINCT item.value->>'id' AS changed_id FROM state JOIN json_each(state.recent) item
    WHERE item.key>=state.first_event
  )
  SELECT c.changed_id,t.* FROM changed c LEFT JOIN subscription_occurrences t
    ON t.id=c.changed_id AND EXISTS(
      SELECT 1 FROM subscriptions s WHERE s.id=t.subscription_id AND s.workspace_id=?)
  ORDER BY c.changed_id`,sent,ws,uid,sent,ws);
}

function historyPage([active, changes], base, limit, floor) {
  check(active.results.length, 403);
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
  if (nested || live) check(body.history_token === undefined && body.history_deltas === undefined);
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
  return planRead(ctx,body,false,utc(new Date(time-120000).toISOString()),utc(new Date(time).toISOString()),ctx.combinedPages);
}

// Group only the direct reads of push_and_pull. The allow-listed catalog
// determines SQL identifiers and column positions. Cursor values, membership
// and page sizes are parameters. Each branch has its own index seek and limit.
const pageKeys = Object.fromEntries(direct.map(table => [table,Object.keys(columns[table])]));

function orderedPage(select,{since,after},limit,args,scope=[]) {
  if (after===0) {
    args.push(...scope,since,limit+1);
    return `${select} AND t.updated_at>=? ORDER BY updated_at,id LIMIT ?`;
  }
  // A row-value comparison can walk every entry with the cursor timestamp.
  // Split the index ranges, then apply one limit to their ordered merge.
  args.push(...scope,since,after,...scope,since,limit+1);
  return `${select} AND t.updated_at=? AND t.id>? UNION ALL ${select} AND t.updated_at>?
    ORDER BY updated_at,id LIMIT ?`;
}

function pageParts(names,bases,limit,start,args,ctx) {
  return names.map((table,i) => {
    const projection = pageKeys[table].map(key => 't."' + key + '"').join(",");
    const personal=table==="workspace_financial_goals";
    const scope=ctx ? (personal ? [ctx.ws,ctx.uid] : [ctx.ws]) : [];
    const ws=ctx ? "?" : "(SELECT workspace_id FROM member)";
    const uid=ctx ? "?" : "(SELECT user_id FROM member)";
    const own=personal ? " AND t.user_id="+uid : "";
    const select=`SELECT t.* FROM ${table} t WHERE t.workspace_id=${ws}${own}`;
    const query=orderedPage(select,bases[table],limit,args,scope);
    return `SELECT ${start+i} AS slot,json_array(${projection}) AS payload FROM (${query}) t`;
  });
}

function combinedPages(ctx,names,bases,limit,start) {
  const args = [ctx.ws,ctx.uid];
  const parts=pageParts(names,bases,limit,start,args);
  return ctx.sql(`WITH member AS MATERIALIZED (
      SELECT workspace_id,user_id FROM workspace_members WHERE workspace_id=? AND user_id=?
    ) ${parts.join(" UNION ALL ")}`,...args);
}

// A warm confirmation can read the membership and history version once.
// Each SELECT emits one row at a time, including on a full history repair.
// No JSON aggregate has to contain an entire table or page.
// Direct pages use the authenticated workspace and, for personal goals,
// user ID as bindings. EXISTS gates their union on that exact membership.
// Negative slots identify history rows independently of SQL result order.
const versionSlot=-1, activeSlot=-2, historySlot=-3, recentSlot=-4;
const paymentKeys=Object.keys(columns[child]);

function singleRead(ctx,names,bases,limit,history,sent) {
  // Check the last payment event first. Only a gap requires walking the log.
  const args=[sent,ctx.ws,ctx.uid,sent];
  const projection=paymentKeys.map(k=>'t."'+k+'"').join(",");
  const select=`SELECT t.* FROM repair m CROSS JOIN subscriptions s
    CROSS JOIN subscription_occurrences t
    WHERE s.workspace_id=m.workspace_id AND t.subscription_id=s.id`;
  const paymentPage=orderedPage(select,history,limit,args);
  // Keep the five-term compound limit at both nesting levels.
  const groups=[];
  for (let i=0;i<names.length;i+=5) {
    const parts=pageParts(names.slice(i,i+5),bases,limit,i,args,ctx);
    groups.push(`SELECT * FROM (${parts.join(" UNION ALL ")})`);
  }
  check(args.length<=100 && groups.length<=5);
  return ctx.sql(`WITH member AS MATERIALIZED (
      SELECT m.workspace_id,m.user_id,v.version,v.recent,? AS sent
      FROM workspace_members m JOIN subscription_history_versions v USING(workspace_id,user_id)
      WHERE m.workspace_id=? AND m.user_id=?
    ), events AS MATERIALIZED (
      SELECT workspace_id,CASE WHEN json_extract(recent,'$[#-1].base')=sent
        THEN json_array(json_extract(recent,'$[#-1]')) ELSE recent END AS recent
      FROM member WHERE version<>sent
    ), stale AS MATERIALIZED (
      SELECT workspace_id,recent,(SELECT key FROM json_each(recent) WHERE value->>'base'=?) AS first_event
      FROM events
    ), repair AS MATERIALIZED (
      SELECT workspace_id FROM stale WHERE first_event IS NULL
    ), changed AS (
      SELECT DISTINCT s.workspace_id,item.value->>'id' AS changed_id
      FROM stale s CROSS JOIN json_each(s.recent) item WHERE item.key>=s.first_event
    )
    SELECT ${versionSlot} AS slot,version AS payload FROM member
    UNION ALL SELECT ${activeSlot},t.id FROM repair m
      LEFT JOIN subscriptions s ON s.workspace_id=m.workspace_id
      LEFT JOIN subscription_occurrences t ON t.subscription_id=s.id
    UNION ALL SELECT ${historySlot},json_array(${projection}) FROM (${paymentPage}) t
    UNION ALL SELECT ${recentSlot},json_array(c.changed_id,${projection})
      FROM changed c LEFT JOIN subscription_occurrences t ON t.id=c.changed_id AND EXISTS(
        SELECT 1 FROM subscriptions s WHERE s.id=t.subscription_id AND s.workspace_id=c.workspace_id)
    UNION ALL SELECT p.slot,p.payload FROM (${groups.join(" UNION ALL ")}) p
      WHERE EXISTS(SELECT 1 FROM member)`,...args);
}

function unpackRead(records,ws) {
  const version=[],active=[],payments=[],recent=[],pages=[];
  for(const record of records) {
    const {slot,payload}=record;
    if(slot>=0) pages.push(record);
    else if(slot===versionSlot) version.push({version:payload});
    else if(slot===activeSlot) active.push({id:payload});
    else {
      const values=JSON.parse(payload);
      const changed=slot===recentSlot;
      check((changed || slot===historySlot) && Array.isArray(values) && values.length===paymentKeys.length+Number(changed));
      const row=Object.fromEntries(paymentKeys.map((k,i)=>[k,values[i+Number(changed)]]));
      if(changed) recent.push({...row,changed_id:values[0]});
      else payments.push({...row,workspace_id:ws});
    }
  }
  payments.sort(compareRows);
  recent.sort((a,b)=>a.changed_id-b.changed_id);
  return [version,active,payments,recent,pages].map(results=>({results}));
}

function compareRows(a,b) {
  return a.updated_at === b.updated_at ? a.id-b.id : a.updated_at < b.updated_at ? -1 : 1;
}

function splitPages(names,records) {
  const pages = names.map(()=>[]);
  for (const {slot,payload} of records) {
    const keys = pageKeys[names[slot]];
    const values = JSON.parse(payload);
    check(keys && Array.isArray(values) && keys.length === values.length);
    pages[slot].push(Object.fromEntries(keys.map((k,i)=>[k,values[i]])));
  }
  // UNION ALL does not promise a global row order.
  for (const rows of pages) rows.sort(compareRows);
  return pages;
}

function planRead(ctx,body,live,floor,server_time,combine=false) {
  const { limit, cursors = {} } = body;
  const names = body.tables;
  check(Array.isArray(names) && names.length > 0 && names.length <= direct.length);
  check(new Set(names).size === names.length && names.every(t => direct.includes(t)));
  const tables = {};
  const compact = table => live && table === "movements" && body.id_ranges === true;
  // Cold starts and older clients keep the separate history endpoint. The live-ID
  // query also tells us whether the caller still belongs to this workspace.
  const requested = body.history_token !== undefined;
  if (requested) check(body.include_history === true && (body.history_token === null ||
    (typeof body.history_token === "string" && /^[a-f0-9]{64}$/.test(body.history_token))));
  check(body.history_deltas === undefined || (requested && typeof body.history_deltas === "boolean"));
  const versioned = requested && ctx.historyVersions;
  const history = versioned || (body.include_history && cursors[child]?.since != null) ? cursorBase(cursors[child]) : null;
  const sent = versioned && history.since ? body.history_token : null;
  const deltas = !!(sent && body.history_deltas && ctx.historyDeltas && limit>=16);
  const bases = {};
  if (!live) for (const table of names) bases[table] = cursorBase(cursors[table]);
  const joined = combine && deltas && ctx.singleRead;
  const statements = [];
  let offset=4; // unpackRead restores the four history results before the direct pages.
  if (joined) statements.push(singleRead(ctx,names,bases,limit,history,sent));
  else {
    if (versioned) {
      statements.push(ctx.sql(`SELECT v.version FROM workspace_members m
        JOIN subscription_history_versions v USING(workspace_id,user_id)
        WHERE m.workspace_id=? AND m.user_id=?`,ctx.ws,ctx.uid));
    }
    if (history) statements.push(...historyStatements(ctx,history,limit,sent,deltas));
    else statements.push(ctx.sql("SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?",ctx.ws,ctx.uid));
    if (deltas) statements.push(recentPayments(ctx,sent));
    offset=statements.length;
    if (combine) {
      // D1 permits at most five terms per compound SELECT.
      for (let i=0;i<names.length;i+=5) {
        statements.push(combinedPages(ctx,names.slice(i,i+5),bases,limit,i));
      }
    } else for (const table of names) {
      const own = table === "workspace_financial_goals";
      // Keep each query scoped even if membership is revoked before the batch.
      const scope = table + " t WHERE t.workspace_id=(SELECT workspace_id FROM workspace_members WHERE workspace_id=? AND user_id=?)"
        + (own ? " AND t.user_id=?" : "");
      const params = own ? [ctx.ws,ctx.uid,ctx.uid] : [ctx.ws,ctx.uid];
      if (live) {
        statements.push(compact(table) ? movementBlocks(ctx) : ctx.sql("SELECT t.id FROM " + scope + " ORDER BY t.id", ...params));
        continue;
      }
      const { since, after } = bases[table];
      statements.push(ctx.sql(`SELECT t.* FROM ${scope}
        AND (t.updated_at,t.id)>(?,?) ORDER BY t.updated_at,t.id LIMIT ?`, ...params, since, after, limit + 1));
    }
  }
  function finish(results) {
    if (joined) results=unpackRead(results[0].results,ctx.ws);
    check(results[0].results.length, 403);
    const pages = combine ? splitPages(names,results.slice(offset).flatMap(result=>result.results)) : null;
    for (const [i,table] of names.entries()) {
      const page = pages ? pages[i] : results[offset + i].results;
      tables[table] = live ? (compact(table) ? movementIds(page) : page.map(r=>r.id))
        : changePage(table, page, bases[table], limit, floor);
    }
    if (live) return tables;
    const response = { server_time, tables };
    // SyncEngine consumes the first history page only after the last direct page.
    if (history && !Object.values(tables).some(page => page.has_more)) {
      const version = versioned ? results[0].results[0].version : null;
      if (sent && version === sent) {
        return { ...response, history_unchanged:true, history_token:version };
      }
      if (deltas && results[3].results.length) {
        const delta = {workspace_id:ctx.ws,base:sent,ids:[],rows:[],deleted:[]};
        for (const {changed_id,...row} of results[3].results) {
          delta.ids.push(changed_id);
          if (row.id == null) delta.deleted.push(changed_id);
          else delta.rows.push(normalize(child,{...row,workspace_id:ctx.ws}));
        }
        return { ...response, history_unchanged:false, history_token:version, history_delta:delta };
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
