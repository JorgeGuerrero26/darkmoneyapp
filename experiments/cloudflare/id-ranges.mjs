// A wire encoding only. Run this after the authorized, workspace-scoped read.
// Never fill holes or infer an empty collection from a missing field.
const MAX_IDS = 250000;
const MAX_RUNS = 512;
const validId = id => Number.isSafeInteger(id) && id > 0;

function pack(ids, workspace, table) {
  if (!Array.isArray(ids) || ids.length<64 || ids.length>MAX_IDS) return ids;
  const runs = [];
  let previous = 0;
  for (const id of ids) {
    if (!validId(id) || id<=previous) throw Error("Invalid ID order");
    if (previous && id===previous+1) runs[runs.length-1][1]=id;
    else {
      if (runs.length>=MAX_RUNS || (runs.length+1)*6>ids.length) return ids;
      runs.push([id,id]);
    }
    previous=id;
  }
  const packed = {workspace_id:workspace,table,count:ids.length,runs};
  // The smallest possible list of n sorted distinct IDs starts at 1.
  return JSON.stringify(packed).length < 2*ids.length ? packed : ids;
}

export function encodeLiveIds(path,body,value) {
  if (body.id_ranges!==true) return value;
  if (path==="sync_live_ids") {
    if (Array.isArray(value.movements)) value.movements=pack(value.movements,body.ws,"movements");
  } else {
    const page = path==="pull_subscription_occurrences" ? value :
      (path==="push_and_pull" ? value.changes : value)?.subscription_history;
    if (page) page.live_ids=pack(page.live_ids,body.ws,"subscription_occurrences");
  }
  return value;
}

function unpack(data,workspace,table) {
  if (Array.isArray(data)) return data;
  const fail=()=>{ throw Error("Invalid ID ranges"); };
  if (data?.workspace_id!==workspace || data.table!==table || !validId(data.count) || data.count>MAX_IDS ||
      !Array.isArray(data.runs) || !data.runs.length || data.runs.length>MAX_RUNS) fail();
  let previous=0, total=0;
  for (const run of data.runs) {
    if (!Array.isArray(run) || run.length!==2) fail();
    const [first,last]=run;
    if (!validId(first) || !validId(last) || first>last || first<=previous || (previous && first===previous+1)) fail();
    total+=last-first+1;
    if (total>data.count) fail();
    previous=last;
  }
  if (total!==data.count) fail();
  // Validate every endpoint and the full size before allocating the old API shape.
  const ids=new Array(total);
  let i=0;
  for (const [first,last] of data.runs) for (let id=first;id<=last;id++) ids[i++]=id;
  return ids;
}

export function decodeLiveIds(path,body,value) {
  if (body.id_ranges!==true) return value;
  if (path==="sync_live_ids") {
    if (Object.hasOwn(value,"movements")) value.movements=unpack(value.movements,body.ws,"movements");
  } else {
    const page = path==="pull_subscription_occurrences" ? value :
      (path==="push_and_pull" ? value.changes : value)?.subscription_history;
    if (page) page.live_ids=unpack(page.live_ids,body.ws,"subscription_occurrences");
  }
  return value;
}
