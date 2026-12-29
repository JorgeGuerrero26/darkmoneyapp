import { columns } from "./columns.mjs";
import { check } from "./access.mjs";

export function date(value) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value));
  const d = new Date(value);
  check(Number.isFinite(d.getTime()) && d.toISOString().slice(0,10) === value);
  return value;
}

export function utc(value) {
  check(typeof value === "string");
  const m = /^(\d{4}-\d\d-\d\d)[T ]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  check(m && Number.isFinite(Date.parse(value)));
  date(m[1]);
  return new Date(value).toISOString().slice(0, 19) + "." + (m[5] ?? "").padEnd(6, "0") + "Z";
}

// Same ties-away-from-zero rule as PostgreSQL numeric(p,s).
export function decimal(input, scale, precision = 18) {
  check(typeof input === "number" || typeof input === "string");
  let s = String(input);
  // Small numeric FX rates may arrive as 1e-8 after JSON parsing.
  const scientific = typeof input === "number" && /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(s);
  if (scientific) {
    const [, sign, first, fraction = "", exponent] = scientific;
    check(Number(exponent) <= 48);
    s = sign + "0." + "0".repeat(Number(exponent) - 1) + first + fraction;
  }
  check(s.length <= 64 && /^-?\d+(\.\d+)?$/.test(s));
  const [whole, frac = ""] = s.replace("-", "").split(".");
  let n = BigInt(whole + frac.padEnd(scale, "0").slice(0, scale));
  if (frac[scale] >= "5") n++;
  check(n < 10n ** BigInt(precision));
  const digits = String(n).padStart(scale + 1, "0");
  return (n && s.startsWith("-") ? "-" : "") + digits.slice(0, -scale) + "." + digits.slice(-scale);
}

export function normalize(table, row) {
  const fields = columns[table];
  const result = { ...row };
  for (const [key, raw] of Object.entries(row)) {
    if (raw == null) continue;
    const type = fields[key]?.replace("?", "");
    if (type === "jsonb") result[key] = JSON.parse(raw);
    if (type === "bool") result[key] = Boolean(raw);
    if (type?.startsWith("numeric:")) result[key] = decimal(raw, Number(type.split(":")[1]));
    if (type === "timestamptz") result[key] = utc(raw);
  }
  return result;
}
