import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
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


// Genuine local-only HTTP exchange: no provider, private host, or actual credential is used.
const fixtureBatch = {
  provider:'AWS',collectorName:'fixture',batchReference:'fixture-window',
  events:[{service:'AWS',inputEndpoint:'lambda-request',outputEndpoint:'lambda-duration-gb-second',inputUnits:1,outputUnits:0}]
};
async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:'+server.address().port;
}
function caseEnv(t, settings) {
  const previous=Object.fromEntries(Object.keys(settings).map(key=>[key,process.env[key]]));
  Object.assign(process.env,settings);
  t.after(()=>{for(const [key,value] of Object.entries(previous)) value===undefined?delete process.env[key]:process.env[key]=value;});
}

test('signed dispatch denies redirects without forwarding credentials or falling back', async t=>{
  let targetRequests=0, originRequests=0;
  const target=await loopback(t,(req,res)=>{targetRequests++;res.writeHead(200);res.end('{}');});
  let redirect=307;
  const origin=await loopback(t,(req,res)=>{
    originRequests++;
    assert.equal(req.url,'/api/collector/events');
    assert.equal(req.headers['x-collector-key'],'fixture-only-collector-key');
    req.resume();
    res.writeHead(redirect,{Location:target+'/unexpected','Content-Type':'text/plain'});
    res.end('service unavailable fixture-private-body'); // must never be parsed or retried
  });
  caseEnv(t,{CLOUDSIGHT_PUBLIC_BASE_URL:target,CLOUDSIGHT_USE_INTERNAL_BASE_URLS:'false',
    CLOUDSIGHT_ENABLE_WAKE:'false',CLOUDSIGHT_DISPATCH_ATTEMPTS:'3',CLOUDSIGHT_DISPATCH_GAP_MS:'0',
    CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK:'true'});
  for(const status of [301,302,303,307,308]) {
    redirect=status;
    const result=await postCollectorBatch({baseUrl:origin,apiKey:'fixture-only-workspace-key',
      collectorId:'fixture-id',collectorKey:'fixture-only-collector-key',batch:fixtureBatch});
    assert.equal(result.status,'ERROR');assert.equal(result.httpStatus,status);assert.equal(result.attempts,1);
    assert.match(result.error,/redirect refused/);assert.deepEqual(result.response,{});
    assert.doesNotMatch(JSON.stringify(result),/fixture-private-body|unexpected/);
  }
  assert.equal(originRequests,5);assert.equal(targetRequests,0);
});

test('configured HTTPS mock and local retry preserve POST body and valid ingestion acknowledgement', async t=>{
  const seen=[];
  caseEnv(t,{CLOUDSIGHT_PUBLIC_BASE_URL:'https://fixture.invalid',CLOUDSIGHT_USE_INTERNAL_BASE_URLS:'false',
    CLOUDSIGHT_ENABLE_WAKE:'false',CLOUDSIGHT_DISPATCH_ATTEMPTS:'2',CLOUDSIGHT_DISPATCH_GAP_MS:'0',
    CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK:'false'});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(String(url),'https://fixture.invalid/api/collector/events');
    assert.equal(options.redirect,'manual');assert.equal(options.method,'POST');
    seen.push(JSON.parse(options.body));
    return seen.length===1?new Response('{}',{status:503,headers:{'retry-after':'0.001'}}):
      new Response(JSON.stringify({status:'SUCCESS',stored:1}),{status:200});
  });
  const result=await postCollectorBatch({baseUrl:'https://fixture.invalid',collectorId:'fixture-id',collectorKey:'fixture-only-key',batch:fixtureBatch});
  assert.equal(result.status,'SUCCESS');assert.equal(result.attempts,2);
  assert.deepEqual(result.response,{status:'SUCCESS',stored:1});assert.deepEqual(seen[0],seen[1]);
});

test('local optional wake and direct usage relay also reject redirects without serving another destination', async t=>{
  let targetRequests=0;const paths=[];
  const target=await loopback(t,(req,res)=>{targetRequests++;res.writeHead(200);res.end('{}');});
  const origin=await loopback(t,(req,res)=>{
    paths.push(req.url);req.resume();
    if(req.url==='/health'||req.url==='/api/usage'){
      res.writeHead(307,{Location:target+'/unexpected'});res.end('fixture-private-body');return;
    }
    res.writeHead(503);res.end('{}');
  });
  caseEnv(t,{CLOUDSIGHT_PUBLIC_BASE_URL:origin,CLOUDSIGHT_USE_INTERNAL_BASE_URLS:'false',
    CLOUDSIGHT_ENABLE_WAKE:'true',CLOUDSIGHT_WAKE_ATTEMPTS:'1',CLOUDSIGHT_DISPATCH_ATTEMPTS:'1',
    CLOUDSIGHT_DISPATCH_GAP_MS:'0',CLOUDSIGHT_ALLOW_DIRECT_USAGE_FALLBACK:'true'});
  const result=await postCollectorBatch({baseUrl:origin,apiKey:'fixture-only-workspace-key',batch:fixtureBatch});
  assert.equal(result.status,'ERROR');assert.equal(result.httpStatus,307);assert.match(result.error,/relay redirect refused/);
  assert.deepEqual(result.response,{});assert.deepEqual(paths,['/health','/api/collector/events','/api/usage']);
  assert.equal(targetRequests,0);
});
