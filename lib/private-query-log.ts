// Estas claves incluyen el titular y el espacio. Los errores de Storage pueden incluir
// rutas o enlaces firmados. Conservar solo la operación y códigos técnicos conocidos.
const privateOperations = new Set([
  "movement-attachments", "entity-attachments", "entity-attachment-counts",
  "dashboard-analytics", "persist-dashboard-analytics",
]);

export function privateQueryLog(key: readonly unknown[] | undefined, error: unknown) {
  const operation = key?.[0];
  if (typeof operation !== "string" || !privateOperations.has(operation)) return null;
  const info = error as { status?: unknown; statusCode?: unknown; code?: unknown } | null;
  const status = info?.status ?? info?.statusCode;
  const code = typeof info?.code === "string" && /^(PGRST\d{3}|42501|42P01|database_timeout)$/.test(info.code)
    ? info.code : undefined;
  const http = (typeof status === "string" || typeof status === "number") && /^[45]\d{2}$/.test(String(status))
    ? String(status) : undefined;
  return { key: [operation], message: [operation, http, code].filter(Boolean).join(" ") };
}
