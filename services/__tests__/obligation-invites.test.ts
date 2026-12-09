import { noteAppResumed, resetResumeState, RESUME_TIMEOUT_MS } from "../../lib/fetch-timeout-budget";
import { invokeEdgeFunction } from "../queries/workspace-data";
import { loadObligationInvite, respondToObligationInvite } from "../obligation-invites";

jest.mock("../../lib/supabase", () => ({
  supabaseUrl: "https://example.invalid/",
  supabaseAnonKey: "public-key",
}));
jest.mock("../queries/workspace-data", () => ({ invokeEdgeFunction: jest.fn() }));

const invite = {
  title: "Préstamo",
  direction: "receivable",
  counterparty: "Contacto",
  currencyCode: "PEN",
  principalAmount: 100,
  pendingAmount: 100,
  status: "pending",
};

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  resetResumeState();
});

it("reintenta la vista previa tras vencer la primera conexión al volver a la app", async () => {
  jest.useFakeTimers();
  noteAppResumed();
  const fetchMock = jest.spyOn(globalThis, "fetch")
    .mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("Connection stalled")), { once: true });
    }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, invite })));

  const loading = loadObligationInvite("invite-token", new AbortController().signal);
  await jest.advanceTimersByTimeAsync(RESUME_TIMEOUT_MS);

  await expect(loading).resolves.toEqual(invite);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenLastCalledWith("https://example.invalid/functions/v1/obligation-share-invite-details", expect.objectContaining({
    method: "POST",
    headers: { apikey: "public-key", "Content-Type": "application/json" },
    body: '{"token":"invite-token"}',
  }));
});

it("muestra un error en español cuando los dos intentos fallan", async () => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network request failed"));

  await expect(loadObligationInvite("invite-token", new AbortController().signal)).rejects.toMatchObject({
    message: expect.stringContaining("Revisa tu conexión"),
    retryable: true,
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("distingue un enlace vencido de un problema de conexión", async () => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));

  await expect(loadObligationInvite("old-token", new AbortController().signal)).rejects.toMatchObject({
    message: "Esta invitación ya no está disponible.",
    retryable: false,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("cancela la petición y omite el reintento al salir de la pantalla", async () => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockImplementation((_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
  }));
  const controller = new AbortController();
  const loading = loadObligationInvite("invite-token", controller.signal);
  controller.abort();

  await expect(loading).rejects.toThrow();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("responde a la invitación mediante el transporte autenticado", async () => {
  await respondToObligationInvite("invite-token", "accept");
  await respondToObligationInvite("invite-token", "decline");

  expect(invokeEdgeFunction).toHaveBeenNthCalledWith(1, "accept-obligation-share", { token: "invite-token" });
  expect(invokeEdgeFunction).toHaveBeenNthCalledWith(2, "decline-obligation-share", { token: "invite-token" });
});
