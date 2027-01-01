import test from 'node:test';
import assert from 'node:assert/strict';
import {createAwsHandler} from '../apps/aws/handler.js';
test('scheduled metrics collect each selected region using a region-scoped inventory',async()=>{
 const discovered=[],sent=[];
 const handler=createAwsHandler({regions:()=>['us-east-1','ap-south-1'],discover:async({regions})=>{discovered.push(regions);return {services:{lambda:1},resources:{}}},enrich:async event=>({...event,invocations:2,durationMs:100}),post:async({batch})=>{sent.push(batch);return {status:'SUCCESS',response:receipt(batch)}}});
 const response=await handler({metricType:'lambda-summary',scheduledAt:'2026-12-23T12:12:00Z'});
 assert.equal(response.statusCode,200);assert.deepEqual(discovered,[['us-east-1'],['ap-south-1']]);
 assert.deepEqual(sent.map(batch=>batch.events[0].regionCode),['us-east-1','ap-south-1']);
});
test('global CloudFront metrics run once for a multi-region target',async()=>{
 const sent=[];
 const handler=createAwsHandler({regions:()=>['us-east-1','ap-south-1'],discover:async()=>({services:{cloudfront:1}}),enrich:async event=>({...event,requests:3,egressGb:0}),post:async({batch})=>{sent.push(batch);return {status:'SUCCESS',response:receipt(batch)}}});
 await handler({metricType:'cloudfront-summary',scheduledAt:'2026-12-23T12:12:00Z'});
 assert.equal(sent.length,1);assert.equal(sent[0].events[0].regionCode,'global');
});

test('missing scheduler timestamp fails before discovery or ingestion', async () => {
  const run = createAwsHandler({
    regions: () => ['us-east-1'],
    discover: async () => assert.fail('legacy input must not query CloudWatch'),
    post: async () => assert.fail('legacy input must not create a billing batch')
  });
  await assert.rejects(run({metricType:'lambda-summary'}), /scheduledAt/);
});

test('scheduled delivery errors fail the Lambda invocation instead of reporting success', async () => {
  const run = createAwsHandler({
    regions: () => ['us-east-1'],
    discover: async () => ({services:{lambda:1}}),
    enrich: async event => ({...event,invocations:4,gbSeconds:0.225}),
    post: async options => {
      assert.equal(options.allowDirectUsageFallback,false);
      return {status:'RATE_LIMITED',httpStatus:503,error:'example transport failure'};
    }
  });
  await assert.rejects(run({metricType:'lambda-summary',scheduledAt:'2026-12-23T12:12:00Z'}), /RATE_LIMITED/);
});

test('invalid schedule timestamp is rejected and dry-run remains valid', async () => {
  const run = createAwsHandler({
    regions: () => ['us-east-1'],
    discover: async () => ({services:{lambda:1}}),
    enrich: async event => ({...event,invocations:4,gbSeconds:0.225}),
    post: async () => ({status:'DRY_RUN'})
  });
  await assert.rejects(run({metricType:'lambda-summary',scheduledAt:'not-a-date'}), /scheduledAt/);
  const result = await run({metricType:'lambda-summary',scheduledAt:'2026-12-23T12:12:00Z'});
  assert.equal(JSON.parse(result.body).status, 'DRY_RUN');
});

test('scheduled HTTP success requires a matching complete receipt, including duplicate retries', async () => {
  const event = {metricType:'lambda-summary',scheduledAt:'2026-12-23T12:12:00Z'};
  let override;
  const run = createAwsHandler({
    regions: () => ['us-east-1'],
    discover: async () => ({services:{lambda:1}}),
    enrich: async event => ({...event,invocations:4,gbSeconds:0.225}),
    post: async ({batch}) => ({status:'SUCCESS',response:override === null ? null : {
      status:'SUCCESS',provider:'AWS',batchReference:batch.batchReference,
      received:batch.events.length,stored:batch.events.length,...override
    }})
  });
  for (override of [null,{status:'ERROR'},{provider:'GCP'},{batchReference:'wrong'},
      {received:0},{stored:-1},{stored:1.5},{stored:999},{stored:undefined}]) {
    await assert.rejects(run(event), /delivery failed/);
  }
  for (override of [{},{stored:0}]) assert.equal((await run(event)).statusCode,200);
});

function receipt(batch) {
  return {status:'SUCCESS',provider:'AWS',batchReference:batch.batchReference,
    received:batch.events.length,stored:batch.events.length};
}
