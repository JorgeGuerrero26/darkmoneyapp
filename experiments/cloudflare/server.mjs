import { local } from "./local.mjs";
import { installHistoryVersions, migrate } from "./schema.mjs";

export async function server({ legacyFixture = false, verify, accountsOnly = false, profile = false, batchMovements = false, singleRead = false, combinedPages = false, historyDeltas = false, historyVersions = historyDeltas } = {}) {
  const env = await local(["access", "columns", "values", "read", "schema", "write", "id-ranges", "confirmation"], `
    import { api, check } from "./access.mjs";
    import { planChanges, read } from "./read.mjs";
    import { write } from "./write.mjs";
    import { encodeLiveIds } from "./id-ranges.mjs";
    import { packConfirmation } from "./confirmation.mjs";
    export default api(async (ctx,path,body) => {
      if (${accountsOnly === true}) {
        check(path === "pull_changes" && body.tables?.length === 1 && body.tables[0] === "accounts" && !body.include_history,403);
      }
      ctx.historyVersions = ${historyVersions === true};
      ctx.historyDeltas = ${historyDeltas === true};
      ctx.combinedPages = ${combinedPages === true};
      ctx.singleRead = ${singleRead === true};
      ctx.batchMovements = ${batchMovements === true};
      if (path === "push_and_pull") {
        const result = await write(ctx,"push_batch",body,planChanges(ctx,body));
        return packConfirmation(body,encodeLiveIds(path,body,result));
      }
      if (["reserve_ids","reserve_id_blocks","push_batch"].includes(path)) return write(ctx,path,body);
      return encodeLiveIds(path,body,await read(ctx,path,body));
    }, ${accountsOnly === true}, ${profile === true});
  `, verify);
  try {
    await migrate(env.db, legacyFixture);
    if (historyVersions) await installHistoryVersions(env.db, historyDeltas);
  } catch (error) { await env.close(); throw error; }
  const metrics = [];
  const transportFor = (uid, hooks = {}) => {
    const { send, expire } = env.login(uid);
    async function call(path, args) {
      const start = performance.now();
      if (hooks.failAll?.() || (path === "push_batch" && hooks.failPush?.())) throw Error("Network request failed");
      const r = await send(path, args);
      const text = await r.text();
      metrics.push({ path, status: r.status, ms: performance.now() - start, ...JSON.parse(r.headers.get("x-local-counts") ?? "{}"),
        sent: Buffer.byteLength(JSON.stringify(args)), received: Buffer.byteLength(text) });
      if (!r.ok) throw Error("local " + r.status);
      return JSON.parse(text);
    }
    return {
      expire,
      historyVersions: !!hooks.historyVersions,
      historyDeltas: !!hooks.historyDeltas,
      pullChanges: (ws, cursors, tables, limit, token) => call("pull_changes", {
        ws, cursors, tables, limit, include_history: hooks.historyVersions || hooks.includeHistory,
        history_token: hooks.historyVersions ? token ?? null : undefined,
        history_deltas: hooks.historyDeltas || undefined,
      }),
      pullSubscriptionOccurrences: (ws, cursor, limit) => call("pull_subscription_occurrences", { ws, cursor, limit }),
      liveIds: (ws, tables) => call("sync_live_ids", { ws, tables }),
      reserveIdBlocks: (ws, counts) => call("reserve_id_blocks", { ws, counts }),
      reserveIds: (ws, table, count) => call("reserve_ids", { ws, table, count }),
      pushBatch: ops => call("push_batch", { ws: ops[0]?.workspace_id, ops }),
    };
  };
  return { ...env, metrics, transportFor };
}
