import { check, id, member, object, uuid } from "./access.mjs";
import { columns, events, writableTables } from "./columns.mjs";
import { advanceStamp, parents } from "./schema.mjs";
import { date, decimal, normalize, utc } from "./values.mjs";

const managed = ["id","workspace_id","created_at","updated_at","created_by_user_id","updated_by_user_id"];
const review = {
  movements: ["posted","source_amount","destination_amount","source_account_id","destination_account_id","fx_rate","occurred_at"],
  obligations: ["active","principal_amount","counterparty_id","currency_code"],
};
const movementCore = ["movement_type","source_amount","destination_amount","source_account_id","destination_account_id",
  "fx_rate","occurred_at","obligation_id","subscription_id"];
const duplicateFields = ["id","status", ...movementCore].map(k => "d." + k).join(",");
const writerRoles = "('owner','admin','member')";
const canWrite = "EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=? AND role IN " + writerRoles + ")";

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
function assignFields(table, fields, input) {
  for (const [k,v] of Object.entries(input)) {
    if (managed.includes(k)) continue;
    if (!Object.hasOwn(columns[table], k)) return false;
    fields[k] = field(table, k, v);
  }
  return true;
}

function constraintCode(err) {
  const message = String(err);
  if (/FOREIGN KEY|dependency/.test(message)) return "dependency";
  if (/UNIQUE/.test(message)) return "duplicate";
  if (/CHECK constraint|NOT NULL/.test(message)) return "check_violation";
  throw err;
}

function constraintFailure(ops,err) {
  return failure(ops,constraintCode(err));
}

const cents = value => BigInt(decimal(value, 2).replace(".", ""));
function failure(ops, code, index) {
  return ops.map((op, i) => ({ op_id: op.op_id, table: op.table, row_id: op.row_id,
    status: "rejected", group_id: op.group_id, code: index == null || index === i ? code : "group_failed" }));
}

function receiptColumns(table) {
  return Object.keys(columns[table]).map(k => `'${k}',${k}`).join(",");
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

// Read the revision and the caller's receipts in the same authorized snapshot.
// A single movement can also check its references here. Groups keep the ordered
// checks below because a preceding operation can change any of those rows.
async function writeState({ sql, ws, uid }, ops) {
  const [op] = ops;
  const singleInsert = ops.length === 1 && op.table === "movements" && op.kind === "insert" && object(op.fields);
  const refs = singleInsert ? Object.entries(parents).filter(([name]) =>
    Object.hasOwn(columns.movements, name) && id(op.fields[name])) : [];
  const key = singleInsert && typeof op.fields.client_dedupe_key === "string" ? op.fields.client_dedupe_key : null;
  // Only catalog constants become SQL identifiers. Values always use bindings.
  const dependencies = refs.map(([, table]) =>
    "EXISTS(SELECT 1 FROM " + table + " p WHERE p.workspace_id=m.workspace_id AND p.id=?)");
  const { results } = await sql(`
    SELECT r.version,r.stamp,o.op_id,o.signature,o.result,
      ${dependencies.join(" AND ") || "1"} AS valid_refs ${key === null ? "" : "," + duplicateFields}
    FROM workspace_members m
    LEFT JOIN revisions r ON r.ws=m.workspace_id
    LEFT JOIN sync_applied_ops o ON o.workspace_id=m.workspace_id AND o.user_id=m.user_id
      AND o.op_id IN (${ops.map(() => "?")})
    ${key === null ? "" : "LEFT JOIN movements d ON d.workspace_id=m.workspace_id AND d.client_dedupe_key=?"}
    WHERE m.workspace_id=? AND m.user_id=? AND m.role IN ${writerRoles}`,
    ...refs.map(([name]) => op.fields[name]), ...ops.map(o => o.op_id),
    ...(key === null ? [] : [key]), ws, uid,
  ).all();
  check(results.length, 403);
  return { revision: results[0], receipts: results.filter(r => r.op_id != null),
    singleInsert, duplicate: results[0].id == null ? null : results[0] };
}

// Fast path only for a standalone movement. Use the same field codec and receipt
// format as commit(). Invalid envelopes still go through its authorized error path.
async function prepareMovement(ctx, op) {
  const { sql, ws, uid } = ctx;
  const fields = {};
  if (!id(op.row_id) || !object(op.fields) || op.base_updated_at != null) return null;
  try {
    if (!assignFields("movements", fields, op.fields)) return null;
  } catch { return null; }
  Object.assign(fields, { id: op.row_id, workspace_id: ws, created_by_user_id: uid, updated_by_user_id: uid });
  const digest = await signature(op);
  const result = JSON.stringify({ op_id:op.op_id, group_id:op.group_id, table:"movements", row_id:op.row_id, status:"applied" });
  const projection = receiptColumns("movements");
  // Every mutation checks the role and receipt in the same transaction. The schema's
  // BEFORE INSERT triggers enforce the workspace of every non-null reference.
  const fresh = `${canWrite} AND NOT EXISTS(SELECT 1 FROM sync_applied_ops
    WHERE user_id=? AND workspace_id=? AND op_id=?)`;
  const args = [ws, uid, uid, ws, op.op_id];
  return {
    keyed:fields.client_dedupe_key != null,
    statements:[
      sql(`SELECT o.signature,o.result FROM workspace_members m
        LEFT JOIN sync_applied_ops o ON o.workspace_id=m.workspace_id AND o.user_id=m.user_id AND o.op_id=?
        WHERE m.workspace_id=? AND m.user_id=? AND m.role IN ${writerRoles}`, op.op_id, ws, uid),
      // Advance by one microsecond if the previous write used the same millisecond
      // or the clock moved backwards. The next reader must never skip this row.
      sql(`INSERT INTO revisions(ws,version,stamp) SELECT ?,1,? WHERE ${fresh}
        ON CONFLICT(ws) DO UPDATE SET version=version+1,stamp=${advanceStamp("stamp","excluded.stamp")}`,
        ws, nextStamp(), ...args),
      sql(`INSERT INTO movements(${Object.keys(fields)},created_at,updated_at)
        SELECT ${Object.keys(fields).map(() => "?")},stamp,stamp FROM revisions WHERE ws=? AND ${fresh}`,
        ...Object.values(fields), ws, ...args),
      sql(`INSERT INTO sync_applied_ops(user_id,workspace_id,op_id,signature,result)
        SELECT ?,?,?,?,(SELECT json_set(?,'$.row',json_object(${projection}))
          FROM movements WHERE id=? AND workspace_id=?) WHERE ${fresh} RETURNING result`,
        uid, ws, op.op_id, digest, result, op.row_id, ws, ...args),
    ],
    finish(results,offset) {
      const previous = results[offset].results[0];
      check(previous,403);
      if (previous.signature != null && previous.signature !== digest) return failure([op],"invalid_op")[0];
      const replay = previous.signature != null;
      return decode(replay ? previous : results[offset+3].results[0],replay);
    },
  };
}

async function insertMovement(ctx,op,plan) {
  const prepared=await prepareMovement(ctx,op);
  if (!prepared) return null;
  try {
    const batch=await ctx.db.batch([...prepared.statements,...(plan?.statements ?? [])]);
    const result=prepared.finish(batch,0);
    const changes=plan && result.status==="applied" ? plan.finish(batch.slice(prepared.statements.length)) : undefined;
    return {results:[result],changes};
  } catch (err) {
    // A different operation may refer to the same client key. After rollback,
    // the general path compares every financial field and records an exact noop.
    if (/UNIQUE/.test(String(err)) && prepared.keyed) return null;
    return { results:constraintFailure([op], err) };
  }
}

// Only independent inserts, never a group, update or dependent operation.
// Limit the transaction to 40 statements. A constraint rolls the chunk back
// before its members are resolved in their original order by the general path.
async function insertQueuedMovements(ctx,ops) {
  const results=[];
  const chunkSize=10;
  for (let start=0;start<ops.length;start+=chunkSize) {
    const chunk=ops.slice(start,start+chunkSize);
    const plans=await Promise.all(chunk.map(op=>prepareMovement(ctx,op)));
    if (plans.every(Boolean)) {
      let batch;
      try {
        batch=await ctx.db.batch(plans.flatMap(p=>p.statements));
      } catch (err) {
        // Unknown/ambiguous faults must reach the client, not trigger a local retry.
        constraintCode(err);
      }
      if (batch) {
        let offset=0;
        for (const plan of plans) {
          results.push(plan.finish(batch,offset));
          offset+=plan.statements.length;
        }
        continue;
      }
    }
    for (const op of chunk) results.push((await commit(ctx,[op]))[0]);
  }
  return results;
}

// One optimistic revision per workspace. A failed compare, constraint or receipt aborts the whole D1 batch.
async function commit(ctx, ops, attempt = 0) {
  const { ws, uid, db, sql } = ctx;
  const { revision: old, receipts, singleInsert, duplicate } = await writeState(ctx, ops);
  const signatures = await Promise.all(ops.map(signature));
  const stamp = nextStamp(old.stamp);
  if (receipts.length) {
    const saved = ops.map(op => receipts.find(r => r.op_id === op.op_id));
    if (saved.some((r, i) => r?.signature !== signatures[i])) return failure(ops, "invalid_op");
    return saved.map(r => decode(r, true));
  }
  const statements = [sql(`INSERT INTO revisions(ws,version,stamp)
    VALUES(?,CASE WHEN COALESCE((SELECT version FROM revisions WHERE ws=?),0)=? AND ${canWrite}
    THEN ? ELSE -1 END,?) ON CONFLICT(ws) DO UPDATE SET version=excluded.version,stamp=excluded.stamp`,
    ws, ws, old.version ?? 0, ws, uid, (old.version ?? 0) + 1, stamp)];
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
      if (!assignFields(table, fields, op.fields)) return bad("unknown_column");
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
      if (singleInsert) {
        if (!old.valid_refs) return bad("dependency");
      } else {
        for (const [name, value] of Object.entries(fields)) {
          if (parents[name] && value != null && !await current(parents[name], value)) return bad("dependency");
        }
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
        const prev = singleInsert ? duplicate : await sql(
          "SELECT " + duplicateFields + " FROM movements d WHERE d.workspace_id=? AND d.client_dedupe_key=?",
          ws, fields.client_dedupe_key).first();
        if (prev) {
          if (movementCore.some(k => (fields[k] ?? null) !== prev[k]) || (fields.status ?? "posted") !== prev.status) {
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
    const projection = receiptColumns(table);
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
      return commit(ctx, ops, attempt + 1);
    }
    return constraintFailure(ops, err);
  }
}

export async function write(ctx, path, body, plan) {
  if (path !== "push_batch") await member(ctx, true);
  if (path === "reserve_id_blocks") return reserveBlocks(ctx, body.counts);
  if (path === "reserve_ids") {
    return reservedIds(await reservation(ctx, body.table, body.count).first(), body.count);
  }
  const { ops } = body;
  const valid = path === "push_batch" && Array.isArray(ops) && ops.length > 0 && ops.length <= 100 &&
    ops.every(op => object(op) && op.workspace_id === ctx.ws && uuid(op.op_id) &&
      (op.group_id == null || uuid(op.group_id))) &&
    new Set(ops.map(op => op.op_id)).size === ops.length;
  if (!valid) {
    await member(ctx, true);
    check(false);
  }
  const [op] = ops;
  const standalone = ops.length === 1 && op.group_id == null && op.table === "movements" && op.kind === "insert";
  if (plan) check(standalone);
  if (standalone) {
    const saved = await insertMovement(ctx,op,plan);
    if (saved) return plan ? saved : saved.results;
    // Key collisions and malformed fields use the standard authorized path.
    // An absent delta means the client has to pull separately.
    const results = await commit(ctx,ops);
    return plan ? { results } : results;
  }
  if (ctx.batchMovements && ops.every(op => op.group_id == null && op.table === "movements" &&
      op.kind === "insert" && op.base_updated_at == null && op.fields?.obligation_id == null &&
      op.fields?.subscription_id == null && ["income","expense","transfer"].includes(op.fields?.movement_type))) {
    return insertQueuedMovements(ctx,ops);
  }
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
    const error = invalid ? "invalid_op" : gid && size !== group.length ? "group_incomplete" : null;
    // Rejected group envelopes do not pass through writeState.
    if (error) await member(ctx, true);
    const results = error ? failure(group, error) : await commit(ctx, group);
    for (const r of results) byId.set(r.op_id, r);
  }
  return ops.map(op => byId.get(op.op_id));
}
