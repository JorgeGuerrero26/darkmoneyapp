// Lab only. No project URLs, connection strings, tokens or remote database handles.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { columns } from "../columns.mjs";
import { normalize, decimal, utc } from "../values.mjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";

const order = ["accounts","spend_types","categories","counterparties","counterparty_roles",
  "subscriptions","recurring_income","budgets","obligations","movement_templates",
  "workspace_financial_goals","movements","obligation_events","subscription_occurrences","recurring_income_occurrences"];
const config = { format:1, currency:"PEN", zone:"America/Lima", tables:order, writer:"postgres" };
const stamp = "2024-02-29T23:59:59.123456Z";
const buckets = ["AVATARS","RECEIPTS"];
const cents = n => BigInt(decimal(n,2).replace(".",""));
const asSQL = value => typeof value === "object" && value != null ? JSON.stringify(value)
  : typeof value === "boolean" ? Number(value) : value;

export function protect(snapshot,key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm",key,iv);
  cipher.setAAD(Buffer.from("darkmoney/local/v1"));
  const data = Buffer.concat([cipher.update(JSON.stringify(snapshot)),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]);
}
export function recover(buffer,key) {
  const decipher = createDecipheriv("aes-256-gcm",key,buffer.subarray(0,12));
  decipher.setAAD(Buffer.from("darkmoney/local/v1"));
  decipher.setAuthTag(buffer.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)),decipher.final()]).toString());
}

function pgType(type) {
  if (type.startsWith("numeric")) return "numeric(18," + Number(type.match(/\d+/)[0]) + ")";
  if (type.startsWith("int")) return "bigint";
  return ["uuid","date","timestamptz","jsonb","bool"].includes(type) ? type : "text";
}

// Augment only the test database's minimal catalogs. Preserve the real offline RPC migrations.
export async function source(uid, viewer) {
  const pg = await createTestServer();
  try {
    const { db } = pg;
    await db.exec(`ALTER TABLE workspace_members ADD COLUMN role text NOT NULL DEFAULT 'member';
      CREATE TABLE lab_objects(bucket text, key text, mime text, data text, PRIMARY KEY(bucket,key));`);
    for (const ws of [1,2]) {
      await db.query("INSERT INTO workspace_members VALUES($1,$2,'owner')",[ws,uid]);
      if (ws === 1) await db.query("INSERT INTO workspace_members VALUES($1,$2,'viewer')",[ws,viewer]);
      await db.query("INSERT INTO lab_objects VALUES('RECEIPTS',$1,'application/pdf',$2)",
        [ws + "/1",Buffer.from("fixture" + ws).toString("base64")]);
    }
    await db.query("INSERT INTO lab_objects VALUES('AVATARS',$1,'image/png','iVBORw0KGgo=')",[uid]);
    for (const table of order) {
      const fields = Object.entries(columns[table]);
      await db.exec("ALTER TABLE " + table + " " + fields.map(([name,type]) =>
        "ADD COLUMN IF NOT EXISTS " + name + " " + pgType(type.replace("?",""))).join(","));
      for (const ws of [1,2]) {
        const specific = {
          id:ws, workspace_id:ws, user_id:uid, currency_code:ws === 1 ? "PEN" : "USD",
          opening_balance:ws === 1 ? "100.00" : "-20.00", type:table === "accounts" ? "cash" : "person",
          status:table === "movements" ? "posted" : "active", event_type:"payment", movement_type:"obligation_payment",
          source_amount:"2.50", source_account_id:ws, principal_amount:"50.00", direction:"payable",
          amount:table === "recurring_income_occurrences" ? "90000000000000.1234" : "2.50",
          category_id:ws, counterparty_id:ws, subscription_id:ws, recurring_income_id:ws, obligation_id:ws,
          movement_id:ws, metadata:{ synthetic:true }, frequency:"monthly", kind:"expense", origin_type:"manual",
          scheduled_changes:[], deductions:[], is_archived:false, fx_rate:"0.12345678",
        };
        const values = fields.map(([name,type]) => {
          const v = specific[name] ?? (type.endsWith("?") ? null : type === "timestamptz" ? stamp :
            type === "date" ? "2024-02-29" : type === "bool" ? true : type.startsWith("int") ? 1 :
            type.startsWith("numeric") ? "10.00" : "fixture");
          return type.startsWith("jsonb") && v !== null ? JSON.stringify(v) : v;
        });
        await db.query(`INSERT INTO ${table}(${fields.map(([k])=>k)}) OVERRIDING SYSTEM VALUE VALUES(${values.map((_,i)=>"$"+(i+1))})`,values);
      }
      await db.query("SELECT setval(pg_get_serial_sequence($1,'id'),2)",[table]);
    }
    return pg;
  } catch (error) { await pg.close(); throw error; }
}

export async function extract(pg) {
  return pg.db.transaction(async tx => {
    const rows = {}, reservations = {};
    for (const table of order) {
      const keys = Object.entries(columns[table]).map(([k,type]) =>
        `'${k}',${k}${type.startsWith("numeric") ? "::text" : ""}`);
      rows[table] = (await tx.query(`SELECT jsonb_build_object(${keys}) AS obj FROM ${table} ORDER BY id`)).rows.map(({obj}) => {
        for (const [k,type] of Object.entries(columns[table])) {
          if (obj[k] != null && type.startsWith("timestamptz")) obj[k] = utc(obj[k]);
        }
        return obj;
      });
      reservations[table] = Number((await tx.query(`SELECT last_value FROM ${table}_id_seq`)).rows[0].last_value);
    }
    const members = (await tx.query("SELECT workspace_id::int,user_id,role FROM workspace_members ORDER BY 1,2")).rows;
    const files = (await tx.query("SELECT * FROM lab_objects ORDER BY bucket,key")).rows;
    return { config, rows, members, files, reservations };
  });
}

export async function snapshot(d) {
  const rows = {}, reservations = {};
  for (const table of order) {
    rows[table] = (await d.db.prepare("SELECT * FROM " + table + " ORDER BY id").all()).results.map(r => normalize(table,r));
    reservations[table] = (await d.db.prepare("SELECT last_id FROM sequences WHERE name=?").bind(table).first())?.last_id;
  }
  const files = [];
  for (const bucket of buckets) {
    const store = await d.bucket(bucket);
    let cursor;
    do {
      const page = await store.list({ cursor,limit:100 });
      for (const { key } of page.objects) {
        const obj = await store.get(key);
        files.push({ bucket,key,mime:obj.httpMetadata.contentType,data:Buffer.from(await obj.arrayBuffer()).toString("base64") });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  const members = (await d.db.prepare("SELECT * FROM workspace_members ORDER BY 1,2").all()).results;
  const settings = await d.db.prepare("SELECT value FROM lab_config WHERE id=1").first();
  return { config:settings ? JSON.parse(settings.value) : null,rows,members,files,reservations };
}

// Only ever load into an isolated, unopened destination. An interrupted transfer may be retried if every existing byte matches.
export async function loadReplica(d, state) {
  if (!isDeepStrictEqual(state.config,config)) throw Error("schema mismatch");
  await d.db.prepare("CREATE TABLE IF NOT EXISTS lab_config(id INTEGER PRIMARY KEY,value TEXT)").run();
  const existing = await snapshot(d);
  if (isDeepStrictEqual(existing,state)) return "unchanged";
  if (existing.config || existing.members.length || Object.values(existing.rows).some(r => r.length)) throw Error("nonempty destination");
  for (const obj of existing.files) if (!state.files.some(f => isDeepStrictEqual(f,obj))) throw Error("unrecognized object");
  for (const f of state.files) {
    if (!buckets.includes(f.bucket)) throw Error("unknown bucket");
    const store = await d.bucket(f.bucket);
    await store.put(f.key,Buffer.from(f.data,"base64"),{httpMetadata:{contentType:f.mime}});
  }
  const batch = [];
  for (const table of order) {
    const keys = Object.keys(columns[table]);
    for (const row of state.rows[table]) {
      batch.push(d.db.prepare(`INSERT INTO ${table}(${keys}) VALUES(${keys.map(()=>"?")})`).bind(...keys.map(k=>asSQL(row[k]))));
    }
    batch.push(d.db.prepare("INSERT INTO sequences VALUES(?,?)").bind(table,state.reservations[table]));
  }
  for (const m of state.members) batch.push(d.db.prepare("INSERT INTO workspace_members VALUES(?,?,?)").bind(m.workspace_id,m.user_id,m.role));
  batch.push(d.db.prepare("INSERT INTO lab_config VALUES(1,?)").bind(JSON.stringify(state.config)));
  await d.db.batch(batch);
  if (!isDeepStrictEqual(await snapshot(d),state)) throw Error("verification failed");
  return "copied";
}

export function balances(state) {
  return state.rows.accounts.map(a => {
    let n = cents(a.opening_balance);
    for (const r of state.rows.movements) {
      if (r.workspace_id !== a.workspace_id || r.status !== "posted") continue;
      if (r.source_account_id === a.id) n -= cents(r.source_amount);
      if (r.destination_account_id === a.id) n += cents(r.destination_amount);
    }
    return [a.workspace_id,a.id,a.currency_code,n];
  });
}
