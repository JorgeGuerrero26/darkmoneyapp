import { QueryClient } from "@tanstack/react-query";
import { optionalAnalytics } from "../optional-analytics";

const table = "movement_analytics_signals";
const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
afterEach(() => { client.clear(); jest.restoreAllMocks(); });

it("limita la ausencia a la sesión, usuario y espacio durante cinco minutos", async () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(1000);
  const missing = jest.fn(async () => ({ error: { code: "42P01", message: 'relation "public.movement_analytics_signals" does not exist' } }));
  const run = optionalAnalytics(client, "a", 1);
  expect(await run(table, missing)).toBeNull();
  clock.mockReturnValue(300999);
  await run(table, missing);
  expect(missing).toHaveBeenCalledTimes(1);
  await optionalAnalytics(client, "b", 1)(table, missing);
  await optionalAnalytics(client, "a", 2)(table, missing);
  expect(missing).toHaveBeenCalledTimes(3);
  clock.mockReturnValue(301000);
  const ok = { error: null, data: [1] };
  expect(await run(table, async () => ok)).toBe(ok);
  client.clear();
  await run(table, missing);
  expect(missing).toHaveBeenCalledTimes(4);
});

it.each([
  ["42501", table], ["PGRST204", table], ["PGRST205", table + "_other"], ["42P01", "other"],
  ["", "Network request failed"], ["", "Could not find " + table],
])("no oculta otros errores %s %s", async (code, message) => {
  const run = optionalAnalytics(client, "a", 1);
  const result = { error: { code, message } };
  expect(await run(table, async () => result)).toBe(result);
  expect(await run(table, async () => ({ error: null }))).toEqual({ error: null });
});
