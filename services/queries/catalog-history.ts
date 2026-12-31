import type { SupabaseClient } from "@supabase/supabase-js";

import { offlineRuntime } from "../../lib/offline/instance";
import { collapseSubscriptionPaymentRows } from "./subscription-payment-rows";

export type CatalogMovementRow = {
  workspace_id: number; created_by_user_id?: string | null; metadata?: unknown;
  id: number; category_id: number | null; subscription_id: number | null; counterparty_id: number | null;
  movement_type: string; status: string; occurred_at: string;
  source_amount: number | string | null; destination_amount: number | string | null;
  source_account_id: number | null; destination_account_id: number | null;
};

/** A failed page must fail the query, never turn a partial history into a total. */
export async function fetchAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  pageSize = 500,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const result = await page(offset, offset + pageSize - 1);
    if (result.error) throw result.error;
    const batch = result.data ?? [];
    rows.push(...batch);
    if (batch.length < pageSize) return rows;
  }
}

export type CatalogColumn = "category_id" | "subscription_id" | "counterparty_id";
const fields = "id, workspace_id, created_by_user_id, metadata, category_id, subscription_id, counterparty_id, movement_type, status, occurred_at, source_amount, destination_amount, source_account_id, destination_account_id";

async function loadCatalogRows(
  client: SupabaseClient,
  workspaceId: number,
  columns: readonly CatalogColumn[],
  postedOnly: boolean,
) {
  // Conservar todas las partes locales, incluso anuladas, para validar los pagos divididos.
  const local = await offlineRuntime.listRows(workspaceId, "movements").catch(() => null);
  // Continuar justo después de (occurred_at,id) evita volver a ordenar y descartar las páginas anteriores.
  // No pasar el timestamp por Date: PostgreSQL puede distinguir microsegundos dentro del mismo ms.
  const visited = new Set<number>();
  let cursor: { stamp: string; id: number } | undefined;
  const rows = local ?? await fetchAllPages<CatalogMovementRow>(async (from, to) => {
    let query = client.from("movements").select(fields).eq("workspace_id", workspaceId);
    query = columns.length === 1
      ? query.not(columns[0], "is", null)
      : query.or(columns.map((column) => `${column}.not.is.null`).join(","));
    if (postedOnly) query = query.eq("status", "posted");
    if (cursor) {
      const { stamp, id } = cursor;
      query = query.lte("occurred_at", stamp)
        .or(`occurred_at.lt.${stamp},and(occurred_at.eq.${stamp},id.lt.${id})`);
    }
    const result = await query.order("occurred_at", { ascending: false })
      .order("id", { ascending: false }).range(0, to - from);
    if (result.error) throw result.error;
    const page = result.data ?? [];
    for (const row of page) {
      if (row.workspace_id !== workspaceId) throw new Error("El historial no pertenece al espacio consultado.");
      if (visited.has(row.id)) throw new Error("El historial contiene filas repetidas. Actualiza antes de usar sus totales.");
      visited.add(row.id);
    }
    if (page.length === to - from + 1) {
      const last = page[page.length - 1];
      const stamp = last.occurred_at;
      if (typeof stamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(stamp) ||
          !Number.isSafeInteger(last.id) || last.id <= 0) {
        throw new Error("No se pudo continuar el historial de movimientos.");
      }
      cursor = { stamp, id: last.id };
    }
    return result;
  });
  if (local) {
    if (local.some(row => row.workspace_id !== workspaceId)) throw new Error("El historial no pertenece al espacio consultado.");
    if (new Set(local.map(row => row.id)).size !== local.length) throw new Error("El historial contiene filas repetidas. Actualiza antes de usar sus totales.");
  }
  return { rows: rows as CatalogMovementRow[], local: local != null };
}

/** Una lectura paginada por actualización. La promesa se comparte solo dentro de ese espacio y esa carga. */
export function createCatalogHistoryReader(
  client: SupabaseClient,
  workspaceId: number,
  columns: readonly CatalogColumn[] = ["category_id", "subscription_id", "counterparty_id"],
  postedOnly = true,
) {
  let pending: ReturnType<typeof loadCatalogRows> | undefined;
  return async (column: CatalogColumn) => {
    if (!columns.includes(column)) throw new Error("El historial solicitado no forma parte de esta carga.");
    pending ??= loadCatalogRows(client, workspaceId, columns, postedOnly);
    const { rows, local } = await pending;
    if (local && column === "subscription_id" && postedOnly) {
      return { data: collapseSubscriptionPaymentRows(rows, workspaceId), error: null };
    }
    const data = rows.filter((row) => row[column] != null && (!postedOnly || row.status === "posted"));
    if (local) {
      data.sort((a, b) => String(b.occurred_at ?? "").localeCompare(String(a.occurred_at ?? "")) || b.id - a.id);
    }
    if (column !== "subscription_id" || !postedOnly) return { data, error: null };

    // Completar los grupos del servidor aunque alguna parte no tenga suscripción o esté anulada.
    const groups = [...new Set(data.map(row => {
      const meta = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? row.metadata as Record<string, unknown> : {};
      return typeof meta.split_group === "string" && meta.split_group.trim() ? meta.split_group : null;
    }).filter((group): group is string => group !== null))];
    const complete = new Map(data.map(row => [row.id,row]));
    for (let offset = 0; offset < groups.length; offset += 40) {
      const batchGroups = groups.slice(offset,offset+40);
      const groupRows = await fetchAllPages<CatalogMovementRow>((from,to) => client.from("movements")
        .select(fields).eq("workspace_id",workspaceId).in("metadata->>split_group",batchGroups)
        .order("id",{ascending:true}).range(from,to));
      if (new Set(groupRows.map(row=>row.id)).size !== groupRows.length) throw new Error("La división cambió durante la lectura. Actualiza para confirmar el total.");
      const returned = new Set(groupRows.map(row=>row.id));
      if (data.some(row=>batchGroups.includes((row.metadata as Record<string,unknown>)?.split_group as string) && !returned.has(row.id))) {
        throw new Error("La división ya no está disponible completa. Actualiza para confirmar el historial.");
      }
      for (const row of groupRows) {
        if (row.workspace_id !== workspaceId || !batchGroups.includes((row.metadata as Record<string,unknown>)?.split_group as string)) {
          throw new Error("La respuesta del historial no pertenece al grupo y espacio consultados.");
        }
        const old=complete.get(row.id);
        if (old && JSON.stringify(old) !== JSON.stringify(row)) throw new Error("El historial cambió durante la lectura. Actualiza para confirmar el total.");
        complete.set(row.id,row);
      }
    }
    return { data: collapseSubscriptionPaymentRows([...complete.values()], workspaceId), error: null };
  };
}

export function fetchCatalogMovementRows(
  client: SupabaseClient,
  workspaceId: number,
  column: CatalogColumn,
  postedOnly = true,
) {
  return createCatalogHistoryReader(client, workspaceId, [column], postedOnly)(column);
}
