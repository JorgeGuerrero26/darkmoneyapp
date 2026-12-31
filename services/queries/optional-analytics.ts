import type { QueryClient } from "@tanstack/react-query";

type OptionalTable = "movement_analytics_signals" | "workspace_analytics_snapshots";
type Failure = { code?: string; message?: string } | null;

// Solo se recuerda la ausencia de la tabla. La marca no se persiste ni guarda filas.
// El QueryClient se limpia al salir de la sesión. El aprendizaje se consulta por separado.
export function optionalAnalytics(client: QueryClient, userId: string, workspaceId: number) {
  return async function run<T extends { error: Failure }>(
    table: OptionalTable,
    request: () => PromiseLike<T>,
  ): Promise<T | null> {
    const key = ["analytics-table-missing", userId, workspaceId, table];
    const until = client.getQueryData<number>(key);
    if (until && until > Date.now()) return null;

    const result = await request();
    const { error } = result;
    if (
      (error?.code === "PGRST205" || error?.code === "42P01") &&
      new RegExp(`\\b${table}\\b`, "i").test(error.message ?? "")
    ) {
      client.setQueryData(key, Date.now() + 5 * 60_000);
      return null;
    }
    return result;
  };
}
