import { direct } from "./columns.mjs";
import { utc } from "./values.mjs";

// Optional response format for the synthetic HTTP clients. Only references a
// fresh receipt inside this response. No client-provided row or cached data.
function fresh(body,value) {
  const [op]=body.ops;
  const [result]=value.results;
  return body.ops.length===1 && value.results.length===1 && !result.replayed &&
    result.status==="applied" && op.kind==="insert" && op.table==="movements" &&
    op.workspace_id===body.ws && result.table===op.table && result.op_id===op.op_id &&
    result.row_id===op.row_id && result.row?.id===op.row_id && result.row.workspace_id===body.ws;
}

export function packConfirmation(body,value) {
  if (body.compact_confirmation!==true || !value.changes?.tables || !fresh(body,value)) return value;
  const source=value.changes.tables;
  if (Object.keys(source).length!==body.tables.length || body.tables.some(t=>!Object.hasOwn(source,t))) return value;
  const groups=new Map(), tables={};
  let echo=false;
  for (const name of body.tables) {
    const page=source[name];
    if (page.has_more===false && page.rows.length===0) {
      const key=JSON.stringify(page.next);
      if (!groups.has(key)) groups.set(key,{names:[],next:page.next});
      groups.get(key).names.push(name);
    } else if (name==="movements" && page.rows.length===1 &&
        JSON.stringify(page.rows[0])===JSON.stringify(value.results[0].row)) {
      echo=true;
      const {rows,...rest}=page;
      tables[name]=rest;
    } else tables[name]=page;
  }
  if (!echo && !groups.size) return value;
  const compact={workspace_id:body.ws,op_id:body.ops[0].op_id,echo,empty:[...groups.values()]};
  return {...value,changes:{...value.changes,tables,compact}};
}

export function unpackConfirmation(body,value) {
  if (!value.changes || !Object.hasOwn(value.changes,"compact")) return value;
  const {compact,tables:source,...rest}=value.changes;
  const fail=()=>{ throw Error("Invalid compact confirmation"); };
  if (body.compact_confirmation!==true || !fresh(body,value) || compact?.workspace_id!==body.ws ||
      compact.op_id!==body.ops[0].op_id || typeof compact.echo!=="boolean" ||
      !Array.isArray(compact.empty) || compact.empty.length>direct.length) fail();
  const tables={...source};
  const missing=new Set(body.tables);
  if (missing.size!==body.tables.length || body.tables.some(t=>!direct.includes(t))) fail();
  function consume(name,next) {
    if (!missing.delete(name) || !Number.isSafeInteger(next?.after_id) || next.after_id<0) fail();
    const since=utc(next.since);
    const base=body.cursors[name];
    if (base?.since) {
      const previous=utc(base.since);
      if (since<previous || (since===previous && next.after_id<(base.after_id??0))) fail();
    }
  }
  for (const [name,page] of Object.entries(tables)) {
    if (typeof page.has_more!=="boolean") fail();
    consume(name,page.next);
    if (name==="movements" && compact.echo) {
      if (Object.hasOwn(page,"rows")) fail();
      tables[name]={...page,rows:[structuredClone(value.results[0].row)]};
    } else if (!Array.isArray(page.rows)) fail();
  }
  if (compact.echo && !Object.hasOwn(tables,"movements")) fail();
  for (const {names,next} of compact.empty) {
    if (!Array.isArray(names) || !names.length || names.length>missing.size) fail();
    for (const name of names) {
      consume(name,next);
      tables[name]={rows:[],has_more:false,next:{...next}};
    }
  }
  if (missing.size) fail();
  return {...value,changes:{...rest,tables}};
}
