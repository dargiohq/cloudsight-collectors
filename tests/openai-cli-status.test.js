import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {fileURLToPath} from "node:url";

const preload=fileURLToPath(new URL("fixtures/openai-cli-mock.mjs",import.meta.url));
const cli=fileURLToPath(new URL("../apps/openai-sync/sync.js",import.meta.url));
function run(testCase,{dryRun=false}={}) {
  // Intentional fixture-only environment; never inherit provider/API secrets.
  const result=spawnSync(process.execPath,["--import",preload,cli],{
    env:{
      PATH:process.env.PATH,
      TZ:"UTC",
      OPENAI_CLI_FIXTURE:testCase,
      OPENAI_API_KEY:"fixture-openai-key",
      CLOUDSIGHT_BASE_URL:"https://backend.example.invalid",
      CLOUDSIGHT_COLLECTOR_ID:"fixture-installation",
      CLOUDSIGHT_COLLECTOR_KEY:"fixture-collector-key",
      CLOUDSIGHT_DISPATCH_ATTEMPTS:testCase==="recovered"?"2":"1",
      CLOUDSIGHT_DISPATCH_GAP_MS:"0",
      CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK:"false",
      DRY_RUN:String(dryRun)
    },
    encoding:"utf8",timeout:10000
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-response-text|fixture-openai-key|fixture-collector-key/);
  return result;
}
for(const [testCase,stored] of [["success",1],["duplicate",0],["recovered",1]]) {
  test(`standalone ${testCase} exits zero with confirmed receipt`,()=>{
    const r=run(testCase);
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.stderr,"");
    const output=JSON.parse(r.stdout);
    assert.equal(output.status,"SUCCESS");
    assert.equal(output.response.stored,stored);
    assert.equal(output.attempts,testCase==="recovered"?2:1);
  });
}
test("explicit dry-run exits zero without backend dispatch",()=>{
  const r=run("dry-run",{dryRun:true});
  assert.equal(r.status,0,r.stderr);
  assert.equal(JSON.parse(r.stdout).status,"DRY_RUN");
});
for(const [testCase,expectedStatus,httpStatus] of [
  ["forbidden","ERROR",403],["rate","RATE_LIMITED",429],["unavailable","RATE_LIMITED",503],
  ["network-error","RATE_LIMITED",undefined],
  ["terminal-ack","ERROR",undefined],["terminal-pending","ERROR",undefined],
  ["missing-ack","ERROR",undefined],["non-json-ack","ERROR",undefined],
  ["provider-error","ERROR",undefined],["malformed-provider","ERROR",undefined],
  ["empty-usage","ERROR",undefined],["zero-units","ERROR",undefined],["invalid-model","ERROR",undefined]
]) {
  test(`standalone ${testCase} exits nonzero with safe failure output`,()=>{
    const r=run(testCase);
    assert.equal(r.status,1,r.stdout+r.stderr);
    assert.equal(r.stdout,"");
    const output=JSON.parse(r.stderr);
    assert.equal(output.status,expectedStatus);
    assert.equal(output.httpStatus,httpStatus);
    assert.ok(output.message.length<100);
  });
}
