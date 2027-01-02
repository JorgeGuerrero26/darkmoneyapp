// Both adapters receive the same POST body and Bearer credential from Node fetch.
// Only the listed synthetic sync calls can reach the local PostgreSQL control.
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { decodeLiveIds, encodeLiveIds } from "../id-ranges.mjs";
import { packConfirmation, unpackConfirmation } from "../confirmation.mjs";

// Installed only on demand in a disposable PGlite fixture.
export async function configureReconciliation(pg) {
  await pg.admin.exec(await readFile(new URL("./reconcile-policies.sql",import.meta.url),"utf8"));
}

// Install the same PostgreSQL control in the small and large paired tests.
export async function configureHistory(pg,userId,tx,versioned,deltas=false) {
  const migrations = ["20261231160000_pull_changes_delta.sql"];
  if (versioned) migrations.push("20261231164600_subscription_history_versions.sql","20261231165400_subscription_history_cursor.sql");
  for (const name of migrations) {
    await pg.admin.exec(await readFile(new URL("../../../supabase/migrations/"+name,import.meta.url),"utf8"));
  }
  if (deltas) await pg.admin.exec(await readFile(new URL("./payment-deltas.sql",import.meta.url),"utf8"));
  tx.pullWithHistory = (ws,cursors,tables,limit,token,requested) => pg.asUser(userId,async () => {
    const args = [ws,JSON.stringify(cursors),tables,limit];
    if (deltas && requested === true) {
      return (await pg.db.query("SELECT public.lab_pull_payment_changes($1,$2::jsonb,$3::text[],$4,$5) r",
        [...args,token ?? null])).rows[0].r;
    }
    const result = versioned
      ? await pg.db.query("SELECT public.pull_changes_with_history($1,$2::jsonb,$3::text[],$4,$5) r",[...args,token ?? null])
      : await pg.db.query("SELECT public.pull_changes_delta($1,$2::jsonb,$3::text[],$4,true) r",args);
    return result.rows[0].r;
  });
}

export async function pgListener(t,tx,authorization,{profile=false}={}) {
  const methods = new Map([
    ["/pull_changes", b => b.include_history && tx.pullWithHistory
      ? tx.pullWithHistory(b.ws,b.cursors,b.tables,b.limit,b.history_token,b.history_deltas)
      : tx.pullChanges(b.ws,b.cursors,b.tables,b.limit)],
    ["/pull_subscription_occurrences", b => tx.pullSubscriptionOccurrences(b.ws,b.cursor,b.limit)],
    ["/sync_live_ids", b => tx.liveIds(b.ws,b.tables)],
    ["/reserve_ids", b => tx.reserveIds(b.ws,b.table,b.count)],
    ["/reserve_id_blocks", b => tx.reserveIdBlocks(b.ws,b.counts)],
    ["/push_batch", b => tx.pushBatch(b.ops)],
  ]);
  // Same HTTP trip as the Worker, but two successive PostgreSQL calls, not one transaction.
  if (tx.pullWithHistory) methods.set("/push_and_pull", async b => {
    if (!b.include_history || b.ops?.length !== 1 || b.ops[0].workspace_id !== b.ws ||
        b.ops[0].table !== "movements" || b.ops[0].kind !== "insert" || b.ops[0].group_id != null) throw Error("invalid");
    const results = await tx.pushBatch(b.ops);
    const changes = await tx.pullWithHistory(b.ws,b.cursors,b.tables,b.limit,b.history_token,b.history_deltas);
    return { results, changes };
  });
  const listener = createServer(async (req,res) => {
    const trace=profile && req.url==="/push_and_pull";
    const started=trace ? performance.now() : 0;
    res.setHeader("Cache-Control","private, no-store");
    res.setHeader("Content-Type","application/json");
    try {
      if (req.headers.authorization !== authorization) return res.writeHead(401).end();
      if (req.method !== "POST" || !methods.has(req.url)) return res.writeHead(403).end();
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 524288) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.ws !== 1) return res.writeHead(403).end();
      const before=trace ? performance.now() : 0;
      const result = await methods.get(req.url)(body);
      const dbMs=trace ? performance.now()-before : 0;
      const response=encodeLiveIds(req.url.slice(1),body,result);
      const data=req.url==="/push_and_pull" ? packConfirmation(body,response) : response;
      if (trace) res.setHeader("X-Local-Counts",JSON.stringify({timing:{serviceMs:performance.now()-started,dbMs}}));
      res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(error?.code === "42501" ? 403 : 400).end();
    }
  });
  listener.listen(0,"127.0.0.1");
  await once(listener,"listening");
  t.after(() => new Promise(resolve => listener.close(resolve)));
  return "http://127.0.0.1:" + listener.address().port;
}

export function httpTransport(origin,authorization,metrics,{ includeHistory, attached, historyDeltas = false, historyVersions = historyDeltas, idRanges = false, compactConfirm = false } = {}) {
  const url = new URL(origin);
  if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") throw Error("local only");
  async function call(path,args) {
    const start = performance.now();
    if (idRanges && ["pull_changes","pull_subscription_occurrences","sync_live_ids","push_and_pull"].includes(path)) {
      args = {...args,id_ranges:true};
    }
    if (compactConfirm && path==="push_and_pull") args = {...args,compact_confirmation:true};
    const body = JSON.stringify(args);
    const r = await fetch(origin + "/" + path,{ method:"POST", redirect:"error",
      headers:{ "content-type":"application/json",authorization },body });
    const text = await r.text();
    if (!r.ok) throw Error("local status " + r.status);
    const arrived = performance.now();
    const raw = JSON.parse(text);
    const value = path==="push_and_pull" ? unpackConfirmation(args,raw) : raw;
    const delta = path === "push_and_pull" ? value.changes : value;
    const wire = path==="sync_live_ids" ? value.movements : (path==="pull_subscription_occurrences" ? value : delta?.subscription_history)?.live_ids;
    const ranges = wire?.runs?.length;
    decodeLiveIds(path,args,value);
    const elapsedMs = performance.now() - start;
    const counts=JSON.parse(r.headers.get("x-local-counts") ?? "{}");
    metrics.push({ ...counts,
      ...(counts.timing ? {arrivalMs:arrived-start,decodeMs:elapsedMs-(arrived-start)} : {}),
      historyChanged:delta?.history_delta?.rows?.length,historyDeleted:delta?.history_delta?.deleted?.length,
      historyUnchanged:delta?.history_unchanged,historyIds:delta?.subscription_history?.live_ids?.length,
      ...(raw.changes?.compact ? {compact:true,echo:raw.changes.compact.echo} : {}),
      path,elapsedMs,ranges,sent:Buffer.byteLength(body),received:Buffer.byteLength(text) });
    return value;
  }
  return {
    historyVersions, historyDeltas,
    pullChanges:(ws,cursors,tables,limit,token) => call("pull_changes",{ws,cursors,tables,limit,
      history_deltas:historyDeltas || undefined,include_history:historyVersions || includeHistory,history_token:historyVersions ? token ?? null : undefined}),
    pullSubscriptionOccurrences:(ws,cursor,limit) => call("pull_subscription_occurrences",{ws,cursor,limit}),
    liveIds:(ws,tables) => call("sync_live_ids",{ws,tables}),
    reserveIds:(ws,table,count) => call("reserve_ids",{ws,table,count}),
    reserveIdBlocks:(ws,counts) => call("reserve_id_blocks",{ws,counts}),
    pushBatch:ops => call("push_batch",{ws:ops[0]?.workspace_id,ops}),
    ...(attached ? { pushMovementAndPull:(op,cursors,tables,limit,token) =>
      call("push_and_pull",{ws:op.workspace_id,ops:[op],cursors,tables,limit,include_history:true,
        history_deltas:historyDeltas || undefined,history_token:historyVersions ? token ?? null : undefined}) } : {}),
  };
}
