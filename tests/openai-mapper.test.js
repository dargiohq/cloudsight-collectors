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
