import {test} from "node:test";
import assert from "node:assert/strict";
import {discoverAwsInventory} from "../apps/aws/discovery.js";
import {createAwsHandler} from "../apps/aws/handler.js";

test("ECS discovery counts both pages without publishing resource IDs or usage", async () => {
  const inventory = await discoverAwsInventory({regions:["us-east-1"],useCache:false,
    clientFactory: service => ({send: async cmd => service !== "ecs" ? {} :
      cmd.input.nextToken ? {clusterArns:["private-2"]} : {clusterArns:["private-1"],nextToken:"more"}})});
  assert.equal(inventory.services.ecs, 2);
  const run = createAwsHandler({regions:()=>["us-east-1"],discover:async()=>inventory,post:()=>assert.fail()});
  const result = await run({metricType:"ecs-discovery"});
  assert.deepEqual(JSON.parse(result.body),{status:"DISCOVERED",ecsClusters:2});
});
