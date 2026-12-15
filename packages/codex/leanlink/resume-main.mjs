// A completed reader pair can survive failure of the coordinator. Never permit
// a retry from a pending reservation, a rejected answer or an old input.
import { unsubmitted } from '../continuation/provider-code.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { hasVisibleText, ToolError } from './store.mjs';
import { retainedQuickCurrent } from './branch-reuse.mjs';
import { dedupeBrief } from './context-dedupe.mjs';
import { quickDigest } from './incremental-review.mjs';
import { vectorText } from './review-vector.mjs';
import { structuredText, structuredCandidate } from './structured.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const invalid=()=>{throw new ToolError('RECOVERY_UNAVAILABLE','A failed final review requires two intact pending candidates');};

export function confirmedMainSetup(setup){
  return unsubmitted(setup) && setup.accepted===false &&
    ((setup.reason==='runtime' && ['startup','account','preflight'].includes(setup.stage)) ||
     (setup.reason==='deadline' && setup.stage==='stopped' && setup.deadlineStage==='setup'));
}

export function usageTotal(calls) {
  const total={input:0,cached:0,output:0};
  for(const {usage} of calls) {
    if(usage===null)continue;
    if(!usage || usage.cached>usage.input || usage.input+usage.output===0)invalid();
    for(const k of Object.keys(total)){
      if(!Number.isSafeInteger(usage[k]) || usage[k]<0)invalid();
      total[k]+=usage[k];
      if(!Number.isSafeInteger(total[k]))invalid();
    }
  }
  return total;
}

// The caller has already validated the input entry and consult fingerprint.
// Bind each candidate to the current undecided result, the consult record and
// the failed Quick receipt. Copied candidates also require a live source.
export function loadMain(a,s,{head,prev,row,local,plan,requests,text,continued=false}) {
  const {workspace,run,inputVersion}=s;
  if(inputVersion!==1 || !local?.receipt || head.last_seq!==prev.throughSeq ||
     !same(plan,requests.map(r=>r.step)))invalid();
  const q=JSON.parse(local.receipt);
  const {model,effort,count}=requests[0];
  if(q?.workspace!==workspace || q.run!==run || q.inputVersion!==inputVersion ||
     q.status!=='incomplete' || q.pair!==true || q.throughSeq!==head.last_seq ||
     q.model!==model || q.effort!==effort || q.final!==undefined || q.recovery!==undefined ||
     !['deadline','runtime','response_invalid'].includes(q.reason) ||
     !Array.isArray(q.calls) || q.newTurns!==q.calls.length ||
     quickDigest(text,true,{model,effort},count,q.incremental===true,q.requireSource,q.structured===true,q.directKeys)!==local.digest)invalid();
  const setup=q.mainSetup;
  if(setup!==undefined){
    // Only an explicit pre-submission failure may omit the main call.
    // Old receipts with no evidence of admission stay ineligible.
    if(!confirmedMainSetup(setup) || setup.reason!==q.reason)invalid();
  }else{
    const main=q.calls.at(-1);
    if(main?.step!=='@main')invalid();
    const failed=main.error==='failed' && (main.reason??'response_invalid')===q.reason;
    // A metered model turn can finish but fail JSON decoding. A disagreement
    // or a missing source quote is an adjudication problem, never retryable.
    const malformed=q.reason==='response_invalid' && !main.error && main.threadId && main.turnId && main.usage;
    if(!failed&&!malformed)invalid();
  }

  const candidates=[], reused=[], readers=[];
  for(const [i,request] of requests.entries()){
    const result=prev.results[i];
    const {step,ref}=result;
    if(request.model!==model || request.effort!==effort || request.count!==count ||
       !!request.structured!==!!q.structured || request.readerRevision!==q.readerRevision || !ref || result.error || result.truncated ||
       !hasVisibleText(result.text) || Array.from(result.text).length>1200)invalid();
    if(!!request.structured!==!!result.structured ||
       (request.structured && (count!==undefined || structuredText(result.text)!==result.text)))invalid();
    const current=a.latestResult(s,step,head.last_seq);
    if(current?.ref!==ref || current.decision!==null)invalid();
    const entry=a.scopedRef(workspace,run,ref);
    if(entry.kind!=='result'||entry.input_version!==inputVersion||entry.step!==step ||
       hash(entry.body)!==entry.digest||Buffer.from(entry.body).toString('utf8')!==result.text)invalid();
    if(count!==undefined){
      const [line,reason]=result.text.split('\n');
      if(vectorText('{"values":'+line+',"reason":'+JSON.stringify(reason)+'}',count)!==result.text)invalid();
    }
    if(result.reusedFrom){
      if(!retainedQuickCurrent(a,s,request,result))invalid();
      reused.push({step,...result.reusedFrom});
    }else if(continued && result.retained===true){
      if(result.started!==false || result.usage!==null || result.threadId || result.turnId)invalid();
    }else{
      const {threadId,turnId,usage,telemetry}=result;
      if(!threadId||!turnId||!usage||result.started===false)invalid();
      readers.push({step,usage,threadId,turnId,...(telemetry?{telemetry}:{})});
    }
    candidates.push({step,ref,text:result.text});
  }
  if(!same(candidates,q.results) || !same(q.reused,reused) || readers.length!==prev.newTurns ||
     !same(readers,setup?q.calls:q.calls.slice(0,-1)))invalid();
  // Recovery always sends full evidence, including structured checks. Do
  // not consume the one-shot ticket for a request which cannot be sent.
  const wire=candidates.map(({step,text},i)=>q.structured ?
    structuredCandidate(step,text,requests[i].readerRevision??1,{recovery:true}) : {step,text});
  if(Buffer.byteLength(dedupeBrief(JSON.stringify({task:text,candidates:wire})).brief)>32768)invalid();
  const ticket=hash(JSON.stringify(['main-v1',workspace,run,inputVersion,head.last_seq,
    row.fingerprint,row.receipt,local.digest,local.receipt,plan]));
  const info={...s,kind:'main',kept:plan,keepRefs:candidates.map(r=>r.ref),missing:'@main',
    previousKnownUsage:usageTotal(q.calls),previousUsageUnknown:q.calls.some(r=>r.usage===null),
    model,effort,plannedTurns:1,ticket,throughSeq:head.last_seq};
  return {mainOnly:true,info,summary:Array.from(text).slice(0,100).join(''),prev,requests,text,local,row};
}

// Never route these rows through the reader dispatcher. The original calls
// (including the failed coordinator) remain billable only on the old receipt.
export function prepareMainResults(a,job) {
  if(!job.mainOnly || !job.quick)invalid();
  a.scope(job.scope.workspace);
  return {status:'ready',throughSeq:job.info.throughSeq,results:job.prev.results.map(r=>({
    step:r.step,ref:r.ref,text:r.text,reusedFrom:r.reusedFrom,started:false,usage:null,
  }))};
}
