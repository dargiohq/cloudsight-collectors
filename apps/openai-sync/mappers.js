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

function recordToEvents(record, context, aggregate) {
  const [endpoint] = normalizeModel(record.model);
  const model = endpoint.slice(0,-6);
  const count = (value=0) => {
    if (!Number.isSafeInteger(value) || value<0) throw Error("Invalid OpenAI token breakdown");
    return value;
  };
  const input=count(record.inputTokens ?? record.input_tokens);
  const output=count(record.outputTokens ?? record.output_tokens);
  // Organization usage separates uncached tokens. Per-request details include hits.
  const detail=record.input_token_details ?? record.input_tokens_details ?? {};
  const outDetail=record.output_token_details ?? record.output_tokens_details ?? {};
  const hits=detail.cached_tokens_details ?? detail.cached_token_details ?? {};
  const audioHit=count(record.input_cached_audio_tokens ?? hits.audio_tokens);
  const imageHit=count(record.input_cached_image_tokens ?? hits.image_tokens);
  const audio=count(record.input_audio_tokens ?? (detail.audio_tokens==null?0:count(detail.audio_tokens)-audioHit));
  const image=count(record.input_image_tokens ?? (detail.image_tokens==null?0:count(detail.image_tokens)-imageHit));
  const audioOut=count(record.output_audio_tokens ?? outDetail.audio_tokens);
  const imageOut=count(record.output_image_tokens ?? outDetail.image_tokens ??
    (model.startsWith("gpt-image-")?output:0));
  const cached=count(record.input_cached_tokens ?? detail.cached_tokens ??
    (count(record.input_cached_text_tokens)+audioHit+imageHit));
  if (cached && (detail.image_tokens || detail.audio_tokens) &&
      !detail.cached_tokens_details && !detail.cached_token_details && /^gpt-(image|audio|realtime)/.test(model))
    throw Error("Cached tokens require modality breakdown");
  const hit=count(cached-audioHit-imageHit);
  const half=count(record.input_cache_write_30m_tokens ?? 0), twelve=count(record.input_cache_write_12h_tokens);
  if (record.input_cache_write_tokens!=null && record.input_cache_write_tokens!==half+twelve)
    throw Error("OpenAI cache retention breakdown required");
  const text=count(input-audio-image-cached-half-twelve), textOut=count(output-audioOut-imageOut);
  if ((record.input_text_tokens!=null && record.input_text_tokens!==text) ||
      (record.output_text_tokens!=null && record.output_text_tokens!==textOut) ||
      (record.input_cached_text_tokens!=null && record.input_cached_text_tokens!==hit))
    throw Error("Inconsistent OpenAI token totals");
  if (record.batch!=null && typeof record.batch!=="boolean") throw Error("Invalid batch flag");
  const single=record.num_model_requests===1 || (!aggregate && record.num_model_requests==null);
  const long=record.context_tier==="long" || (single && input>272000);
  const prefix=model+(record.batch?"-batch":"")+(long?"-long":"");
  const split=/^gpt-(image|audio|realtime|4o-(mini-)?(tts|transcribe))/.test(model);
  const events=[];
  const timestamp=record.timestamp || new Date().toISOString();
  function add(suffix,units,out=0) {
    if(!units && !out) return;
    const key=prefix+suffix;
    events.push(buildCollectorEvent({
      service:"OPENAI",
      inputEndpoint:key+(units || !split?"-input":"-output"),
      outputEndpoint:key+(out || (!split && !suffix)?"-output":"-input"),
      inputUnits:units,outputUnits:out,timestamp,sourceType:"OPENAI_USAGE_API",
      sourceReference:record.model,regionCode:context.regionCode,deploymentEnvironment:context.environment,
      tags:{serviceFamily:"OpenAI",environment:context.environment || "",feature:record.feature || ""}
    }));
  }
  const base=split?"-text":"";
  add(base,text+(split?0:image),textOut);
  add(base+"-cached",hit+(split?0:imageHit));
  add("-write-30m",half);
  add("-write-12h",twelve);
  if(split) {
    add("-image",image,imageOut);
    add("-image-cached",imageHit);
  } else if(imageOut) throw Error("Missing image output rate");
  add("-audio",audio,audioOut);
  add("-audio-cached",audioHit);
  return events;
}

export function mapOpenAiUsagePayloadToBatch(payload, context = {}) {
  const records = payload.records
    || payload.data?.flatMap(bucket => (bucket.results || []).map(record => ({
      ...record,
      timestamp: Number.isSafeInteger(bucket.start_time) ? new Date(bucket.start_time * 1000).toISOString() : record.timestamp
    })))
    || [];
  if (!records.length) {
    throw new Error("OpenAI payload did not include usage records");
  }

  const events = records.flatMap((record) => recordToEvents(record, context, !payload.records));
  return buildCollectorBatch({
    provider: "OPENAI",
    collectorName: context.collectorName || "openai-sync",
    mode: context.mode || "AUTOMATIC",
    batchReference: payload.batchReference || `openai-${Date.now()}`,
    events
  });
}
