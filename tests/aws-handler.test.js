import test from 'node:test';
import assert from 'node:assert/strict';
import {createAwsHandler} from '../apps/aws/handler.js';
test('scheduled metrics collect each selected region using a region-scoped inventory',async()=>{
 const discovered=[],sent=[];
 const handler=createAwsHandler({regions:()=>['us-east-1','ap-south-1'],discover:async({regions})=>{discovered.push(regions);return {services:{lambda:1},resources:{}}},enrich:async event=>({...event,invocations:2,durationMs:100}),post:async({batch})=>{sent.push(batch);return {status:'SUCCESS'}}});
 const response=await handler({metricType:'lambda-summary'});
 assert.equal(response.statusCode,200);assert.deepEqual(discovered,[['us-east-1'],['ap-south-1']]);
 assert.deepEqual(sent.map(batch=>batch.events[0].regionCode),['us-east-1','ap-south-1']);
});
test('global CloudFront metrics run once for a multi-region target',async()=>{
 const sent=[];
 const handler=createAwsHandler({regions:()=>['us-east-1','ap-south-1'],discover:async()=>({services:{cloudfront:1}}),enrich:async event=>({...event,requests:3,egressGb:0}),post:async({batch})=>{sent.push(batch);return {status:'SUCCESS'}}});
 await handler({metricType:'cloudfront-summary'});
 assert.equal(sent.length,1);assert.equal(sent[0].events[0].regionCode,'global');
});
