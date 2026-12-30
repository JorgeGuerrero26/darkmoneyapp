// Development only. The existing Supabase client sends its token to the same local gateway.
type Config = { development: boolean; url?: string; spaces?: string };
type Row = Record<string, unknown>;
type Page = { rows: Row[]; has_more: boolean; next: { since: string; after_id: number } };
type Request = { ws: number; tables: string[]; limit: number; cursors: { accounts?: Page["next"] } };

export function accountReader(config: Config, workspaceId: number) {
  if (!config.development || !/^http:\/\/(127\.0\.0\.1|localhost):54321\/?$/.test(config.url ?? "")) return "postgres";
  const selected = config.spaces?.split(",").map(s => s.trim());
  return Number.isSafeInteger(workspaceId) && workspaceId > 0 && selected?.includes(String(workspaceId))
    ? "d1" : "postgres";
}

function comparable(key: string, value: unknown): unknown {
  if (value === null) return null;
  if (key === "opening_balance" || key === "credit_limit") {
    if (!/^-?\d+(\.\d{1,2})?$/.test(String(value))) throw Error("Importe de cuenta inválido");
    return String(value).replace(/(\.\d)0$/, "$1").replace(/\.0$/, "");
  }
  if (key === "created_at" || key === "updated_at") {
    const iso = String(value);
    const usec = iso.match(/\.(\d{1,6})(?:Z|[+-]\d\d:\d\d)$/)?.[1] ?? "";
    return new Date(iso).toISOString().slice(0,19) + "." + usec.padEnd(6, "0");
  }
  return value;
}

export async function selectLabAccounts<T extends Row>(
  config: Config, ws: number, reference: T[], request: (body: Request) => Promise<unknown>,
): Promise<T[]> {
  if (accountReader(config,ws) === "postgres") return reference;
  const rows = new Map<number,Row>();
  const cursors: Request["cursors"] = {};
  const mismatch = () => new Error("La réplica local de cuentas no coincide con PostgreSQL.");
  for (let page = 0; ; page++) {
    if (page >= 50) throw mismatch();
    const result = await request({ ws, tables:["accounts"], limit:500, cursors:{ ...cursors } });
    const part = (result as { tables?: { accounts?: Page } })?.tables?.accounts;
    if (!part || !Array.isArray(part.rows) || typeof part.has_more !== "boolean") throw mismatch();
    for (const row of part.rows) {
      if (row.workspace_id !== ws || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || rows.has(row.id)) throw mismatch();
      rows.set(row.id,row);
    }
    if (!part.has_more) break;
    if (!part.rows.length || !part.next || !part.next.since || !Number.isSafeInteger(part.next.after_id)) throw mismatch();
    cursors.accounts = part.next;
  }
  if (rows.size !== reference.length) throw mismatch();
  return reference.map(original => {
    const replica = rows.get(Number(original.id));
    if (!replica || original.workspace_id !== ws) throw mismatch();
    rows.delete(Number(original.id));
    const selected = Object.entries(original).map(([key,value]) => {
      if (!Object.prototype.hasOwnProperty.call(replica,key) || comparable(key,value) !== comparable(key,replica[key])) throw mismatch();
      return [key,replica[key]];
    });
    return Object.fromEntries(selected) as T;
  });
}
