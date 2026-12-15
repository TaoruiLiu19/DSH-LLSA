// One explicitly confirmed continuation after a terminal reader or main failure.
// Keep original receipts immutable in the journal. A missing outcome after
// interruption is indeterminate, never permission to dispatch another reader.
import { createHash } from 'node:crypto';
import { ToolError, ID_PATTERN, hasVisibleText } from './store.mjs';
import { checkCount, vectorText } from './review-vector.mjs';
import { structuredText, knownRevision } from './structured.mjs';
import { quickDigest } from './incremental-review.mjs';
import { indexRecoveredReader, retainedQuickCurrent } from './branch-reuse.mjs';
import { loadMain } from './resume-main.mjs';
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
  try{return verifiedState(a,s,quick);}
  catch(error){
    if(error instanceof SyntaxError || error instanceof TypeError)invalid();
    throw error;
  }
}

function verifiedState(a,s,quick) {
  const {workspace,run,inputVersion}=s;
  const head=a.run(workspace,run);
  if(!head||head.input_version!==inputVersion||!table(a.db,'consult_runs'))invalid();
  const row=a.db.prepare('SELECT * FROM consult_runs'+where).get(...keys(s));
  const local=table(a.db,'quick_reviews')&&a.db.prepare('SELECT * FROM quick_reviews WHERE workspace=? AND run=?').get(workspace,run);
  if(!!local!==quick||!row?.receipt)invalid();
  const prev=JSON.parse(row.receipt);
  const mainOnly=quick&&prev.status==='ready';
  if((!mainOnly&&prev.status!=='partial')||prev.inputRef!==row.input_ref||prev.inputVersion!==inputVersion||
     !Array.isArray(prev.results)||prev.results.length!==2)invalid();
  const item=a.scopedRef(workspace,run,row.input_ref);
  if(item.kind!=='input'||item.input_version!==inputVersion||hash(item.body)!==item.digest)invalid();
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
    if(!result||!plan?.includes(r.step)||r.step!==result.step||r.model!==result.model||r.effort!==result.effort||
      !!r.structured!==!!result.structured||
      (!legacyCount&&r.count!==result.count)||!hasVisibleText(r.brief)||Buffer.byteLength(r.brief)>32768)invalid();
    if(r.readerRevision!==undefined && (!r.structured || !knownRevision(r.readerRevision)))invalid();
    if(r.count!==undefined)checkCount(r.count);
  }
  if(mainOnly)return loadMain(a,s,{head,prev,row,local,plan,requests,text});
  const kept=prev.results.find(r=>r.ref),lost=prev.results.find(r=>!r.ref);
  if(!kept||!lost?.error||lost.text!==undefined||kept.error||kept.truncated||!hasVisibleText(kept.text))invalid();
  const retainedRequest=requests.find(r=>r.step===kept.step);
  if(retainedRequest.structured && (retainedRequest.count!==undefined || structuredText(kept.text)!==kept.text))invalid();
  if(kept.reusedFrom){
    if(!quick||!retainedQuickCurrent(a,s,retainedRequest,kept))invalid();
  }else if(!kept.threadId||!kept.turnId||!kept.usage)invalid();
  const last=a.latestResult(s,kept.step,head.last_seq);
  const original=a.scopedRef(workspace,run,kept.ref);
  if(last?.ref!==kept.ref||last.decision==='rejected'||original.input_version!==inputVersion||
     original.kind!=='result'||original.step!==kept.step||hash(original.body)!==original.digest||
     Buffer.from(original.body).toString('utf8')!==kept.text||a.latestResult(s,lost.step,head.last_seq))invalid();
  if(retainedRequest.count!==undefined){
    const [line,reason]=kept.text.split('\n');
    if(vectorText('{"values":'+line+',"reason":'+JSON.stringify(reason)+'}',retainedRequest.count)!==kept.text)invalid();
  }
  if(quick){
    if(!local.receipt||inputVersion!==1||last.decision)invalid();
    const q=JSON.parse(local.receipt);
    const {model,effort,count}=requests[0];
    if(quickDigest(text,true,{model,effort},count,q.incremental===true,q.requireSource,q.structured===true)!==local.digest||
       requests.some(r=>r.model!==model||r.effort!==effort||r.count!==count||!!r.structured!==!!q.structured||r.readerRevision!==q.readerRevision))invalid();
    if(q.status!=='incomplete'||!q.pair||q.reason!=='partial'||q.throughSeq!==head.last_seq||
       !q.results?.some(r=>r.step===kept.step&&r.ref===kept.ref&&r.text===kept.text))invalid();
    if(kept.reusedFrom && (q.workspace!==workspace||q.run!==run||q.inputVersion!==inputVersion||
       JSON.stringify(q.results)!==JSON.stringify(prev.results)||
       JSON.stringify(q.reused)!==JSON.stringify([{step:kept.step,...kept.reusedFrom}])))invalid();
  }
  const request=requests.find(r=>r.step===lost.step);
  const ticket=hash(JSON.stringify([keys(s),head.last_seq,row.fingerprint,row.receipt,local?.digest,local?.receipt,plan]));
  const info={...s,kept:kept.step,keepRef:kept.ref,missing:lost.step,priorDecision:last.decision??'pending',
    previousUsageUnknown:prev.results.some(r=>r.started!==false&&!r.usage),model:request.model,effort:request.effort,
    plannedTurns:quick?2:1,ticket,throughSeq:head.last_seq};
  return {info,summary:Array.from(text).slice(0,100).join(''),request,kept,retainedRequest,prev,requests,text,local,row};
}

export function prepareResume(a, {workspace,run,inputVersion=1,ticket,maxTurns}, {preview=false,quick=false}={}) {
  if(![workspace,run].every(k=>typeof k==='string'&&id.test(k))||!Number.isSafeInteger(inputVersion)||inputVersion<1)invalid();
  a.scope(workspace);
  const s={workspace,run,inputVersion};
  return a.transaction(()=>{
    const saved=recorded(a,s);
    if(saved){
      const info=JSON.parse(saved.plan);
      if(!!saved.initial_quick!==quick)invalid();
      if(preview)return {status:'preview',...info,plannedTurns:0,replayed:true};
      if(ticket!==info.ticket)changed();
      const head=a.run(workspace,run);
      const record=quick?saved.final_quick:saved.outcome;
      const result=record?JSON.parse(record):{...s,status:'unconfirmed'};
      return {replay:{...result,newTurns:0,replayed:true,currentSeq:head.last_seq,currentVersion:head.input_version,
        historical:head.input_version!==inputVersion||head.last_seq!==result.throughSeq}};
    }
    const state=load(a,s,quick);
    const {info,summary,row,local}=state;
    if(preview)return {status:'preview',...info,...(quick?{summary}:{})};
    if(ticket!==info.ticket)changed();
    if(!Number.isSafeInteger(maxTurns)||maxTurns!==info.plannedTurns)
      fail('TURN_LIMIT','Confirm the displayed turn limit for this recovery');
    a.db.exec('CREATE TABLE IF NOT EXISTS pair_recovery ('+
      'workspace TEXT,run TEXT,input_version INTEGER,plan TEXT NOT NULL,initial_consult TEXT NOT NULL,'+
      'initial_quick TEXT,outcome TEXT,final_quick TEXT,PRIMARY KEY(workspace,run,input_version),'+
      'FOREIGN KEY(workspace,run) REFERENCES runs(workspace,run)) STRICT');
    a.db.prepare('INSERT INTO pair_recovery VALUES(?,?,?,?,?,?,NULL,NULL)').run(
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
    try {return load(a,s,quick).info.ticket===info.ticket}
    catch(error){if(!(error instanceof ToolError))throw error;return false}
  };
  const answer=await execute(request,current);
  return a.transaction(()=>{
    const fresh=current();
    const {text,...metadata}=answer;
    const recovery={kept:info.kept,missing:info.missing,priorDecision:info.priorDecision,previousUsageUnknown:info.previousUsageUnknown};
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
      if(a.db.prepare('UPDATE consult_runs SET receipt=?'+where+' AND receipt=?')
        .run(outcome,...keys(s),job.row.receipt).changes!==1)changed();
    }
    return saved;
  });
}

// Executed inside the atomic review of the finished pair. No source can be
// invalidated concurrently between this check and the two review decisions.
export function checkRecoveredQuick(a,job){
  const {scope:s,kept,retainedRequest,local,row}=job;
  if(!retainedQuickCurrent(a,s,retainedRequest,kept))changed();
  const input=a.scopedRef(s.workspace,s.run,row.input_ref);
  const original=a.scopedRef(s.workspace,s.run,kept.ref);
  const q=a.db.prepare('SELECT * FROM quick_reviews WHERE workspace=? AND run=?').get(s.workspace,s.run);
  if(hash(input.body)!==input.digest||Buffer.from(input.body).toString('utf8')!==job.text||
     input.kind!=='input'||input.input_version!==s.inputVersion||
     original.kind!=='result'||original.step!==kept.step||original.input_version!==s.inputVersion||
     hash(original.body)!==original.digest||Buffer.from(original.body).toString('utf8')!==kept.text||
     q?.digest!==local.digest||q?.receipt!==local.receipt)changed();
}

export function finishResume(a,job,receipt){
  const encoded=JSON.stringify(receipt);
  const write=()=>{
    if(a.db.prepare('UPDATE pair_recovery SET final_quick=?'+where+' AND final_quick IS NULL')
       .run(encoded,...keys(job.scope)).changes!==1)changed();
    if(a.db.prepare('UPDATE quick_reviews SET receipt=? WHERE workspace=? AND run=? AND receipt=?')
       .run(encoded,job.scope.workspace,job.scope.run,job.local.receipt).changes!==1)changed();
  };
  // Successful reviews already hold the final decision transaction.
  if(a.db.isTransaction)write();
  else a.transaction(write);
}
