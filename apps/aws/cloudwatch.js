import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";

const METRIC_QUERIES = {
  "lambda-summary": [
    { id: "invocations", expression: "SUM(SEARCH('{AWS/Lambda,FunctionName} MetricName=\"Invocations\"', 'Sum', 300))" },
    { id: "durationMs", expression: "SUM(SEARCH('{AWS/Lambda,FunctionName} MetricName=\"Duration\"', 'Sum', 300))" }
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
    { id: "received", expression: "SUM(SEARCH('{AWS/SQS,QueueName} MetricName=\"NumberOfMessagesReceived\"', 'Sum', 300))" },
    { id: "deleted", expression: "SUM(SEARCH('{AWS/SQS,QueueName} MetricName=\"NumberOfMessagesDeleted\"', 'Sum', 300))" },
    { id: "delivered", expression: "SUM(SEARCH('{AWS/SNS,TopicName} MetricName=\"NumberOfNotificationsDelivered\"', 'Sum', 300))" },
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
        if (series.StatusCode && series.StatusCode !== "Complete" && !(series.StatusCode === "PartialData" && page.NextToken)) {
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

function windowTotal(payload, id) {
  const result = (payload.MetricDataResults || []).find((item) => item.Id === id);
  if (!result) throw new Error("Missing CloudWatch series " + id);
  const seen = new Map();
  for (const [i,value] of (result.Values || []).entries()) {
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid CloudWatch value");
    const key = result.Timestamps?.[i]?.getTime() ?? i;
    if (seen.has(key) && seen.get(key)!==value) throw new Error("Conflicting metric point");
    seen.set(key,value);
  }
  return [...seen.values()].reduce((a,b)=>a+b,0);
}

function collectionWindowHours(event) {
  const rate=process.env.CLOUDSIGHT_AWS_RATE;
  const match=rate?.match(/^rate\((\d+) (minute|hour)s?\)$/);
  if(rate && !match) throw new Error("Unsupported collector schedule");
  const configured=match && Number(match[1])*(match[2]==="hour"?60:1);
  const minutes = Number(event.windowMinutes || configured || process.env.CLOUDSIGHT_METRIC_WINDOW_MINUTES || 5);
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

function lambdaQueries(functions) {
  if (functions.length>250) throw new Error("Lambda inventory exceeds one 500-metric window");
  return functions.flatMap(({resourceId},i)=>["Invocations","Duration"].map((MetricName,j)=>({
    Id:(j?"d":"i")+i,ReturnData:true,
    MetricStat:{Metric:{Namespace:"AWS/Lambda",MetricName,Dimensions:[
      {Name:"FunctionName",Value:resourceId.split(":").pop()}
    ]},Period:300,Stat:"Sum"}
  })));
}

export async function enrichAwsMetricSummary(event, context = {}, { clientFactory = (region) => new CloudWatchClient({ region, maxAttempts: 2 }) } = {}) {
  const metricType = event?.metricType;
  const queries = METRIC_QUERIES[metricType];
  if (!queries) {
    return event;
  }
  const region = event.regionCode || context.regionCode || process.env.AWS_REGION || "us-east-1";
  const minutes=Math.round(collectionWindowHours(event)*60);
  if (!Number.isInteger(minutes) || minutes%5 || minutes>1440) throw new Error("Invalid AWS metric interval");
  // Use the scheduled instant, not delivery time. Leave a complete period for publication.
  const anchor=event.scheduledAt ? Date.parse(event.scheduledAt) : Date.now();
  const end=new Date(Math.floor(anchor/300000)*300000-300000);
  const start=new Date(end.getTime()-minutes*60000);
  event={...event,windowMinutes:minutes,timestamp:start.toISOString(),batchReference:"aws-"+region+"-"+metricType+"-"+start.getTime()};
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
      instanceHours: databaseResources.filter(r=>!r.clusterOnly).length * collectionWindowHours(event),
      hasAurora: Number(services.aurora || 0) > 0
    };
  }
  const functions=metricType==="lambda-summary" ? resourcesFor(event.discoveryInventory,"lambda") : [];
  const mixed=new Set(functions.map(f=>f.memorySizeMb)).size>1;
  if(mixed && functions.some(f=>!f.resourceId)) throw new Error("Missing Lambda identity");
  const payload = await fetchCloudWatchMetrics(region === "global" ? "us-east-1" : region, {
    StartTime: start,
    EndTime: end,
    ScanBy: "TimestampDescending",
    MetricDataQueries: mixed ? lambdaQueries(functions) : queries.map((query) => ({
      Id: query.id,
      Expression: query.expression,
      ReturnData: true,
      Period: 300
    }))
  }, clientFactory);

  if (metricType === "lambda-summary") {
    if(!functions.length || event.discoveryInventory?.errors?.some(e=>e.service==="lambda"))
      throw new Error("Cannot weight Lambda duration without inventory");
    let invocations=0, gbSeconds=0;
    for(const [i,fn] of (mixed?functions:functions.slice(0,1)).entries()){
      const count=windowTotal(payload,mixed?"i"+i:"invocations");
      const duration=windowTotal(payload,mixed?"d"+i:"durationMs");
      if(!(fn.memorySizeMb>0) || (count>0 && !duration)) throw new Error("Incomplete Lambda metrics");
      invocations+=count;
      gbSeconds+=duration*fn.memorySizeMb/1024000;
    }
    return {...event,invocations,gbSeconds};
  }
  if (metricType === "api-gateway-summary") {
    return { ...event, requests: windowTotal(payload, "requests"), egressGb: 0 };
  }
  if (metricType === "dynamodb-summary") {
    return { ...event, readUnits: windowTotal(payload, "readUnits"), writeUnits: windowTotal(payload, "writeUnits") };
  }
  if (metricType === "cloudfront-summary") {
    return { ...event, requests: windowTotal(payload, "requests"), egressGb: windowTotal(payload, "egressGb") / (1024 ** 3) };
  }
  if (metricType === "queueing-summary") {
    return { ...event, sqsRequests: windowTotal(payload, "sqsRequests"), received:windowTotal(payload,"received"), deleted:windowTotal(payload,"deleted"), delivered:windowTotal(payload,"delivered"), snsPublishes: windowTotal(payload, "snsPublishes") };
  }
  return event;
}
