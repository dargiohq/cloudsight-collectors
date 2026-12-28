import { postCollectorBatch } from "../../shared/cloudsight-client.js";
import { mapOpenAiUsagePayloadToBatch } from "./mappers.js";

async function fetchUsagePayload() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required");
  }

  const sourceUrl = process.env.OPENAI_USAGE_URL || "https://api.openai.com/v1/organization/usage/completions";
  const url = new URL(sourceUrl);
  if (url.origin === "https://api.openai.com") {
    if (!url.searchParams.has("start_time")) {
      const end = Math.floor(Date.now()/86400000)*86400;
      url.searchParams.set("start_time", String(end - 86400));
      url.searchParams.set("end_time", String(end));
    }
    if (!url.searchParams.getAll("group_by").includes("model")) url.searchParams.append("group_by","model");
    if (url.pathname.endsWith("/completions") && !url.searchParams.getAll("group_by").includes("batch")) url.searchParams.append("group_by","batch");
  }
  const all=[];
  const pages=new Set();
  for (;;) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    }
  });

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(`OpenAI usage fetch failed: ${response.status} ${JSON.stringify(payload)}`);
  }
  if (url.origin !== "https://api.openai.com" || !url.pathname.endsWith("/completions")) return payload;
  if (!Array.isArray(payload.data)) throw Error("Invalid OpenAI usage response");
  all.push(...payload.data);
  if (!payload.has_more) break;
  if (!payload.next_page || pages.has(payload.next_page) || pages.size>=365) throw Error("Incomplete OpenAI usage response");
  pages.add(payload.next_page);
  url.searchParams.set("page",payload.next_page);
  }
  const start=Number(url.searchParams.get("start_time")), end=Number(url.searchParams.get("end_time"));
  const daily=start>0 && start%86400===0 && end===start+86400 && end<=Date.now()/1000 &&
    all.length>0 && all.every(b=>b.start_time===start && b.end_time===end);
  return {data:all,batchReference:daily ? "openai-day-"+start : undefined};
}

export async function runOpenAiSync({ dryRun = process.env.DRY_RUN === "true" } = {}) {
  const payload = await fetchUsagePayload();
  const batch = mapOpenAiUsagePayloadToBatch(payload, {
    collectorName: process.env.COLLECTOR_NAME || "openai-sync",
    environment: process.env.COLLECTOR_ENVIRONMENT || "Production",
    mode: "AUTOMATIC"
  });

  return postCollectorBatch({
    collectorName: batch.collectorName,
    batch,
    dryRun
  });
}

// The standalone worker must signal failure to its scheduler, not just print it.
// The shared client treats HTTP 2xx as transport success; require the explicit
// ingestion acknowledgement too. A duplicate receipt (stored=0) is successful.
function completedStandaloneDispatch(result, dryRun) {
  return (dryRun && result?.status === "DRY_RUN")
    || (result?.status === "SUCCESS" && result?.response?.status === "SUCCESS");
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const dryRun = process.env.DRY_RUN === "true";
  runOpenAiSync({ dryRun })
    .then((result) => {
      if (completedStandaloneDispatch(result, dryRun)) {
        if (result.status === "DRY_RUN") {
          console.log(JSON.stringify(result, null, 2));
        } else {
          // Even eventual success can include earlier failed candidate responses.
          // Report only the acknowledged status and numeric receipt/attempt count.
          const acknowledgement = { status: "SUCCESS" };
          if (Number.isSafeInteger(result.response.stored) && result.response.stored >= 0) {
            acknowledgement.stored = result.response.stored;
          }
          const summary = { status: "SUCCESS", response: acknowledgement };
          if (Number.isSafeInteger(result.attempts) && result.attempts > 0) {
            summary.attempts = result.attempts;
          }
          console.log(JSON.stringify(summary, null, 2));
        }
        return;
      }
      // Failed dispatch responses may reflect provider/backend bodies or headers.
      // Never log them (or arbitrary untrusted status text) from the CLI.
      const summary = {
        status: result?.status === "RATE_LIMITED" ? "RATE_LIMITED" : "ERROR",
        message: "CloudSight did not confirm successful OpenAI usage ingestion."
      };
      if (Number.isInteger(result?.httpStatus) &&
          result.httpStatus >= 100 && result.httpStatus <= 599) {
        summary.httpStatus = result.httpStatus;
      }
      console.error(JSON.stringify(summary));
      process.exitCode = 1;
    })
    .catch(() => {
      // Provider response text and exception messages can contain sensitive data.
      console.error(JSON.stringify({
        status: "ERROR",
        message: "OpenAI usage sync failed before ingestion could be confirmed."
      }));
      process.exitCode = 1;
    });
}
