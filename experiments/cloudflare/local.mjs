import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Miniflare } from "miniflare";

export async function local(files = ["access"], entry = 'import {api,member} from "./access.mjs"; export default api(async ctx => ({ role: await member(ctx,true) }));', verify) {
  const sessions = new Map();
  const modules = { "main.mjs": { type: "esm", contents: entry } };
  for (const name of files) {
    const path = name + ".mjs";
    modules[path] = { type: "esm", contents: await readFile(new URL(path, import.meta.url), "utf8") };
  }
  const mf = new Miniflare({ host: "127.0.0.1", workers: [{ config: {
    name: "darkmoney-local", compatibilityDate: "2026-01-01",
    manifest: { mainModule: "main.mjs", modules },
    env: {
      DB: { type: "d1", id: "synthetic-only" },
      RECEIPTS: { type: "r2", name: "lab-private" },
      AVATARS: { type: "r2", name: "lab-public" },
      LOCAL_IDENTITY: { type: "fetcher", async handler(req) {
        const header = req.headers.get("authorization");
        const uid = verify ? await verify(header) : sessions.get(header);
        return uid ? Response.json({ uid }) : new Response(null, { status: 401 });
      } },
    },
  } }] });
  const db = await mf.getD1Database("DB");
  await db.exec([
    "CREATE TABLE workspace_members(workspace_id INTEGER,user_id TEXT,role TEXT CHECK(role IN ('owner','admin','member','viewer')),PRIMARY KEY(workspace_id,user_id))",
    "CREATE TABLE shares(workspace_id INTEGER,obligation_id INTEGER,user_id TEXT,PRIMARY KEY(workspace_id,obligation_id,user_id))",
    "CREATE TABLE files(workspace_id INTEGER,id INTEGER,content TEXT NOT NULL,PRIMARY KEY(workspace_id,id))",
  ].join(";\n"));
  function login(uid) {
    const authorization = "Bearer " + (verify ? uid : randomUUID());
    if (uid && !verify) sessions.set(authorization, uid);
    const send = (path, body) => mf.dispatchFetch("http://localhost/" + path, {
      method: "POST", headers: { "content-type": "application/json", ...uid && { authorization } },
      body: JSON.stringify(body),
    });
    return { send, expire: () => sessions.delete(authorization) };
  }
  const addMember = (ws, uid, role = "member") =>
    db.prepare("INSERT INTO workspace_members VALUES(?,?,?)").bind(ws, uid, role).run();
  const bucket = binding => mf.getR2Bucket(binding);
  return { login, addMember, db, bucket, origin: (await mf.ready).origin, close: () => mf.dispose() };
}
