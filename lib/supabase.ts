import "react-native-url-polyfill/auto";
import { createClient } from "@supabase/supabase-js";
import { AppState } from "react-native";

import { noteAppResumed, resolveFetchTimeoutMs } from "./fetch-timeout-budget";
import { secureSessionStorage } from "./secure-session-storage";
import { createReadScheduler } from "./postgrest-reads";

const scheduleRead = createReadScheduler();

export const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL ?? "";
export const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? "";

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

/**
 * Timeout global para TODA llamada HTTP de supabase-js (queries, mutations, auth, storage).
 * Tras horas en foreground el socket queda stale: el servidor commitea el write pero la
 * respuesta nunca vuelve y, sin límite, el fetch cuelga para siempre (incidente 2026-07-20:
 * guardar cuenta "cargando" 5 min). Aquí el arreglo es único y cubre todos los formularios.
 * NO afecta:
 *   - el asistente / edge functions → usan su propio fetch (services/queries/workspace-data.ts)
 *   - realtime → usa websockets, no fetch
 *
 * El plazo NO es único: lo decide resolveFetchTimeoutMs, que da más margen a las escrituras
 * de tabla que a las lecturas. El porqué está documentado en lib/fetch-timeout-budget.ts.
 */
function fetchWithTimeout(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const request = typeof input === "object" && "url" in input ? (input as Request) : null;
  const url = typeof input === "string" ? input : (request?.url ?? String(input));
  const method = init?.method ?? request?.method;
  const timeoutMs = resolveFetchTimeoutMs(url, method);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Respetar un signal que el propio supabase-js haya pasado (p. ej. cancelaciones).
  const callerSignal = init?.signal ?? request?.signal;
  const abort = () => controller.abort();
  if (callerSignal?.aborted) abort();
  else callerSignal?.addEventListener("abort", abort, { once: true });
  // La espera también consume el plazo original. Una lectura expirada nunca sale de la cola.
  return scheduleRead(url, method, controller.signal, () =>
    fetch(input, { ...init, signal: controller.signal }),
  ).finally(() => {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", abort);
  });
}

export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        // Keystore del SO con chunking + migración lazy desde AsyncStorage; ver
        // lib/secure-session-storage.ts. El headless lee la sesión por esta misma vía.
        storage: secureSessionStorage,
        persistSession: true,
        autoRefreshToken: true,
        // Critical for React Native: prevents crash trying to parse OAuth URLs
        detectSessionInUrl: false,
      },
      global: { fetch: fetchWithTimeout },
    })
  : null;

// Keep token alive when app comes back to foreground
let lastAppState = AppState.currentState;
AppState.addEventListener("change", (state) => {
  // Solo un regreso DESDE segundo plano deja conexiones muertas. "inactive" (centro de control,
  // una llamada entrante) no congela el proceso, así que no abre la ventana de plazo corto.
  if (state === "active" && lastAppState === "background") noteAppResumed();
  lastAppState = state;
  if (!supabase) return;
  if (state === "active") {
    supabase.auth.startAutoRefresh();
  } else {
    supabase.auth.stopAutoRefresh();
  }
});
