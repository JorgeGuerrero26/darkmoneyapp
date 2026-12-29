import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (file) => readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");

test("v_budget_progress respeta las membresías sin depender del filtro del cliente", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());

  // Esquema mínimo para ejecutar la definición real de la vista con datos ficticios.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create type movement_status as enum ('posted');
    create type movement_type as enum ('expense', 'subscription_payment', 'obligation_payment');
    create table workspace_members (workspace_id bigint, user_id text);
    create table accounts (id bigint primary key, workspace_id bigint, name text, currency_code text);
    create table categories (id bigint, workspace_id bigint, name text, default_spend_type_id bigint);
    create table spend_types (id bigint primary key, workspace_id bigint, name text);
    create table movements (
      id bigint, workspace_id bigint, category_id bigint, spend_type_id bigint, source_account_id bigint,
      occurred_at date, source_amount numeric, status movement_status, movement_type movement_type
    );
    create table budgets (
      id bigint, workspace_id bigint, name text, created_by_user_id uuid, updated_by_user_id uuid,
      period_start date, period_end date, currency_code text, category_id bigint, account_id bigint,
      limit_amount numeric, alert_percent numeric, rollover_enabled boolean, notes text, is_active boolean,
      created_at timestamptz, updated_at timestamptz, is_pinned boolean, recurrence text
    );
    create view v_latest_exchange_rates with (security_invoker = true) as
      select null::text from_currency_code, null::text to_currency_code, null::numeric rate where false;
    insert into workspace_members values (1, 'a'), (1, 'b'), (2, 'c');
    insert into accounts values (10, 1, 'Uno', 'USD'), (20, 2, 'Dos', 'USD');
    insert into budgets (id, workspace_id, name, period_start, period_end, currency_code, limit_amount)
      values (1, 1, 'Uno', '2026-01-01', '2026-01-31', 'USD', 100),
             (2, 2, 'Dos', '2026-01-01', '2026-01-31', 'USD', 100);
    insert into movements (id, workspace_id, source_account_id, occurred_at, source_amount, status, movement_type)
      values (1, 1, 10, '2026-01-10', 15, 'posted', 'expense'),
             (2, 2, 20, '2026-01-10', 30, 'posted', 'expense');
    grant select on all tables in schema public to authenticated, service_role;
  `);
  for (const table of ["accounts", "categories", "spend_types", "budgets", "movements"]) {
    await db.exec(`
      alter table ${table} enable row level security;
      create policy member_read on ${table} for select to authenticated using (
        workspace_id in (select workspace_id from workspace_members
                         where user_id = current_setting('request.jwt.claim.sub', true))
      );
    `);
  }
  await db.exec(await migration("202609110001_budget_spend_type.sql"));
  await db.exec(await migration("20261229203910_secure_budget_progress.sql"));

  const progress = async () => (await db.query(`
    select workspace_id::int, spent_amount::int, remaining_amount::int
    from public.v_budget_progress order by workspace_id
  `)).rows;
  await db.exec("set role anon");
  await assert.rejects(progress, { code: "42501" });
  await db.exec("reset role; set role authenticated");
  const first = { workspace_id: 1, spent_amount: 15, remaining_amount: 85 };
  const second = { workspace_id: 2, spent_amount: 30, remaining_amount: 70 };
  for (const [user, expected] of [["a", [first]], ["b", [first]], ["c", [second]], ["d", []]]) {
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
    assert.deepEqual(await progress(), expected, `presupuestos visibles para ${user}`);
  }
  await db.exec("reset role; set role service_role");
  assert.deepEqual(await progress(), [first, second]);
});
