import assert from "node:assert/strict";
import test from "node:test";
import { encodeLiveIds, decodeLiveIds } from "./id-ranges.mjs";

const paths=["sync_live_ids","pull_changes","pull_subscription_occurrences","push_and_pull"];
const body={ws:1,id_ranges:true};
const shape=(path,ids)=>{
  const page={rows:[],live_ids:ids};
  if (path==="sync_live_ids") return {movements:ids,accounts:[1,2]};
  if (path==="pull_subscription_occurrences") return page;
  if (path==="push_and_pull") return {results:[{status:"applied"}],changes:{subscription_history:page}};
  return {subscription_history:page};
};
const series=(count,first=1,step=1)=>Array.from({length:count},(_,i)=>first+i*step);
const ids=[...series(100),...series(1000,121),...series(101,Number.MAX_SAFE_INTEGER-100)];
for (const path of paths) {
  test(path+" uses exact ranges, preserves holes and accepts an older server",()=>{
    const input=shape(path,ids);
    const packed=encodeLiveIds(path,body,structuredClone(input));
    assert.ok(JSON.stringify(packed).length<JSON.stringify(input).length/10);
    assert.deepEqual(decodeLiveIds(path,body,JSON.parse(JSON.stringify(packed))),input);
    assert.deepEqual(encodeLiveIds(path,{ws:1},structuredClone(input)),input);
    assert.deepEqual(decodeLiveIds(path,body,structuredClone(input)),input);
    for (const list of [[],[42],series(63),series(1000,1,2),series(250001)]) {
      const raw=shape(path,list);
      assert.deepEqual(encodeLiveIds(path,body,structuredClone(raw)),raw);
    }
  });
}
test("invalid ranges fail before a client can reconcile an incomplete set",()=>{
  const good=encodeLiveIds("sync_live_ids",body,{movements:series(100)}).movements;
  for(const diff of [
    {count:101},{count:0},{workspace_id:2},{table:"accounts"},{runs:[]},{runs:null},
    {runs:[[1,80],[81,100]]},{runs:[[2,101],[1,1]]},{runs:[[1,50],[50,99]]},
    {runs:[[0,99]]},{runs:[[-1,98]]},{runs:[[1.5,100.5]]},{runs:[[1,100,20]]},
    {runs:[[1,Number.MAX_SAFE_INTEGER+1]]},{count:250001,runs:[[1,250001]]},
    {count:513,runs:series(513,1,2).map(n=>[n,n])},
  ]) assert.throws(()=>decodeLiveIds("sync_live_ids",body,{movements:{...good,...diff}}),/Invalid/);
  for (const unordered of [[...series(80),79],[...series(80),80]]) {
    assert.throws(()=>encodeLiveIds("sync_live_ids",body,{movements:unordered}),/order/);
  }
  assert.deepEqual(decodeLiveIds("sync_live_ids",body,{}),{});
  const unchanged={history_token:"fixture",history_unchanged:true};
  assert.deepEqual(encodeLiveIds("pull_changes",body,unchanged),unchanged);
});
