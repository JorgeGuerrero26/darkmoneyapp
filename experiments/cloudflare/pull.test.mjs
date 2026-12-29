import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import { createTestServer } from "../../lib/offline/__tests__/helpers/pglite-server.ts";

const member = "00000000-0000-0000-0000-000000000001";
const pull = { p_workspace_id: 1, p_tables: ["movements"], p_limit: 1000 };
const stamp = "2024-01-01T00:00:00.000Z";

test("descarga incremental de movimientos en D1 local", async (t) => {
  const mf = new Miniflare({
    host: "127.0.0.1",
    workers: [{ config: {
      name: "darkmoney-local",
      compatibilityDate: "2026-01-01",
      manifest: {
        mainModule: "worker.mjs",
        modules: {
          "worker.mjs": { type: "esm", contents: await readFile(new URL("./worker.mjs", import.meta.url), "utf8") },
        },
      },
      env: {
        DB: { type: "d1", id: "synthetic-only" },
        LOCAL_IDENTITY: {
          type: "fetcher",
          handler: (req) => req.headers.get("authorization") === "Bearer fixture"
            ? Response.json({ userId: member })
            : new Response(null, { status: 401 }),
        },
      },
    } }],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.exec([
    "CREATE TABLE workspace_members (workspace_id INTEGER, user_id TEXT, PRIMARY KEY(workspace_id, user_id))",
    "CREATE TABLE movements (id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, updated_at TEXT NOT NULL, source_cents INTEGER NOT NULL)",
    "CREATE INDEX changes ON movements(workspace_id, updated_at, id)",
    `INSERT INTO workspace_members VALUES (1, '${member}')`,
    `WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<2001) INSERT INTO movements SELECT i, 1, '${stamp}', i FROM series`,
    `INSERT INTO movements VALUES (2002, 2, '${stamp}', 100)`,
  ].join(";\n"));

  const request = (args, token = "fixture") => mf.dispatchFetch("http://localhost/pull_changes", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(args),
  });
  const read = async (args) => {
    const response = await request(args);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };

  await t.test("exige sesión y membresía y limita la consulta al contrato del piloto", async () => {
    assert.equal((await request(pull, "")).status, 401);
    assert.equal((await request({ ...pull, p_workspace_id: 2, userId: "other" })).status, 403);
    assert.equal((await request({ ...pull, p_limit: 1001 })).status, 400);
    assert.equal((await request({ ...pull, p_tables: ["accounts"] })).status, 400);
    assert.equal((await request({ ...pull, p_cursors: { movements: { since: "invalid" } } })).status, 400);
  });

  await t.test("coincide con pull_changes de PostgreSQL cuando 2001 filas comparten fecha", async () => {
    const server = await createTestServer();
    try {
      await server.addMember(1, member);
      await server.admin.exec(`
        insert into movements (workspace_id, movement_type, occurred_at, updated_at, source_amount)
        select case when i <= 2001 then 1 else 2 end, 'expense', '${stamp}', '${stamp}', i / 100.0
        from generate_series(1, 2002) as i;`);
      const transport = server.transportFor(member);
      let cursors = {};
      const ids = [];
      for (const size of [1000, 1000, 1, 0]) {
        const response = await read({ ...pull, p_cursors: cursors });
        const page = response.tables.movements;
        const pg = await transport.pullChanges(1, cursors, ["movements"], 1000);
        const expected = pg.tables.movements;
        assert.equal(page.rows.length, size);
        assert.equal(page.has_more, expected.has_more);
        assert.deepEqual(page.rows, expected.rows.map(({ id, workspace_id, updated_at, source_amount }) => ({
          id, workspace_id, updated_at: new Date(updated_at).toISOString(), source_amount,
        })));
        assert.equal(page.next.after_id, expected.next.after_id);
        if (page.has_more) assert.equal(page.next.since, new Date(expected.next.since).toISOString());
        else assert.equal(Date.parse(response.server_time) - Date.parse(page.next.since), 120_000);
        ids.push(...page.rows.map((row) => row.id));
        cursors = { movements: page.next };
      }
      assert.equal(new Set(ids).size, 2001);
    } finally {
      await server.close();
    }
  });

  await t.test("recupera una escritura tardía y detecta la revocación en la siguiente página", async () => {
    const latest = await read({ ...pull, p_cursors: { movements: { since: stamp, after_id: 2001 } } });
    const recent = new Date(Date.parse(latest.server_time) - 60_000).toISOString();
    await db.prepare("UPDATE movements SET updated_at = ? WHERE id = 10").bind(recent).run();
    const args = { ...pull, p_cursors: { movements: latest.tables.movements.next } };
    const changes = (await read(args)).tables.movements;
    assert.deepEqual(changes.rows.map((row) => row.id), [10]);
    assert.deepEqual(changes.next, { since: recent, after_id: 10 });
    const nextArgs = { ...pull, p_cursors: { movements: changes.next } };
    assert.deepEqual((await read(nextArgs)).tables.movements.rows, []);
    await db.prepare("DELETE FROM workspace_members WHERE workspace_id = ?").bind(1).run();
    assert.equal((await request(nextArgs)).status, 403);
  });
});
