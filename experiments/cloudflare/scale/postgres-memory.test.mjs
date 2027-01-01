import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "tsx/cjs";
import { installTestSchema } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";

// Disposable local Linux containers only. No ports, mounts, host SQL credentials or image downloads.
const context = execFileSync("docker", ["context","show"], { encoding:"utf8", windowsHide:true }).trim();
const docker = (args, options = {}) => execFileSync("docker", ["--context",context,...args], {
  windowsHide:true, stdio:["pipe","pipe","pipe"], encoding:"utf8", timeout:180000, ...options,
}).trim();
const endpoint = docker(["context","inspect",context,"--format","{{.Endpoints.docker.Host}}"]);
assert.match(endpoint, /^(npipe:|unix:)/, "A local Docker context is required");
const migration = name => readFile(new URL("../../../supabase/migrations/" + name, import.meta.url), "utf8");
const uid = randomUUID();
const asUser = `set request.jwt.claim.sub='${uid}'; set role authenticated;`;
const count = 100000;

function memory(id) {
  const get = name => docker(["exec",id,"cat","/sys/fs/cgroup/memory."+name]);
  const parse = text => Object.fromEntries(text.split("\n").map(row => row.split(" ")));
  const stat = parse(get("stat"));
  const events = parse(get("events"));
  const result = { limit:+get("max"), current:+get("current"), peak:+get("peak"), anon:+stat.anon,
    file:+stat.file, swap:+get("swap.current"), oom:+events.oom, oomKill:+events.oom_kill };
  assert.equal(result.limit,500*1024*1024);
  assert.equal(result.oom+result.oomKill,0);
  return result;
}

const psqlArgs = id => ["exec","-i",id,"psql","-XqAt","-U","postgres","-d","postgres","-v","ON_ERROR_STOP=1"];

// Each connection has its own temporary sample table. No TCP ports or host credentials.
function session(id, input) {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", ["--context",context,...psqlArgs(id)],
      { windowsHide: true, encoding: "utf8", timeout: 180000 },
      (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout));
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

async function preparePostgres(t) {
  const id = docker(["run","-d","--pull=never","--network","none","--memory","500m","--memory-swap","500m",
    "--log-driver","none","-e","POSTGRES_PASSWORD","postgres:16-alpine","-c","shared_buffers=64MB",
    "-c","work_mem=4MB","-c","listen_addresses="],{ env:{...process.env,POSTGRES_PASSWORD:randomBytes(32).toString("hex")} });
  assert.match(id,/^[0-9a-f]{64}$/);
  t.after(()=>docker(["rm","-fv",id]));
  function sql(input) {
    try {
      return docker(psqlArgs(id),{ input });
    } catch (e) { throw Error(e.stderr || e.message); }
  }
  for (let i=0;i<120;i++) {
    try {
      if (docker(["exec",id,"cat","/proc/1/comm"])==="postgres" && sql("SELECT 1;")==="1") break;
    } catch { /* temporary initialization server */ }
    await delay(250);
  }
  const schema = [];
  await installTestSchema({ async exec(q){ schema.push(q); } });
  sql(schema.join("\n;\n"));
  sql(await migration("20261230142000_movement_history_indexes.sql"));
  sql(`INSERT INTO workspace_members VALUES(1,'${uid}');
    INSERT INTO movements(workspace_id,movement_type,occurred_at,source_amount,description)
      SELECT 1,'expense','2024-01-01',1.23,'fixture-'||i FROM generate_series(1,${count}) i;
    INSERT INTO movements(workspace_id,movement_type,occurred_at,source_amount) VALUES(2,'expense','2024-01-01',1.00);
    VACUUM ANALYZE movements;`);
  return { id,sql };
}

for (const candidate of [false,true]) test("PostgreSQL 16 with 500 MiB, "+(candidate?"validated version":"full IDs"), async t => {
  const { id,sql } = await preparePostgres(t);
  sql(await migration("20261231103000_sync_live_ids_since.sql"));
  const before = memory(id);
  const query = candidate ? "public.sync_live_ids_since(1,ARRAY['movements'],marker)" :
    "public.sync_live_ids(1,ARRAY['movements'])";
  const summary = JSON.parse(sql(`${asUser}
    CREATE TEMP TABLE samples(elapsed double precision, bytes integer);
    DO $$
    DECLARE
      response jsonb; marker text; started timestamptz; elapsed_ms double precision;
    BEGIN
      response := public.sync_live_ids_since(1,ARRAY['movements'],null);
      ASSERT jsonb_array_length(response#>'{ids,movements}')=${count};
      marker := response->>'movement_token';
      ASSERT marker IS NOT NULL;
      FOR i IN 1..100 LOOP
        started := clock_timestamp();
        response := ${query};
        elapsed_ms := extract(epoch FROM clock_timestamp()-started)*1000;
        IF ${candidate} THEN
          ASSERT (response->>'movements_unchanged')::boolean IS TRUE;
          ASSERT NOT ((response->'ids') ? 'movements');
        ELSE
          ASSERT jsonb_array_length(response#>'{ids,movements}')=${count};
        END IF;
        INSERT INTO samples VALUES(elapsed_ms,octet_length(response::text));
      END LOOP;
    END $$;
    SELECT json_build_object('n',count(*),'median',percentile_cont(.5) WITHIN GROUP (ORDER BY elapsed),
      'p95',percentile_disc(.95) WITHIN GROUP (ORDER BY elapsed),'bytes',sum(bytes)) FROM samples;`));
  assert.equal(summary.n,100);
  const after = memory(id);
  const stats = JSON.parse(sql(`SELECT json_build_object('version',current_setting('server_version'),
    'tempFiles',temp_files,'tempBytes',temp_bytes,'deadlocks',deadlocks)
    FROM pg_stat_database WHERE datname=current_database();`));
  t.diagnostic(JSON.stringify({candidate,count,before,after,summary,stats}));
});

test("PostgreSQL 16 with 500 MiB, paired incremental reads at the same snapshot", async t => {
  const { id,sql } = await preparePostgres(t);
  sql(await migration("20261231160000_pull_changes_delta.sql"));
  sql(`INSERT INTO subscriptions(workspace_id) VALUES(1),(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1,'2024-01-01'::date+i,19.29 FROM generate_series(1,10000) i;
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(2,'2024-01-01',999.99);
    VACUUM ANALYZE subscription_occurrences;`);
  const before = memory(id);
  const results = JSON.parse(sql(`${asUser}
    CREATE TEMP TABLE reads(candidate boolean, elapsed double precision);
    DO $$
    DECLARE
      cursors jsonb; ref jsonb; history jsonb; combined jsonb;
      started timestamptz; candidate boolean; elapsed_ms double precision;
    BEGIN
      SELECT jsonb_object_agg(table_name,jsonb_build_object('since',now(),'after_id',0)) INTO cursors FROM public.sync_tables;
      SELECT cursors || jsonb_build_object(
        'movements',jsonb_build_object('since',updated_at,'after_id',id),
        'subscription_occurrences',jsonb_build_object('since',now(),'after_id',0))
        INTO cursors FROM public.movements WHERE id=99999;
      FOR i IN 1..101 LOOP
        FOR j IN 1..2 LOOP
          candidate := (i%2=0) = (j=1);
          started := clock_timestamp();
          IF candidate THEN
            combined := public.pull_changes_delta(1,cursors,NULL,1000,true);
          ELSE
            ref := public.pull_changes(1,cursors,NULL,1000);
            history := public.pull_subscription_occurrences(1,cursors->'subscription_occurrences',1000);
          END IF;
          elapsed_ms := extract(epoch FROM clock_timestamp()-started)*1000;
          IF i>1 THEN INSERT INTO reads VALUES(candidate,elapsed_ms); END IF;
        END LOOP;
        IF (combined - 'subscription_history') IS DISTINCT FROM ref OR
           (combined->'subscription_history') IS DISTINCT FROM history OR
           jsonb_array_length(ref#>'{tables,movements,rows}') IS DISTINCT FROM 1 OR
           jsonb_array_length(history->'live_ids') IS DISTINCT FROM 10000 THEN
          RAISE EXCEPTION 'Inconsistent incremental read';
        END IF;
      END LOOP;
    END $$;
    SELECT json_agg(r ORDER BY candidate) FROM (
      SELECT candidate,count(*) n,percentile_cont(.5) WITHIN GROUP (ORDER BY elapsed) AS median,
             percentile_disc(.95) WITHIN GROUP (ORDER BY elapsed) AS p95
      FROM reads GROUP BY candidate
    ) r;`));
  assert.deepEqual(results.map(r=>[r.candidate,r.n]),[[false,100],[true,100]]);
  t.diagnostic(JSON.stringify({before,after:memory(id),results}));
});

for (const [parents, clients] of [[1,1],[100,1],[100,7]]) test(
  `PostgreSQL 16 with 500 MiB, versioned subscription history across ${parents} parents and ${clients} clients`, async t => {
  const {id,sql} = await preparePostgres(t);
  sql(await migration("20261231160000_pull_changes_delta.sql"));
  sql(await migration("20261231164600_subscription_history_versions.sql"));
  sql(await migration("20261231165400_subscription_history_cursor.sql"));
  sql(`INSERT INTO subscriptions(workspace_id) SELECT 1 FROM generate_series(1,${parents});
    INSERT INTO subscriptions(workspace_id) VALUES(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1+(i-1)%${parents},'2024-01-01'::date+i,19.29 FROM generate_series(1,10000) i;
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(${parents+1},'2024-01-01',999.99);
    VACUUM ANALYZE subscription_occurrences;`);
  const before = memory(id);
  const start = clients > 1 ? Number(sql("select extract(epoch from clock_timestamp()) + 4;")) : 0;
  const sessions = await Promise.all(Array.from({ length: clients }, async (_, client) =>
    JSON.parse(await session(id, `${asUser}
    CREATE TEMP TABLE samples(versioned boolean, elapsed double precision, bytes int, started_at timestamptz);
    DO $$
    DECLARE
      cursors jsonb; original jsonb; fast jsonb; marker text; response jsonb;
      started timestamptz; versioned boolean; elapsed_ms double precision;
    BEGIN
      SELECT jsonb_object_agg(table_name,jsonb_build_object('since',now(),'after_id',0)) INTO cursors FROM public.sync_tables;
      SELECT cursors || jsonb_build_object(
        'movements',jsonb_build_object('since',updated_at,'after_id',id),
        'subscription_occurrences',jsonb_build_object('since',now(),'after_id',0))
        INTO cursors FROM public.movements WHERE id=99999;
      fast := public.pull_changes_with_history(1,cursors,NULL,1000,NULL);
      original := public.pull_changes_delta(1,cursors,NULL,1000,true);
      marker := fast->>'history_token';
      IF marker IS NULL OR (fast-'history_token'-'history_unchanged') IS DISTINCT FROM original OR
          jsonb_array_length(original#>'{subscription_history,live_ids}') IS DISTINCT FROM 10000 OR
          jsonb_array_length(original#>'{tables,movements,rows}') IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'Invalid initial history';
      END IF;
      PERFORM pg_sleep_until(to_timestamp(${start}));
      FOR i IN 1..101 LOOP
        FOR j IN 1..2 LOOP
          versioned := ((i+${client})%2=0) = (j=1);
          started := clock_timestamp();
          IF versioned THEN
            response := public.pull_changes_with_history(1,cursors,NULL,1000,marker);
            fast := response;
          ELSE
            response := public.pull_changes_delta(1,cursors,NULL,1000,true);
            original := response;
          END IF;
          elapsed_ms := extract(epoch FROM clock_timestamp()-started)*1000;
          IF i>1 THEN INSERT INTO samples VALUES(versioned,elapsed_ms,octet_length(response::text),started); END IF;
        END LOOP;
        IF (fast->>'history_token') IS DISTINCT FROM marker OR (fast->>'history_unchanged') IS DISTINCT FROM 'true'
           OR fast ? 'subscription_history' OR (fast-'history_token'-'history_unchanged') IS DISTINCT FROM (original-'subscription_history')
           OR jsonb_array_length(original#>'{subscription_history,live_ids}') IS DISTINCT FROM 10000 THEN
          RAISE EXCEPTION 'Inconsistent versioned history';
        END IF;
      END LOOP;
    END $$;
    SELECT json_build_object('pid',pg_backend_pid(),
      'first',extract(epoch from min(started_at)), 'last',extract(epoch from max(started_at)),
      'rows',json_agg(json_build_array(versioned,elapsed,bytes))) FROM samples;`))));
  assert.equal(new Set(sessions.map(s => s.pid)).size, clients);
  const overlapSeconds = Math.min(...sessions.map(s => s.last)) - Math.max(...sessions.map(s => s.first));
  assert.ok(overlapSeconds > 0, "Measured session windows must overlap");
  const results = [false,true].map(versioned => {
    const samples = sessions.flatMap(s => {
      const rows = s.rows.filter(([v]) => v === versioned);
      assert.equal(rows.length, 100);
      return rows;
    });
    const elapsed = samples.map(row => row[1]).sort((a,b) => a-b);
    const n = elapsed.length;
    return { versioned, n, bytes: samples.reduce((sum,row) => sum+row[2],0),
      median: (elapsed[n/2-1] + elapsed[n/2])/2, p95: elapsed[Math.ceil(n*0.95)-1] };
  });
  assert.ok(results[1].bytes < results[0].bytes);
  const after = memory(id);
  const initial = JSON.parse(sql(`${asUser}
    SELECT public.pull_changes_with_history(1,jsonb_build_object('subscription_occurrences',
      jsonb_build_object('since',now())),ARRAY[]::text[],1000,NULL) - 'subscription_history'
      || jsonb_build_object('since',now())`));
  assert.match(initial.history_token,/^[0-9a-f]{64}$/);
  assert.ok(Number.isFinite(Date.parse(initial.since)));
  sql("UPDATE public.subscription_occurrences SET expected_amount=19.36 WHERE id=1");
  const edit = JSON.parse(sql(`${asUser}
    SELECT public.pull_changes_with_history(1,jsonb_build_object('subscription_occurrences',
      jsonb_build_object('since','${new Date(initial.since).toISOString()}'::timestamptz)),ARRAY[]::text[],1000,
      '${initial.history_token}') #> '{subscription_history,rows}'`));
  assert.deepEqual(edit.map(r=>[r.id,r.expected_amount]),[[1,"19.36"]]);
  t.diagnostic(JSON.stringify({parents,clients,overlapSeconds,before,after,results}));
});
