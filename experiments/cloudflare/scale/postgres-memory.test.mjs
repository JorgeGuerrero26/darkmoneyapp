import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

for (const candidate of [false,true]) test("PostgreSQL 16 with 500 MiB, "+(candidate?"validated version":"full IDs"), async t => {
  const id = docker(["run","-d","--pull=never","--network","none","--memory","500m","--memory-swap","500m",
    "--log-driver","none","-e","POSTGRES_PASSWORD","postgres:16-alpine","-c","shared_buffers=64MB",
    "-c","work_mem=4MB","-c","listen_addresses="],{ env:{...process.env,POSTGRES_PASSWORD:randomBytes(32).toString("hex")} });
  assert.match(id,/^[0-9a-f]{64}$/);
  t.after(()=>docker(["rm","-fv",id]));
  function sql(input) {
    try {
      return docker(["exec","-i",id,"psql","-XqAt","-U","postgres","-d","postgres","-v","ON_ERROR_STOP=1"],{ input });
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
