// Child process preload. Every fetch is intercepted; no external network.
const testCase=process.env.OPENAI_CLI_FIXTURE;
const errorSentinel="fixture-private-response-text";
let dispatchAttempts=0;
globalThis.fetch=async (url, options={})=>{
  const parsed=new URL(url);
  if(parsed.origin==="https://api.openai.com") {
    if(testCase==="provider-error") {
      return new Response(JSON.stringify({error:errorSentinel}),{status:401});
    }
    if(testCase==="malformed-provider") return new Response(errorSentinel);
    if(testCase==="empty-usage") return new Response(JSON.stringify({data:[],has_more:false}));
    const start=Number(parsed.searchParams.get("start_time"));
    const end=Number(parsed.searchParams.get("end_time"));
    const result={model:"gpt-4.1",input_tokens:testCase==="zero-units"?0:10,output_tokens:0};
    if(testCase==="invalid-model") result.model="fixture invalid model";
    return new Response(JSON.stringify({
      data:[{start_time:start,end_time:end,results:[result]}],has_more:false
    }));
  }
  if(parsed.origin!=="https://backend.example.invalid" || parsed.pathname!=="/api/collector/events") {
    throw Error("Unexpected fixture network destination");
  }
  if(testCase==="dry-run") throw Error("Dry-run must not dispatch");
  if(testCase==="recovered") {
    if(++dispatchAttempts===1) return new Response(JSON.stringify({error:errorSentinel}),{
      status:503,headers:{"Retry-After":"0.001"}
    });
    return new Response(JSON.stringify({status:"SUCCESS",stored:1,message:errorSentinel}));
  }
  if(testCase==="network-error") throw Error("network "+errorSentinel);
  if(testCase==="success") return new Response(JSON.stringify({status:"SUCCESS",stored:1}));
  if(testCase==="duplicate") return new Response(JSON.stringify({status:"SUCCESS",stored:0}));
  if(testCase==="missing-ack") return new Response("{}");
  if(testCase==="non-json-ack") return new Response(errorSentinel);
  if(testCase==="terminal-ack") return new Response(JSON.stringify({status:"ERROR",error:errorSentinel}));
  if(testCase==="terminal-pending") return new Response(JSON.stringify({status:"PENDING",error:errorSentinel}),{status:202});
  const code={forbidden:403,rate:429,unavailable:503}[testCase];
  if(code) return new Response(JSON.stringify({error:errorSentinel}),{status:code});
  throw Error("Unexpected fixture case "+testCase);
};
