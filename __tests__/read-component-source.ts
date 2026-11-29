import { readFileSync } from "node:fs";

/** Source audits follow the installed implementation as well as the product adapter. */
export function readComponentSource(file: string): string {
  const source = readFileSync(file, "utf8");
  const shared = source.match(/export \* from "(@jorgeguerrero26\/darkcompany-ui-native\/controls\/[^"\n]+)"/);
  return shared ? `${source}\n${readFileSync(require.resolve(shared[1]), "utf8")}` : source;
}
