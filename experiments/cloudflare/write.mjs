import { check, id, member, object, uuid } from "./access.mjs";
import { columns, events, writableTables } from "./columns.mjs";
import { parents } from "./schema.mjs";
import { date, decimal, normalize, utc } from "./values.mjs";

const managed = ["id","workspace_id","created_at","updated_at","created_by_user_id","updated_by_user_id"];
const review = {
  movements: ["posted","source_amount","destination_amount","source_account_id","destination_account_id","fx_rate","occurred_at"],
  obligations: ["active","principal_amount","counterparty_id","currency_code"],
};
const canWrite = "EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=? AND role IN ('owner','admin','member'))";

function reservation({ sql, uid, ws }, table, count) {
  check(writableTables.includes(table) && id(count) && count <= 500);
  return sql(`INSERT INTO sequences(name,last_id)
    SELECT ?,COALESCE((SELECT seq FROM sqlite_sequence WHERE name=?),0)+? WHERE ${canWrite}
    ON CONFLICT(name) DO UPDATE SET last_id=max(last_id+?,excluded.last_id) RETURNING last_id`,
    table, table, count, ws, uid, count);
}

function reservedIds(result, count) {
  check(result && id(result.last_id), 403);
  return Array.from({ length: count }, (_, i) => result.last_id - count + i + 1);
}

async function reserveBlocks(ctx, counts) {
  check(object(counts));
  const entries = Object.entries(counts);
  check(entries.length > 0 && entries.length <= 14);
  // Validar todo antes de escribir. D1 ejecuta el lote en una transacción.
  const statements = entries.map(([table, count]) => {
    check(id(count) && count <= 200);
    return reservation(ctx, table, count);
  });
  const results = await ctx.db.batch(statements);
  return Object.fromEntries(entries.map(([table, count], i) =>
    [table, reservedIds(results[i].results[0], count)]));
}

function field(table, key, raw) {
  const type = columns[table][key];
  if (raw == null) { check(type.endsWith("?")); return null; }
  if (type.startsWith("int")) {
    check(Number.isSafeInteger(raw) && (!parents[key] || id(raw)));
    return raw;
  }
  if (type.startsWith("numeric")) {
    const precision = (table === "movements" && key !== "fx_rate") || table === events ? 14 : 18;
    return decimal(raw, Number(type.replace("?", "").split(":")[1]), precision);
  }
  if (type.startsWith("bool")) { check(typeof raw === "boolean"); return Number(raw); }
  if (type.startsWith("jsonb")) return JSON.stringify(raw);
  if (type.startsWith("timestamptz")) return utc(raw);
  if (type.startsWith("date")) return date(raw);
  check(typeof raw === "string" && raw.length <= 16384);
  return raw;
}
const cents = value => BigInt(decimal(value, 2).replace(".", ""));
function failure(ops, code, index) {
  return ops.map((op, i) => ({ op_id: op.op_id, table: op.table, row_id: op.row_id,
    status: "rejected", group_id: op.group_id, code: index == null || index === i ? code : "group_failed" }));
}

function decode({ result }, replayed) {
  const r = JSON.parse(result);
  if (r.row) r.row = normalize(r.table, r.row);
  if (replayed) r.replayed = true;
  return r;
}
export async function signature(op) {
  const sort = (_, v) => object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v;
  const input = new TextEncoder().encode(JSON.stringify(op, sort));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", input))).join(".");
}

function nextStamp(previous) {
  const clock = utc(new Date().toISOString());
  if (!previous || previous < clock) return clock;
  const fraction = Number(previous.slice(20,26)) + 1;
  return fraction < 1e6 ? previous.slice(0,20) + String(fraction).padStart(6,"0") + "Z"
    : utc(new Date(Date.parse(previous) + 1).toISOString());
}

// One optimistic revision per workspace. A failed compare, constraint or receipt aborts the whole D1 batch.
async function commit(ctx, ops, attempt = 0) {
  const { ws, uid, db, sql } = ctx;
  const signatures = await Promise.all(ops.map(signature));
  const [version, receipts] = await db.batch([
    sql("SELECT version,stamp FROM revisions WHERE ws=?", ws),
    sql(`SELECT * FROM sync_applied_ops WHERE user_id=? AND workspace_id=? AND op_id IN (${ops.map(() => "?")})`,
      uid, ws, ...ops.map(o => o.op_id)),
  ]);
  const old = version.results[0];
  const stamp = nextStamp(old?.stamp);
  if (receipts.results.length) {
    const saved = ops.map(op => receipts.results.find(r => r.op_id === op.op_id));
    if (saved.some((r, i) => r?.signature !== signatures[i])) return failure(ops, "invalid_op");
    return saved.map(r => decode(r, true));
  }
  const statements = [sql(`INSERT INTO revisions(ws,version,stamp)
    VALUES(?,CASE WHEN COALESCE((SELECT version FROM revisions WHERE ws=?),0)=? AND ${canWrite}
    THEN ? ELSE -1 END,?) ON CONFLICT(ws) DO UPDATE SET version=excluded.version,stamp=excluded.stamp`,
    ws, ws, old?.version ?? 0, ws, uid, (old?.version ?? 0) + 1, stamp)];
  const planned = new Map();
  const positions = [];
  const paid = new Map();
  async function current(table, key) {
    const ref = table + ":" + key;
    if (!planned.has(ref)) {
      const row = await sql(`SELECT * FROM ${table} WHERE id=? AND workspace_id=?`, key, ws).first();
      planned.set(ref, row);
    }
    return planned.get(ref);
  }
  for (const [i, op] of ops.entries()) {
    const { table, row_id: key, kind } = op;
    const bad = code => failure(ops, code, i);
    if (!writableTables.includes(table) || !id(key) || !object(op.fields) ||
      !["insert","update","delete"].includes(kind) || (table === events && kind !== "insert")) return bad("invalid_op");
    if (table === "recurring_income_occurrences" &&
      (kind !== "insert" || !op.group_id || !ops.some(o => o.table === "recurring_income" &&
        o.row_id === op.fields.recurring_income_id && o.kind === "update") ||
        !ops.some(o => o.table === "movements" && o.row_id === op.fields.movement_id && o.kind === "insert"))) {
      return bad("invalid_op");
    }
    const fields = {};
    let base;
    try {
      base = op.base_updated_at == null ? null : utc(op.base_updated_at);
      for (const [k,v] of Object.entries(op.fields)) {
        if (managed.includes(k)) continue;
        if (!Object.hasOwn(columns[table], k)) return bad("unknown_column");
        fields[k] = field(table, k, v);
      }
    } catch { return bad("check_violation"); }
    const row = kind === "insert" ? null : await current(table, key);
    if (table === "workspace_financial_goals") {
      if ((row && row.user_id !== uid) || (fields.user_id && fields.user_id !== uid)) return bad("forbidden");
      if (kind === "insert") fields.user_id = uid;
    }
    const conflict = row && base && row.updated_at > base;
    let result = { op_id: op.op_id, group_id: op.group_id, table, row_id: key, status: "applied" };
    const ref = table + ":" + key;
    if (kind === "delete") {
      if (!row) result.status = "noop";
      else if (conflict) {
        const rejected = bad("edited_since");
        rejected[i].row = normalize(table, row);
        return rejected;
      } else {
        statements.push(sql(`DELETE FROM ${table} WHERE id=? AND workspace_id=?`, key, ws));
        planned.set(ref, null);
      }
    } else {
      if (kind === "update" && !row) return bad("row_not_found");
      for (const [name, value] of Object.entries(fields)) {
        if (parents[name] && value != null && !await current(parents[name], value)) return bad("dependency");
      }
      if (table === events) {
        const obligation = await current("obligations", fields.obligation_id ?? 0);
        if (!obligation || !fields.amount || cents(fields.amount) <= 0n) return bad("check_violation");
        if (fields.movement_id && (!op.group_id ||
          !ops.some(o => o.table === "movements" && o.row_id === fields.movement_id &&
            o.fields.obligation_id === fields.obligation_id))) return bad("dependency");
        if (fields.event_type === "payment") {
          if (fields.movement_id) {
            const movement = await current("movements", fields.movement_id);
            const side = obligation.direction === "receivable" ? "destination_amount" : "source_amount";
            if (!movement || movement.movement_type !== "obligation_payment" ||
              movement[side] !== fields.amount || (movement.status ?? "posted") !== "posted") return bad("check_violation");
          }
          const parent = fields.obligation_id;
          if (!paid.has(parent)) {
            const history = await sql("SELECT amount FROM obligation_events WHERE obligation_id=? AND event_type='payment'", parent).all();
            paid.set(parent, history.results.reduce((n, e) => n + cents(e.amount), 0n));
          }
          const total = paid.get(parent) + cents(fields.amount);
          if (total > cents(obligation.principal_amount)) return bad("check_violation");
          paid.set(parent, total);
        }
      }
      if (kind === "insert" && table === "movements" && fields.client_dedupe_key != null) {
        const prev = await sql("SELECT * FROM movements WHERE workspace_id=? AND client_dedupe_key=?", ws, fields.client_dedupe_key).first();
        if (prev) {
          const core = ["movement_type","source_amount","destination_amount","source_account_id","destination_account_id",
            "fx_rate","occurred_at","obligation_id","subscription_id"];
          if (core.some(k => (fields[k] ?? null) !== prev[k]) || (fields.status ?? "posted") !== prev.status) {
            return bad("duplicate");
          }
          result.status = "noop";
          result.row_id = prev.id;
        }
      }
      if (kind === "insert" && result.status !== "noop") {
        Object.assign(fields, { id: key, created_at: stamp, updated_at: stamp });
        if (table !== events) fields.workspace_id = ws;
        if (columns[table].created_by_user_id) fields.created_by_user_id = uid;
        if (columns[table].updated_by_user_id) fields.updated_by_user_id = uid;
        statements.push(sql(`INSERT INTO ${table}(${Object.keys(fields)}) VALUES(${Object.keys(fields).map(() => "?")})`,
          ...Object.values(fields)));
        planned.set(ref, fields);
      }
      if (kind === "update") {
        if (!Object.keys(fields).length) result.status = "noop";
        else {
          if (conflict) {
            result.status = "merged";
            const [status, ...keys] = review[table] ?? [];
            const previous = Object.fromEntries(keys.filter(k => k in fields && fields[k] !== row[k]).map(k => [k, row[k]]));
            if (row.status === status && Object.keys(previous).length) {
              result.status = "review";
              result.previous = previous;
            }
          }
          fields.updated_at = stamp;
          if (columns[table].updated_by_user_id) fields.updated_by_user_id = uid;
          statements.push(sql(`UPDATE ${table} SET ${Object.keys(fields).map(k => k + "=?")} WHERE id=? AND workspace_id=?`,
            ...Object.values(fields), key, ws));
          planned.set(ref, { ...row, ...fields });
        }
      }
    }
    // Capture the actual row, including defaults, inside the same transaction as the change.
    const projection = Object.keys(columns[table]).map(k => `'${k}',${k}`).join(",");
    const args = [uid, ws, op.op_id, signatures[i], JSON.stringify(result)];
    const insert = "INSERT INTO sync_applied_ops(user_id,workspace_id,op_id,signature,result)";
    positions.push(statements.length);
    if (kind === "delete") statements.push(sql(insert + " VALUES(?,?,?,?,?) RETURNING result", ...args));
    else {
      const scope = table === events ? "obligation_id IN (SELECT id FROM obligations WHERE workspace_id=?)" : "workspace_id=?";
      statements.push(sql(`${insert} VALUES(?,?,?,?,(
        SELECT json_set(?,'$.row',json_object(${projection})) FROM ${table} WHERE id=? AND ${scope}
      )) RETURNING result`, ...args, result.row_id, ws));
    }
  }
  try {
    const results = await db.batch(statements);
    return positions.map(p => decode(results[p].results[0], false));
  } catch (err) {
    const message = String(err);
    if (/version\s*>=\s*0/.test(message) && attempt < 5) {
      await member(ctx, true);
      return commit(ctx, ops, attempt + 1);
    }
    if (/FOREIGN KEY|dependency/.test(message)) return failure(ops, "dependency");
    if (/UNIQUE/.test(message)) return failure(ops, "duplicate");
    if (/CHECK constraint|NOT NULL/.test(message)) return failure(ops, "check_violation");
    throw err;
  }
}

export async function write(ctx, path, body) {
  await member(ctx, true);
  if (path === "reserve_id_blocks") return reserveBlocks(ctx, body.counts);
  if (path === "reserve_ids") {
    return reservedIds(await reservation(ctx, body.table, body.count).first(), body.count);
  }
  const { ops } = body;
  check(path === "push_batch" && Array.isArray(ops) && ops.length > 0 && ops.length <= 100);
  check(ops.every(op => object(op) && op.workspace_id === ctx.ws && uuid(op.op_id)
    && (op.group_id == null || uuid(op.group_id))));
  check(new Set(ops.map(op => op.op_id)).size === ops.length);
  const groups = new Map();
  for (const op of ops) {
    const key = op.group_id ?? Symbol();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(op);
  }
  const byId = new Map();
  for (const group of groups.values()) {
    const { group_size: size, group_id: gid } = group[0];
    const invalid = gid && (!id(size) || size < 2 || size > 10 || group.some(o => o.group_size !== size));
    const results = invalid ? failure(group, "invalid_op") :
      gid && size !== group.length ? failure(group, "group_incomplete") : await commit(ctx, group);
    for (const r of results) byId.set(r.op_id, r);
  }
  return ops.map(op => byId.get(op.op_id));
}
