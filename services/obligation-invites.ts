import { DEFAULT_EDGE_TIMEOUT_MS } from "../lib/ai-request-utils";
import { resolveFetchTimeoutMs } from "../lib/fetch-timeout-budget";
import { supabaseAnonKey, supabaseUrl } from "../lib/supabase";
import { invokeEdgeFunction } from "./queries/workspace-data";

export type ObligationInvitePreview = {
  title: string;
  direction: string;
  counterparty: string;
  currencyCode: string;
  principalAmount: number;
  currentPrincipalAmount?: number;
  pendingAmount: number;
  status?: "pending" | "accepted" | "declined";
  message?: string | null;
};

type PreviewResponse = { ok: boolean; invite?: ObligationInvitePreview };
type InviteResponse = { ok: boolean; error?: string; alreadyAccepted?: boolean; alreadyDeclined?: boolean };

const CONNECTION_ERROR = "No pudimos conectarnos para cargar la invitación. Revisa tu conexión e inténtalo de nuevo.";

export class ObligationInvitePreviewError extends Error {
  constructor(message: string, public readonly retryable: boolean) {
    super(message);
    this.name = "ObligationInvitePreviewError";
  }
}

async function fetchPreview(endpoint: string, token: string, timeout: number, signal: AbortSignal) {
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(abort, timeout);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { apikey: supabaseAnonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal: request.signal,
    });
    const data = response.ok ? (await response.json()) as PreviewResponse | null : null;
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export async function loadObligationInvite(token: string, signal: AbortSignal): Promise<ObligationInvitePreview> {
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new ObligationInvitePreviewError("El servicio de invitaciones no está configurado.", false);
  }
  if (!token.trim()) throw new ObligationInvitePreviewError("La invitación no es válida.", false);

  // La vista previa usa el token de invitación y también funciona antes de iniciar sesión.
  const endpoint = `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/obligation-share-invite-details`;
  const timeouts = [resolveFetchTimeoutMs(endpoint, "POST"), DEFAULT_EDGE_TIMEOUT_MS];
  for (const timeout of timeouts) {
    if (signal.aborted) break;
    const result = await fetchPreview(endpoint, token, timeout, signal).catch(() => null);
    if (!result || result.status === 408 || result.status >= 500) continue;
    if (result.data?.ok && result.data.invite) return result.data.invite;
    if (result.status === 409) throw new ObligationInvitePreviewError("Esta invitación ya fue rechazada.", false);
    if (result.status === 404 || result.status === 410) {
      throw new ObligationInvitePreviewError("Esta invitación ya no está disponible.", false);
    }
    if (result.status === 400) throw new ObligationInvitePreviewError("La invitación no es válida.", false);
    throw new ObligationInvitePreviewError("No pudimos cargar la invitación. Inténtalo de nuevo.", true);
  }

  throw new ObligationInvitePreviewError(CONNECTION_ERROR, true);
}

export function respondToObligationInvite(token: string, decision: "accept" | "decline") {
  const name = decision === "accept" ? "accept-obligation-share" : "decline-obligation-share";
  return invokeEdgeFunction<InviteResponse>(name, { token });
}
