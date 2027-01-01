import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {createAwsHandler} from '../apps/aws/handler.js';
import {enrichAwsMetricSummary} from '../apps/aws/cloudwatch.js';

// Synthetic data only. Four invocations at different memory sizes total 0.225 GB-seconds.
const fixtureUrl = new URL('./fixtures/aws-lambda-scheduled.json', import.meta.url);
const inventory = {services:{lambda:2},resources:[
  {service:'lambda',resourceId:'fixture-small',memorySizeMb:128},
  {service:'lambda',resourceId:'fixture-big',memorySizeMb:1024}
]};
const event = {metricType:'lambda-summary',scheduledAt:'2026-12-23T12:12:00Z',windowMinutes:5};

test('paired Lambda scheduled batch is decimal-accurate and stable across retry times', async (t) => {
  process.env.COLLECTOR_NAME='aws-fixture';
  process.env.COLLECTOR_ENVIRONMENT='Test';
  process.env.AWS_ACCOUNT_ID='fixture-account';
  process.env.CLOUDSIGHT_AWS_DISCOVERY='true';
  const batches=[];
  const run=createAwsHandler({
    regions:()=>['us-east-1'],
    discover:async()=>inventory,
    enrich:(payload,context)=>enrichAwsMetricSummary(payload,context,{clientFactory:()=>({
      send:async({input})=>{
        assert.equal(input.StartTime.toISOString(),'2026-12-23T12:00:00.000Z');
        assert.equal(input.EndTime.toISOString(),'2026-12-23T12:05:00.000Z');
        return {MetricDataResults:Object.entries({i0:[3],d0:[500,500],i1:[1],d1:[100]}).map(([Id,Values])=>({Id,Values}))};
      }
    })}),
    post:async({batch})=>{batches.push(batch);return {status:'SUCCESS',response:{status:'SUCCESS',provider:'AWS',batchReference:batch.batchReference,received:batch.events.length,stored:batches.length===1?batch.events.length:0}}}
  });
  let now=Date.parse('2026-12-23T12:12:00Z');
  t.mock.method(Date,'now',()=>now);
  await run(event);
  now=Date.parse('2026-12-23T12:27:00Z');
  await run(event);
  assert.deepEqual(batches[0],batches[1]);
  assert.equal(batches[0].events[0].inputUnits,4);
  assert.equal(batches[0].events[0].outputUnits,0);
  assert.equal(batches[0].events[0].tags.lambdaGbSeconds,'0.225000000');
  if (process.env.UPDATE_AWS_FIXTURE==='true') {
    await writeFile(fixtureUrl, JSON.stringify(batches[0],null,2)+'\n');
  }
  assert.deepEqual(batches[0],JSON.parse(await readFile(fixtureUrl,'utf8')));
});
