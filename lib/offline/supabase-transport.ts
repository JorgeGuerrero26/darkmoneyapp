import { supabase } from "../supabase";
import { resolveFetchTimeoutMs } from "../fetch-timeout-budget";
import type { LiveIdSnapshot, PullCursor, PullResponse, PushOp, PushResult, SyncTransport, SubscriptionOccurrencePull } from "./sync-types";

/**
 * Las RPC de la Fase 1 sobre el cliente de Supabase de la app (mismo token, mismos plazos de red).
 * Cualquier error se lanza: el motor lo trata como "no se pudo ahora" y reintenta; los rechazos
 * de una operación concreta no son errores de transporte, llegan dentro de `push_batch`.
 */
async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  if (!supabase) throw new Error("Supabase no está configurado.");
  // supabase-js resolves/refreshes the session BEFORE invoking the configured fetch.
  // Bound the whole operation, including that wait, and abort a late request too.
  const controller = new AbortController();
  const deadline = resolveFetchTimeoutMs(`/rest/v1/rpc/${name}`, "POST");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`Timeout (${deadline}ms) at offline:${name}`), {
        name: "TimeoutError", label: `offline:${name}`, timeoutMs: deadline,
      }));
    }, deadline);
  });
  try {
    const request = supabase.rpc(name, args).abortSignal(controller.signal);
    const { data, error } = await Promise.race([Promise.resolve(request), expired]);
    if (error) {
      const wrapped = new Error(error.message || `Falló ${name}`);
      (wrapped as Error & { code?: string }).code = error.code;
      throw wrapped;
    }
    return data as T;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}

export const supabaseSyncTransport: SyncTransport = {
  get historyVersions() {
    return process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA === "1" &&
      process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS === "1";
  },
  async reserveIdBlocks(workspaceId, counts) {
    try {
      const blocks = await rpc<Record<string, (number | string)[]>>("reserve_id_blocks", {
        p_workspace_id: workspaceId, p_counts: counts,
      });
      return Object.fromEntries(Object.entries(blocks).map(([table, ids]) => [table, ids.map(Number)]));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "PGRST202" || code === "42883") return null;
      throw error;
    }
  },
  async pullSubscriptionOccurrences(workspaceId, cursor, limit) {
    try {
      return await rpc<SubscriptionOccurrencePull>("pull_subscription_occurrences", { p_workspace_id: workspaceId, p_cursor: cursor, p_limit: limit });
    } catch (error) {
      // Compatibilidad mientras la migración aditiva aún no está desplegada. Otros fallos sí se informan.
      const code = (error as { code?: string }).code;
      if (code === "PGRST202" || code === "42883") return null;
      throw error;
    }
  },
  async reserveIds(workspaceId: number, table: string, count: number) {
    const ids = await rpc<Array<number | string>>("reserve_ids", {
      p_workspace_id: workspaceId,
      p_table: table,
      p_count: count,
    });
    return ids.map(Number);
  },

  async pullChanges(workspaceId: number, cursors: Record<string, PullCursor>, tables: readonly string[], limit: number,
    historyToken?: string | null) {
    const args = {
      p_workspace_id: workspaceId,
      p_cursors: cursors,
      p_tables: [...tables],
      p_limit: limit,
    };
    // La primera carga y las continuaciones de una tabla ya usan la ruta directa.
    if (process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA === "1" && tables.length > 1 &&
        tables.some(table => cursors[table]?.since)) {
      try {
        let result: PullResponse | undefined;
        if (process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS === "1" && cursors.subscription_occurrences?.since) {
          try {
            result = await rpc<PullResponse>("pull_changes_with_history", {
              ...args, p_history_token: historyToken ?? null,
            });
            if (!result?.tables) throw new Error("Descarga incremental incompleta.");
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code !== "PGRST202" && code !== "42883") throw error;
          }
        }
        result ??= await rpc<PullResponse>("pull_changes_delta", {
          ...args, p_with_history: !!cursors.subscription_occurrences?.since,
        });
        const pages = result?.tables;
        if (!pages || tables.some(table => {
          const page = pages[table];
          return !page?.next || typeof page.has_more !== "boolean" || !Array.isArray(page.rows) ||
            page.rows.some(row => Number(row.workspace_id) !== workspaceId);
        })) {
          throw new Error("Descarga incremental incompleta.");
        }
        return result;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "PGRST202" && code !== "42883") throw error;
      }
    }
    return rpc<PullResponse>("pull_changes", args);
  },

  async liveIdsSince(workspaceId, tables, token) {
    if (process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS !== "1") return null;
    try {
      const result = await rpc<LiveIdSnapshot>("sync_live_ids_since", {
        p_workspace_id: workspaceId, p_tables: [...tables], p_movement_token: token,
      });
      if (!result || !result.ids || typeof result.movements_unchanged !== "boolean") {
        throw new Error("Respuesta de conciliación incompleta.");
      }
      return result;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "PGRST202" || code === "42883") return null;
      throw error;
    }
  },

  async liveIds(workspaceId: number, tables: readonly string[]) {
    const result = await rpc<{ ids: Record<string, Array<number | string>> }>("sync_live_ids", {
      p_workspace_id: workspaceId,
      p_tables: [...tables],
    });
    return Object.fromEntries(Object.entries(result.ids).map(([table, ids]) => [table, ids.map(Number)]));
  },

  pushBatch(ops: PushOp[]) {
    return rpc<PushResult[]>("push_batch", { p_ops: ops });
  },
};
