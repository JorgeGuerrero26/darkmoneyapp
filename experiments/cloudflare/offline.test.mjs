// Run the existing tests and engine intact. Only the test server dependency changes.
// Translating fixture SQL here keeps SQL/admin access entirely out of the Worker.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import "tsx/cjs";
import { server } from "./server.mjs";
import { migrate } from "./schema.mjs";
import { columns } from "./columns.mjs";
import { utc } from "./values.mjs";

async function createTestServer(options = {}) {
  const env = await server({ legacyFixture: true });
  const { db } = env;
  const timestamp = ms => "'" + utc(new Date(ms).toISOString()) + "'";
  const now = timestamp(Date.now());
  const old = timestamp(Date.now() - 86400000);
  async function exec(source) {
    if (source === readFileSync("supabase/migrations/202610130001_sync_readonly_occurrences.sql", "utf8")) {
      return migrate(db, true);
    }
    const backdated = /update movements set updated_at/i.test(source);
    for (let q of source.split(";").map(s => s.trim()).filter(Boolean)) {
      const add = /^alter table (\w+) add column (?:if not exists )?(\w+)/i.exec(q);
      if (add && columns[add[1]]?.[add[2]]) continue;
      // Seed old timestamps on INSERT, before SQLite's touch trigger would run.
      if (backdated && /^update movements set updated_at/i.test(q)) continue;
      if (backdated) q = q.replace(/insert into movements\s*\(/i, "insert into movements(updated_at,")
        .replace(/(values\s*\(|select )/i, "$1" + old + ",");
      q = q.replace("90000000000000.1234", "'90000000000000.1234'")
        .replace(/now\(\) - \(g \|\| ' minutes'\)::interval/g, `strftime('%Y-%m-%dT%H:%M:%f000Z',${now},'-'||g||' minutes')`)
        .replaceAll("now()", now);
      const series = /from generate_series\(1, (\d+)\) g/i.exec(q);
      if (series) q = `WITH RECURSIVE seq(g) AS (VALUES(1) UNION ALL SELECT g+1 FROM seq WHERE g<${Number(series[1])}) ` +
        q.replace(series[0], "FROM seq");
      await db.prepare(q).run();
    }
  }
  async function query(source, params = []) {
    if (source.includes("from sync_tables")) {
      // The direct table registry in D1 is a closed array, not an editable SQL catalog.
      const { direct } = await import("./columns.mjs");
      return { rows: direct.filter(k => source.includes("'" + k + "'")).map(table_name => ({ table_name })) };
    }
    if (source.includes("any($1::uuid[])")) {
      params = params[0];
      source = source.replace("= any($1::uuid[])", "IN (" + params.map(() => "?") + ")");
    }
    const sql = source.replace(/\$[0-9]+/g, "?").replaceAll("::int", "")
      .replace(/(count\(\*\)|\w+)::text(\s+\w+)?/gi, (_, name, suffix) => {
        const cast = "CAST(" + name + " AS TEXT)";
        return cast + (suffix && !/^\s+from$/i.test(suffix) ? suffix : " AS " + name + (suffix ?? ""));
      });
    const result = await db.prepare(sql).bind(...params).all();
    return { rows: result.results.map(row => "metadata" in row ? { ...row, metadata: JSON.parse(row.metadata) } : row) };
  }
  let active;
  return {
    ...env, admin: { exec, query },
    async asUser(uid, fn) {
      active = env.transportFor(uid);
      try { return await fn(); } finally { active = null; }
    },
    db: { async query(sql, args) {
      if (!active || !sql.includes("pull_subscription_occurrences")) throw Error("unsupported fixture query");
      const r = await active.pullSubscriptionOccurrences(args?.[0] ?? 2, JSON.parse(args?.[1] ?? "{}"), 1);
      return { rows: [{ r }] };
    } },
    transportFor(uid, hooks) {
      const tx = env.transportFor(uid, hooks);
      // Explicit downgrade simulations in the two legacy-server compatibility scenarios.
      if (options.phase3 === false) {
        const pull = tx.pullChanges;
        tx.pullChanges = (ws, cursors, names, limit) => pull(ws,cursors,names.filter(k => k !== "recurring_income_occurrences"),limit);
        const live = tx.liveIds;
        tx.liveIds = (ws, names) => live(ws, names.filter(k => k !== "recurring_income_occurrences"));
        tx.pullSubscriptionOccurrences = async () => null;
      }
      if (options.groups === false) {
        const push = tx.pushBatch;
        tx.pushBatch = ops => push(ops.map(({ group_id, group_size, ...op }) => op));
      }
      return tx;
    },
  };
}

const require = createRequire(import.meta.url);
const dependency = require.resolve("../../lib/offline/__tests__/helpers/pglite-server.ts");
require.cache[dependency] = { loaded: true, exports: { createTestServer } };
require("../../lib/offline/__tests__/sync-engine.e2e.ts");
