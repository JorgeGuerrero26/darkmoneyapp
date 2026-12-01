import { confirmPendingWrite, isAmbiguousTransportError, type TransportWriteError } from "@jorgeguerrero26/darkcompany-core";
import { CONFIRM_LOOKUP_TIMEOUT_MS } from "./fetch-timeout-budget";
import { withTimeout } from "./promise-utils";

export { isAmbiguousTransportError, shouldConfirmIdempotentWrite } from "@jorgeguerrero26/darkcompany-core";

/**
 * Claves de idempotencia para inserts (movements.client_dedupe_key).
 *
 * No requiere aleatoriedad criptográfica: solo evita colisiones entre intentos
 * de registro distintos del mismo workspace (Hermes no trae crypto.randomUUID).
 */
export function newClientDedupeKey(prefix: string): string {
  const time = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}:${time}-${rand}`;
}

/**
 * ¿El backend está despertando?
 *
 * PostgREST devuelve estos códigos cuando no pudo hablar con la base o recargar su caché de
 * esquema: el statement **nunca llegó a ejecutarse**. Por eso reintentar es seguro incluso en
 * escrituras no idempotentes — no hay nada que duplicar. El propio mensaje de PGRST002 lo dice:
 * "Could not query the database for the schema cache. Retrying."
 *
 * Pasa al abrir la app tras horas en segundo plano, que es justo cuando el usuario va deprisa a
 * registrar algo: medido el 2026-08-14 a las 06:41 (7 consultas en 2 s) y el 2026-08-25 a las
 * 06:46. Antes se mostraban como un fallo definitivo porque traían código, y
 * `isAmbiguousTransportError` descarta todo lo que lo tenga.
 */
const BACKEND_WARMUP_CODES = new Set(["PGRST001", "PGRST002", "PGRST003"]);

export function isBackendWarmingUp(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code.trim() : "";
  if (BACKEND_WARMUP_CODES.has(code)) return true;
  // React Query envuelve el error en Error y el código viaja dentro del mensaje.
  const message = typeof e.message === "string" ? e.message : "";
  if (!message) return false;
  return (
    [...BACKEND_WARMUP_CODES].some((c) => message.includes(c)) ||
    message.toLowerCase().includes("schema cache")
  );
}

/**
 * Espera creciente entre intentos de confirmación. La suma (~7,7 s) es el margen que le damos
 * al servidor para terminar una escritura que el cliente ya abortó.
 */
export const IDEMPOTENT_CONFIRM_BACKOFF_MS = [0, 1_200, 2_500, 4_000];

/** Product policy: keep existing timeouts, backoff and error labels in this adapter. */
export function confirmIdempotentWrite<T>(
  lookup: () => PromiseLike<{ data: T | null; error: TransportWriteError | null }>,
  opts?: { sleep?: (ms: number) => Promise<void>; schedule?: readonly number[]; lookupTimeoutMs?: number },
): Promise<T | null> {
  return confirmPendingWrite(lookup, {
    schedule: opts?.schedule ?? IDEMPOTENT_CONFIRM_BACKOFF_MS,
    sleep: opts?.sleep,
    isAmbiguousError: isAmbiguousTransportError,
    runLookup: (request) => withTimeout(Promise.resolve(request()), opts?.lookupTimeoutMs ?? CONFIRM_LOOKUP_TIMEOUT_MS, "confirmar el guardado"),
  });
}
