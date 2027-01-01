import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { seed, verify } from "./movement-fixtures.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { movementInputToFields } = require("../../../lib/offline/movement-fields.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const web = fileURLToPath(new URL("../../../../DarkMoney-cloudflare-b/src/lib/offline/", import.meta.url));
const bundle = await build({
  stdin: { contents: 'export * from "./movement-queue"; export * from "./movement-queue-sync";', resolveDir: web },
  bundle: true, globalName: "queue", write: false, platform: "browser",
});
const origin = "http://127.0.0.1:31895/";
const list = (page, {userId,workspaceId}) =>
  page.evaluate(([user,ws]) => queue.listQueuedMovements(user,ws), [userId,workspaceId]);
const replay = (page, scope) =>
  page.evaluate(active => queue.syncLocalMovementQueue(active, window.sendToFixture,
    s => s.userId === active.userId && s.workspaceId === active.workspaceId, () => navigator.onLine), scope);

for (const channel of ["chrome", "msedge"]) {
  test(`${channel}: offline IndexedDB, browser restart, two tabs and lost acknowledgement`, { timeout: 90000 }, async t => {
    const pg = await createTestServer();
    t.after(pg.close);
    const owner = { userId: randomUUID(), workspaceId: 1 };
    const other = { ...owner, userId: randomUUID() };
    const isolated = { ...owner, workspaceId: 2 };
    await pg.addMember(1, owner.userId);
    await seed(pg, 0);
    const transport = pg.transportFor(owner.userId);
    const ids = await transport.reserveIds(1, "movements", 100);
    const inputs = ids.map((id, i) => ({
      ...owner, dedupeKey: randomUUID(), movementType: "expense", status: "posted",
      occurredAt: "2026-10-20T13:40:50Z", description: "synthetic-" + id, sourceAccountId: 1,
      sourceAmount: (100 + i)/100, destinationAccountId: null, destinationAmount: null,
    }));
    // Only the browser queue is under test. The synthetic adapter reuses the same operation
    // and reserved ID on retry, and PostgreSQL runs the real push_batch under the member role.
    const attempts = [];
    let loseReply = true;
    const send = async input => {
      const i = inputs.findIndex(x => x.dedupeKey === input.dedupeKey);
      assert.deepEqual(input, inputs[i]);
      const [result] = await transport.pushBatch([{
        op_id: input.dedupeKey, row_id: ids[i], workspace_id: 1, table: "movements",
        kind: "insert", base_updated_at: null, fields: movementInputToFields(input),
      }]);
      assert.equal(result.status, "applied");
      attempts.push({ key: input.dedupeKey, replayed: !!result.replayed });
      if (loseReply) {
        loseReply = false;
        throw new Error("Network request failed");
      }
      return ids[i];
    };

    const profile = await mkdtemp(join(tmpdir(), "dm-browser-"));
    let context;
    t.after(async () => {
      await context?.close();
      await rm(profile, { recursive: true, maxRetries: 5 });
    });
    const start = async () => {
      context = await chromium.launchPersistentContext(profile, {
        channel, headless: true, serviceWorkers: "block",
        args: ["--disable-background-networking", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND"],
      });
      await context.route("**/*", route => route.request().url() === origin
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Local queue</title>" })
        : route.abort());
      await context.exposeFunction("sendToFixture", send);
      return openTab();
    };
    const openTab = async () => {
      const page = await context.newPage();
      await page.goto(origin);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      return page;
    };
    let page = await start();
    const version = context.browser().version();
    await context.setOffline(true);
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    const times = await page.evaluate(async values => {
      const samples = [];
      for (const input of values) {
        const start = performance.now();
        await queue.enqueueMovement(input);
        samples.push(performance.now() - start);
      }
      await Promise.all([queue.enqueueMovement(values[0]),queue.enqueueMovement(values[0])]);
      return samples.sort((a,b) => a-b);
    }, inputs);
    for (const scope of [other, isolated]) {
      await page.evaluate(x => queue.enqueueMovement(x), { ...inputs[0], ...scope });
    }
    assert.equal((await replay(page, owner)).interrupted, true);
    assert.equal(attempts.length, 0);
    const before = await list(page, owner);
    assert.equal(before.length, 100);
    await context.close();

    page = await start();
    const second = await openTab();
    await context.setOffline(true);
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    assert.deepEqual(await list(page, owner), before);
    await context.setOffline(false);
    // A second tab must not start replay while the first holds the real Web Lock.
    await page.evaluate(scope => new Promise((resolve, reject) => {
      window.holding = queue.browserQueueLock(`darkmoney-queue:${scope.userId}:${scope.workspaceId}`,
        () => new Promise(release => { window.release = release; resolve(); }));
      window.holding.then(locked => { if (!locked) reject(new Error("Web Lock unavailable")); }, reject);
    }), owner);
    assert.equal((await replay(second, owner)).locked, false);
    await page.evaluate(() => { window.release(); return window.holding; });
    assert.equal(attempts.length, 0);
    const lost = await replay(page, owner);
    assert.equal(lost.interrupted, true);
    assert.equal(attempts.length, 1);
    assert.deepEqual(await list(second, owner), before);
    assert.deepEqual(await replay(second, owner), { locked: true, sent: 100, interrupted: false, needsReview: 0 });
    assert.equal((await replay(page, owner)).sent, 0);
    assert.equal(attempts.length, 101);
    assert.equal(attempts[0].key, attempts[1].key);
    assert.equal(attempts[1].replayed, true);
    assert.equal(attempts.filter(x => x.replayed).length, 1);
    assert.deepEqual(await list(page, owner), []);
    for (const scope of [other, isolated]) {
      assert.deepEqual((await list(page, scope)).map(x => x.input), [{ ...inputs[0], ...scope }]);
    }
    const db = createTestDriver();
    t.after(() => db.close());
    assert.equal((await new SyncEngine({ db, transport }).syncNow(1)).error, null);
    assert.equal(await verify(pg, db, 100), 50000 - 14950);
    const rows = await db.all("select data from movements order by id");
    assert.deepEqual(rows.map(({data}) => {
      const m = JSON.parse(data);
      return [m.id, m.client_dedupe_key, m.source_amount, m.description];
    }), inputs.map((x,i) => [ids[i], x.dedupeKey, x.sourceAmount, x.description]));
    t.diagnostic(JSON.stringify({ channel, version, n: times.length, medianMs: (times[49]+times[50])/2, p95ms: times[94] }));
  });
}
