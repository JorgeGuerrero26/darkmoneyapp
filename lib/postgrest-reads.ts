// Limitar ráfagas de listas y agregados por proceso. Las confirmaciones por clave,
// mutaciones, sincronización RPC, autenticación y archivos no esperan en esta cola.
const collections = /\/rest\/v1\/(accounts|budgets|categories|counterparties|movements|subscriptions|recurring_income|workspaces|workspace_members|obligation_events|obligations|v_account_balances|v_budget_progress|v_obligation_summary|v_counterparty_summary|v_latest_exchange_rates)(?:\?|$)/;
const singleRow = /[?&](id|client_dedupe_key)=eq\./;

export function createReadScheduler(limit = 4) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid read limit");
  let active = 0;
  const pending = new Set<() => void>();

  function release() {
    active--;
    pending.values().next().value?.();
  }

  return async function schedule<T>(url: string, method: string | undefined, signal: AbortSignal, start: () => Promise<T>) {
    if ((method ?? "GET").toUpperCase() !== "GET" || !collections.test(url) || singleRow.test(url)) return start();
    const aborted = () => Object.assign(new Error("Aborted"), { name: "AbortError" });
    if (signal.aborted) throw aborted();
    if (active < limit) {
      active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const take = () => {
          pending.delete(take);
          signal.removeEventListener("abort", cancel);
          active++;
          resolve();
        };
        const cancel = () => {
          pending.delete(take);
          reject(aborted());
        };
        pending.add(take);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      if (signal.aborted) throw aborted();
      return await start();
    } finally {
      release();
    }
  };
}
