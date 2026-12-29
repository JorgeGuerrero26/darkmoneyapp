import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { local } from "./local.mjs";

test("server identity, projections, attachments, aggregates and revocation", async t => {
  const env = await local();
  t.after(env.close);
  const { db } = env;
  await db.exec([
    "CREATE TABLE obligations(id INTEGER,workspace_id INTEGER,status TEXT,notes TEXT)",
    "INSERT INTO obligations VALUES(1,1,'active','private'),(2,1,'active','private')",
    "CREATE TABLE movements(workspace_id INTEGER)",
    "INSERT INTO movements VALUES(1),(2),(2)",
  ].join(";\n"));
  for (const role of ["owner", "admin", "member", "viewer", "guest", "outside", "anonymous"]) {
    const uid = role === "anonymous" ? null : randomUUID();
    const read = ["owner", "admin", "member", "viewer"].includes(role);
    const write = read && role !== "viewer";
    if (read) await env.addMember(1, uid, role);
    if (role === "guest") await db.prepare("INSERT INTO shares VALUES(1,1,?)").bind(uid).run();
    const { send, expire } = env.login(uid);
    const denied = uid ? 403 : 401;
    const check = async (path, status, extra) => {
      const r = await send(path, { ws: 1, id: 1, content: "secret", role: "owner", plan: "pro", uid: randomUUID(), ...extra });
      assert.equal(r.status, status, role + "/" + path);
      assert.match(r.headers.get("cache-control"), /private, no-store/);
      const data = await r.json();
      if (!r.ok) assert.deepEqual(data, { error: "blocked" });
      return data;
    };
    await check("write", write ? 200 : denied);
    await check("put_file", write ? 200 : denied);
    const file = await check("get_file", read ? 200 : denied);
    const summary = await check("summary", read ? 200 : denied);
    if (read) {
      assert.deepEqual(file, { content: "secret" });
      assert.deepEqual(summary, { entries: 1 });
      await check("get_file", 400, { id: "1 OR 1=1" });
      await check("put_file", 413, { content: "x".repeat(530000) });
    }
    await check("summary", denied, { ws: 2 });
    const guest = await check("shared", role === "guest" ? 200 : denied);
    if (role === "guest") assert.deepEqual(guest, { id: 1, status: "active" });
    await check("shared", denied, { id: 2 });
    if (uid) {
      await db.prepare("DELETE FROM shares WHERE user_id=?").bind(uid).run();
      await db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(uid).run();
      for (const action of ["write", "get_file", "put_file", "summary", "shared"]) await check(action, 403);
      expire();
      await check("summary", 401);
    }
  }
});

test("client envelopes: sharing, offline recovery, replacement device, rotation and revocation", async () => {
  const c = crypto.subtle;
  const device = () => c.generateKey({ name: "RSA-OAEP", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, false, ["wrapKey", "unwrapKey"]);
  const dataKey = () => c.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const share = (key, recipient) => c.wrapKey("raw", key, recipient.publicKey, "RSA-OAEP");
  const open = (envelope, device) => c.unwrapKey("raw", envelope, device.privateKey,
    "RSA-OAEP", "AES-GCM", true, ["encrypt", "decrypt"]);
  const bytes = s => new TextEncoder().encode(s);
  const seal = async (key, value, scope) => {
    const options = { name: "AES-GCM", iv: crypto.getRandomValues(new Uint8Array(12)), additionalData: bytes(scope) };
    return { options, body: await c.encrypt(options, key, bytes(value)) };
  };
  const read = async (key, blob) => new TextDecoder().decode(await c.decrypt(blob.options, key, blob.body));
  const [phone, recovery, friend, next] = await Promise.all(Array.from({ length: 4 }, device));
  const key = await dataKey();
  const old = await seal(key, "fixture", "ws1/notes/7/v1");
  for (const recipient of [phone, friend]) assert.equal(await read(await open(await share(key, recipient), recipient), old), "fixture");
  const backup = await share(key, recovery);
  await assert.rejects(open(backup, next));
  const recovered = await open(backup, recovery);
  const rotated = await dataKey();
  const fresh = await seal(rotated, await read(recovered, old), "ws1/notes/7/v2");
  const envelope = await share(rotated, next);
  assert.equal(await read(await open(envelope, next), fresh), "fixture");
  await assert.rejects(open(envelope, friend));
  await assert.rejects(read(key, fresh));
  await assert.rejects(read(rotated, { ...fresh, options: { ...fresh.options, additionalData: bytes("ws2/notes/7/v2") } }));
});
