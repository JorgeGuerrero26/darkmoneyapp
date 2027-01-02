import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";

// Ship only the sibling's IndexedDB queue and the local wire codecs. The
// synthetic page never imports the app, loads a profile or connects to a host
// other than the current lab origin.
async function queueScript() {
  const bundle=await build({
    stdin:{resolveDir:fileURLToPath(new URL(".",import.meta.url)),contents:`
      export * from "../../../../DarkMoney-cloudflare-b/src/lib/offline/movement-queue";
      export * from "../../../../DarkMoney-cloudflare-b/src/lib/offline/movement-queue-sync";
      export {movementInputToFields} from "../../../lib/offline/movement-fields";
      export {unpackConfirmation} from "../confirmation.mjs";
      export {decodeLiveIds} from "../id-ranges.mjs";
      export {direct} from "../columns.mjs";
    `},
    bundle:true,platform:"browser",globalName:"lab",write:false,
  });
  return bundle.outputFiles[0].text;
}

async function pageFor(browser,client,auth,bundle,count) {
  const {origin,transport,db}=client;
  const url=new URL(origin);
  assert.equal(url.hostname,"127.0.0.1");
  assert.equal(url.protocol,"http:");
  const page=await browser.newPage({serviceWorkers:"block"});
  await page.route(url.origin+"/",route=>route.fulfill({
    contentType:"text/html",
    headers:{"Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'"},
    body:"<!doctype html><title>DarkMoney local</title><output></output>",
  }),{times:1});
  await page.goto(url.origin+"/");
  await page.addScriptTag({content:bundle});
  const ids=await transport.reserveIds(1,"movements",count);
  const cursors=Object.fromEntries((await db.all("SELECT table_name,since,after_id FROM sync_cursors WHERE workspace_id=1"))
    .map(({table_name,...cursor})=>[table_name,cursor]));
  const {token}=JSON.parse((await db.get("SELECT value FROM meta WHERE key='subscription_history_proof'")).value);
  await page.evaluate(({auth,ids,cursors,token,expectedQueries})=>{
    window.confirmOne=async (input,i)=>{
      const {userId,workspaceId}=input;
      const scope={userId,workspaceId};
      const start=performance.now();
      const pending=await lab.enqueueMovement(input);
      const stored=performance.now();
      document.querySelector("output").textContent=pending.input.description;
      const frame=new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now()-start))));
      let sample;
      const send=async row=>{
        if(row.dedupeKey!==input.dedupeKey || row.userId!==userId || row.workspaceId!==workspaceId) throw Error("wrong pending record");
        const op={table:"movements",kind:"insert",op_id:row.dedupeKey,workspace_id:workspaceId,
          row_id:ids[i],base_updated_at:null,fields:lab.movementInputToFields(row)};
        const body={ws:workspaceId,ops:[op],tables:lab.direct,limit:1000,cursors,include_history:true,
          history_deltas:true,history_token:token,id_ranges:true,compact_confirmation:true};
        const network=performance.now();
        const res=await fetch("/push_and_pull",{method:"POST",redirect:"error",credentials:"omit",
          headers:{authorization:auth,"content-type":"application/json"},body:JSON.stringify(body)});
        if(!res.ok) throw Error("local HTTP "+res.status);
        const text=await res.text();
        const arrival=performance.now();
        const response=lab.unpackConfirmation(body,JSON.parse(text));
        lab.decodeLiveIds("push_and_pull",body,response);
        const {results,changes}=response;
        const r=results[0],m=r.row;
        if(results.length!==1 || r.replayed || r.status!=="applied" || r.op_id!==op.op_id ||
          r.table!=="movements" || r.row_id!==ids[i] || m.id!==ids[i] || m.workspace_id!==workspaceId ||
          m.client_dedupe_key!==op.op_id || m.source_account_id!==1 || Number(m.source_amount)!==input.sourceAmount ||
          m.status!=="posted" || m.movement_type!=="expense" || m.description!==input.description ||
          !changes.history_unchanged || changes.history_token!==token) throw Error("unexpected receipt");
        for(const table of lab.direct) {
          const p=changes.tables[table];
          if(p.has_more || p.rows.length!==(table==="movements"?1:0) ||
            p.rows.some(row=>row.id!==m.id || row.workspace_id!==workspaceId)) throw Error("unexpected page");
          cursors[table]=p.next;
        }
        const decoded=performance.now();
        const {timing,queries}=JSON.parse(res.headers.get("x-local-counts"));
        if(expectedQueries && queries!==expectedQueries) throw Error("unexpected query plan");
        sample={arrival:arrival-network,decode:decoded-arrival,network,decoded,timing};
        return m.id;
      };
      const push=performance.now();
      const result=await lab.syncLocalMovementQueue(scope,send,
        active=>active.userId===userId && active.workspaceId===workspaceId,()=>navigator.onLine);
      const end=performance.now();
      if(!result.locked || result.sent!==1 || result.needsReview || result.interrupted ||
        (await lab.listQueuedMovements(userId,workspaceId)).length) throw Error("web replay failed");
      const {network,decoded,...measured}=sample;
      return {...measured,save:stored-start,frame:await frame,confirm:end-push,before:network-push,after:end-decoded};
    };
  },{auth,ids,cursors,token,expectedQueries:client.expectedQueries});
  return page;
}

export async function browserSamples(channel,clients,auth,inputs) {
  const bundle=await queueScript();
  const browser=await chromium.launch({channel,headless:true,args:[
    "--disable-background-networking","--disable-sync","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]});
  try {
    const samples=clients.map(()=>[]),pages=[];
    for(const client of clients) pages.push(await pageFor(browser,client,auth,bundle,inputs.length));
    for(const [i,input] of inputs.entries()) {
      for(let step=0;step<clients.length;step++) {
        const j=(i+step)%clients.length;
        samples[j].push(await pages[j].evaluate(([input,i])=>window.confirmOne(input,i),[input,i]));
      }
    }
    return {samples,version:browser.version()};
  } finally {await browser.close();}
}
