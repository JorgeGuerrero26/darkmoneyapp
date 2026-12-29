import { columns, child, events } from "./columns.mjs";

export const parents = {
  account_id: "accounts", source_account_id: "accounts", destination_account_id: "accounts",
  settlement_account_id: "accounts", counterparty_id: "counterparties", payer_party_id: "counterparties",
  vendor_party_id: "counterparties", obligation_id: "obligations", subscription_id: "subscriptions",
  category_id: "categories", parent_id: "categories", movement_id: "movements",
  spend_type_id: "spend_types", default_spend_type_id: "spend_types", recurring_income_id: "recurring_income",
};

const now = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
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
