import { createReadScheduler } from "../postgrest-reads";

const url = "https://local.invalid/rest/v1/movements?workspace_id=eq.7";
const signal = () => new AbortController().signal;

it("limita once lecturas a cuatro simultáneas y conserva el orden de salida", async () => {
  const tables = ["workspace_members","workspaces","accounts","v_account_balances","categories",
    "counterparties","v_counterparty_summary","subscriptions","recurring_income","movements","v_latest_exchange_rates"];
  const schedule = createReadScheduler();
  const order: string[] = [];
  let active = 0, peak = 0;
  await Promise.all(tables.map(table => schedule(url.replace("movements",table),undefined,signal(),async () => {
    order.push(table);
    peak = Math.max(peak,++active);
    await Promise.resolve();
    active--;
  })));
  expect(order).toEqual(tables);
  expect(peak).toBe(4);
});

it("evita bloquear confirmaciones, escrituras, autenticación y RPC", async () => {
  const schedule = createReadScheduler(1);
  let release!: () => void;
  const occupied = schedule(url,"GET",signal(),() => new Promise<void>(r => { release = r; }));
  try {
    for (const [path,method] of [
      [url,"POST"],[url,"PATCH"],[url,"DELETE"],["/auth/v1/token","GET"],
      [url+"&id=eq.3","GET"],[url+"&client_dedupe_key=eq.test","GET"],["/rest/v1/rpc/push_batch","POST"],
    ]) await expect(schedule(path,method,signal(),async () => 7)).resolves.toBe(7);
  } finally { release(); await occupied; }
});

it("cancela en cola sin enviar y libera la plaza ante una excepción", async () => {
  const schedule = createReadScheduler(1);
  const controller = new AbortController();
  const start = jest.fn(async () => 9);
  const fail = schedule(url,"GET",signal(),async () => { throw Error("network"); });
  const skipped = schedule(url,"GET",controller.signal,start);
  const tail = schedule(url,"GET",signal(),async () => 8);
  controller.abort();
  await expect(fail).rejects.toThrow("network");
  await expect(skipped).rejects.toMatchObject({name:"AbortError"});
  await expect(tail).resolves.toBe(8);
  await expect(schedule(url,"GET",controller.signal,start)).rejects.toMatchObject({name:"AbortError"});
  expect(start).not.toHaveBeenCalled();
});
