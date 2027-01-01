import {
  addInbox,
  completeOp,
  countOutbox,
  listSendable,
  markSending,
  pendingRowIds,
  rebaseFollowingOps,
  releaseOps,
  resetStuckOps,
  type OutboxOp,
} from "./outbox";
import { addPoolIds, idsToReserve } from "./id-pool";
import { exactCents } from "./money";
import { applyPaymentPatch } from "./payment-changes";
import { historyRead, installHistoryInvalidation, readHistoryToken, writeHistoryToken, type HistoryRead } from "./subscription-history";
import {
  deleteMirrorRows,
  getServerShapedRow,
  localIds,
  upsertMirrorRows,
  type ServerRow,
} from "./movement-store";
import { MIRRORED_TABLES, DIRECT_MIRRORED_TABLES, WRITABLE_RESOURCE_TABLES, isMirroredTable, migrate, type MirroredTable } from "./schema";
import type { SqlDriver, SqlExecutor } from "./sql-driver";
import type { PullCursor, PullResponse, PushOp, PushResult, SyncChange, SyncReport, SyncTransport } from "./sync-types";

// Solo vale para la primera página del mismo ciclo. Nunca se guarda entre sesiones.
type AttachedRead = { cursors: Record<string, PullCursor>; response: PullResponse; sent: string | null };

// Una respuesta HTTP incompleta no puede dar por resuelta el alta ni sustituir su fila.
function matchesMovementReceipt(op: PushOp, receipt: PushResult): boolean {
  if (receipt.op_id !== op.op_id || (receipt.table != null && receipt.table !== op.table)) return false;
  const { row, status } = receipt;
  if (row && row.workspace_id !== op.workspace_id) return false;
  if (status === "rejected") return !!receipt.code && (receipt.row_id == null || receipt.row_id === op.row_id);
  if (status !== "applied" && status !== "noop") return false;
  if (!row || receipt.table !== op.table || !Number.isSafeInteger(row.id) || row.id <= 0 || row.id !== receipt.row_id) return false;
  // Un movimiento ya registrado puede tener otro ID reservado, pero exige la misma clave.
  if (status === "applied" ? row.id !== op.row_id : !op.fields.client_dedupe_key) return false;
  if (row.status !== (op.fields.status ?? "posted")) return false;
  for (const key of ["client_dedupe_key", "movement_type", "source_account_id", "destination_account_id", "obligation_id", "subscription_id"]) {
    if ((row[key] ?? null) !== (op.fields[key] ?? null)) return false;
  }
  for (const key of ["source_amount", "destination_amount"]) {
    if (row[key] == null && op.fields[key] == null) continue;
    const cents = exactCents(op.fields[key]);
    if (cents == null || cents !== exactCents(row[key])) return false;
  }
  return true;
}

function scopedRead(changes: PullResponse, workspaceId: number): boolean {
  const valid = (rows: ServerRow[] | undefined) => Array.isArray(rows) &&
    rows.every(row => row?.workspace_id === workspaceId && Number.isSafeInteger(row.id) && row.id > 0);
  return DIRECT_MIRRORED_TABLES.every(table => valid(changes.tables?.[table]?.rows)) &&
    (!changes.subscription_history || valid(changes.subscription_history.rows));
}

const PULL_PAGE_LIMIT = 1000;
const PUSH_BATCH_LIMIT = 100;
/** Seguro contra un servidor que siga diciendo has_more sin avanzar. */
const MAX_PULL_PAGES = 250;

// Un cursor repetido no debe consumir todo el límite ni avanzar la transacción.
function checkContinuation(seen: Set<string>, table: string, cursor: PullCursor,
  part: { rows: ServerRow[]; next: { since: string | null; after_id: number | null } }) {
  const key = (since: string | null, after: number | null) => JSON.stringify([table, since, after ?? 0]);
  seen.add(key(cursor.since, cursor.after_id));
  if (!part.rows.length || !part.next.since || seen.has(key(part.next.since, part.next.after_id))) {
    throw new Error("La descarga no avanzó. Se conserva la última página completa.");
  }
}
const LIVE_IDS_EVERY_MS = 5 * 60_000;

type Deps = {
  db: SqlDriver;
  transport: SyncTransport;
  /** Reloj inyectable para las pruebas. */
  now?: () => number;
  onChange?: (change: SyncChange) => void;
};

/**
 * Códigos SQLSTATE que significan "el servidor no pudo ahora", no "tu cambio es inválido".
 * Una operación rechazada por esto vuelve a la cola en vez de a la bandeja.
 */
export function isTransientRejection(result: PushResult): boolean {
  const state = result.sqlstate ?? "";
  return state.startsWith("08") || state.startsWith("53") || state.startsWith("57") || state.startsWith("40");
}

function describeOp(op: OutboxOp, row: ServerRow | null): string {
  const description = (row?.name ?? row?.description ?? op.fields.name ?? op.fields.description) as string | undefined;
  const amount = (row?.source_amount ?? row?.destination_amount ?? row?.amount ?? row?.limit_amount ?? row?.monthly_savings_target ??
    op.fields.source_amount ?? op.fields.destination_amount ?? op.fields.amount ?? op.fields.limit_amount ?? op.fields.monthly_savings_target) as
    | number
    | string
    | null
    | undefined;
  const verb = op.kind === "insert" ? "Nuevo" : op.kind === "update" ? "Edición de" : "Borrado de";
  const resourceNames: Record<string, string> = { accounts: "cuenta", categories: "categoría", counterparties: "contacto", counterparty_roles: "rol de contacto",
    spend_types: "tipo de gasto", budgets: "presupuesto", subscriptions: "suscripción", recurring_income: "ingreso fijo",
    movement_templates: "plantilla", workspace_financial_goals: "meta" };
  return [verb, description || resourceNames[op.table] || "movimiento", amount != null ? `(${amount})` : ""].filter(Boolean).join(" ");
}

export class SyncEngine {
  private readonly db: SqlDriver;
  private readonly transport: SyncTransport;
  private readonly now: () => number;
  private readonly onChange: (change: SyncChange) => void;
  private running: Promise<SyncReport> | null = null;
  private rerun: number | null = null;
  private forceReconcile = false;
  private starting: Promise<void> | null = null;

  constructor(deps: Deps) {
    this.db = deps.db;
    this.transport = deps.transport;
    this.now = deps.now ?? (() => Date.now());
    this.onChange = deps.onChange ?? (() => undefined);
  }

  /** Prepara la base (migraciones) y rescata operaciones que quedaron "enviándose" tras un cierre brusco. */
  start(): Promise<void> {
    // Una sola vez aunque varias partes lo pidan a la vez (la primera sincronización y la lectura).
    this.starting ??= (async () => {
      await migrate(this.db);
      if (this.transport.historyVersions) await installHistoryInvalidation(this.db);
      await resetStuckOps(this.db);
    })();
    return this.starting;
  }

  get driver(): SqlDriver {
    return this.db;
  }

  async isHydrated(workspaceId: number): Promise<boolean> {
    await this.start();
    const row = await this.db.get<{ value: string }>(`select value from meta where key = ?`, [`hydrated:${workspaceId}`]);
    return row?.value === "1";
  }

  async isTableHydrated(workspaceId: number, table: MirroredTable): Promise<boolean> {
    await this.start();
    const row = await this.db.get<{ value: string }>("select value from meta where key = ?", [`hydrated_table:${workspaceId}:${table}`]);
    return row?.value === "1";
  }

  /**
   * Un ciclo completo: reponer IDs → enviar la cola → traer cambios → reconciliar borrados.
   * Reentrante: si se pide mientras corre, se agenda UNA repetición al terminar (nada se pierde y
   * no se acumulan ciclos).
   */
  syncNow(workspaceId: number, options: { forceReconcile?: boolean } = {}): Promise<SyncReport> {
    // Se recuerda aunque haya un ciclo en curso: la repetición agendada lo incluirá.
    if (options.forceReconcile) this.forceReconcile = true;
    if (this.running) {
      this.rerun = workspaceId;
      return this.running;
    }
    const run = this.runCycle(workspaceId).finally(() => {
      this.running = null;
      const again = this.rerun;
      this.rerun = null;
      if (again != null) void this.syncNow(again);
    });
    this.running = run;
    return run;
  }

  private async runCycle(workspaceId: number): Promise<SyncReport> {
    await this.start();
    const forceReconcile = this.forceReconcile;
    this.forceReconcile = false;
    const report: SyncReport = {
      pushed: 0,
      applied: 0,
      rejected: 0,
      review: 0,
      retried: 0,
      pulledRows: 0,
      hydrated: await this.isHydrated(workspaceId),
      error: null,
    };
    try {
      let attached: AttachedRead | undefined;
      try {
        attached = await this.push(workspaceId, report, forceReconcile);
      } catch (error) {
        // Un fallo al enviar no impide intentar traer cambios; el error se informa al final.
        report.error = error instanceof Error ? error.message : String(error);
      }
      const history = await this.pull(workspaceId, report, forceReconcile, attached);
      if (history) await this.pullSubscriptionHistory(workspaceId, report, history);
      await this.reconcileDeletions(workspaceId, report, forceReconcile);
      // Pending rows already own their IDs. Replenishing unused IDs is background
      // work and must not delay delivery of what the user just saved.
      await this.refillPool(workspaceId);
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
    }
    return report;
  }

  // ─── IDs ────────────────────────────────────────────────────────────────────────────────────

  private legacyReservations = false;

  private async refillPool(workspaceId: number): Promise<void> {
    if (await countOutbox(this.db, workspaceId) > 0) return;
    const sizes = await this.db.all<{ table_name: string; n: number }>(
      "select table_name, count(*) as n from id_pool where workspace_id = ? group by table_name", [workspaceId],
    );
    const available = new Map(sizes.map(row => [row.table_name, Number(row.n)]));
    const counts: Record<string, number> = {};
    for (const table of ["movements", ...WRITABLE_RESOURCE_TABLES, "obligation_events"]) {
      const wanted = idsToReserve(available.get(table) ?? 0);
      if (wanted) counts[table] = wanted;
    }
    const requested = Object.entries(counts);
    if (!requested.length) return;
    if (requested.length > 1 && this.transport.reserveIdBlocks && !this.legacyReservations) {
      if (await countOutbox(this.db, workspaceId) > 0) return;
      try {
        const blocks = await this.transport.reserveIdBlocks(workspaceId, counts);
        if (blocks !== null) {
          // No aceptar una respuesta parcial o con enteros que el teléfono no puede representar.
          if (Object.keys(blocks).length !== requested.length || requested.some(([table, count]) => {
            const ids = blocks[table];
            return !Array.isArray(ids) || ids.length !== count || new Set(ids).size !== count ||
              ids.some(id => !Number.isSafeInteger(id) || id <= 0);
          })) return;
          await this.db.transaction(async tx => {
            for (const [table] of requested) await addPoolIds(tx, workspaceId, table, blocks[table]);
          });
          return;
        }
        this.legacyReservations = true;
      } catch {
        // Un timeout puede haber avanzado las secuencias. No multiplicar la carga con 14 reintentos.
        return;
      }
    }
    for (const [table, wanted] of requested) {
      // A new write can arrive while this cycle is downloading/refilling.
      // Yield so the next cycle can send it before making more reserve requests.
      if (await countOutbox(this.db, workspaceId) > 0) return;

      try {
        const ids = await this.transport.reserveIds(workspaceId, table, wanted);
        await addPoolIds(this.db, workspaceId, table, ids);
      } catch (error) {
        // A transport failure can affect every table: do not multiply the wait
        // by the number of pools. A definitive table rejection may be skipped.
        const code = typeof (error as { code?: unknown })?.code === "string"
          ? (error as { code: string }).code : "";
        if (!code || /^(08|40|53|57|PGRST00[123])/.test(code)) return;
      }
    }
  }

  // ─── Envío ──────────────────────────────────────────────────────────────────────────────────

  private async push(workspaceId: number, report: SyncReport, force: boolean): Promise<AttachedRead | undefined> {
    let attached: AttachedRead | undefined;
    // Varios lotes seguidos hasta vaciar lo enviable. Cada operación solo se envía una vez por
    // ciclo (las que fallan por red quedan con espera y no vuelven a salir hasta que toque).
    for (let guard = 0; guard < 50; guard++) {
      const candidates = await listSendable(this.db, workspaceId, PUSH_BATCH_LIMIT, new Date(this.now()).toISOString());
      const ops: OutboxOp[] = [];
      const seen = new Set<string>();
      const taken = new Set<string>();
      for (const op of candidates) {
        if (taken.has(op.opId)) continue; // ya entró como parte de su grupo
        // Un grupo atómico se envía completo o no se envía: nunca partido entre dos lotes.
        const members = op.groupId ? candidates.filter((candidate) => candidate.groupId === op.groupId) : [op];
        if (op.groupId && (members.length !== op.groupSize || ops.length + members.length > PUSH_BATCH_LIMIT)) break;
        const keys = members.map((member) => `${member.table}:${member.rowId}`);
        // Una respuesta debe rebasar la operación siguiente de esa fila antes de enviarla.
        // Conservar el prefijo también conserva el orden causal frente a otros recursos.
        if (keys.some((key) => seen.has(key))) break;
        keys.forEach((key) => seen.add(key));
        for (const member of members) { ops.push(member); taken.add(member.opId); }
      }
      if (ops.length === 0) return attached;
      // Otro envío posterior invalida la lectura devuelta con el anterior.
      attached = undefined;
      await markSending(
        this.db,
        ops.map((op) => op.opId),
      );
      const request: PushOp[] = ops.map((op) => ({
        op_id: op.opId,
        table: op.table,
        kind: op.kind,
        workspace_id: op.workspaceId,
        row_id: op.rowId,
        fields: op.fields,
        base_updated_at: op.baseUpdatedAt,
        ...(op.groupId ? { group_id: op.groupId, group_size: op.groupSize ?? undefined } : {}),
      }));

      let results: PushResult[];
      try {
        const [first] = request;
        if (this.transport.pushMovementAndPull && report.hydrated && !force &&
            request.length === 1 && !first.group_id && first.table === "movements" && first.kind === "insert") {
          const cursors = await this.loadCursors(workspaceId);
          // Solo puede quedar este envío. Un reintento debe volver a cotejar el historial completo.
          const eligible = this.transport.historyVersions && cursors.subscription_occurrences.since &&
            !ops[0].attempts && !report.rejected && !report.retried && await countOutbox(this.db, workspaceId) === 1;
          const sent = eligible ? await readHistoryToken(this.db, workspaceId, this.now()) : null;
          const reply = await this.transport.pushMovementAndPull(first, cursors, DIRECT_MIRRORED_TABLES, PULL_PAGE_LIMIT, sent);
          results = reply.results;
          const [receipt] = results;
          if (results.length !== 1 || !matchesMovementReceipt(first, receipt)) {
            throw new Error("La confirmación no corresponde al movimiento pendiente.");
          }
          if (receipt.status === "applied" && reply.changes && scopedRead(reply.changes, workspaceId)) {
            attached = { cursors, response: reply.changes, sent };
          }
        } else {
          results = await this.transport.pushBatch(request);
        }
      } catch (error) {
        // El lote entero no llegó a resolverse: nada se pierde, todo vuelve a la cola con espera.
        await releaseOps(
          this.db,
          ops.map((op) => op.opId),
          this.now(),
        );
        report.retried += ops.length;
        throw error;
      }
      report.pushed += ops.length;
      await this.applyResults(ops, results, report);
    }
  }

  private async applyResults(ops: OutboxOp[], results: PushResult[], report: SyncReport): Promise<void> {
    const byId = new Map(results.map((result) => [result.op_id, result]));
    const touched = new Set<string>();
    let inboxChanged = false;
    const transient: string[] = [];
    const groupOutcome = this.groupOutcomes(ops, byId);

    await this.db.transaction(async (tx) => {
      for (const op of ops) {
        if (op.groupId) {
          const outcome = groupOutcome.get(op.groupId)!;
          if (outcome.kind === "transient") { transient.push(op.opId); continue; }
          if (outcome.kind === "rejected") {
            // Todo el grupo se deshizo en el servidor: se deshace también aquí, con UN solo aviso (el de la culpable).
            touched.add(op.table);
            await completeOp(tx, op.opId);
            if (op.opId === outcome.culpritId) {
              const result = byId.get(op.opId)!;
              const row = isMirroredTable(op.table) ? await getServerShapedRow(tx, op.table, op.rowId) : null; // las tablas de solo envío (pagos de deudas) no tienen copia local
              await addInbox(tx, {
                opId: op.opId,
                table: op.table,
                rowId: op.rowId,
                kind: op.kind,
                status: "rejected",
                code: result.sqlstate === "23001" ? "dependency" : result.code ?? "error",
                message: result.message ?? null,
                summary: describeOp(op, row),
              });
              inboxChanged = true;
              report.rejected += 1;
            }
            await this.undoLocalAfterRejection(tx, op);
            continue;
          }
        }
        const result = byId.get(op.opId);
        if (!result) {
          // El servidor no devolvió esta operación: se trata como no resuelta.
          transient.push(op.opId);
          continue;
        }
        if (result.status === "rejected" && isTransientRejection(result)) {
          transient.push(op.opId);
          continue;
        }
        touched.add(op.table);

        if (result.status === "rejected") {
          const row = isMirroredTable(op.table) ? await getServerShapedRow(tx, op.table, op.rowId) : null; // las tablas de solo envío (pagos de deudas) no tienen copia local
          await completeOp(tx, op.opId);
          await addInbox(tx, {
            opId: op.opId,
            table: op.table,
            rowId: op.rowId,
            kind: op.kind,
            status: "rejected",
            code: result.sqlstate === "23001" ? "dependency" : result.code ?? "error",
            message: result.message ?? null,
            summary: describeOp(op, row),
          });
          inboxChanged = true;
          report.rejected += 1;
          await this.undoLocalAfterRejection(tx, op);
          continue;
        }

        // applied | merged | review | noop
        report.applied += 1;
        await completeOp(tx, op.opId);
        if (isMirroredTable(op.table)) {
          if (op.kind === "insert" && result.row && Number(result.row.id) !== op.rowId) {
            // Dedupe del servidor: ya existía esta misma fila con otro ID. Se descarta la copia
            // local (ID reservado que no se usó) y se adopta la del servidor.
            await deleteMirrorRows(tx, op.table, [op.rowId]);
            await upsertMirrorRows(tx, op.table, [result.row]);
          } else if (op.kind === "delete") {
            await deleteMirrorRows(tx, op.table, [op.rowId]);
          } else if (result.row) {
            const stillPending = (await pendingRowIds(tx, op.table)).has(op.rowId);
            // Si el usuario siguió editando la fila mientras viajaba, su versión local manda; solo
            // se corrige la base de las ediciones que quedan para que no choquen contra sí mismas.
            if (stillPending) await rebaseFollowingOps(tx, op.table, op.rowId, result.row.updated_at);
            else await upsertMirrorRows(tx, op.table, [result.row]);
          }
        }
        if (result.status === "review") {
          await addInbox(tx, {
            opId: op.opId,
            table: op.table,
            rowId: op.rowId,
            kind: op.kind,
            status: "review",
            previous: result.previous ?? null,
            summary: describeOp(op, result.row ?? null),
          });
          inboxChanged = true;
          report.review += 1;
        }
      }
    });

    if (transient.length > 0) {
      await releaseOps(this.db, transient, this.now());
      report.retried += transient.length;
    }
    if (touched.size > 0) this.onChange({ kind: "data", tables: [...touched] });
    if (inboxChanged) this.onChange({ kind: "inbox" });
    this.onChange({ kind: "queue" });
  }

  /**
   * Resultado de cada grupo atómico del lote. Un grupo es una unidad: si cualquiera de sus operaciones no se resolvió
   * por un fallo pasajero (sin red, timeout), todo el grupo vuelve a la cola; si el servidor rechazó alguna de verdad,
   * todo el grupo se rechaza (y la culpable es la que NO dice "group_failed").
   */
  private groupOutcomes(
    ops: OutboxOp[],
    byId: Map<string, PushResult>,
  ): Map<string, { kind: "ok" } | { kind: "transient" } | { kind: "rejected"; culpritId: string }> {
    const outcomes = new Map<string, { kind: "ok" } | { kind: "transient" } | { kind: "rejected"; culpritId: string }>();
    for (const groupId of new Set(ops.filter((op) => op.groupId).map((op) => op.groupId!))) {
      const members = ops.filter((op) => op.groupId === groupId);
      const results = members.map((member) => byId.get(member.opId));
      if (results.some((result) => !result || (result.status === "rejected" && isTransientRejection(result)))) {
        outcomes.set(groupId, { kind: "transient" });
        continue;
      }
      const rejected = members.filter((member) => byId.get(member.opId)!.status === "rejected");
      if (rejected.length === 0) { outcomes.set(groupId, { kind: "ok" }); continue; }
      const culprit = rejected.find((member) => byId.get(member.opId)!.code !== "group_failed") ?? rejected[0];
      outcomes.set(groupId, { kind: "rejected", culpritId: culprit.opId });
    }
    return outcomes;
  }

  /**
   * Una operación rechazada deja la fila local en un estado que el servidor no tiene:
   *  - insert rechazado: la fila nunca existió allá → se quita de aquí (y se cancelan las
   *    operaciones que dependían de ella, que ya no tienen a qué aplicarse).
   *  - update/delete rechazado: se vuelve a pedir la tabla completa; gana lo que diga el servidor.
   */
  private async undoLocalAfterRejection(tx: SqlExecutor, op: OutboxOp): Promise<void> {
    if (!isMirroredTable(op.table)) return;
    if (op.kind === "insert") {
      await deleteMirrorRows(tx, op.table, [op.rowId]);
      await tx.run(`delete from outbox where table_name = ? and row_id = ?`, [op.table, op.rowId]);
      return;
    }
    if (op.table !== "movements") {
      // Un borrado rechazado también debe restaurar hijos que se limpiaron por SET NULL/CASCADE.
      await tx.run("delete from sync_cursors where workspace_id = ?", [op.workspaceId]);
    } else await tx.run(`delete from sync_cursors where workspace_id = ? and table_name = ?`, [op.workspaceId, op.table]);
  }

  // ─── Traer cambios ──────────────────────────────────────────────────────────────────────────

  private async loadCursors(workspaceId: number): Promise<Record<string, PullCursor>> {
    const rows = await this.db.all<{ table_name: string; since: string | null; after_id: number }>(
      `select table_name, since, after_id from sync_cursors where workspace_id = ?`,
      [workspaceId],
    );
    const cursors: Record<string, PullCursor> = {};
    for (const table of MIRRORED_TABLES) cursors[table] = { since: null, after_id: 0 };
    for (const row of rows) cursors[row.table_name] = { since: row.since, after_id: Number(row.after_id) };
    return cursors;
  }

  private async pull(workspaceId: number, report: SyncReport, force: boolean, attached?: AttachedRead): Promise<HistoryRead | null> {
    const changed = new Set<string>();
    let complete = false;
    let history: HistoryRead | null = {};
    let pending = [...DIRECT_MIRRORED_TABLES];
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PULL_PAGES; page++) {
      const cursors = await this.loadCursors(workspaceId);
      const eligible = this.transport.historyVersions && page === 0 && !force && report.hydrated &&
        !report.rejected && !report.error && !report.retried && cursors.subscription_occurrences.since;
      const proof = eligible ? await readHistoryToken(this.db,workspaceId,this.now()) : null;
      const sent = proof && !await countOutbox(this.db,workspaceId) ? proof : null;
      // Una reparación o una operación rechazada pueden haber cambiado los cursores.
      // Revalidar después del envío por si la marca caducó o cambió la copia local durante la petición.
      const initial = attached && page === 0 && !report.rejected && !report.retried &&
        (!attached.response.history_delta || (sent && sent === attached.sent && attached.response.history_delta.base === sent)) &&
        (!attached.response.history_unchanged || (sent && sent === attached.sent &&
          attached.response.history_token === sent && !attached.response.subscription_history)) &&
        MIRRORED_TABLES.every(table => cursors[table].since === attached.cursors[table].since &&
          cursors[table].after_id === attached.cursors[table].after_id) ? attached.response : undefined;
      const response = initial ?? (sent
        ? await this.transport.pullChanges(workspaceId, cursors, pending, PULL_PAGE_LIMIT, sent)
        : await this.transport.pullChanges(workspaceId, cursors, pending, PULL_PAGE_LIMIT));
      const more: typeof pending = [];

      await this.db.transaction(async (tx) => {
        const cursorValues: (string | number | null)[] = [];
        const ready: string[] = [];
        for (const table of pending) {
          const part = response.tables[table];
          if (!part) {
            // Un servidor antiguo puede desconocer una tabla, pero no omitir su continuación.
            if (page !== 0) throw new Error("Falta una página solicitada al servidor.");
            continue;
          }
          if (part.has_more) {
            checkContinuation(seen, table, cursors[table], part);
            more.push(table);
          }
          // Filas con cambios locales sin enviar: la versión local manda hasta que se resuelvan.
          if (part.rows.length > 0) {
            const protectedIds = await pendingRowIds(tx, table);
            const rows = part.rows.filter((row) => !protectedIds.has(Number(row.id)));
            if (rows.length > 0) {
              await upsertMirrorRows(tx, table, rows);
              changed.add(table);
            }
          }
          report.pulledRows += part.rows.length;
          cursorValues.push(workspaceId, table, part.next.since, Number(part.next.after_id ?? 0));
          if (!part.has_more) ready.push(`hydrated_table:${workspaceId}:${table}`);
        }
        // Hasta 13 tablas. Dos llamadas al puente nativo dentro de la misma transacción que los datos.
        if (cursorValues.length) {
          const params = Array(cursorValues.length / 4).fill("(?,?,?,?)").join(",");
          await tx.run(`insert or replace into sync_cursors (workspace_id, table_name, since, after_id) values ${params}`, cursorValues);
        }
        if (ready.length) {
          const params = ready.map(() => "(?, '1')").join(",");
          await tx.run(`insert or ignore into meta (key,value) values ${params}`, ready);
        }
      });

      pending = more;
      if (!pending.length) {
        history = await historyRead(this.db,workspaceId,this.now(),response,sent,this.transport.historyDeltas);
        complete = true;
        break;
      }
    }
    if (changed.size > 0) this.onChange({ kind: "data", tables: [...changed] });
    if (!complete) throw new Error("La descarga de cambios no terminó (demasiadas páginas).");
    return history;
  }

  /** Lectura del hijo mediante el padre; un servidor anterior simplemente no ofrece este RPC. */
  private async pullSubscriptionHistory(workspaceId: number, report: SyncReport, initial: HistoryRead): Promise<void> {
    if (!this.transport.pullSubscriptionOccurrences) return;
    const table = "subscription_occurrences";
    if (initial.patch && await applyPaymentPatch(this.db, workspaceId, this.now, initial.patch)) {
      report.pulledRows += initial.patch.changes.rows.length;
      this.onChange({ kind: "data", tables: [table] });
      return;
    }
    const seen = new Set<string>();
    let changed = false;
    let repairing = false;
    let restart = false;
    for (let page = 0; page < MAX_PULL_PAGES; page++) {
      const cursor = restart ? {since:null,after_id:0} : (await this.loadCursors(workspaceId))[table];
      restart = false;
      const part = page === 0 && initial.page ? initial.page
        : await this.transport.pullSubscriptionOccurrences(workspaceId, cursor, PULL_PAGE_LIMIT);
      if (!part) {
        if (page !== 0) throw new Error("Falta una página del historial de suscripciones.");
        return;
      }
      if (typeof part.has_more !== "boolean" || !part.next || !Array.isArray(part.rows) ||
          part.rows.some(row => Number(row.workspace_id) !== workspaceId || !Number.isSafeInteger(row.id) || Number(row.id) <= 0) ||
          !Array.isArray(part.live_ids) || part.live_ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error("Historial de suscripciones inválido.");
      }
      const live = part.has_more ? null : new Set(part.live_ids);
      if (live && (live.size !== part.live_ids.length || part.rows.some(row => !live.has(Number(row.id))))) {
        throw new Error("Historial de suscripciones inválido.");
      }
      if (part.has_more) checkContinuation(seen, table, cursor, part);
      await this.db.transaction(async tx => {
        const stale: number[] = [];
        if (live) {
          for (const id of await localIds(tx,table,workspaceId)) {
            if (!live.delete(id)) stale.push(id);
          }
          for (const row of part.rows) live.delete(row.id);
          // Un traslado puede hacer visible un pago más antiguo que el cursor.
          // Antes de borrar o avanzar, volver a leer desde el principio una sola vez.
          if (live.size) {
            if (repairing || !cursor.since) throw new Error("Faltan pagos en el historial de suscripciones.");
            restart = true;
            return;
          }
        }
        await upsertMirrorRows(tx, table, part.rows);
        await tx.run("insert or replace into sync_cursors(workspace_id,table_name,since,after_id) values(?,?,?,?)",
          [workspaceId, table, part.next.since, Number(part.next.after_id ?? 0)]);
        if (live) {
          await deleteMirrorRows(tx, table, stale);
          changed ||= stale.length > 0;
          await tx.run("insert or replace into meta(key,value) values(?,'1')", [`hydrated_table:${workspaceId}:${table}`]);
          if (page === 0 && initial.token && !await countOutbox(tx,workspaceId)) {
            await writeHistoryToken(tx,workspaceId,this.now(),initial.token);
          }
        }
      });
      if (restart) {
        repairing = true;
        seen.clear();
        continue;
      }
      changed ||= part.rows.length > 0;
      report.pulledRows += part.rows.length;
      if (!part.has_more) {
        if (changed) this.onChange({ kind: "data", tables: [table] });
        return;
      }
    }
    throw new Error("La descarga del historial de suscripciones no terminó.");
  }

  // ─── Borrados ───────────────────────────────────────────────────────────────────────────────

  /**
   * Quita de la copia local lo que el servidor ya borró. Cuesta una consulta con todos los IDs vigentes, así que
   * normalmente espera `LIVE_IDS_EVERY_MS`; `force` la hace ya (volver a la app, volver la red, botón manual).
   */
  private async reconcileDeletions(workspaceId: number, report: SyncReport, force = false): Promise<void> {
    const hydrated = await this.isHydrated(workspaceId);
    const last = await this.db.get<{ value: string }>(`select value from meta where key = ?`, [`live_ids_at:${workspaceId}`]);
    const age = this.now() - Number(last?.value);
    const recent = hydrated && age >= 0 && age < LIVE_IDS_EVERY_MS;
    if (!force && recent && !report.rejected) return;

    // Solo una conciliación completa inicia la ventana. Reanudar muchas veces no la prolonga.
    const key = `movement_live_token:${workspaceId}`;
    const previous = recent && !report.rejected && this.transport.liveIdsSince
      ? (await this.db.get<{ value: string }>("select value from meta where key = ?", [key]))?.value
      : null;
    const token = previous && /^[a-f0-9]{64}$/.test(previous) && !(await countOutbox(this.db, workspaceId))
      ? previous : null;
    const snapshot = await this.transport.liveIdsSince?.(workspaceId, DIRECT_MIRRORED_TABLES, token);
    const live = snapshot ? snapshot.ids : await this.transport.liveIds(workspaceId, DIRECT_MIRRORED_TABLES);
    if (snapshot) {
      const hasList = Object.prototype.hasOwnProperty.call(live, "movements");
      if (snapshot.movements_unchanged ? hasList || !token || snapshot.movement_token !== token : !hasList) {
        throw new Error("No se pudo validar la lista de movimientos.");
      }
    }
    const removed: string[] = [];
    await this.db.transaction(async (tx) => {
      for (const table of MIRRORED_TABLES as readonly MirroredTable[]) {
        // Ausente no significa vacío: con servidor Fase 1 no borrar tablas todavía no registradas.
        if (!Object.prototype.hasOwnProperty.call(live, table)) continue;
        const ids = live[table];
        if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
          throw new Error("Identificadores de sincronización inválidos.");
        }
        const serverIds = new Set(ids);
        const protectedIds = await pendingRowIds(tx, table);
        const stale = (await localIds(tx, table, workspaceId)).filter((id) => !serverIds.has(id) && !protectedIds.has(id));
        if (stale.length > 0) {
          await deleteMirrorRows(tx, table, stale);
          removed.push(table);
        }
      }
      // Nunca recordar la versión si un pendiente pudo proteger una fila ya borrada.
      const next = snapshot?.movement_token;
      if (next && /^[a-f0-9]{64}$/.test(next) && !(await countOutbox(tx, workspaceId))) {
        await tx.run("insert or replace into meta (key,value) values (?,?)", [key, next]);
      } else {
        await tx.run("delete from meta where key = ?", [key]);
      }
      if (!snapshot?.movements_unchanged) {
        await tx.run("insert or replace into meta (key,value) values (?,?)", [`live_ids_at:${workspaceId}`, String(this.now())]);
      }
      await tx.run(`insert or replace into meta (key, value) values (?, '1')`, [`hydrated:${workspaceId}`]);
    });
    report.hydrated = true;
    if (removed.length > 0) this.onChange({ kind: "data", tables: removed });
    else if (!hydrated) this.onChange({ kind: "data", tables: [] });
  }
}
