// Consultas de lectura para un operador autorizado. Sin cliente, credenciales ni conexión.
// pg_stat_statements(false) evita cargar el texto de las sentencias incluso en el servidor.
export const capacity = `
select statement_timestamp() at time zone 'UTC' as utc,
       pg_postmaster_start_time() as instance_start,
       current_setting('max_connections')::int as max_connections,
       current_setting('work_mem') as work_mem,
       current_setting('shared_buffers') as shared_buffers,
       d.stats_reset, d.temp_files, d.temp_bytes, d.deadlocks,
       a.clients, a.active, a.idle_transaction, a.wait_lock, a.wait_io
from pg_catalog.pg_stat_database d
cross join (
  select count(*) as clients,
         count(*) filter(where state='active') as active,
         count(*) filter(where state like 'idle in transaction%') as idle_transaction,
         count(*) filter(where wait_event_type='Lock') as wait_lock,
         count(*) filter(where wait_event_type='IO') as wait_io
  from pg_catalog.pg_stat_activity
  where datname=current_database() and backend_type='client backend' and pid<>pg_backend_pid()
) a where d.datname=current_database()`;

export const expensive = `
with totals as (
  select queryid::text as fingerprint, sum(calls) as calls,
    sum(temp_blks_written)*current_setting('block_size')::int as temp_bytes,
    sum(shared_blks_read) as blocks_read,
    round(sum(total_exec_time)::numeric,2) as elapsed_ms,
    round(max(max_exec_time)::numeric,2) as worst_ms
  from extensions.pg_stat_statements(false)
  where dbid=(select oid from pg_catalog.pg_database where datname=current_database())
    and toplevel and queryid is not null
  group by queryid
), ranked as (
  select *,row_number() over (order by temp_bytes desc,fingerprint) as temp_rank,
    row_number() over (order by elapsed_ms desc,fingerprint) as time_rank
  from totals
)
select * from ranked
where (temp_rank<=10 and temp_bytes>0) or time_rank<=10
order by temp_rank`;

export const jobs = `
select j.jobname,j.schedule,j.active,count(r.jobid) as runs,
       count(*) filter(where r.status='failed') as failures,
       round(max(extract(epoch from (r.end_time-r.start_time)))::numeric,3) as max_seconds
from cron.job j left join cron.job_run_details r
  on r.jobid=j.jobid and r.start_time>=now()-interval '24 hours'
where j.jobname in ('daily-notification-digest-lima-9pm','proactive-insights-weekly',
  'proactive-insights-anomaly','app-error-logs-retention','sync-exchange-rates-daily',
  'send-daily-notification-digest')
group by j.jobid,j.jobname,j.schedule,j.active order by j.jobname`;
