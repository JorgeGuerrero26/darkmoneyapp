// Only the test harness supplies LOCAL_IDENTITY. No fallback to client claims.
export function check(ok, status = 400) {
  if (!ok) throw new Denied(status);
}
class Denied extends Error {
  constructor(status) { super("blocked"); this.status = status; }
}
export const id = n => Number.isSafeInteger(n) && n > 0;
export const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
export const uuid = s => typeof s === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
export const writable = role => ["owner", "admin", "member"].includes(role);

export async function member(ctx, write = false) {
  const row = await ctx.sql("SELECT role FROM workspace_members WHERE workspace_id=? AND user_id=?",
    ctx.ws, ctx.uid).first();
  check(row && (!write || writable(row.role)), 403);
  return row.role;
}

// Aggregate, guest projection and mock private file share the ledger's authorization.
async function resources(ctx, path, body) {
  const { sql, ws, uid } = ctx;
  if (path === "shared") {
    check(id(body.id));
    const row = await sql(`SELECT o.id,o.status FROM obligations o
      JOIN shares s ON s.obligation_id=o.id AND s.workspace_id=o.workspace_id
      WHERE o.workspace_id=? AND o.id=? AND s.user_id=?`, ws, body.id, uid).first();
    check(row, 403);
    return row;
  }
  await member(ctx, path === "put_file");
  if (path === "summary") {
    return sql("SELECT count(*) AS entries FROM movements WHERE workspace_id=?", ws).first();
  }
  check(id(body.id));
  if (path === "put_file") {
    check(typeof body.content === "string" && body.content.length <= 1024);
    await sql(`INSERT INTO files(workspace_id,id,content) VALUES(?,?,?)
      ON CONFLICT(workspace_id,id) DO UPDATE SET content=excluded.content`, ws, body.id, body.content).run();
    return { saved: true };
  }
  check(path === "get_file");
  const row = await sql("SELECT content FROM files WHERE workspace_id=? AND id=?", ws, body.id).first();
  check(row, 404);
  return row;
}

export function api(sync, accountsOnly = false, profile = false) {
  return { async fetch(req, env) {
    const trace = profile && new URL(req.url).pathname === "/push_and_pull";
    const started = trace ? performance.now() : 0;
    const headers = { "Cache-Control": "private, no-store", "Vary": "Authorization" };
    const reply = (data, status = 200) => Response.json(data, { status, headers });
    try {
      check(req.method === "POST", 405);
      const auth = req.headers.get("authorization");
      check(auth?.startsWith("Bearer "), 401);
      const identity = await env.LOCAL_IDENTITY.fetch("https://local.invalid/verify", { headers: { authorization: auth } });
      check(identity.ok, 401);
      const { uid } = await identity.json();
      check(uuid(uid), 401);
      const authorized = trace ? performance.now() : 0;
      check(req.headers.get("content-type")?.split(";")[0] === "application/json");
      const size = Number(req.headers.get("content-length"));
      // Drain moderately oversize fixtures so the local HTTP peer can receive 413.
      if (size > 524288 && size <= 1048576) await req.arrayBuffer();
      check(size > 0 && size <= 524288, 413);
      const body = await req.json().catch(() => null);
      check(object(body) && id(body.ws));
      const route = new URL(req.url).pathname.slice(1);
      const path = accountsOnly && route === "functions/v1/pull_changes" ? "pull_changes" : route;
      if (accountsOnly) check(path === "pull_changes",403);
      const totals = { dbCalls: 0, queries: 0, read: 0, written: 0 };
      // Disposable loopback servers only. No SQL, tokens or row values in timings.
      let dbMs=0, sqlMs=0;
      const count = result => {
        if (trace) sqlMs += result.meta.duration;
        totals.queries++;
        totals.read += result.meta.rows_read;
        totals.written += result.meta.rows_written;
        return result;
      };
      // One call to the D1 binding can contain multiple SQL statements.
      const execute = async run => {
        totals.dbCalls++;
        if (!trace) return run();
        const before=performance.now();
        try { return await run(); }
        finally { dbMs+=performance.now()-before; }
      };
      const sql = (query, ...args) => {
        const raw = env.DB.prepare(query).bind(...args);
        const all = async () => count(await execute(() => raw.all()));
        return { raw, all, run: async () => count(await execute(() => raw.run())), first: async () => (await all()).results[0] ?? null };
      };
      const db = { batch: async statements => (await execute(() => env.DB.batch(statements.map(s => s.raw)))).map(count) };
      const ctx = { sql, db, uid, ws: body.ws };
      const data = await (["summary", "shared", "get_file", "put_file"].includes(path)
        ? resources(ctx, path, body) : sync(ctx, path, body));
      if (trace) totals.timing = {serviceMs:performance.now()-started,identityMs:authorized-started,dbMs,sqlMs};
      headers["X-Local-Counts"] = JSON.stringify(totals);
      return reply(data);
    } catch (error) {
      return reply({ error: "blocked" }, error instanceof Denied ? error.status : 503);
    }
  } };
}
