import { columns, child, events } from "./columns.mjs";

export const parents = {
  account_id: "accounts", source_account_id: "accounts", destination_account_id: "accounts",
  settlement_account_id: "accounts", counterparty_id: "counterparties", payer_party_id: "counterparties",
  vendor_party_id: "counterparties", obligation_id: "obligations", subscription_id: "subscriptions",
  category_id: "categories", parent_id: "categories", movement_id: "movements",
  spend_type_id: "spend_types", default_spend_type_id: "spend_types", recurring_income_id: "recurring_income",
};

const now = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
// Timestamps use the same UTC format with six fractional digits as the change cursor.
export const advanceStamp = (previous, candidate) => `CASE
  WHEN ${previous}<${candidate} THEN ${candidate}
  WHEN substr(${previous},21,6)='999999'
    THEN strftime('%Y-%m-%dT%H:%M:%S',substr(${previous},1,19),'+1 second')||'.000000Z'
  ELSE substr(${previous},1,20)||printf('%06d',substr(${previous},21,6)+1)||'Z' END`;

const defaults = {
  created_at: now, updated_at: now, metadata: "'{}'", deductions: "'[]'", scheduled_changes: "'[]'",
  status: "'active'", currency_code: "'PEN'", start_date: "CURRENT_DATE", sort_order: 0,
  opening_balance: "'0.00'", principal_amount: "'0.00'", direction: "'receivable'", origin_type: "'manual'",
  interval_count: 1, remind_days_before: 0, description: "''", title: "''", is_active: 1,
  include_in_net_worth: 1, "movements.status": "'posted'", "accounts.type": "'cash'",
  "subscription_occurrences.status": "'scheduled'",
};
export const migrations = [
  "CREATE TABLE IF NOT EXISTS sequences(name TEXT PRIMARY KEY,last_id INTEGER NOT NULL CHECK(last_id BETWEEN 1 AND 9007199254740991))",
  "CREATE TABLE IF NOT EXISTS revisions(ws INTEGER PRIMARY KEY,version INTEGER CHECK(version>=0),stamp TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sync_applied_ops(user_id TEXT,workspace_id INTEGER,op_id TEXT,signature TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(user_id,workspace_id,op_id))",
];

// PGlite's legacy fixture only requires a catalog name. Keep that exception out of strict runs.
export function ddl(legacyFixture = false) {
  const statements = [...migrations];
  for (const [table, fields] of Object.entries(columns)) {
    const definitions = [];
    const refs = [];
    const linked = table === child || table === events;
    for (const [name, type] of Object.entries(fields)) {
      if (name === "id") {
        definitions.push("id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id BETWEEN 1 AND 9007199254740991)");
        continue;
      }
      const integer = /^(int|bool)/.test(type);
      let def = name + (integer ? " INTEGER" : " TEXT");
      const minimal = legacyFixture && !["movements","obligations",events,child,"recurring_income_occurrences"].includes(table);
      if (!type.endsWith("?") && (!minimal || ["workspace_id","created_at","updated_at","name"].includes(name))) def += " NOT NULL";
      const value = defaults[table + "." + name] ?? defaults[name] ?? (type === "bool" ? 0 : undefined);
      if (value !== undefined && !type.endsWith("?")) def += " DEFAULT (" + value + ")";
      if (type.startsWith("jsonb")) def += ` CHECK(${name} IS NULL OR json_valid(${name}))`;
      if (type.startsWith("bool")) def += ` CHECK(${name} IN (0,1))`;
      if (parents[name]) {
        const action = type.endsWith("?") ? "SET NULL" : name === "counterparty_id" && table === "obligations" ? "RESTRICT" : "CASCADE";
        def += ` REFERENCES ${parents[name]}(id) ON DELETE ${action}`;
        refs.push(name);
      }
      definitions.push(def);
    }
    if (table === child) definitions.push("UNIQUE(subscription_id,due_date)");
    if (table === "recurring_income_occurrences") definitions.push("UNIQUE(workspace_id,recurring_income_id,expected_date)");
    if (table === "subscriptions" || table === events) definitions.push("CHECK(CAST(amount AS NUMERIC)>0)");
    if (fields.client_dedupe_key) definitions.push("UNIQUE(workspace_id,client_dedupe_key)");
    statements.push(`CREATE TABLE IF NOT EXISTS ${table}(${definitions.join(",")})`);
    const prefix = linked ? (table === events ? "obligation_id" : "subscription_id") : "workspace_id";
    statements.push(`CREATE INDEX IF NOT EXISTS ${table}_changes ON ${table}(${prefix},updated_at,id)`);
    if (!linked) statements.push(`CREATE INDEX IF NOT EXISTS ${table}_live ON ${table}(workspace_id,id)`);
    for (const ref of refs) {
      if (ref !== prefix) statements.push(`CREATE INDEX IF NOT EXISTS ${table}_${ref} ON ${table}(${ref})`);
      const scope = linked ? `(SELECT workspace_id FROM ${parents[prefix]} WHERE id=NEW.${prefix})` : "NEW.workspace_id";
      for (const action of ["INSERT", "UPDATE"]) {
        statements.push(`CREATE TRIGGER IF NOT EXISTS ${table}_${ref}_${action} BEFORE ${action} ON ${table}
          WHEN NEW.${ref} IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ${parents[ref]} WHERE id=NEW.${ref} AND workspace_id=${scope})
          BEGIN SELECT RAISE(ABORT,'dependency'); END`);
      }
    }
    // Touch rows changed indirectly by ON DELETE SET NULL.
    statements.push(`CREATE TRIGGER IF NOT EXISTS ${table}_touch AFTER UPDATE ON ${table}
      WHEN NEW.updated_at<=OLD.updated_at AND OLD.updated_at<${now}
      BEGIN UPDATE ${table} SET updated_at=${now} WHERE id=NEW.id; END`);
  }
  return statements;
}
export async function migrate(db, legacyFixture = false) {
  const statements = ddl(legacyFixture);
  await db.batch(statements.map(q => db.prepare(q)));
}

// Opt-in lab schema. A random marker per membership lets SQL gate both history
// queries in the same batch as the permission check, including on receipt replay.
export async function installHistoryVersions(db, deltas = false) {
  const token = "lower(hex(randomblob(32)))";
  // Keep the preceding marker and an ID, never payment fields. Permissions,
  // changes to parents and moves invalidate the entire window for both sides.
  const rotate = (where, payment) => {
    const events = deltas && payment
      ? `json_insert(CASE WHEN json_array_length(recent)>=16 THEN json_remove(recent,'$[0]') ELSE recent END,
          '$[#]',json_object('base',version,'id',${payment}))`
      : "'[]'";
    return `UPDATE subscription_history_versions SET recent=${events},version=${token} WHERE ${where};`;
  };
  const statements = [
    `CREATE TABLE IF NOT EXISTS subscription_history_versions(
      workspace_id INTEGER NOT NULL, user_id TEXT NOT NULL, version TEXT NOT NULL DEFAULT (${token}),
      recent TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(workspace_id,user_id),
      FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
        ON UPDATE CASCADE ON DELETE CASCADE) WITHOUT ROWID`,
    `INSERT OR IGNORE INTO subscription_history_versions(workspace_id,user_id)
      SELECT workspace_id,user_id FROM workspace_members`,
    `CREATE TRIGGER IF NOT EXISTS history_member_add AFTER INSERT ON workspace_members
      BEGIN INSERT INTO subscription_history_versions(workspace_id,user_id) VALUES(NEW.workspace_id,NEW.user_id); END`,
    `CREATE TRIGGER IF NOT EXISTS history_member_change AFTER UPDATE ON workspace_members
      BEGIN ${rotate("workspace_id=NEW.workspace_id AND user_id=NEW.user_id")} END`,
    // The ordinary touch trigger only handles timestamps strictly before now.
    "DROP TRIGGER IF EXISTS subscription_occurrences_touch",
    `CREATE TRIGGER IF NOT EXISTS history_cursor AFTER UPDATE ON subscription_occurrences
      WHEN NEW.updated_at<=OLD.updated_at AND (${Object.keys(columns[child]).map(k=>`NEW.${k} IS NOT OLD.${k}`).join(" OR ")})
      BEGIN UPDATE subscription_occurrences SET updated_at=${advanceStamp("OLD.updated_at",now)} WHERE id=NEW.id; END`,
  ];
  for (const action of ["INSERT","UPDATE","DELETE"]) {
    const refs = action === "INSERT" ? ["NEW"] : action === "DELETE" ? ["OLD"] : ["OLD","NEW"];
    const parents = refs.map(ref=>ref+".subscription_id").join(",");
    const spaces = refs.map(ref=>ref+".workspace_id").join(",");
    const parentChange = action === "UPDATE" ? "WHEN NEW.workspace_id<>OLD.workspace_id OR NEW.id<>OLD.id" : "";
    // A cursor repair sees only the destination. The outer update must also
    // invalidate the original parent when a payment moves between subscriptions.
    const childChange = action === "UPDATE"
      ? "WHEN NEW.updated_at>OLD.updated_at OR NEW.id<>OLD.id OR NEW.subscription_id<>OLD.subscription_id" : "";
    const payment = action === "DELETE" ? "OLD.id" : "NEW.id";
    const moved = "OLD.id<>NEW.id OR NEW.subscription_id<>OLD.subscription_id";
    const scope = "workspace_id IN (SELECT workspace_id FROM subscriptions WHERE id IN ("+parents+"))";
    const mutation = action === "UPDATE"
      ? rotate("("+moved+") AND "+scope) + rotate("NOT ("+moved+") AND "+scope,payment)
      : rotate(scope,payment);
    statements.push(
      `CREATE TRIGGER IF NOT EXISTS history_parent_${action} AFTER ${action} ON subscriptions ${parentChange}
        BEGIN ${rotate("workspace_id IN ("+spaces+")")} END`,
      `CREATE TRIGGER IF NOT EXISTS history_payment_${action} AFTER ${action} ON subscription_occurrences ${childChange}
        BEGIN ${mutation} END`,
    );
  }
  await db.batch(statements.map(q=>db.prepare(q)));
}
