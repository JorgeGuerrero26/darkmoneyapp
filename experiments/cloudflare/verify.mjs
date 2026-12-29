import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const web = fileURLToPath(new URL("../../../DarkMoney/", import.meta.url));
const env = { ...process.env, CI: "1", EXPO_NO_DOTENV: "1", EXPO_PUBLIC_SUPABASE_URL: "", EXPO_PUBLIC_SUPABASE_ANON_KEY: "" };
const node = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, stdio: "inherit", env });
const npm = (cwd, name) => node(cwd, process.env.npm_execpath, "run", name);
node(root, "--test", "supabase/tests/budget-progress.test.mjs");
for (const suite of ["offline-e2e","catalog-money","movements"]) npm(root, "test:" + suite);
node(root, "experiments/cloudflare/smoke.mjs");
npm(fileURLToPath(new URL(".",import.meta.url)), "test");
if (process.argv.includes("--web")) {
  if (!existsSync(web + "/package.json")) throw Error("Falta el repositorio hermano DarkMoney");
  env.NODE_PATH = fileURLToPath(new URL("./node_modules",import.meta.url));
  for (const key of [
    "parity","subscription-parity","subscription-receipts","subscription-split-server","offline-queue",
    "notification-parity","detected-movement-parity","recurring-income-parity","budget-parity","catalog-parity",
    "subscription-permissions","subscription-write-results",
  ]) npm(web, "test:" + key);
}
