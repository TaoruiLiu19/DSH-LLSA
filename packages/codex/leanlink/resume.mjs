// Each ticket admits at most one explicitly confirmed continuation.
// Keep original receipts immutable in the journal. A missing outcome after
// interruption is indeterminate, never permission to dispatch another reader.
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { unsubmitted } from '../continuation/provider-code.mjs';
import { skipped, noneSent, pendingAttempt, verifiedCheckpoint, mayRenew, checkpointFailure } from './recovery-attempts.mjs';
import { isDeepStrictEqual as same } from 'node:util';
import { ToolError, ID_PATTERN, hasVisibleText } from './store.mjs';
import { checkCount, vectorText } from './review-vector.mjs';
import { structuredText, knownRevision } from './structured.mjs';
import { bindingCurrent } from './review-binding.mjs';
import { quickDigest } from './incremental-review.mjs';
import { indexRecoveredReader, retainedQuickCurrent } from './branch-reuse.mjs';
import { loadMain, usageTotal } from './resume-main.mjs';
export { prepareMainResults, confirmedMainSetup } from './resume-main.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const id=new RegExp(ID_PATTERN);
const fail=(code,msg)=>{throw new ToolError(code,msg)};
const invalid=()=>fail('RECOVERY_UNAVAILABLE','Only a confirmed partial pair or failed Quick final review can be resumed');
const changed=()=>fail('PLAN_CHANGED','The saved input or decisions changed. Preview again before spending.');
const table=(db,name)=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const keys=({workspace,run,inputVersion})=>[workspace,run,inputVersion];
const where=' WHERE workspace=? AND run=? AND input_version=?';
const recorded=(a,s)=>table(a.db,'pair_recovery')&&a.db.prepare('SELECT * FROM pair_recovery'+where).get(...keys(s));

function load(a,s,quick) {
  try{
    const record=pendingAttempt(a,s);
    const state=verifiedState(a,s,quick,record);
    if(record){
      const cp=verifiedCheckpoint(s,state.row,state.local,record);
      state.info={...state.info,previousKnownUsage:cp.usage,previousUsageUnknown:cp.unknown,
        generation:record.generation,ticket:hash(JSON.stringify([record.seal,state.info.ticket]))};
      state.anchor=cp.anchor;
    }
    return state;
  }
  catch(error){
    if(error instanceof SyntaxError || error instanceof TypeError)invalid();
    throw error;
  }
}

function verifiedState(a,s,quick,record) {
  const {workspace,run,inputVersion}=s;
  const head=a.run(workspace,run);
  if(!head||head.input_version!==inputVersion||!table(a.db,'consult_runs'))invalid();
  const row=a.db.prepare('SELECT * FROM consult_runs'+where).get(...keys(s));
  const local=table(a.db,'quick_reviews')&&a.db.prepare('SELECT * FROM quick_reviews WHERE workspace=? AND run=?').get(workspace,run);
  if(!!local!==quick||!row?.receipt)invalid();
  const checkpoint=verifiedCheckpoint(s,row,local,record);
  const base=checkpoint && quick ? {...local,receipt:checkpoint.anchor} : local;
  const prev=JSON.parse(row.receipt);
  const restart=noneSent(prev);
  const mainOnly=quick&&prev.status==='ready';
  if((!restart&&!mainOnly&&prev.status!=='partial')||prev.inputRef!==row.input_ref||prev.inputVersion!==inputVersion||
     !Array.isArray(prev.results)||prev.results.length!==2)invalid();
  const item=a.scopedRef(workspace,run,row.input_ref);
  if(item.kind!=='input'||item.input_version!==inputVersion||!isUtf8(item.body)||item.byte_count!==item.body.length||hash(item.body)!==item.digest)invalid();
  const text=Buffer.from(item.body).toString('utf8');
  const requests=JSON.parse(row.briefs);
  if(!Array.isArray(requests)||requests.length!==2||requests[0].step===requests[1].step||
     hash(JSON.stringify([text,requests]))!==row.fingerprint)invalid();
  const plan=a.plannedSteps(s);
  for(const [i,r] of requests.entries()){
    const result=prev.results[i];
    // Existing Quick hits did not copy count into the result object. The
    // original typed request remains bound by its fingerprint and digest.
    const legacyCount=quick && result.reusedFrom && result.ref && result.count===undefined;
    const unsent=skipped(result) && ['model','effort','structured','count'].every(k=>result[k]===undefined);
    if(!result||!plan?.includes(r.step)||r.step!==result.step||!hasVisibleText(r.brief)||Buffer.byteLength(r.brief)>32768||
       (!unsent && (r.model!==result.model||r.effort!==result.effort||!!r.structured!==!!result.structured||
        (!legacyCount&&r.count!==result.count))))invalid();
    if(r.readerRevision!==undefined && (!r.structured || !knownRevision(r.readerRevision)))invalid();
    if(r.count!==undefined)checkCount(r.count);
  }
  if(restart){
    if(head.last_seq!==prev.throughSeq || requests.some(r=>a.latestResult(s,r.step,head.last_seq)))invalid();
    if(quick){
      const q=JSON.parse(base.receipt);
      const {model,effort,count}=requests[0];
      if(inputVersion!==1 || q.workspace!==workspace || q.run!==run || q.inputVersion!==inputVersion ||
         !q.pair || q.status!=='incomplete'||q.reason!=='failed'||q.throughSeq!==head.last_seq ||
         q.final!==undefined || q.recovery!==undefined || q.newTurns!==0 || !same(q.calls,[]) || !same(q.reused,[]) ||
         q.model!==model||q.effort!==effort||!same(q.results,prev.results) || !same(plan,requests.map(r=>r.step)) ||
         requests.some(r=>r.model!==model||r.effort!==effort||r.count!==count||!!r.structured!==!!q.structured||r.readerRevision!==q.readerRevision) ||
         quickDigest(text,true,q,count,q.incremental===true,q.requireSource,q.structured===true,q.directKeys)!==base.digest)invalid();
    }
    const ticket=hash(JSON.stringify(['restart-v1',keys(s),head.last_seq,row.fingerprint,row.receipt,base?.digest,base?.receipt,plan]));
    const info={...s,kind:'restart',kept:[],missing:requests.map(r=>r.step),previousKnownUsage:usageTotal([]),
      previousUsageUnknown:false,plannedTurns:quick?3:2,ticket,throughSeq:head.last_seq};
    return {restart:true,info,summary:Array.from(text).slice(0,100).join(''),prev,requests,text,local,row};
  }
  if(mainOnly)return {...loadMain(a,s,{head,prev,row,local:base,plan,requests,text,continued:!!checkpoint}),local};
  const kept=prev.results.find(r=>r.ref),lost=prev.results.find(r=>!r.ref);
  if(!kept||!lost?.error||lost.text!==undefined||kept.error||kept.truncated||!hasVisibleText(kept.text))invalid();
  const retainedRequest=requests.find(r=>r.step===kept.step);
  if(retainedRequest.structured && (retainedRequest.count!==undefined || structuredText(kept.text)!==kept.text))invalid();
  if(kept.reusedFrom){
    if(!quick||!retainedQuickCurrent(a,s,retainedRequest,kept))invalid();
  }else if(!kept.threadId||!kept.turnId||!kept.usage||kept.started===false)invalid();
  const last=a.latestResult(s,kept.step,head.last_seq);
  const original=a.scopedRef(workspace,run,kept.ref);
  if(last?.ref!==kept.ref||last.decision==='rejected'||original.input_version!==inputVersion||
     original.kind!=='result'||original.step!==kept.step||!isUtf8(original.body)||original.byte_count!==original.body.length||hash(original.body)!==original.digest||
     Buffer.from(original.body).toString('utf8')!==kept.text||a.latestResult(s,lost.step,head.last_seq))invalid();
  if(retainedRequest.count!==undefined){
    const [line,reason]=kept.text.split('\n');
    if(vectorText('{"values":'+line+',"reason":'+JSON.stringify(reason)+'}',retainedRequest.count)!==kept.text)invalid();
  }
  const submitted=prev.results.filter(r=>r.started!==false);
  if(prev.newTurns!==submitted.length || prev.results.some(r=>r.started===false && r.usage!=null))invalid();
  const previousKnownUsage=usageTotal(submitted);
  if(quick){
    if(!local.receipt||inputVersion!==1||last.decision)invalid();
    const q=JSON.parse(base.receipt);
    const {model,effort,count}=requests[0];
    if(quickDigest(text,true,{model,effort},count,q.incremental===true,q.requireSource,q.structured===true,q.directKeys)!==local.digest||
       requests.some(r=>r.model!==model||r.effort!==effort||r.count!==count||!!r.structured!==!!q.structured||r.readerRevision!==q.readerRevision))invalid();
    if(q.status!=='incomplete'||q.pair!==true||q.reason!=='partial'||q.throughSeq!==head.last_seq||
       q.workspace!==workspace||q.run!==run||q.inputVersion!==inputVersion||q.final!==undefined||
       q.recovery!==undefined||q.model!==model||q.effort!==effort||
       !same(plan,requests.map(r=>r.step))||!same(q.results,prev.results)||
       !same(q.reused,kept.reusedFrom?[{step:kept.step,...kept.reusedFrom}]:[])||
       !Array.isArray(q.calls)||q.calls.length!==prev.newTurns||q.newTurns!==prev.newTurns||
       submitted.some((r,i)=>['step','usage','threadId','turnId','error'].some(k=>!same(q.calls[i][k],r[k]))))invalid();
  }
  const request=requests.find(r=>r.step===lost.step);
  const ticket=hash(JSON.stringify([keys(s),head.last_seq,row.fingerprint,row.receipt,local?.digest,local?.receipt,plan]));
  const info={...s,kept:kept.step,keepRef:kept.ref,missing:lost.step,priorDecision:last.decision??'pending',
    previousKnownUsage,previousUsageUnknown:prev.results.some(r=>!r.usage && !unsubmitted(r)),model:request.model,effort:request.effort,
    plannedTurns:quick?2:1,ticket,throughSeq:head.last_seq};
  return {info,summary:Array.from(text).slice(0,100).join(''),request,kept,retainedRequest,prev,requests,text,local,row};
}

export function prepareResume(a, {workspace,run,inputVersion=1,ticket,maxTurns}, {preview=false,quick=false,admit,limitCode='TURN_LIMIT'}={}) {
  if(![workspace,run].every(k=>typeof k==='string'&&id.test(k))||!Number.isSafeInteger(inputVersion)||inputVersion<1)invalid();
  a.scope(workspace);
  const s={workspace,run,inputVersion};
  return a.transaction(()=>{
    const saved=recorded(a,s);
    const renew=saved && mayRenew(pendingAttempt(a,s),saved);
    if(saved && (!renew || (!preview && ticket===JSON.parse(saved.plan).ticket))){
      const info=JSON.parse(saved.plan);
      if(!!saved.initial_quick!==quick)invalid();
      if(preview)return {status:'preview',...info,plannedTurns:0,replayed:true};
      if(ticket!==info.ticket)changed();
      const head=a.run(workspace,run);
      const record=quick?saved.final_quick:saved.outcome;
      const result=record?JSON.parse(record):{...s,status:'unconfirmed'};
      const historical=head.input_version!==inputVersion || head.last_seq!==result.throughSeq ||
        (quick && result.status==='reviewed' && (!result.recovery || !recoveryCurrent(a,result,s)));
      if(quick && (historical || result.status!=='reviewed'))delete result.final;
      return {replay:{...result,newTurns:0,replayed:true,currentSeq:head.last_seq,currentVersion:head.input_version,historical}};
    }
    const state=load(a,s,quick);
    const {info,summary,row,local}=state;
    if(preview)return {status:'preview',...info,...(quick?{summary}:{})};
    if(ticket!==info.ticket)changed();
    if(!Number.isSafeInteger(maxTurns)||maxTurns!==info.plannedTurns)
      fail(limitCode,'Confirm the displayed turn limit for this recovery');
    // Admission and the one-shot reservation must commit or roll back together.
    admit?.(s);
    a.db.exec('CREATE TABLE IF NOT EXISTS pair_recovery ('+
      'workspace TEXT,run TEXT,input_version INTEGER,plan TEXT NOT NULL,initial_consult TEXT NOT NULL,'+
      'initial_quick TEXT,outcome TEXT,final_quick TEXT,PRIMARY KEY(workspace,run,input_version),'+
      'FOREIGN KEY(workspace,run) REFERENCES runs(workspace,run)) STRICT');
    if(renew){
      const result=a.db.prepare('UPDATE pair_recovery SET plan=?,initial_consult=?,initial_quick=?,outcome=NULL,final_quick=NULL'+where+' AND plan=?')
        .run(JSON.stringify(info),row.receipt,local?.receipt??null,...keys(s),saved.plan);
      if(result.changes!==1)changed();
    }else a.db.prepare('INSERT INTO pair_recovery VALUES(?,?,?,?,?,?,NULL,NULL)').run(
      ...keys(s),JSON.stringify(info),row.receipt,local?.receipt??null);
    return {...state,scope:s,quick};
  });
}

// Called before dispatch and inside the final decision transaction. Rebuild the
// authenticated plan from live records, including both references and any
// inherited review evidence. Never take a second reservation here.
export function checkMainCurrent(a,job){
  const check=()=>{
    const journal=recorded(a,job.scope);
    if(!job.mainOnly || !journal || journal.final_quick!==null || journal.outcome!==null ||
       journal.plan!==JSON.stringify(job.info) || journal.initial_quick!==job.local.receipt ||
       journal.initial_consult!==job.row.receipt)changed();
    try {
      const current=load(a,job.scope,true);
      if(!current.mainOnly || current.info.ticket!==job.info.ticket)changed();
    }catch(error){
      if(error instanceof ToolError)changed();
      throw error;
    }
  };
  if(a.db.isTransaction)check();
  else a.transaction(check,{preview:true});
}

// Run the one missing request with the original contract. Admission is durable
// before this function is called. Commit only against the exact previewed head.
export async function runResume(a,job,execute,signal){
  const {scope:s,info,prev,quick,request,kept}=job;
  const current=()=>{
    const journal=recorded(a,s);
    if(!journal || journal.outcome!==null || journal.final_quick!==null ||
        journal.plan!==JSON.stringify(info) || journal.initial_consult!==job.row.receipt ||
        journal.initial_quick!==(job.local?.receipt??null))return false;
    try {return load(a,s,quick).info.ticket===info.ticket}
    catch(error){if(!(error instanceof ToolError))throw error;return false}
  };
  if(!current())changed();
  const answer=await execute(request,current);
  return a.transaction(()=>{
    const fresh=current();
    const {text,...metadata}=answer;
    const recovery={kept:info.kept,missing:info.missing,priorDecision:info.priorDecision,
      previousUsageUnknown:info.previousUsageUnknown,previousKnownUsage:info.previousKnownUsage};
    const saved={...s,recovery,inputRef:prev.inputRef,throughSeq:info.throughSeq,
      status:fresh?'partial':'stale',newTurns:answer.started===false?0:1};
    if(text&&fresh&&!signal?.aborted&&!(quick&&Array.from(text).length>1200)){
      const data={...s,opId:'#resume-result-'+s.inputVersion,step:request.step,kind:'result',text};
      const {ref}=a.appendEntry('resume_result',data,current=>a.checkpointEntry(data,current));
      indexRecoveredReader(a,job,ref);
      const chars=Array.from(text);
      Object.assign(metadata,{ref,text:chars.slice(0,1200).join(''),...(chars.length>1200?{truncated:true}:{})});
      saved.status='ready';saved.throughSeq++;
    }else if(text)metadata.error=!fresh?'stale':signal?.aborted?'cancelled':'answer_too_long';
    const retained={step:kept.step,model:kept.model,effort:kept.effort,ref:kept.ref,text:kept.text,
      ...(job.retainedRequest.count===undefined?{}:{count:job.retainedRequest.count}),
      ...(job.retainedRequest.structured===true?{structured:true}:{}),
      ...(kept.reusedFrom?{reusedFrom:kept.reusedFrom}:{}),started:false,usage:null,retained:true,decision:info.priorDecision};
    saved.results=prev.results.map(r=>r.step===kept.step?retained:metadata);
    const outcome=JSON.stringify(saved);
    if(a.db.prepare('UPDATE pair_recovery SET outcome=?'+where+' AND outcome IS NULL').run(outcome,...keys(s)).changes!==1)changed();
    // Preserve the original partial payload in the journal. A successful
    // recovery becomes the replay target, not a new paid reservation.
    if(saved.status==='ready'){
      job.outcome=outcome;
      if(a.db.prepare('UPDATE consult_runs SET receipt=?'+where+' AND receipt=?')
        .run(outcome,...keys(s),job.row.receipt).changes!==1)changed();
    }
    if(!quick && fresh)checkpointFailure(a,job);
    return saved;
  });
}

// A restart reuses only the persisted, fingerprinted requests. It never
// accepts new role descriptions or trusts new inputs from the caller.
export function restartCurrent(a,job){
  const check=()=>{
    const journal=recorded(a,job.scope);
    if(!job.restart || !journal || journal.outcome!==null || journal.final_quick!==null ||
       journal.plan!==JSON.stringify(job.info) || journal.initial_consult!==job.row.receipt ||
       journal.initial_quick!==(job.local?.receipt??null))return false;
    try{return load(a,job.scope,job.quick).info.ticket===job.info.ticket;}
    catch(e){if(e instanceof ToolError)return false;throw e;}
  };
  return a.db.isTransaction?check():a.transaction(check,{preview:true});
}

export function saveRestart(a,job,outcome){
  if(!a.db.isTransaction)changed();
  const encoded=JSON.stringify(outcome);
  if(a.db.prepare('UPDATE pair_recovery SET outcome=?'+where+' AND outcome IS NULL AND plan=?')
    .run(encoded,...keys(job.scope),JSON.stringify(job.info)).changes!==1)changed();
  job.outcome=encoded;
  if(!job.quick)checkpointFailure(a,job);
}

// Both full-source recovery paths bind the candidate bytes to the submitted
// input. Before the new review both decisions must be pending. On replay both
// must be accepted and match the current archive, even if no sequence changed.
function evidenceCurrent(a,s,encoded,{digest,reviewed,job}){
  const {workspace,run,inputVersion}=s;
  const head=a.run(workspace,run);
  const row=a.db.prepare('SELECT * FROM consult_runs'+where).get(...keys(s));
  if(!encoded || row?.receipt!==encoded || head?.input_version!==inputVersion)return false;
  const pair=JSON.parse(encoded),requests=JSON.parse(row.briefs);
  if(pair.status!=='ready'||pair.inputVersion!==inputVersion||pair.inputRef!==row.input_ref||
     requests.length!==2||pair.results.length!==2||!same(a.plannedSteps(s),requests.map(r=>r.step))||
     head.last_seq!==pair.throughSeq+(reviewed?2:0))return false;
  const input=a.scopedRef(workspace,run,row.input_ref);
  const text=Buffer.from(input.body).toString('utf8');
  if(input.kind!=='input'||input.input_version!==inputVersion||hash(input.body)!==input.digest||
     hash(JSON.stringify([text,requests]))!==row.fingerprint)return false;
  if(job && (job.text!==text || job.row.fingerprint!==row.fingerprint || job.row.input_ref!==row.input_ref))return false;
  if(reviewed && (reviewed.workspace!==workspace || reviewed.run!==run || reviewed.inputVersion!==inputVersion ||
     reviewed.throughSeq!==head.last_seq || reviewed.pair!==true ||
     quickDigest(text,true,reviewed,requests[0].count,reviewed.incremental===true,reviewed.requireSource,
       reviewed.structured===true,reviewed.directKeys)!==digest))return false;
  return pair.results.every(({step,ref,text},i)=>{
    const latest=a.latestResult(s,step,head.last_seq);
    if(step!==requests[i].step||latest?.ref!==ref||latest.decision!==(reviewed?'accepted':null))return false;
    const entry=a.scopedRef(workspace,run,ref);
    if(entry.kind!=='result'||entry.input_version!==inputVersion||entry.step!==step||
       hash(entry.body)!==entry.digest||Buffer.from(entry.body).toString('utf8')!==text)return false;
    const result=reviewed?.results[i];
    return !reviewed || (result?.step===step&&result.ref===ref&&result.text===text&&result.decision==='accepted');
  });
}

// A receipt is read-only history if its other copy or its live decisions
// disagree. Never replace a failed check with a second paid reservation.
export function recoveryCurrent(a,receipt,s=receipt){
  if(!receipt.recovery || receipt.status!=='reviewed')return true;
  const check=()=>{
    const journal=recorded(a,s);
    if(!journal?.final_quick || !receipt.coverage?.complete || !hasVisibleText(receipt.final) ||
       receipt.results?.length!==2 || !same(JSON.parse(journal.final_quick),receipt))return false;
    const q=a.db.prepare('SELECT digest,receipt FROM quick_reviews WHERE workspace=? AND run=?').get(s.workspace,s.run);
    return q?.receipt===journal.final_quick && bindingCurrent(a,receipt,s) && evidenceCurrent(a,s,journal.outcome??journal.initial_consult,{digest:q.digest,reviewed:receipt});
  };
  try{return a.db.isTransaction?check():a.transaction(check,{preview:true})}
  catch(error){
    if(error instanceof ToolError || error instanceof SyntaxError || error instanceof TypeError)return false;
    throw error;
  }
}

// Executed both before submission and inside the final decision transaction.
export function checkRecoveredQuick(a,job){
  const {scope:s,kept,retainedRequest,local,row}=job;
  const check=()=>{
    if(kept?.reusedFrom && !retainedQuickCurrent(a,s,retainedRequest,kept))changed();
    const journal=recorded(a,s);
    const q=a.db.prepare('SELECT digest,receipt FROM quick_reviews WHERE workspace=? AND run=?').get(s.workspace,s.run);
    if(!journal || journal.initial_quick!==local.receipt || journal.initial_consult!==row.receipt ||
       journal.outcome!==job.outcome || journal.final_quick!==null || journal.plan!==JSON.stringify(job.info) ||
       q?.digest!==local.digest || q.receipt!==local.receipt ||
       !evidenceCurrent(a,s,job.outcome,{job}))changed();
  };
  try{if(a.db.isTransaction)check();else a.transaction(check,{preview:true})}
  catch(error){
    if(error instanceof ToolError || error instanceof TypeError || error instanceof SyntaxError)changed();
    throw error;
  }
}

export function finishResume(a,job,receipt){
  const encoded=JSON.stringify(receipt);
  const write=()=>{
    if(a.db.prepare('UPDATE pair_recovery SET final_quick=?'+where+' AND final_quick IS NULL')
       .run(encoded,...keys(job.scope)).changes!==1)changed();
    if(a.db.prepare('UPDATE quick_reviews SET receipt=? WHERE workspace=? AND run=? AND receipt=?')
       .run(encoded,job.scope.workspace,job.scope.run,job.local.receipt).changes!==1)changed();
    if(receipt.status==='incomplete')checkpointFailure(a,job,receipt);
  };
  // Successful reviews already hold the final decision transaction.
  if(a.db.isTransaction)write();
  else a.transaction(write);
}
