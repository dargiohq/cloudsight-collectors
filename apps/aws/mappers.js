import { buildCollectorBatch, buildCollectorEvent } from "../../shared/contract.js";

function s3RecordToEvent(record, context) {
  return buildCollectorEvent({
    service: "AWS",
    inputEndpoint: "s3-put",
    outputEndpoint: "s3-get",
    inputUnits: 1,
    outputUnits: 0,
    timestamp: record.eventTime || new Date().toISOString(),
    sourceType: "S3_EVENT",
    sourceReference: record.eventName || "ObjectCreated",
    regionCode: record.awsRegion || context.regionCode,
    deploymentEnvironment: context.environment,
    tags: {
      providerAccount: context.accountId || "",
      serviceFamily: "S3",
      environment: context.environment || ""
    }
  });
}

function eventBridgeS3ToEvent(payload, context) {
  const api=payload.detail?.eventName;
  const read=["GetObject","HeadObject"].includes(api);
  if(payload.detail?.errorCode || (!read && (api ? !["PutObject","CopyObject","CompleteMultipartUpload"].includes(api) : payload["detail-type"]!=="Object Created")))
    throw new Error("Unsupported S3 operation");
  const bucketName = payload?.detail?.bucket?.name || payload?.detail?.requestParameters?.bucketName || "";
  const objectKey = payload?.detail?.object?.key || payload?.detail?.requestParameters?.key || "";
  return buildCollectorEvent({
    service: "AWS",
    inputEndpoint: "s3-put",
    outputEndpoint: "s3-get",
    inputUnits: read?0:1,
    outputUnits: read?1:0,
    timestamp: payload.time || new Date().toISOString(),
    sourceType: "EVENTBRIDGE",
    sourceReference: objectKey ? `${bucketName}/${objectKey}` : (payload["detail-type"] || "Object Created"),
    regionCode: payload.region || context.regionCode,
    deploymentEnvironment: context.environment,
    tags: {
      providerAccount: payload.account || context.accountId || "",
      serviceFamily: "S3",
      environment: context.environment || ""
    }
  });
}

function discoveryTags(payload, serviceFamily, context) {
  const inventory = payload.discoveryInventory || {};
  return {
    serviceFamily,
    environment: context.environment || "",
    providerAccount: context.accountId || "",
    region: payload.regionCode || context.regionCode || ""
  };
}

function metricSummaryToEvent(payload, context) {
  const timestamp = payload.timestamp || new Date().toISOString();
  const regionCode = payload.regionCode || context.regionCode;
  switch (payload.metricType) {
    case "lambda-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "lambda-request",
        outputEndpoint: "lambda-duration-gb-second",
        inputUnits: Number(payload.invocations || 0),
        outputUnits: Number(payload.gbSeconds || 0),
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: "lambda-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, "Lambda", context)
      });
    case "api-gateway-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "api-gateway-request",
        outputEndpoint: "cloudfront-egress-gb",
        inputUnits: Number(payload.requests || 0),
        outputUnits: Number(payload.egressGb || 0),
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: "api-gateway-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, "API Gateway", context)
      });
    case "ec2-ebs-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "ec2-core-hour",
        outputEndpoint: "ebs-gp3-gb-month",
        inputUnits: Number(payload.coreHours || 0),
        outputUnits: Number(payload.gp3GbMonth || 0),
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: "ec2-ebs-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, "EC2/EBS", context)
      });
    case "dynamodb-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "dynamodb-read-request-unit",
        outputEndpoint: "dynamodb-write-request-unit",
        inputUnits: Number(payload.readUnits || 0),
        outputUnits: Number(payload.writeUnits || 0),
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: "dynamodb-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, "DynamoDB", context)
      });
    case "cloudfront-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "cloudfront-request",
        outputEndpoint: "cloudfront-egress-gb",
        inputUnits: Number(payload.requests || 0),
        outputUnits: Number(payload.egressGb || 0),
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: "cloudfront-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, "CloudFront", context)
      });
    case "rds-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "rds-db-instance-hour",
        outputEndpoint: "rds-db-instance-hour",
        inputUnits: Number(payload.instanceHours || 0),
        outputUnits: 0,
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: payload.hasAurora ? "aurora-summary" : "rds-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, payload.hasAurora ? "Aurora" : "RDS", context)
      });
    case "queueing-summary":
      return buildCollectorEvent({
        service: "AWS",
        inputEndpoint: "sqs-request",
        outputEndpoint: "sns-publish-request",
        inputUnits: Number(payload.sqsRequests || 0),
        outputUnits: Number(payload.snsPublishes || 0),
        timestamp,
        sourceType: "CLOUDWATCH_METRIC",
        sourceReference: "queueing-summary",
        regionCode,
        deploymentEnvironment: context.environment,
        tags: discoveryTags(payload, "SQS/SNS", context)
      });
    default:
      throw new Error(`Unsupported AWS metricType: ${payload.metricType}`);
  }
}

export function mapAwsPayloadToBatch(payload, context = {}) {
  let events = [];

  if (Array.isArray(payload?.Records) && payload.Records[0]?.eventSource === "aws:s3") {
    if(payload.Records.some(r=>r.eventSource!=="aws:s3" || !r.eventName?.startsWith("ObjectCreated:"))) throw new Error("Unsupported S3 record");
    events = payload.Records.map((record) => s3RecordToEvent(record, context));
  } else if (payload?.source === "aws.s3" || payload?.detail?.bucket?.name || payload?.detail?.requestParameters?.bucketName) {
    events = [eventBridgeS3ToEvent(payload, context)];
  } else if (payload?.metricType) {
    const metric=metricSummaryToEvent(payload, context);
    if(payload.windowMinutes) metric.sourceReference+="@"+payload.windowMinutes+"m";
    if(payload.metricType==="lambda-summary"){
      metric.tags.lambdaGbSeconds=metric.outputUnits.toFixed(9);
      metric.outputUnits=Math.floor(Number(metric.tags.lambdaGbSeconds));
    }
    if(payload.metricType==="queueing-summary"){
      // Message counters are operational evidence, not billable API request counts.
      metric.tags.feature="sent="+metric.inputUnits+",received="+Number(payload.received||0)+",deleted="+Number(payload.deleted||0)+",published="+metric.outputUnits+",delivered="+Number(payload.delivered||0);
    }
    events=[metric];
  } else {
    throw new Error("Unsupported AWS payload shape");
  }

  return buildCollectorBatch({
    provider: "AWS",
    collectorName: context.collectorName || "aws-collector",
    mode: context.mode || "AUTOMATIC",
    batchReference: payload.batchReference || payload.id || `aws-${Date.now()}`,
    events
  });
}
