import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { seed, stamp, verify } from "./movement-fixtures.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal, updateMovementLocal, deleteMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
const { addPoolIds } = require("../../../lib/offline/id-pool.ts");

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  assert.ok(sorted.every(Number.isFinite));
  return [(sorted[mid-1]+sorted[mid])/2, sorted[Math.ceil(sorted.length*0.95)-1]].map(ms => +ms.toFixed(4));
}

for (const size of [10000, 50000, 100000]) {
  test(`offline writes persist across SQLite WAL reopen with ${size} movements`, async t => {
    const pg = await createTestServer();
    t.after(pg.close);
    const dir = await mkdtemp(join(tmpdir(), "dm-wal-"));
    const file = join(dir, "mirror.db");
    const open = async () => {
      const driver = createTestDriver(file);
      await driver.exec("pragma journal_mode = wal; pragma synchronous = normal;");
      return driver;
    };
    let db = await open();
    t.after(async () => {
      await db.close();
      await rm(dir, { recursive: true });
    });
    const userId = randomUUID();
    await pg.addMember(1, userId);
    await seed(pg, size);
    const transport = pg.transportFor(userId);
    const sync = () => new SyncEngine({ db, transport }).syncNow(1);
    assert.equal((await sync()).error, null);
    const opening = await verify(pg, db, size);
    await addPoolIds(db, 1, "movements", await transport.reserveIds(1, "movements", 500));

    const creates = [], edits = [], kept = [], removed = [];
    const owner = { workspaceId: 1, userId };
    // No network or verification inside the timed section. Five blocks of 100 per flow.
    for (let i = 0; i < 500; i++) {
      const input = { ...owner, fields: {
        source_account_id: 1, movement_type: "expense", occurred_at: stamp, status: "posted",
        source_amount: 1.23, description: "synthetic", client_dedupe_key: "wal-" + i,
      }};
      const start = performance.now();
      const saved = await createMovementLocal(db, input);
      creates.push(performance.now() - start);
      assert.ok(saved);
      assert.equal((await createMovementLocal(db, input)).id, saved.id);
      const update = { ...owner, id: saved.id, fields: { source_amount: 1.24 } };
      const edit = performance.now();
      const changed = await updateMovementLocal(db, update);
      edits.push(performance.now() - edit);
      assert.equal(changed.source_amount, 1.24);
      if (i % 5 === 0) {
        assert.equal(await deleteMovementLocal(db, { workspaceId: 1, id: saved.id }), true);
        removed.push(saved.id);
      } else {
        kept.push([saved.id, input]);
      }
    }
    const pending = () => db.all("select * from outbox order by seq");
    const before = await pending();
    assert.equal(before.length, 400);
    assert.equal(new Set(before.map(op => op.op_id)).size, 400);
    assert.deepEqual(before.map(op => op.row_id), kept.map(([id]) => id));
    assert.ok(before.every(op => op.kind === "insert" && JSON.parse(op.fields).source_amount === 1.24));
    await db.close();
    db = await open();
    assert.deepEqual(await pending(), before);
    for (const [id, input] of kept) {
      const row = await createMovementLocal(db, input);
      assert.equal(row.id, id);
      assert.equal(row.source_amount, 1.24);
    }
    for (const id of removed) assert.equal(await db.get("select id from movements where id=?", [id]), null);
    assert.equal(await countOutbox(db), 400);
    const result = await sync();
    assert.equal(result.error, null);
    assert.equal(result.applied, 400);
    assert.equal(result.retried + result.rejected + result.review, 0);
    assert.equal(await verify(pg, db, size + 400), opening - 400 * 124);
    const again = await sync();
    assert.equal(again.error, null);
    assert.equal(again.applied, 0);
    assert.equal(await countOutbox(db), 0);
    const describe = values => ({
      n: values.length, medianAndP95ms: stats(values),
      p95By100: Array.from({ length: 5 }, (_, i) => stats(values.slice(i*100, i*100+100))[1]),
    });
    t.diagnostic(JSON.stringify({ size, create: describe(creates), edit: describe(edits) }));
  });
}
