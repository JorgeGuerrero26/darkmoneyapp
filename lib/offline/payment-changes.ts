import { exactCents } from "./money";
import { upsertMirrorRows } from "./movement-store";
import { countOutbox } from "./outbox";
import type { SqlDriver } from "./sql-driver";
import { readHistoryProof, writeHistoryToken, type PaymentPatch } from "./subscription-history";
import type { PaymentChanges } from "./sync-types";

const isId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;

function validate(workspaceId: number, changes: PaymentChanges): void {
  const { ids, deleted, rows } = changes;
  const invalid = () => new Error("El cambio de pagos está incompleto o pertenece a otro espacio.");
  if (changes.workspace_id !== workspaceId || !Array.isArray(ids) || !Array.isArray(deleted) || !Array.isArray(rows) ||
      !ids.length || ids.length > 16 || ids.length !== deleted.length + rows.length || !ids.every(isId)) throw invalid();
  const expected = new Set(ids);
  if (expected.size !== ids.length) throw invalid();
  for (const id of deleted) if (!expected.delete(id)) throw invalid();
  for (const row of rows) {
    if (row?.workspace_id !== workspaceId || !expected.delete(row.id) || !isId(row.subscription_id) ||
        typeof row.updated_at !== "string" || !Number.isFinite(Date.parse(row.updated_at)) ||
        typeof row.expected_amount !== "string" || exactCents(row.expected_amount) === null ||
        typeof row.status !== "string" || typeof row.due_date !== "string") throw invalid();
  }
}

// Los cambios no mueven el cursor ni renuevan el plazo del último cotejo completo.
// Si SQLite cambió mientras llegaba la respuesta se usa la lectura ordinaria.
export async function applyPaymentPatch(db: SqlDriver, workspaceId: number, now: () => number, patch: PaymentPatch): Promise<boolean> {
  const { changes, token } = patch;
  validate(workspaceId, changes);
  const { rows, ids, deleted } = changes;
  return db.transaction(async tx => {
    const proof = await readHistoryProof(tx, workspaceId, now());
    if (proof?.token !== changes.base || await countOutbox(tx, workspaceId)) return false;
    const marks = (values: unknown[]) => values.map(() => "?").join(",");
    const conflict = await tx.get(`SELECT id FROM subscription_occurrences WHERE workspace_id<>?
      AND id IN (${marks(ids)}) LIMIT 1`, [workspaceId, ...ids]);
    if (conflict) throw new Error("Hay un pago de otro espacio en el conjunto de cambios.");
    if (rows.length) {
      const parents = [...new Set(rows.map(row => Number(row.subscription_id)))];
      const local = await tx.all(`SELECT id FROM subscriptions WHERE workspace_id=? AND id IN (${marks(parents)})`,
        [workspaceId, ...parents]);
      if (local.length !== parents.length) throw new Error("Falta una suscripción del espacio en la copia local.");
      await upsertMirrorRows(tx, "subscription_occurrences", rows);
    }
    if (deleted.length) {
      await tx.run(`DELETE FROM subscription_occurrences WHERE workspace_id=? AND id IN (${marks(deleted)})`,
        [workspaceId, ...deleted]);
    }
    await writeHistoryToken(tx, workspaceId, proof.checkedAt, token);
    return true;
  });
}
