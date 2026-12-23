import { buildCollectorBatch, buildCollectorEvent } from "../../shared/contract.js";

function normalizeModel(model = "") {
  const value = String(model).trim().toLowerCase();
  const base = value.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const endpoint = base === "text-embedding-3-small" ? "embeddings" : base;
  if (typeof model !== "string" || !/^[a-z0-9][a-z0-9.-]{0,99}$/.test(base) || base === "embeddings") {
    throw new Error("Unsupported or missing OpenAI model. Group by model and configure its price before importing.");
  }
  return [endpoint + "-input", endpoint + "-output"];
}

function recordToEvent(record, context) {
  const [inputEndpoint, outputEndpoint] = normalizeModel(record.model);
  return buildCollectorEvent({
    service: "OPENAI",
    inputEndpoint,
    outputEndpoint,
    inputUnits: Number(record.inputTokens || record.input_tokens || 0),
    outputUnits: Number(record.outputTokens || record.output_tokens || 0),
    timestamp: record.timestamp || new Date().toISOString(),
    sourceType: "OPENAI_USAGE_API",
    sourceReference: record.model || "openai-usage-sync",
    regionCode: context.regionCode,
    deploymentEnvironment: context.environment,
    tags: {
      serviceFamily: "OpenAI",
      environment: context.environment || "",
      feature: record.feature || ""
    }
  });
}

export function mapOpenAiUsagePayloadToBatch(payload, context = {}) {
  const records = payload.records
    || payload.data?.flatMap((bucket) => bucket.results || [])
    || [];
  if (!records.length) {
    throw new Error("OpenAI payload did not include usage records");
  }

  const events = records.map((record) => recordToEvent(record, context));
  return buildCollectorBatch({
    provider: "OPENAI",
    collectorName: context.collectorName || "openai-sync",
    mode: context.mode || "AUTOMATIC",
    batchReference: payload.batchReference || `openai-${Date.now()}`,
    events
  });
}
