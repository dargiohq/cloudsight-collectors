# CloudSight Collectors

CloudSight collectors are the default integration path for clients that want broad cloud coverage without sprinkling direct CloudSight API calls throughout their applications.

## Design

- One collector per provider or environment, not one collector per service
- Shared batch contract for AWS, GCP, Azure, and OpenAI
- Direct `POST /api/usage` remains available as an optional fallback for unsupported workloads or extra safe business context

## Shared contract

Collectors forward batches to:

- `POST /api/collector/events`
- headers:
  - `X-COLLECTOR-ID`
  - `X-COLLECTOR-KEY`
  - `X-COLLECTOR-NAME`

Collector-specific credentials are now the recommended path. Keep `X-API-KEY` only as the optional fallback for direct/manual ingestion or unsupported workloads.

Batch shape:

```json
{
  "provider": "AWS",
  "collectorName": "aws-prod-collector",
  "mode": "AUTOMATIC",
  "batchReference": "aws-1715232000",
  "events": [
    {
      "service": "AWS",
      "inputEndpoint": "s3-put",
      "outputEndpoint": "s3-get",
      "inputUnits": 1,
      "outputUnits": 0,
      "timestamp": "2026-05-09T10:00:00Z",
      "sourceType": "S3_EVENT",
      "sourceReference": "ObjectCreated:Put",
      "regionCode": "ap-south-1",
      "deploymentEnvironment": "Production",
      "tags": {
        "serviceFamily": "S3",
        "environment": "Production"
      }
    }
  ]
}
```

Only normalized non-PII fields are allowed.

## Apps

- `apps/aws`
  - Lambda/EventBridge oriented collector
- `apps/gcp`
  - Eventarc/Cloud Run oriented collector
- `apps/azure`
  - Event Grid/Azure Functions oriented collector
- `apps/openai-sync`
  - Usage/Costs API sync worker
  - Includes an HTTP server for demo and integration validation

## Local testing

```bash
cd /Users/saurabhkumar/Documents/project/cloudsight-collectors
npm test
```

## Production env vars

- `CLOUDSIGHT_BASE_URL`
- `CLOUDSIGHT_API_KEY`
- `COLLECTOR_NAME`
- `COLLECTOR_ENVIRONMENT`

Provider-specific helpers:

- AWS:
  - `AWS_REGION`
  - `AWS_ACCOUNT_ID`
- GCP:
  - `GCP_REGION`
  - `GCP_PROJECT_ID`
- Azure:
  - `AZURE_REGION`
  - `AZURE_SUBSCRIPTION_ID`
- OpenAI:
  - `OPENAI_API_KEY`
  - `OPENAI_USAGE_URL` optional override

## Deploy templates

- AWS: `deploy/aws/template.yaml`
- GCP: `deploy/gcp/cloudrun-service.yaml`
- Azure: `deploy/azure/functionapp.bicep`
- OpenAI: `deploy/openai/Dockerfile`

## Render demo deployment

Each provider collector can be deployed as its own Render Docker web service using:

- repo root: `/`
- docker context: `.`
- dockerfile path:
  - AWS: `./apps/aws/Dockerfile`
  - GCP: `./apps/gcp/Dockerfile`
  - Azure: `./apps/azure/Dockerfile`
  - OpenAI: `./apps/openai-sync/Dockerfile`

Required env vars for the Render demos:

- `CLOUDSIGHT_BASE_URL`
- `CLOUDSIGHT_COLLECTOR_ID`
- `CLOUDSIGHT_COLLECTOR_KEY`
- `COLLECTOR_NAME`
- `COLLECTOR_ENVIRONMENT`

Optional fallback env var:

- `CLOUDSIGHT_API_KEY`

Set the base URL directly to the approved final CloudSight API endpoint (public HTTPS, or the explicitly configured private/local transport). Collector requests do not follow HTTP redirects; a redirect is a configuration error and does not cause a signed retry or direct-usage relay. Existing explicitly configured internal/public candidate URLs remain available for ordinary retryable delivery failures.

### Embedded AWS installation runtime

Customer CloudFormation downloads include a bundled Node.js 22 runtime, so they do not need a source checkout or SAM packaging. AWS SDK v3 clients are provided by the Lambda runtime. After changing the AWS handler or shared collector code, run `npm ci` and `npm run build:aws-runtime` with the backend repository checked out beside this repository. Commit the generated backend `src/main/resources/collectors/aws-handler.cjs` with the corresponding source change. The optional output path is `npm run build:aws-runtime -- /absolute/path/aws-handler.cjs`.

One target can poll supported metrics in its configured region group. The EventBridge S3 rule receives object events in the stack's deployment region. Use separate regional targets where regional event capture is needed. Global CloudFront metrics run once per target.

### AWS scheduled billing upgrade compatibility

Upgrade the CloudFormation/SAM schedule rules and collector runtime as a coordinated change. The seven scheduled billing rule targets must use an EventBridge input transformer that supplies the originating event time as `scheduledAt` and pass the selected `MetricScheduleRate` through `CLOUDSIGHT_AWS_RATE`. The runtime rejects old constant-payload billing schedules before it queries CloudWatch, rather than silently selecting a different time window on retry. ECS inventory-only discovery is not a billing summary and does not require a timestamp.

When a scheduled batch exhausts transport retries, the handler raises an invocation error so asynchronous retry uses the same scheduled batch identity; already accepted regions/batches are deduplicated by the backend. Dry-run and skipped modules retain their existing behavior. Scheduled billing disables direct-usage fallback even if configured globally, because the direct path has no scheduled batch receipt. Do not upgrade a deployed runtime alone without its rules.

For offline compatibility testing, run `npm test`. The synthetic fixture in `tests/fixtures/aws-lambda-scheduled.json` is generated from four invocations (0.225 GB-seconds), with stable batch identity across retry times. Regenerate with `UPDATE_AWS_FIXTURE=true node --test tests/aws-paired-fixture.test.js`, and copy the fixture into the corresponding backend test resources when changing the contract. This test does not call AWS.

### Standalone OpenAI sync exit status

The standalone `node apps/openai-sync/sync.js` worker exits zero only when
CloudSight explicitly confirms successful ingestion (including an accepted
duplicate receipt with zero newly stored rows), or when the operator explicitly
requested `DRY_RUN=true`. Dry runs do not submit usage. A rate-limited or failed
dispatch, an absent/invalid backend acknowledgement, invalid usage input, or a
provider/mapping error exits nonzero. Empty usage responses continue to fail
closed under the existing mapper contract; do not infer a successful zero-usage
observation from an error or missing data. Failure output is deliberately
bounded and excludes provider/backend response bodies, exception text and keys.
Successful ingestion output contains status, acknowledged stored count (if
present), and attempt count; it does not echo earlier failed responses. Explicit
dry-run output remains the existing normalized preview.
This change does not alter the HTTP collector server, shared transport, stable
daily receipt identity, or the AWS customer installation runtime.
