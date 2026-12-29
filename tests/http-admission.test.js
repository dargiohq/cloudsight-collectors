import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createJsonServer } from "../shared/http.js";
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function gate(){let release;const promise=new Promise(r=>release=r);return {promise,release};}
async function start(t,handler,options={}){
  const server=createJsonServer(handler,options);
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  t.after(()=>{server.closeAllConnections();server.close();});
  const base="http://127.0.0.1:"+server.address().port;
  const post=body=>fetch(base+"/",{method:"POST",body:JSON.stringify(body)});
  const get=path=>fetch(base+path);
  return {base,post,get};
}
async function waitDone(get,path){
  for(let n=0;n<60;n++){let r=await get(path);let v=await r.json();if(r.status===200)return v;assert.equal(r.status,202);await sleep(5);}
  assert.fail("job did not complete");
}
test("oversize declared or chunked input rejected and never invokes handler; exact limit accepted",async t=>{
  let calls=0;const {base,post,get}=await start(t,async()=>{calls++;return {status:"SUCCESS"}},{maxBodyBytes:32,maxActiveJobs:2});
  const declared=await post({text:"x".repeat(100)});assert.equal(declared.status,413);await declared.json();
  const chunked=await fetch(base+"/",{method:"POST",duplex:"half",body:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"text":"'));c.enqueue(new TextEncoder().encode("x".repeat(40)));c.enqueue(new TextEncoder().encode('"}'));c.close();}})});
  assert.equal(chunked.status,413);await chunked.json();assert.equal(calls,0);
  const exactly={text:"x".repeat(21)};assert.equal(Buffer.byteLength(JSON.stringify(exactly)),32);
  let accepted=await post(exactly);assert.equal(accepted.status,202);let a=await accepted.json();
  assert.equal((await waitDone(get,a.pollPath)).status,"SUCCESS");assert.equal(calls,1);
});
test("capacity includes running work, rejects before dispatch, then recovers",async t=>{
  const hold=gate();t.after(hold.release);let calls=0;
  const {post,get}=await start(t,async()=>{calls++;await hold.promise;return {status:"SUCCESS"}},{maxActiveJobs:2,maxJobs:5});
  let a=await post({n:1}),b=await post({n:2});assert.equal(a.status,202);assert.equal(b.status,202);a=await a.json();b=await b.json();
  let rejected=await post({n:3});assert.equal(rejected.status,429);assert.equal(rejected.headers.get("retry-after"),"1");await rejected.json();
  assert.equal(calls,2);assert.equal((await get(a.pollPath)).status,202);assert.equal((await get(b.pollPath)).status,202);
  assert.equal((await get("/health")).status,200);
  hold.release();await waitDone(get,a.pollPath);await waitDone(get,b.pollPath);
  let again=await post({n:4});assert.equal(again.status,202);again=await again.json();await waitDone(get,again.pollPath);assert.equal(calls,3);
});
test("active job survives TTL and terminal receipt kept from completion",async t=>{
  let hold=gate();t.after(hold.release);const {post,get}=await start(t,async()=>{await hold.promise;return {status:"SUCCESS"}},{maxJobs:2,maxActiveJobs:1,jobTtlMs:100});
  let r=await post({n:1});assert.equal(r.status,202);let a=await r.json();
  await sleep(140);r=await get(a.pollPath);assert.equal(r.status,202);
  hold.release();let done=await waitDone(get,a.pollPath);assert.equal(done.status,"SUCCESS");
  let terminal=await get(a.pollPath);assert.equal(terminal.status,200);await terminal.json();
  await sleep(130);let expired=await get(a.pollPath);assert.equal(expired.status,404);
});
test("terminal registry cap evicts completed receipts only, never active work",async t=>{
  let hold=gate();t.after(hold.release);const {post,get}=await start(t,async({body})=>{if(body.wait)await hold.promise;return {status:"SUCCESS"}},{maxJobs:2,maxActiveJobs:2});
  let a=await (await post({wait:true})).json(),b=await (await post({wait:false})).json();await waitDone(get,b.pollPath);
  let c=await post({wait:false});assert.equal(c.status,202);c=await c.json();await waitDone(get,c.pollPath);
  assert.equal((await get(b.pollPath)).status,404);assert.equal((await get(a.pollPath)).status,202);
  hold.release();await waitDone(get,a.pollPath);
});
test("malformed and stalled request bodies release bounded admission with explicit 400/408",async t=>{
  let called=0;const {post,get,base}=await start(t,async()=>{called++;return {status:"SUCCESS"}},{maxBodyBytes:1024,maxActiveJobs:1,bodyTimeoutMs:100});
  let malformed=await fetch(base+"/",{method:"POST",body:"{"});assert.equal(malformed.status,400);await malformed.json();
  let resolveRaw,rejectRaw;const rawResult=new Promise((r,j)=>{resolveRaw=r;rejectRaw=j;});
  const raw=http.request(base+"/",{method:"POST",headers:{"Content-Type":"application/json","Content-Length":100}},res=>{let data="";res.on("data",x=>{data+=x});res.on("end",()=>resolveRaw({status:res.statusCode,data}));});
  raw.on("error",rejectRaw);t.after(()=>raw.destroy());raw.write('{"x":');
  await sleep(15);let full=await post({ok:1});assert.equal(full.status,429);await full.json();
  let result=await rawResult;assert.equal(result.status,408);assert.equal(called,0);
  let valid=await post({ok:2});assert.equal(valid.status,202);valid=await valid.json();await waitDone(get,valid.pollPath);assert.equal(called,1);
});
test("default limit supports a bounded synthetic multi-megabyte payload",async t=>{
  const {post,get}=await start(t,async({body})=>({status:"SUCCESS",size:body.text.length}));
  let r=await post({text:"a".repeat(2*1024*1024)});assert.equal(r.status,202);let a=await r.json();let done=await waitDone(get,a.pollPath);assert.equal(done.result.size,2*1024*1024);
});
test("limits fail closed on invalid configuration",()=>{
 assert.throws(()=>createJsonServer(async()=>{}, {maxBodyBytes:0}),/maxBodyBytes/);
 assert.throws(()=>createJsonServer(async()=>{}, {maxJobs:2,maxActiveJobs:3}),/maxActiveJobs/);
 assert.throws(()=>createJsonServer(async()=>{}, {bodyTimeoutMs:Infinity}),/bodyTimeoutMs/);
});
test("peer disconnect during body read releases the slot without dispatch",async t=>{
  let calls=0;const {base,post,get}=await start(t,async()=>{calls++;return {status:"SUCCESS"}},{maxActiveJobs:1,bodyTimeoutMs:1000});
  const raw=http.request(base+"/",{method:"POST",headers:{"Content-Type":"application/json","Content-Length":"100"}});
  raw.on("error",()=>{});t.after(()=>raw.destroy());raw.write('{"x":');
  let rejected;for(let i=0;i<20;i++){
    await sleep(5);
    let r=await post({test:"capacity"});if(r.status===429){rejected=r;break;}
    assert.fail("expected stalled request to reserve admission");
  }
  assert.ok(rejected);await rejected.json();raw.destroy();
  let accepted;for(let i=0;i<30;i++){await sleep(10);let r=await post({ok:true});if(r.status===202){accepted=await r.json();break;}assert.equal(r.status,429);await r.json();}
  assert.ok(accepted);await waitDone(get,accepted.pollPath);assert.equal(calls,1);
});
