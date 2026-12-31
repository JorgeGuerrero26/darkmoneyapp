import { PGlite } from "@electric-sql/pglite";
import { pg_stat_statements } from "@electric-sql/pglite/contrib/pg_stat_statements";
import test from "node:test";
import assert from "node:assert/strict";
import { capacity, expensive, jobs } from "../../scripts/supabase-capacity.mjs";

test("estadísticas de solo lectura sin texto de SQL, comandos ni mensajes de tareas", async t => {
  const db = new PGlite({ extensions:{ pg_stat_statements } });
  t.after(() => db.close());
  await db.exec(`
    create schema extensions;
    create extension pg_stat_statements with schema extensions;
    create schema cron;
    create table cron.job(jobid int,jobname text,schedule text,active boolean,command text);
    create table cron.job_run_details(jobid int,start_time timestamptz,end_time timestamptz,status text,return_message text);
    insert into cron.job values(1,'sync-exchange-rates-daily','0 13 * * *',true,'SECRET'),(2,'SECRET','0 0 * * *',true,'SECRET');
    insert into cron.job_run_details values(1,now()-interval '1 second',now(),'failed','SECRET'),
      (1,now()-interval '2 days',now(),'failed','SECRET');
    begin read only;
    set local work_mem='128kB';
    select count(*) from (select * from generate_series(1,12000) s order by md5(s::text)) sorted;`);
  const stats = (await db.query(capacity)).rows;
  const pressure = (await db.query(expensive)).rows;
  const tasks = (await db.query(jobs)).rows;
  await db.exec("rollback");
  assert.equal(stats.length,1);
  assert.equal(stats[0].work_mem,"128kB");
  assert.ok(pressure.length > 0 && pressure.length <= 20);
  assert.ok(pressure.some(row => Number(row.temp_bytes) > 0));
  assert.equal(tasks.length,1);
  assert.equal(Number(tasks[0].runs),1);
  assert.equal(Number(tasks[0].failures),1);
  const json = JSON.stringify([stats,pressure,tasks]);
  assert.doesNotMatch(json,/SECRET|return_message|command|select |query"/i);
});
