import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {summarizePrototype,decidePrototype} from "./support/cloud-summary-identity-prototype.js";

const fixture=JSON.parse(readFileSync(new URL("./fixtures/cloud-summary-v1-prototype.json",import.meta.url),"utf8"));
const copy=structuredClone;
for(const vector of fixture.vectors){
  const provider=vector.manifest.provider;
  const build=(v=vector)=>summarizePrototype(v.manifest,v.events,v.context);
  test(provider+" cross-language fixed logical ID/content digest",()=>{
    assert.deepEqual(build(),vector.expected);
    assert.deepEqual(build({...vector,events:vector.revisedEvents}),vector.revisedExpected);
  });
  test(provider+" exact retransmission after different arrival time and reordered events",()=>{
    const changed=copy(vector);
    changed.context.nowUtc="2027-01-01T00:00:00Z";
    changed.events.reverse();
    changed.events=changed.events.map(event=>Object.fromEntries(Object.entries(event).reverse()));
    assert.deepEqual(build(changed),vector.expected);
  });
  test(provider+" exact replay versus correction never advances simulated accepted usage/health",()=>{
    // Isolated memory receipt simulation, not a database or real health update.
    const receipts=new Map();
    let total=0,healthEvaluations=0;
    const apply=c=>{
      const outcome=decidePrototype(c,receipts.get(c.logicalId));
      if(outcome.outcome==="ACCEPT_NEW"){
        receipts.set(c.logicalId,c.contentDigest);total+=outcome.stored;
        if(outcome.newReceiptEligibleForHealthEvaluation)healthEvaluations++;
      }
      return outcome;
    };
    const first=build();
    assert.deepEqual(apply(first),{outcome:"ACCEPT_NEW",stored:2,newReceiptEligibleForHealthEvaluation:true});
    assert.deepEqual(apply(first),{outcome:"EXACT_REPLAY",stored:0,newReceiptEligibleForHealthEvaluation:false});
    const revised=build({...vector,events:vector.revisedEvents});
    assert.equal(revised.logicalId,first.logicalId);assert.notEqual(revised.contentDigest,first.contentDigest);
    assert.deepEqual(apply(revised),{outcome:"REVISION_CONFLICT",stored:0,newReceiptEligibleForHealthEvaluation:false});
    assert.equal(total,2);assert.equal(healthEvaluations,1);assert.equal(receipts.get(first.logicalId),first.contentDigest);
  });
  test(provider+" distinct valid stream, partition, account, region, environment and window remain distinct",()=>{
    const keys=new Set([build().logicalId]);
    for(const key of ["streamId","partitionId","account","region","environment"]){
      const changed=copy(vector);
      changed.manifest[key]=key==="account"&&provider==="AZURE"?"00000000-0000-0000-0000-000000000002":changed.manifest[key]+"-other";changed.context.target[key]=changed.manifest[key];
      for(const event of changed.events){
        if(key==="partitionId")event.sourceReference=changed.manifest[key];
        if(key==="region"){event.regionCode=changed.manifest[key];event.tags.region=changed.manifest[key];}
        if(key==="environment"){event.deploymentEnvironment=changed.manifest[key];event.tags.environment=changed.manifest[key];}
        if(key==="account")event.tags[provider==="AZURE"?"subscription":"project"]=changed.manifest[key];
      }
      keys.add(build(changed).logicalId);
    }
    const next=copy(vector);next.manifest.fromUtc="2026-12-28T01:00:00Z";next.manifest.toUtcExclusive="2026-12-28T02:00:00Z";
    next.context.nowUtc="2026-12-28T02:15:00Z";next.events.forEach(e=>e.timestamp=next.manifest.fromUtc);
    keys.add(build(next).logicalId);
    assert.equal(keys.size,7);
  });
  test(provider+" multiplicity affects content digest but not logical ID",()=>{
    const changed=copy(vector);changed.events.push(copy(changed.events[0]));
    const value=build(changed);
    assert.equal(value.logicalId,vector.expected.logicalId);assert.notEqual(value.contentDigest,vector.expected.contentDigest);
    assert.equal(decidePrototype(value,vector.expected.contentDigest).outcome,"REVISION_CONFLICT");
  });
  test(provider+" closed day ending at UTC midnight is valid, not a next-day charge",()=>{
    const changed=copy(vector);changed.manifest.fromUtc="2026-12-28T23:00:00Z";changed.manifest.toUtcExclusive="2026-12-29T00:00:00Z";
    changed.context.nowUtc="2026-12-29T00:15:00Z";changed.events.forEach(e=>e.timestamp=changed.manifest.fromUtc);
    assert.notEqual(build(changed).logicalId,vector.expected.logicalId);
  });
  test(provider+" reject legacy/manual/ineligible/unconfirmed or changed target before decision",()=>{
    for(const mutate of [
      v=>delete v.manifest.version,v=>v.manifest.mode="MANUAL",v=>v.context.dedicated=false,
      v=>v.context.eligibleAutomatic=false,v=>v.manifest.complete=false,v=>v.context.target.account+="other",
      v=>v.context.target.region+="other",v=>v.manifest.streamId+="other",v=>v.manifest.kind="CUMULATIVE",
      v=>{v.manifest.extra="unknown";},v=>{v.manifest.partitionId="https://example.invalid/raw";v.context.target.partitionId=v.manifest.partitionId;}
    ]){
      const v=copy(vector);mutate(v);assert.throws(()=>build(v));
    }
    assert.throws(()=>decidePrototype({...vector.expected,logicalId:"legacy-ref"},null));
    assert.throws(()=>decidePrototype(vector.expected,"missing-old-digest"));
  });
  test(provider+" reject future, malformed, overlapping/unaligned, partial and ambiguous UTC bounds",()=>{
    for(const mutate of [
      v=>v.context.nowUtc="2026-12-28T00:59:59Z",
      v=>v.manifest.fromUtc="2026-12-28T00:00:00+00:00",
      v=>v.manifest.fromUtc="2026-02-30T00:00:00Z",
      v=>v.manifest.fromUtc="2026-12-28T00:00:01Z",
      v=>v.manifest.toUtcExclusive="2026-12-28T00:59:59Z",
      v=>v.manifest.fromUtc=v.manifest.toUtcExclusive,
      v=>{v.manifest.cadenceSeconds=5000;v.context.target.cadenceSeconds=5000;}
    ]){
      const v=copy(vector);mutate(v);assert.throws(()=>build(v));
    }
  });
  test(provider+" reject unknown fields/units/timestamps/scope and empty/zero data",()=>{
    for(const mutate of [
      v=>v.events=[],v=>{for(const e of v.events){e.inputUnits=0;e.outputUnits=0;}},
      v=>v.events[0].inputUnits=0.5,v=>v.events[0].inputUnits=-1,v=>v.events[0].inputUnits=Number.MAX_SAFE_INTEGER+1,
      v=>v.events[0].timestamp="2026-12-28T00:30:00Z",v=>v.events[0].sourceReference="opaque-other",
      v=>v.events[0].tags.region+="other",v=>v.events[0].tags.unqualified="label",
      v=>v.events[0].extra="unknown",v=>delete v.events[0].inputUnits,
      v=>v.events[0].sourceType="MANUAL",v=>v.events[0].regionCode+="other"
    ]){
      const v=copy(vector);mutate(v);assert.throws(()=>build(v));
    }
  });
}
test("Azure and GCP logical identities are distinct",()=>{
  assert.notEqual(fixture.vectors[0].expected.logicalId,fixture.vectors[1].expected.logicalId);
});
