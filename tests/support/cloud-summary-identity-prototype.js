// TEST-ONLY protocol prototype. Not imported by any collector runtime.
// These are deliberately narrow synthetic stream examples, not provider adapters.
import { createHash } from "node:crypto";

const scopeKeys = ["provider","account","region","environment","streamId","partitionId",
  "metricFamily","aggregation","cadenceSeconds"];
const manifestKeys = [...scopeKeys,"version","kind","mode","complete","fromUtc","toUtcExclusive"];
const eventKeys = ["service","inputEndpoint","outputEndpoint","inputUnits","outputUnits",
  "timestamp","sourceType","sourceReference","regionCode","deploymentEnvironment","tags"];
const profiles = {
  AZURE: {metricFamily:"functions-summary",input:"functions-execution",output:"bandwidth-egress-gb",
    source:"AZURE_MONITOR",family:"Functions",accountTag:"subscription"},
  GCP: {metricFamily:"cloud-run-summary",input:"cloud-run-request",output:"cloud-run-vcpu-second",
    source:"METRIC_PULL",family:"Cloud Run",accountTag:"project"}
};
function requireCondition(condition,message){if(!condition)throw Error(message);}
function exactKeys(obj,keys){
  requireCondition(obj && typeof obj==="object" && !Array.isArray(obj) &&
    Object.keys(obj).length===keys.length && keys.every(key=>Object.hasOwn(obj,key)),"unexpected or missing fields");
}
function opaque(value){return typeof value==="string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);}
function seconds(text){
  requireCondition(typeof text==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(text),"expected canonical UTC seconds");
  const t=Date.parse(text);
  requireCondition(Number.isFinite(t) && new Date(t).toISOString()===text.slice(0,-1)+".000Z","invalid UTC instant");
  return t/1000;
}
function encoded(fields){
  return fields.map(value=>{
    const text=String(value);
    return `${Buffer.byteLength(text,"utf8")}:${text}`;
  }).join("");
}
function sha(text){return createHash("sha256").update(text,"utf8").digest("hex");}
export function summarizePrototype(manifest,events,context){
  exactKeys(manifest,manifestKeys);
  exactKeys(context,["dedicated","eligibleAutomatic","nowUtc","target"]);
  exactKeys(context.target,scopeKeys);
  requireCondition(context.dedicated===true && context.eligibleAutomatic===true &&
    manifest.mode==="AUTOMATIC" && manifest.kind==="CLOSED_WINDOW_DELTA" &&
    manifest.version===1 && manifest.complete===true,"dedicated configured automatic closed summary required");
  const profile=profiles[manifest.provider];
  requireCondition(profile && Object.hasOwn(profiles,manifest.provider) &&
    manifest.metricFamily===profile.metricFamily && manifest.aggregation==="SUM_DELTA","unsupported synthetic stream");
  for(const key of scopeKeys){
    requireCondition(manifest[key]===context.target[key],"summary scope differs from configured stream");
    if(key!=="cadenceSeconds") requireCondition(opaque(manifest[key]),"noncanonical or nonopaque scope field");
  }
  requireCondition(manifest.provider==="AZURE"
    ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(manifest.account)
    : /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(manifest.account),"expected canonical bound provider account");
  requireCondition(/^[a-z][a-z0-9-]{1,62}$/.test(manifest.region),"expected canonical bound region");
  const cadence=manifest.cadenceSeconds;
  requireCondition(Number.isSafeInteger(cadence) && cadence>=60 && cadence<=86400 && 86400%cadence===0,"unsupported cadence");
  const from=seconds(manifest.fromUtc),to=seconds(manifest.toUtcExclusive),now=seconds(context.nowUtc);
  requireCondition(to-from===cadence && from%cadence===0 && to<=now,"interval must be aligned, closed and complete");
  requireCondition(new Date(from*1000).toISOString().slice(0,10)===
    new Date((to-1)*1000).toISOString().slice(0,10),"window crosses UTC day boundary");
  requireCondition(Array.isArray(events)&&events.length>0&&events.length<=1000,"bounded nonempty summary required");
  let positive=false;
  const normalized=events.map(event=>{
    exactKeys(event,eventKeys);
    requireCondition(event.service===manifest.provider && event.inputEndpoint===profile.input && event.outputEndpoint===profile.output &&
      event.timestamp===manifest.fromUtc && event.sourceType===profile.source && event.sourceReference===manifest.partitionId &&
      event.regionCode===manifest.region && event.deploymentEnvironment===manifest.environment,
      "event outside configured closed stream");
    for(const n of [event.inputUnits,event.outputUnits]){
      requireCondition(Number.isSafeInteger(n)&&n>=0,"prototype requires nonnegative exact integer units");
      positive ||= n>0;
    }
    const tags={environment:manifest.environment,region:manifest.region,serviceFamily:profile.family,
      [profile.accountTag]:manifest.account};
    exactKeys(event.tags,Object.keys(tags));
    for(const key of Object.keys(tags)) requireCondition(event.tags[key]===tags[key],"tag outside configured closed stream");
    return encoded([...eventKeys.filter(key=>key!=="tags").map(key=>event[key]),
      ...Object.keys(tags).sort().flatMap(key=>[key,event.tags[key]])]);
  }).sort();
  requireCondition(positive,"no usage observation accepted by prototype");
  const logicalId="cloud-summary-v1:"+sha(encoded(["cloud-summary-identity-v1",...scopeKeys.map(key=>manifest[key]),manifest.fromUtc,manifest.toUtcExclusive]));
  return {logicalId,contentDigest:sha(encoded(["cloud-summary-content-v1",normalized.length,...normalized])),eventCount:normalized.length};
}

// Pure receipt decision only. No mutation, usage write, actual health update or schema.
export function decidePrototype(candidate,existingDigest){
  requireCondition(/^cloud-summary-v1:[0-9a-f]{64}$/.test(candidate.logicalId) &&
    /^[0-9a-f]{64}$/.test(candidate.contentDigest) &&
    Number.isSafeInteger(candidate.eventCount)&&candidate.eventCount>0&&candidate.eventCount<=1000,"invalid candidate");
  if(existingDigest==null) return {outcome:"ACCEPT_NEW",stored:candidate.eventCount,newReceiptEligibleForHealthEvaluation:true};
  requireCondition(typeof existingDigest==="string" && /^[0-9a-f]{64}$/.test(existingDigest),"unknown historical digest cannot enter v1");
  return existingDigest===candidate.contentDigest
    ? {outcome:"EXACT_REPLAY",stored:0,newReceiptEligibleForHealthEvaluation:false}
    : {outcome:"REVISION_CONFLICT",stored:0,newReceiptEligibleForHealthEvaluation:false};
}
