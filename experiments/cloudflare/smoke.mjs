// Run the same test entry points with the app's bundler resolution.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(new URL("./node_modules/tsx/dist/cli.mjs", import.meta.url));
const scripts = JSON.parse(readFileSync("package.json")).scripts;
for (const suite of ["accounts", "dashboard", "parity"]) {
  const run = (...args) => execFileSync(process.execPath, args, { stdio: "inherit" });
  run("node_modules/typescript/bin/tsc", "-p", `tsconfig.${suite}-tests.json`,
    "--module", "preserve", "--moduleResolution", "bundler", "--noEmit");
  const [, ...steps] = scripts["test:" + suite].split(" && node ");
  if (!steps.length) throw Error("No smoke tests found");
  for (const path of steps) run(cli, path.replace(/^\.tmp\/[^/]+\//, "").replace(/\.js$/, ".ts"));
}
