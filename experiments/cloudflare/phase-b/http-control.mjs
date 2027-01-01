// Both adapters receive the same POST body and Bearer credential from Node fetch.
// Only the listed synthetic sync calls can reach the local PostgreSQL control.
import { createServer } from "node:http";
import { once } from "node:events";

export async function pgListener(t,tx,authorization) {
  const methods = new Map([
    ["/pull_changes", b => b.include_history && tx.pullWithHistory
      ? tx.pullWithHistory(b.ws,b.cursors,b.tables,b.limit,b.history_token)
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
    const changes = await tx.pullWithHistory(b.ws,b.cursors,b.tables,b.limit,b.history_token);
    return { results, changes };
  });
  const listener = createServer(async (req,res) => {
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
      const result = await methods.get(req.url)(body);
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(400).end();
    }
  });
  listener.listen(0,"127.0.0.1");
  await once(listener,"listening");
  t.after(() => new Promise(resolve => listener.close(resolve)));
  return "http://127.0.0.1:" + listener.address().port;
}

export function httpTransport(origin,authorization,metrics,{ includeHistory, attached, historyVersions = false } = {}) {
  const url = new URL(origin);
  if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") throw Error("local only");
  async function call(path,args) {
    const start = performance.now();
    const body = JSON.stringify(args);
    const r = await fetch(origin + "/" + path,{ method:"POST", redirect:"error",
      headers:{ "content-type":"application/json",authorization },body });
    const text = await r.text();
    if (!r.ok) throw Error("local status " + r.status);
    const value = JSON.parse(text);
    const elapsedMs = performance.now() - start;
    metrics.push({ ...JSON.parse(r.headers.get("x-local-counts") ?? "{}"),
      path,elapsedMs,sent:Buffer.byteLength(body),received:Buffer.byteLength(text) });
    return value;
  }
  return {
    historyVersions,
    pullChanges:(ws,cursors,tables,limit,token) => call("pull_changes",{ws,cursors,tables,limit,
      include_history:historyVersions || includeHistory,history_token:historyVersions ? token ?? null : undefined}),
    pullSubscriptionOccurrences:(ws,cursor,limit) => call("pull_subscription_occurrences",{ws,cursor,limit}),
    liveIds:(ws,tables) => call("sync_live_ids",{ws,tables}),
    reserveIds:(ws,table,count) => call("reserve_ids",{ws,table,count}),
    reserveIdBlocks:(ws,counts) => call("reserve_id_blocks",{ws,counts}),
    pushBatch:ops => call("push_batch",{ws:ops[0]?.workspace_id,ops}),
    ...(attached ? { pushMovementAndPull:(op,cursors,tables,limit,token) =>
      call("push_and_pull",{ws:op.workspace_id,ops:[op],cursors,tables,limit,include_history:true,
        history_token:historyVersions ? token ?? null : undefined}) } : {}),
  };
}
