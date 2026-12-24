import test from "node:test";
import assert from "node:assert/strict";
import {createJsonServer} from "../shared/http.js";

test("retired relay rejects delivery before accepting or queuing a job",async t=>{
  let calls=0;
  const server=createJsonServer(async()=>{calls++;},{retired:true});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const url="http://127.0.0.1:"+server.address().port;
  assert.deepEqual(await (await fetch(url+"/health")).json(),{status:"retired",acceptingEvents:false});
  assert.equal((await fetch(url+"/",{method:"POST",body:"{}"})).status,410);
  assert.equal(calls,0);
});
