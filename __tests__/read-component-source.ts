import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Audit the installed implementation through compatibility entries and product adapters. */
export function readComponentSource(file: string, visited = new Set<string>()): string {
  if (visited.has(file)) return "";
  visited.add(file);
  const source = readFileSync(file, "utf8");
  const dependencies = [...source.matchAll(/from ["'](@jorgeguerrero26\/darkcompany-ui-native[^"'\n]+)["']/g)].map((match) => require.resolve(match[1]));
  if (file.replace(/\\/g, "/").includes("node_modules/@jorgeguerrero26/darkcompany-ui-native/")) {
    for (const match of source.matchAll(/export \* from ["'](\.[^"'\n]+)["']/g)) dependencies.push(require.resolve(resolve(dirname(file), match[1])));
  }
  return [source, ...dependencies.map((dependency) => readComponentSource(dependency, visited))].join("\n");
}
