import test from 'node:test';
import assert from 'node:assert/strict';
import { postCollectorBatch } from '../shared/cloudsight-client.js';

test('failed signed ingestion never forwards credentials to an implicit legacy host', async () => {
  const originalFetch = globalThis.fetch;
  const originalAttempts = process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS;
  const originalPublic = process.env.CLOUDSIGHT_PUBLIC_BASE_URL;
  process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS = '1';
  delete process.env.CLOUDSIGHT_PUBLIC_BASE_URL;
  const destinations = [];
  globalThis.fetch = async (url) => { destinations.push(new URL(url).origin); return new Response('{}', { status: String(url).endsWith('/health') ? 200 : 503 }); };
  try {
    const result = await postCollectorBatch({ baseUrl: 'https://tenant.example.invalid', collectorId: 'qa', collectorKey: 'not-a-real-key', batch: { provider: 'AZURE', collectorName: 'qa', batchReference: 'qa', events: [{ service: 'AZURE', inputEndpoint: 'functions-execution', outputEndpoint: 'bandwidth-egress-gb', inputUnits: 1, outputUnits: 0 }] } });
    assert.notEqual(result.status, 'SUCCESS');
    assert.ok(destinations.length > 0);
    assert.deepEqual([...new Set(destinations)], ['https://tenant.example.invalid']);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalAttempts === undefined) delete process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS; else process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS = originalAttempts;
    if (originalPublic === undefined) delete process.env.CLOUDSIGHT_PUBLIC_BASE_URL; else process.env.CLOUDSIGHT_PUBLIC_BASE_URL = originalPublic;
  }
});

test('scheduled receipt-sensitive delivery cannot fall back to direct usage', async (t) => {
  const oldFallback=process.env.CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK;
  const oldAttempts=process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS;
  process.env.CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK='true';
  process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS='1';
  const paths=[];
  t.mock.method(globalThis,'fetch', async url => {
    paths.push(new URL(url).pathname);
    return new Response('{}',{status:503});
  });
  try {
    const result=await postCollectorBatch({
      baseUrl:'https://fixture.example.invalid',apiKey:'fixture-only-key',
      allowDirectUsageFallback:false,
      batch:{provider:'AWS',collectorName:'fixture',batchReference:'stable-window',
        events:[{service:'AWS',inputEndpoint:'lambda-request',outputEndpoint:'lambda-duration-gb-second',inputUnits:4,outputUnits:0}]}
    });
    assert.equal(result.status,'RATE_LIMITED');
    assert.deepEqual(paths,['/api/collector/events']);
  } finally {
    if(oldFallback===undefined) delete process.env.CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK;
    else process.env.CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK=oldFallback;
    if(oldAttempts===undefined) delete process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS;
    else process.env.CLOUDSIGHT_DISPATCH_ATTEMPTS=oldAttempts;
  }
});
