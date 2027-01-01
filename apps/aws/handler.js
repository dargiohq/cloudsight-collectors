import { postCollectorBatch } from "../../shared/cloudsight-client.js";
import { mapAwsPayloadToBatch } from "./mappers.js";
import { enrichAwsMetricSummary } from "./cloudwatch.js";
import { collectorRegionsFromEnvironment, discoverAwsInventory, shouldRunMetricModule } from "./discovery.js";

export function createAwsHandler({
  regions = collectorRegionsFromEnvironment,
  discover = discoverAwsInventory,
  enrich = enrichAwsMetricSummary,
  post = postCollectorBatch,
} = {}) {
 return async function handler(event) {
  // Scheduled billing windows must have a stable delivery-independent timestamp.
  // An old constant-input rule cannot be safely replayed after a boundary.
  const scheduledBilling = Boolean(event.metricType && event.metricType !== "ecs-discovery");
  if (scheduledBilling) {
    if (typeof event.scheduledAt !== "string" || !Number.isFinite(Date.parse(event.scheduledAt))) {
      throw new Error("AWS billing summary requires scheduledAt; update the EventBridge rule/template before upgrading the collector runtime");
    }
  }
  const configuredRegions = regions();
  if (event.metricType && !event.regionCode && configuredRegions.length > 1 && event.metricType !== "cloudfront-summary") {
    const responses = [];
    for (const regionCode of configuredRegions) responses.push(await handler({ ...event, regionCode }));
    return { statusCode: 200, body: JSON.stringify({ regions: configuredRegions, results: responses.map((response) => JSON.parse(response.body)) }) };
  }

  const context = {
    collectorName: process.env.COLLECTOR_NAME || "aws-collector",
    environment: process.env.COLLECTOR_ENVIRONMENT || "Production",
    regionCode: event.metricType === "cloudfront-summary" ? "global" : event.regionCode || event.region || configuredRegions[0] || process.env.AWS_REGION,
    accountId: process.env.AWS_ACCOUNT_ID || event.account || process.env.CLOUD_ACCOUNT_LABEL,
    mode: "AUTOMATIC"
  };
  const inventory = event.discoveryInventory || (!event.metricType || process.env.CLOUDSIGHT_AWS_DISCOVERY === "false"
    ? null
    : await discover({ regions: event.metricType === "cloudfront-summary" ? configuredRegions : [context.regionCode] }));
  if (event.metricType === "ecs-discovery") {
    // Cluster inventory is not a measure of billable Fargate CPU or memory.
    const unavailable = !inventory || inventory.errors?.some(item => item.service === "ecs");
    const summary = {status: unavailable ? "UNAVAILABLE" : "DISCOVERED", ecsClusters: unavailable ? null : inventory.services?.ecs ?? 0};
    console.info("ECS discovery", summary);
    return {statusCode: 200, body: JSON.stringify(summary)};
  }
  if (event.metricType && !shouldRunMetricModule(event.metricType, inventory)) {
    return {
      statusCode: 200,
      body: JSON.stringify({
        status: "SKIPPED",
        reason: "No matching resources discovered for this collector module",
        metricType: event.metricType,
        discoveredServices: inventory?.services || {}
      })
    };
  }
  const enrichedEvent = await enrich({ ...event, discoveryInventory: inventory }, context);
  const batch = mapAwsPayloadToBatch(enrichedEvent, {
    ...context
  });
  const payload = await post({
    collectorName: batch.collectorName,
    batch,
    dryRun: process.env.DRY_RUN === "true",
    // Direct usage has no stable batch receipt and cannot safely retry a window.
    allowDirectUsageFallback: !scheduledBilling
  });
  // An async Lambda return value does not indicate a failed invocation. Once
  // transport retries are exhausted, throw so the platform can retry the same
  // stable scheduled batch. Do not log returned payloads or credentials.
  const receipt = payload?.response;
  // Previously ingested events can make stored smaller than received, even zero.
  if (scheduledBilling && payload?.status !== "DRY_RUN" && (
    payload?.status !== "SUCCESS" || receipt?.status !== "SUCCESS" ||
    receipt.provider !== "AWS" || receipt.batchReference !== batch.batchReference ||
    receipt.received !== batch.events.length || !Number.isSafeInteger(receipt.stored) ||
    receipt.stored < 0 || receipt.stored > receipt.received
  )) {
    const status = payload?.status === "RATE_LIMITED" ? "RATE_LIMITED" : "ERROR";
    throw new Error("CloudSight scheduled batch delivery failed: " + status);
  }
  return {
    statusCode: 200,
    body: JSON.stringify(payload)
  };
}

}
export const handler = createAwsHandler();
