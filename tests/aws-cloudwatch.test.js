import test from "node:test";
import assert from "node:assert/strict";
import { enrichAwsMetricSummary } from "../apps/aws/cloudwatch.js";

test("EC2 and EBS summary uses discovered resources instead of utilization counters", async () => {
  const event = await enrichAwsMetricSummary({
    metricType: "ec2-ebs-summary",
    windowMinutes: 60,
    discoveryInventory: {
      resources: [
        { service: "ec2", vcpus: 2 },
        { service: "ec2", vcpus: 4 },
        { service: "ebs", volumeType: "gp3", sizeGiB: 300 },
        { service: "ebs", volumeType: "io2", sizeGiB: 100 }
      ]
    }
  });

  assert.equal(event.coreHours, 6);
  assert.equal(event.gp3GbMonth, 300 / (24 * 30));
});

test("RDS summary uses discovered database resource-hours and preserves Aurora signal", async () => {
  const event = await enrichAwsMetricSummary({
    metricType: "rds-summary",
    windowMinutes: 30,
    discoveryInventory: {
      services: { aurora: 1, rds: 1 },
      resources: [
        { service: "rds" },
        { service: "aurora" }
      ]
    }
  });

  assert.equal(event.instanceHours, 1);
  assert.equal(event.hasAurora, true);
});

import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { Readable } from 'node:stream';

test('CloudWatch uses the SDK protocol and timestamp encoding instead of the rejected custom request', async () => {
  let request;
  const client = new CloudWatchClient({
    region: 'us-east-1', credentials: {accessKeyId:'test',secretAccessKey:'test'},
    requestHandler: {handle: async (value) => {
      request = value;
      return {response:{statusCode:200,headers:{'content-type':'application/x-amz-json-1.0'},body:Readable.from([JSON.stringify({MetricDataResults:[{Id:"invocations",Values:[]},{Id:"durationMs",Values:[]}]})])}};
    }}
  });
  await enrichAwsMetricSummary({metricType:'lambda-summary',discoveryInventory:{resources:[{service:'lambda',memorySizeMb:128}]}}, {regionCode:'us-east-1'}, {clientFactory:()=>client});
  assert.equal(request.headers['content-type'], 'application/x-amz-json-1.0');
  assert.equal(request.headers['x-amz-target'], 'GraniteServiceVersion20100801.GetMetricData');
  const payload=JSON.parse(String(request.body));
  assert.equal(typeof payload.StartTime,'number');assert.equal(typeof payload.EndTime,'number');
});

test('CloudWatch SDK queries preserve dates, module values and release the client', async () => {
  let destroyed=false,query;
  const result=await enrichAwsMetricSummary({metricType:'lambda-summary',discoveryInventory:{resources:[{service:'lambda',memorySizeMb:256}]}}, {regionCode:'us-east-1'}, {clientFactory:region=>{
    assert.equal(region,'us-east-1');
    return {send:async(command)=>{query=command.input;return {MetricDataResults:[{Id:'invocations',Values:[10]},{Id:'durationMs',Values:[1000]}]};},destroy:()=>{destroyed=true;}};
  }});
  assert.ok(query.StartTime instanceof Date);assert.ok(query.EndTime instanceof Date);
  assert.equal(result.invocations,10);assert.equal(result.gbSeconds,0.25);assert.equal(destroyed,true);
});

test('CloudWatch follows pagination and rejects repeated tokens rather than looping', async () => {
  let calls=0,destroyed=false;
  await assert.rejects(()=>enrichAwsMetricSummary({metricType:'lambda-summary'}, {regionCode:'us-east-1'}, {clientFactory:()=>({send:async(command)=>{
    calls++;assert.equal(command.input.NextToken,calls===1?undefined:'same');return {MetricDataResults:[],NextToken:'same'};
  },destroy:()=>{destroyed=true;}})}), /repeated pagination token/);
  assert.equal(calls,2);assert.equal(destroyed,true);
});

test('CloudWatch rejected metric series cannot become zero-cost successful events', async () => {
  await assert.rejects(()=>enrichAwsMetricSummary({metricType:'lambda-summary'}, {}, {clientFactory:()=>({send:async()=>({MetricDataResults:[{Id:'invocations',StatusCode:'Forbidden'}]}),destroy(){}})}), /Forbidden/);
});

test('weights total duration by function memory and retries the same closed UTC window',async()=>{
 const event={metricType:'lambda-summary',scheduledAt:'2026-12-23T12:12:00Z',discoveryInventory:{resources:[
   {service:'lambda',resourceId:'small',memorySizeMb:128},{service:'lambda',resourceId:'big',memorySizeMb:1024}]}};
 const clientFactory=()=>({send:async({input})=>{
   assert.equal(input.StartTime.toISOString(),'2026-12-23T12:00:00.000Z');
   assert.ok(input.MetricDataQueries.every(q=>q.MetricStat.Stat==='Sum'));
   return {MetricDataResults:Object.entries({i0:[3],d0:[500,500],i1:[1],d1:[100]}).map(([Id,Values])=>({Id,Values}))};
 }});
 const a=await enrichAwsMetricSummary(event,{}, {clientFactory});
 assert.equal(a.gbSeconds,0.225);assert.equal(a.invocations,4);
 assert.equal(a.batchReference,(await enrichAwsMetricSummary(event,{}, {clientFactory})).batchReference);
});
test('rejects incomplete data rather than recording idle usage',async()=>{
 await assert.rejects(enrichAwsMetricSummary({metricType:'queueing-summary'}, {}, {clientFactory:()=>({send:async()=>({MetricDataResults:[{Id:'received',StatusCode:'PartialData'}]})})}),/PartialData/);
});
test('Aurora cluster inventory does not double count its instances',async()=>{
 const result=await enrichAwsMetricSummary({metricType:'rds-summary',windowMinutes:60,discoveryInventory:{resources:[{service:'aurora'},{service:'aurora',clusterOnly:true}]}});
 assert.equal(result.instanceHours,1);
});
