import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";

const METRIC_QUERIES = {
  "lambda-summary": [
    { id: "invocations", expression: "SUM(SEARCH('{AWS/Lambda,FunctionName} MetricName=\"Invocations\"', 'Sum', 300))" },
    { id: "durationMs", expression: "SUM(SEARCH('{AWS/Lambda,FunctionName} MetricName=\"Duration\"', 'Average', 300))" }
  ],
  "api-gateway-summary": [
    { id: "requests", expression: "SUM(SEARCH('{AWS/ApiGateway,ApiName,Stage,Method,Resource} MetricName=\"Count\"', 'Sum', 300))" }
  ],
  "ec2-ebs-summary": [],
  "dynamodb-summary": [
    { id: "readUnits", expression: "SUM(SEARCH('{AWS/DynamoDB,TableName} MetricName=\"ConsumedReadCapacityUnits\"', 'Sum', 300))" },
    { id: "writeUnits", expression: "SUM(SEARCH('{AWS/DynamoDB,TableName} MetricName=\"ConsumedWriteCapacityUnits\"', 'Sum', 300))" }
  ],
  "cloudfront-summary": [
    { id: "requests", expression: "SUM(SEARCH('{AWS/CloudFront,DistributionId,Region} MetricName=\"Requests\"', 'Sum', 300))" },
    { id: "egressGb", expression: "SUM(SEARCH('{AWS/CloudFront,DistributionId,Region} MetricName=\"BytesDownloaded\"', 'Sum', 300))" }
  ],
  "rds-summary": [],
  "queueing-summary": [
    { id: "sqsRequests", expression: "SUM(SEARCH('{AWS/SQS,QueueName} MetricName=\"NumberOfMessagesSent\"', 'Sum', 300))" },
    { id: "snsPublishes", expression: "SUM(SEARCH('{AWS/SNS,TopicName} MetricName=\"NumberOfMessagesPublished\"', 'Sum', 300))" }
  ]
};

async function fetchCloudWatchMetrics(region, input, clientFactory) {
  const client = clientFactory(region);
  try {
    const results = new Map();
    const tokens = new Set();
    let nextToken;
    do {
      const page = await client.send(new GetMetricDataCommand({ ...input, ...(nextToken ? { NextToken: nextToken } : {}) }));
      for (const series of page.MetricDataResults || []) {
        if (series.StatusCode === "InternalError" || series.StatusCode === "Forbidden") {
          throw new Error(`CloudWatch metric ${series.Id} failed: ${series.StatusCode}`);
        }
        const previous = results.get(series.Id);
        results.set(series.Id, previous ? {
          ...series,
          Values: [...(previous.Values || []), ...(series.Values || [])],
          Timestamps: [...(previous.Timestamps || []), ...(series.Timestamps || [])]
        } : series);
      }
      nextToken = page.NextToken;
      if (nextToken && tokens.has(nextToken)) throw new Error("CloudWatch returned a repeated pagination token");
      if (nextToken) tokens.add(nextToken);
    } while (nextToken);
    return { MetricDataResults: [...results.values()] };
  } finally {
    client.destroy?.();
  }
}

function latestValue(payload, id) {
  const result = (payload.MetricDataResults || []).find((item) => item.Id === id);
  const values = result?.Values || [];
  const value = values.length ? Number(values[0]) : 0;
  return Number.isFinite(value) ? value : 0;
}

function collectionWindowHours(event) {
  const minutes = Number(event.windowMinutes || process.env.CLOUDSIGHT_METRIC_WINDOW_MINUTES || 5);
  return Number.isFinite(minutes) && minutes > 0 ? minutes / 60 : 5 / 60;
}

function collectionWindowMonthFraction(event) {
  return collectionWindowHours(event) / (24 * 30);
}

function resourcesFor(inventory, service) {
  return (inventory?.resources || []).filter((resource) => resource.service === service);
}

function sumNumbers(items, field) {
  return items.reduce((sum, item) => {
    const value = Number(item?.[field] || 0);
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
}

function averageLambdaMemoryGb(inventory) {
  const lambdas = resourcesFor(inventory, "lambda");
  if (!lambdas.length) return 0.125;
  const memoryMb = sumNumbers(lambdas, "memorySizeMb") / lambdas.length;
  return Math.max(memoryMb || 128, 128) / 1024;
}

export async function enrichAwsMetricSummary(event, context = {}, { clientFactory = (region) => new CloudWatchClient({ region, maxAttempts: 2 }) } = {}) {
  const metricType = event?.metricType;
  const queries = METRIC_QUERIES[metricType];
  if (!queries) {
    return event;
  }
  if (metricType === "ec2-ebs-summary") {
    const inventory = event.discoveryInventory || {};
    const coreHours = sumNumbers(resourcesFor(inventory, "ec2"), "vcpus") * collectionWindowHours(event);
    const gp3GbMonth = resourcesFor(inventory, "ebs")
      .filter((volume) => String(volume.volumeType || "gp3").toLowerCase() === "gp3")
      .reduce((sum, volume) => sum + Number(volume.sizeGiB || 0), 0) * collectionWindowMonthFraction(event);
    return { ...event, coreHours, gp3GbMonth };
  }
  if (metricType === "rds-summary") {
    const inventory = event.discoveryInventory || {};
    const services = inventory.services || {};
    const databaseResources = [
      ...resourcesFor(inventory, "rds"),
      ...resourcesFor(inventory, "aurora")
    ];
    return {
      ...event,
      instanceHours: databaseResources.length * collectionWindowHours(event),
      hasAurora: Number(services.aurora || 0) > 0
    };
  }
  const region = event.regionCode || context.regionCode || process.env.AWS_REGION || "us-east-1";
  const end = new Date();
  const start = new Date(end.getTime() - 5 * 60 * 1000);
  const payload = await fetchCloudWatchMetrics(region === "global" ? "us-east-1" : region, {
    StartTime: start,
    EndTime: end,
    ScanBy: "TimestampDescending",
    MetricDataQueries: queries.map((query) => ({
      Id: query.id,
      Expression: query.expression,
      ReturnData: true,
      Period: 300
    }))
  }, clientFactory);

  if (metricType === "lambda-summary") {
    const invocations = latestValue(payload, "invocations");
    const averageDurationMs = latestValue(payload, "durationMs");
    const memoryGb = averageLambdaMemoryGb(event.discoveryInventory);
    return { ...event, invocations, gbSeconds: (averageDurationMs * invocations * memoryGb) / 1000 };
  }
  if (metricType === "api-gateway-summary") {
    return { ...event, requests: latestValue(payload, "requests"), egressGb: 0 };
  }
  if (metricType === "dynamodb-summary") {
    return { ...event, readUnits: latestValue(payload, "readUnits"), writeUnits: latestValue(payload, "writeUnits") };
  }
  if (metricType === "cloudfront-summary") {
    return { ...event, requests: latestValue(payload, "requests"), egressGb: latestValue(payload, "egressGb") / (1024 ** 3) };
  }
  if (metricType === "queueing-summary") {
    return { ...event, sqsRequests: latestValue(payload, "sqsRequests"), snsPublishes: latestValue(payload, "snsPublishes") };
  }
  return event;
}
