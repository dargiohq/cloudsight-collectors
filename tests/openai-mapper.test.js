import test from "node:test";
import assert from "node:assert/strict";
import { mapOpenAiUsagePayloadToBatch } from "../apps/openai-sync/mappers.js";

test("maps OpenAI usage payloads into a CloudSight batch", () => {
  const batch = mapOpenAiUsagePayloadToBatch({
    records: [
      {
        model: "gpt-4.1",
        inputTokens: 12000,
        outputTokens: 3400,
        timestamp: "2026-05-09T10:00:00Z"
      }
    ]
  }, { collectorName: "openai-sync", environment: "Production" });

  assert.equal(batch.provider, "OPENAI");
  assert.equal(batch.events.length, 1);
  assert.equal(batch.events[0].inputEndpoint, "gpt-4.1-input");
  assert.equal(batch.events[0].outputEndpoint, "gpt-4.1-output");
});

test("dated model IDs map exactly and other models never fall back to GPT-4", () => {
  const map = model => mapOpenAiUsagePayloadToBatch({records:[{model,input_tokens:4}]}).events[0];
  assert.equal(map("gpt-4o-mini-2024-07-18").inputEndpoint,"gpt-4o-mini-input");
  assert.equal(map("text-embedding-3-small").inputEndpoint,"embeddings-input");
  for (const model of ["gpt-4.1-mini","o3-mini","gpt-4o","text-embedding-3-large","future-mini"])
    assert.equal(map(model).inputEndpoint,model+"-input");
  for (const model of [null,"","unknown model","../gpt","embeddings"])
    assert.throws(()=>map(model),/Unsupported/);
});

const eventsFor = record => mapOpenAiUsagePayloadToBatch({records:[record]}).events;
test("batch long context includes hits and writes once",()=>{
  const r={model:"gpt-6.3-astra",batch:true,input_tokens:272001,output_tokens:5,
    input_cached_tokens:100,input_cache_write_30m_tokens:10,input_cache_write_12h_tokens:20};
  const events=eventsFor(r);
  assert.deepEqual(events.map(e=>e.inputUnits),[271871,100,10,20]);
  assert.equal(events[0].outputEndpoint,"gpt-6.3-astra-batch-long-output");
  assert.equal(events[1].inputEndpoint,"gpt-6.3-astra-batch-long-cached-input");
  assert.equal(eventsFor({...r,input_tokens:272000})[0].inputEndpoint,"gpt-6.3-astra-batch-input");
  assert.equal(eventsFor({...r,num_model_requests:10})[0].inputEndpoint,"gpt-6.3-astra-batch-input");
  assert.throws(()=>eventsFor({...r,input_tokens:5}),/Invalid/);
});
test("text, cached image and audio parts conserve tokens",()=>{
  const events=eventsFor({model:"gpt-realtime",input_tokens:100,output_tokens:20,
    input_cached_tokens:20,input_cached_image_tokens:5,input_audio_tokens:30,output_audio_tokens:16});
  assert.deepEqual(events.map(e=>[e.inputUnits,e.outputUnits]),[[50,4],[15,0],[5,0],[30,16]]);
  assert.equal(events[2].inputEndpoint,"gpt-realtime-image-cached-input");
  assert.equal(events[3].outputEndpoint,"gpt-realtime-audio-output");
});
test("image request details include cached units and image output",()=>{
  const events=eventsFor({model:"gpt-image-2",batch:true,input_tokens:150,output_tokens:400,
    input_tokens_details:{image_tokens:120,cached_tokens:80,cached_tokens_details:{image_tokens:70}}});
  assert.deepEqual(events.map(e=>e.inputUnits),[20,10,50,70]);
  assert.equal(events[2].outputEndpoint,"gpt-image-2-batch-image-output");
  assert.equal(events[2].outputUnits,400);
});
test("organization API records use the original UTC bucket date",()=>{
 const batch=mapOpenAiUsagePayloadToBatch({batchReference:"openai-day-1767225600",data:[
   {start_time:1767225600,results:[{model:"gpt-4.1",input_tokens:100,input_cached_tokens:10,output_tokens:5}]}]});
 assert.equal(batch.batchReference,"openai-day-1767225600");
 assert.equal(batch.events.length,2);
 for(const e of batch.events) assert.equal(e.timestamp,"2026-01-01T00:00:00.000Z");
});
