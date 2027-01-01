import assert from "node:assert/strict";
import test from "node:test";
import { packConfirmation, unpackConfirmation } from "./confirmation.mjs";
import { direct } from "./columns.mjs";

const since="2026-12-01T12:00:01.123456Z";
const op={op_id:"test",table:"movements",row_id:3,kind:"insert",workspace_id:1};
const row={id:3,workspace_id:1,source_amount:"1.23",metadata:{groups:[1,"two"]},updated_at:since};
const cursors=Object.fromEntries(direct.map(name=>[name,{since,after_id:1}]));
const body={ops:[op],ws:1,tables:direct,cursors,compact_confirmation:true};
const tables=Object.fromEntries(direct.map(name=>[name,{rows:[],has_more:false,next:{since,after_id:1}}]));
tables.movements={rows:[structuredClone(row)],has_more:false,next:{since,after_id:3}};
tables.accounts={rows:[{id:2,workspace_id:1,name:"updated"}],has_more:true,next:{since,after_id:2}};
const value={results:[{...op,status:"applied",row}],changes:{tables,server_time:since}};
const wire=v=>JSON.parse(JSON.stringify(packConfirmation(body,v)));

test("compact confirmations preserve all rows, page limits and independent cursors without relying on client state",()=>{
  const encoded=wire(value);
  assert.equal(encoded.changes.compact.echo,true);
  assert.equal(encoded.changes.compact.empty.length,1);
  assert.ok(JSON.stringify(encoded).length<JSON.stringify(value).length/2);
  const decoded=unpackConfirmation(body,encoded);
  assert.deepEqual(decoded,value);
  decoded.changes.tables.budgets.next.after_id=99;
  decoded.changes.tables.movements.rows[0].metadata.groups.push(3);
  assert.equal(decoded.changes.tables.categories.next.after_id,1);
  assert.deepEqual(decoded.results[0].row,row);
  const changed=structuredClone(value);
  changed.changes.tables.movements.rows[0].source_amount="1.24";
  assert.equal(wire(changed).changes.compact.echo,false);
  assert.deepEqual(unpackConfirmation(body,wire(changed)),changed);
  assert.equal(packConfirmation({...body,compact_confirmation:false},value),value);
  assert.equal(unpackConfirmation(body,value),value);
  for(const status of [{replayed:true},{status:"rejected"},{status:"noop"}]) {
    const other={...value,results:[{...value.results[0],...status}]};
    assert.equal(packConfirmation(body,other),other);
  }
});

test("malformed compact replies cannot invent empty pages or move a cursor backwards",()=>{
  for(const corrupt of [
    c=>{c.compact.workspace_id=2;},c=>{c.compact.op_id="other";},
    c=>{c.compact.empty[0].names.pop();},c=>{c.compact.empty[0].names[0]="movements";},
    c=>{c.compact.empty[0].names[0]="unexpected";},c=>{c.compact.empty[0].next.after_id=0;},
    c=>{c.compact.echo=false;},c=>{c.tables.movements.rows=[];},
    c=>{delete c.tables.accounts;},c=>{delete c.tables.movements.next;},
    c=>{c.tables.accounts.next.since="2020-01-01T00:00:00Z";},
    c=>{c.tables.accounts.next.after_id=0.1;},c=>{delete c.tables.accounts.has_more;},
  ]) {
    const encoded=wire(value);
    corrupt(encoded.changes);
    assert.throws(()=>unpackConfirmation(body,encoded));
  }
  const wrong=wire(value);
  wrong.results[0].row.workspace_id=2;
  assert.throws(()=>unpackConfirmation(body,wrong));
  assert.throws(()=>unpackConfirmation({...body,compact_confirmation:false},wire(value)));
});
