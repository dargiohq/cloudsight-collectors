import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";

const root = fileURLToPath(new URL("..", import.meta.url));
const load = createRequire(import.meta.url);

test("bundled AWS install entrypoint preserves three closed intervals on retry and rejects failed dispatch", async (t) => {
  // Bundle exactly as the customer-install runtime is generated, using the real
  // locked SDK command classes but replacing its transport and ALL HTTP calls.
  const temporary = mkdtempSync(join(root, ".aws-bundle-test-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const bundlePath = join(temporary, "aws-handler.cjs");
  execFileSync(process.execPath, [join(root, "scripts/build-aws-runtime.mjs"), bundlePath], { cwd: root });
  const settings = {
    CLOUDSIGHT_BASE_URL: "https://fixture.example.invalid",
    CLOUDSIGHT_PUBLIC_BASE_URL: "https://fixture.example.invalid",
    CLOUDSIGHT_USE_INTERNAL_BASE_URLS: "false",
    CLOUDSIGHT_ENABLE_WAKE: "false",
    CLOUDSIGHT_API_KEY: "fixture-workspace-key",
    CLOUDSIGHT_COLLECTOR_ID: "fixture-collector",
    CLOUDSIGHT_COLLECTOR_KEY: "fixture-collector-key",
    CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK: "true",
    CLOUDSIGHT_DISPATCH_ATTEMPTS: "1",
    CLOUDSIGHT_DISPATCH_GAP_MS: "0",
    CLOUDSIGHT_AWS_RATE: "rate(5 minutes)",
    COLLECTOR_NAME: "aws-fixture",
    COLLECTOR_ENVIRONMENT: "Test",
    COLLECTOR_REGIONS: "us-east-1",
    AWS_ACCOUNT_ID: "fixture-account",
    AWS_REGION: "us-east-1",
    AWS_EC2_METADATA_DISABLED: "true",
    DRY_RUN: "false"
  };
  const previous = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));
  Object.assign(process.env, settings);
  t.after(() => { for (const [k, v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  const { handler } = load(bundlePath);
  const inventory = { services: { lambda: 2 }, resources: [
    { service: "lambda", resourceId: "fixture-small", memorySizeMb: 128 },
    { service: "lambda", resourceId: "fixture-big", memorySizeMb: 1024 }
  ] };
  const queries = [], submitted = [], accepted = new Map();
  let status = 200, now = Date.parse("2026-12-23T12:12:00Z");
  t.mock.method(Date, "now", () => now);
  t.mock.method(CloudWatchClient.prototype, "send", async ({ input }) => {
    assert.equal(input.EndTime - input.StartTime, 300000);
    queries.push(input.StartTime.toISOString());
    return { MetricDataResults: Object.entries({ i0: [3], d0: [500, 500], i1: [1], d1: [100] })
      .map(([Id, Values]) => ({ Id, Values })) };
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(String(url), "https://fixture.example.invalid/api/collector/events");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    const batch = JSON.parse(options.body);
    submitted.push(batch);
    if (status === 200) {
      const prior = accepted.get(batch.batchReference);
      if (prior) assert.deepEqual(batch, prior);
      else accepted.set(batch.batchReference, batch);
      return Response.json({status:"SUCCESS",provider:"AWS",batchReference:batch.batchReference,
        received:batch.events.length,stored:prior ? 0 : batch.events.length});
    }
    return new Response("{}", { status });
  });
  const events = [12, 17, 22].map(minute => ({
    metricType: "lambda-summary",
    scheduledAt: `2026-12-23T12:${minute}:00Z`,
    discoveryInventory: inventory
  }));
  for (const event of events) {
    now = Date.parse(event.scheduledAt);
    assert.equal(JSON.parse((await handler(event)).body).status, "SUCCESS");
  }
  now = Date.parse("2026-12-23T13:43:00Z");
  for (const event of [...events].reverse()) {
    assert.equal(JSON.parse((await handler(event)).body).status, "SUCCESS");
  }
  assert.deepEqual(queries, [0, 5, 10, 10, 5, 0].map(m => `2026-12-23T12:${String(m).padStart(2, "0")}:00.000Z`));
  assert.equal(accepted.size, 3);
  assert.equal(submitted.length, 6);
  for (const batch of accepted.values()) {
    assert.equal(batch.events[0].inputUnits, 4);
    assert.equal(batch.events[0].tags.lambdaGbSeconds, "0.225000000");
  }
  await assert.rejects(handler({ metricType: "lambda-summary", discoveryInventory: inventory }), /requires scheduledAt/);
  assert.equal(queries.length, 6);
  for (const failureStatus of [503, 403, 307]) {
    status = failureStatus;
    await assert.rejects(handler(events[0]), /scheduled batch delivery failed: (RATE_LIMITED|ERROR)/);
    assert.equal(submitted.at(-1).batchReference, submitted[0].batchReference);
  }
  assert.equal(submitted.length, 9); // no receiptless direct-use fallback or redirected delivery
  assert.equal(accepted.size, 3);
});
