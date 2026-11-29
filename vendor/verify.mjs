import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const directory = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(directory, "..", "package.json"), "utf8"),
);
const { packages } = JSON.parse(
  readFileSync(join(directory, "darkcompany-packages.json"), "utf8"),
);
for (const [name, pkg] of Object.entries(packages)) {
  if (pkg.file.includes("/") || pkg.file.includes("\\"))
    throw new Error("Invalid package archive path");
  if (manifest.dependencies[name] !== `file:vendor/${pkg.file}`)
    throw new Error(`Dependency does not match package manifest: ${name}`);
  const digest = createHash("sha256")
    .update(readFileSync(join(directory, pkg.file)))
    .digest("hex");
  if (digest !== pkg.sha256)
    throw new Error(`Package checksum mismatch: ${name}`);
}
console.log(
  `Verified ${Object.keys(packages).length} DarkCompany package archives`,
);
