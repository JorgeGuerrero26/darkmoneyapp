import type { SqlExecutor } from "./sql-driver";
import type { PaymentChanges, PullResponse, SubscriptionOccurrencePull } from "./sync-types";

const KEY = "subscription_history_proof";
const TOKEN = /^[a-f0-9]{64}$/;
const MAX_AGE_MS = 5 * 60_000;

export type PaymentPatch = { changes: PaymentChanges; token: string };
export type HistoryRead = { page?: SubscriptionOccurrencePull; token?: string; patch?: PaymentPatch };

// Una sola marca para la copia del usuario. Al cambiar de espacio se verifica de nuevo.
// Solo se renueva al cotejar el conjunto de IDs, nunca al recibir "sin cambios".
export async function readHistoryProof(db: SqlExecutor, workspaceId: number, now: number): Promise<{
  token: string; checkedAt: number;
} | null> {
  const row = await db.get<{ value: string }>("select value from meta where key=?", [KEY]);
  if (!row) return null;
  try {
    const saved = JSON.parse(row.value);
    const age = now - saved?.checkedAt;
    if (saved?.workspaceId === workspaceId && typeof saved.checkedAt === "number" && age >= 0 && age < MAX_AGE_MS &&
        typeof saved.token === "string" && TOKEN.test(saved.token)) return { token: saved.token, checkedAt: saved.checkedAt };
  } catch { /* Una marca dañada se repara con la lista completa. */ }
  return null;
}

export async function readHistoryToken(db: SqlExecutor, workspaceId: number, now: number): Promise<string | null> {
  return (await readHistoryProof(db, workspaceId, now))?.token ?? null;
}

export function writeHistoryToken(db: SqlExecutor, workspaceId: number, checkedAt: number, token: string) {
  return db.run("insert or replace into meta(key,value) values(?,?)", [KEY, JSON.stringify({workspaceId,checkedAt,token})]);
}

// null solo cuando el servidor y la copia local siguen confirmando la misma versión.
export async function historyRead(db: SqlExecutor, workspaceId: number, now: number,
  response: PullResponse, sent: string | null, allowPatch = false): Promise<HistoryRead | null> {
  const { subscription_history:page, history_token:token, history_unchanged:unchanged } = response;
  if (response.history_delta !== undefined) {
    if (!allowPatch || unchanged !== false || page !== undefined || !sent || response.history_delta?.base !== sent ||
        typeof token !== "string" || !TOKEN.test(token) || token === sent) {
      throw new Error("La respuesta parcial del historial no coincide con la solicitud.");
    }
    return { patch: { changes: response.history_delta, token } };
  }
  if (unchanged === undefined && token === undefined) return {page};
  if (unchanged === true && sent && token === sent && page === undefined) {
    // Una modificación local durante la petición invalida la marca. Volver al RPC del hijo.
    return await readHistoryToken(db,workspaceId,now) === sent ? null : {};
  }
  if (unchanged !== false || !page || (page.has_more ? token !== null : typeof token !== "string" || !TOKEN.test(token))) {
    throw new Error("La versión del historial no coincide con la respuesta.");
  }
  return {page,token:token ?? undefined};
}

export async function installHistoryInvalidation(db: SqlExecutor) {
  // Incluye cascadas, reparaciones y el reemplazo de una fila que pertenecía a otro espacio.
  // Compatible con clientes v4 que ignoran la marca. La invalidación es transaccional.
  for (const operation of ["insert","update","delete"]) {
    await db.exec(`create trigger if not exists clear_history_proof_${operation}
      after ${operation} on subscription_occurrences
      begin delete from meta where key='${KEY}'; end;`);
  }
}
