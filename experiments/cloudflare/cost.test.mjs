import assert from "node:assert/strict";
import test from "node:test";

// Sensitivity model, not an invoice. Decimal GB and the new R2 Standard rate.
function estimate(scale) {
  const syncs = 327 * 30 * scale;
  const posts = (327 - 219) * 30 * scale;
  const live = Math.ceil(syncs / 10);
  const jobs = 4 * 30 + 5;
  const backups = 30;
  const requests = 2 * syncs + posts + live + jobs + backups;
  const cpu = 20 * requests + 500 * (jobs + backups);
  const rowsRead = 17 * syncs + 9 * posts + (2001 * scale + 1) * live + (jobs + backups) * 2001 * scale;
  const rowsWritten = posts * 15;
  const dbGB = 0.038 * scale * 4;
  const r2GB = 0.038 * scale * backups + 0.0007 * scale;
  const objectsA = posts + backups;
  const objectsB = syncs + backups;
  const excess = (value, included) => Math.max(0, value - included);
  const total = 5 + excess(requests,1e7) * 0.30 / 1e6 + excess(cpu,3e7) * 0.02 / 1e6
    + excess(rowsRead,25e9) * 0.001 / 1e6 + excess(rowsWritten,5e7) / 1e6 + excess(dbGB,5) * 0.75
    + excess(Math.ceil(r2GB),10) * 0.0185 + excess(Math.ceil(objectsA/1e6),1) * 4.50
    + excess(Math.ceil(objectsB/1e6),10) * 0.36;
  return { scale, requests, cpu, rowsRead, rowsWritten, dbGB, r2GB, objectsA, objectsB, total: total.toFixed(2) };
}
test("monthly cost under explicit workload and retention assumptions", t => {
  const cases = [1,2,10].map(estimate);
  for (const item of cases) t.diagnostic(JSON.stringify(item));
  assert.deepEqual(cases.map(r => r.total), ["5.00","5.00","5.04"]);
});
