// Local-only workflow. There is deliberately no MCP method for executing code.
// Generate, verify and publish are separate actions, bound to the same snapshot.
import { createHash } from 'node:crypto';
import { ID_PATTERN, ToolError } from './store.mjs';
import { counts, failureDetails, unsubmitted } from './consult.mjs';
import { reviewOnce } from '../continuation/reviewer.mjs';
import { codeRequest, codeModel, decodeCodeResponse } from './code-request.mjs';
import { evaluator, handoff, pairs, testFailures } from './code-schedule.mjs';
import { readProject, probeProject, projectCurrent, validateChanges, publishProject } from './code-files.mjs';
import { checkIsolated } from './code-check.mjs';
import { withAdmission, recordPressure } from './review-pressure.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = new RegExp(ID_PATTERN);
const fail = (code,message) => { throw new ToolError(code,message); };
const reserved = new Set(['generating','repairing','publishing']);
const snapshotHash = files => hash(Object.keys(files).sort().map(k=>[k,files[k]]));

function jobs(archive, workspace, run) {
  archive.scope(workspace);
  const db = archive.db;
  db.exec('CREATE TABLE IF NOT EXISTS code_jobs (workspace TEXT,run TEXT,rev INTEGER,record TEXT NOT NULL,PRIMARY KEY(workspace,run)) STRICT');
  const key = [workspace,run];
  const row = db.prepare('SELECT rev,record FROM code_jobs WHERE workspace=? AND run=?').get(...key);
  let rev = row?.rev ?? 0;
  return {
    current:row ? JSON.parse(row.record) : null,
    save(record) {
      const data = JSON.stringify(record);
      const saved = rev
        ? db.prepare('UPDATE code_jobs SET record=?,rev=rev+1 WHERE workspace=? AND run=? AND rev=?').run(data,...key,rev)
        : db.prepare('INSERT OR IGNORE INTO code_jobs VALUES (?,?,1,?)').run(...key,data);
      if (saved.changes !== 1) fail('JOB_CONFLICT','Another process updated this job. Check its receipt.');
      rev++;
    },
  };
}

function stamp(response) {
  return { usage:counts(response?.usage), threadId:response?.threadId, turnId:response?.turnId,
    profile:response?.profile ?? 'unknown' };
}

// A receipt remains readable after a checkout moves or a publication fails.
// It never constitutes current approval to execute or publish a candidate.
export function codeHistory(archive,run,workspace=archive.workspacePin??'code') {
  if(typeof run!=='string'||!id.test(run)||typeof workspace!=='string'||!id.test(workspace))
    fail('INVALID_ARGUMENT','Supply the original job ID');
  const record=jobs(archive,workspace,run).current;
  if(!record)fail('NOT_FOUND','No local code receipt for this ID');
  const {changes,identity,...summary}=record;
  return {...summary,workspace,run,historical:true,newTurns:0};
}

export async function runCode(archive, task, {
  action='probe', review=reviewOnce, check=checkIsolated, signal, candidate, expectedInput,
}={}) {
  if (!['preview','probe','baseline','generate','show','verify','apply','repair'].includes(action))
    fail('INVALID_ACTION','Choose preview, probe, generate, show, verify, repair or apply');
  const workspace=task.workspace??archive.workspacePin??'code';
  const snapshot=readProject(task,{afterPublish:true});
  const {root,targets,test,context,files,acceptance}=snapshot;
  // Holdouts are run separately. No local test path, contents or stderr is
  // included in the generation request or an explicit repair.
  const shared=data=>Object.fromEntries([...targets,...context,test].map(k=>[k,data[k]]));
  const local=Object.fromEntries(acceptance.toSorted().map(name=>[name,hash(files[name])]));
  const canonical=s=>process.platform==='win32'?s.toLowerCase():s;
  const identity=hash([canonical(root),targets.map(canonical).sort(),canonical(test),context.map(canonical).sort(),task.task]);
  const run=task.run??'code-'+identity.slice(0,24);
  if (typeof workspace!=='string'||typeof run!=='string'||!id.test(workspace)||!id.test(run))
    fail('INVALID_ARGUMENT','Invalid workspace or job ID');
  const store=jobs(archive,workspace,run);
  const input=snapshotHash(shared(files));
  const state=store.current??{identity,input,status:'new',calls:[]};
  const previous=state.local??{};
  // Keep the stored public input digest compatible with previous jobs. The
  // confirmation passed between actions also binds private tests and roles.
  const approval=tests=>hash([workspace,run,identity,input,tests]);
  const selected=approval(local);
  const addingTests=action==='verify' && !!store.current && !!state.candidate &&
    Object.keys(local).length>Object.keys(previous).length && expectedInput===approval(previous);
  if (expectedInput!==undefined && expectedInput!==selected && !addingTests)
    fail('PROJECT_CONFLICT','Project, task or local tests changed since preview. Nothing was sent.');
  if(Object.keys(previous).some(name=>previous[name]!==local[name]))
    fail('PROJECT_CONFLICT','A pinned local test changed or is missing');
  if(hash(previous)!==hash(local)){
    if(action==='apply'||action==='repair'||state.status==='applied')
      fail('RECHECK_REQUIRED','Verify the additional local tests before delivery or repair');
    if(action==='verify'||!store.current)state.local=local;
    else if(['verified','rejected'].includes(state.status))state.status='candidate';
  }
  if(state.identity!==identity) fail('JOB_CONFLICT','Different project or task. Choose a new run.');
  if((state.status==='applied'?state.published:state.input)!==input)
    fail('PROJECT_CONFLICT','Selected files changed. No automatic regeneration or write.');
  let newTurns=0;
  const result=(extra={})=>{
    const {changes,identity,...receipt}=state;
    return {workspace,run,targets,test,context,acceptance,...codeModel,...receipt,newTurns,
      input:selected,
      ...(action==='show'&&changes?{changes}:{}),...extra};
  };
  if (action==='show'||reserved.has(state.status)||state.status==='applied') return result({replayed:!!store.current});
  const stop=()=>{ if(signal?.aborted)fail('ABORTED','Cancelled'); };
  const evaluate=evaluator(snapshot,check,signal,stop);
  const evidence=handoff(archive,[workspace,run,identity,input,local,acceptance],check);
  stop();
  const paid=action==='generate'||action==='repair';
  if (action==='generate'&&store.current&&state.status!=='not_started') return result({replayed:true});
  if (action==='baseline'){
    evidence.clear();
    const baseline=await evaluate(files,'baseline');
    stop();
    probeProject(snapshot);
    evidence.keep(baseline);
    return result({baseline,status:baseline.ok?'not_reproduced':testFailures.has(baseline.code)?'reproduced':'blocked'});
  }
  if (action==='repair'&&(state.status!=='rejected'||state.calls.length!==1||!testFailures.has(state.check?.code)))
    fail('REPAIR_LIMIT','Repair requires one failed candidate and is allowed only once');
  if (['verify','apply','repair'].includes(action)) {
    if (!state.changes||!state.candidate||hash(state.changes)!==state.candidate||candidate!==state.candidate)
      fail('CANDIDATE_MISMATCH','Review the candidate and supply its exact digest');
    validateChanges(snapshot,state.changes);
  }
  if(action==='apply'&&state.status!=='verified')fail('NOT_VERIFIED','Verify this candidate first');
  if(action==='apply'&&state.coverageGaps?.length)
    fail('COVERAGE_GAP','Add a local regression test and verify the existing candidate again');
  if(action==='preview'&&store.current&&state.status!=='not_started')return result({replayed:true});
  if(action==='preview'||action==='probe'||paid) {
    const repair=action==='repair'?{changes:state.changes,code:state.check.code}:undefined;
    const request=codeRequest(snapshot,task.task,repair);
    probeProject(snapshot);
    const info={bytes:Buffer.byteLength(request.brief),format:request.format};
    if(action==='preview')return result(info);
    const prior=action==='generate'?evidence.take():undefined;
    const probe=prior?{ok:true,reused:true,code:'BASELINE'}:await evaluate(files,'probe');
    stop();
    if(!probe.ok)return result({status:'blocked',probe});
    if(action==='probe')return result({probe,...info});
    // Check again after the async runtime probe. Claim the paid attempt before
    // contacting Codex. After interruption do not infer that usage was zero.
    probeProject(snapshot);
    delete state.reason;
    delete state.failure;
    state.format=request.format;
    state.usedBaseline=!!prior;
    state.status=action==='repair'?'repairing':'generating';
    const attempt=await withAdmission(archive,signal,admit=>archive.transaction(()=>{
      admit({workspace});
      projectCurrent(snapshot);
      store.save(state);
    }),async()=>{
      try{
        const response=await review({brief:request.brief,...codeModel,signal},{
          contract:request.contract,timeout:125000,beforeSubmit:()=>projectCurrent(snapshot),
        });
        return {response};
      }catch(error){
        recordPressure(archive,workspace,error);
        return {error};
      }
    });
    const {response}=attempt;
    if('error' in attempt){
      const {error}=attempt;
      state.failure=failureDetails(error);
      const unsent=unsubmitted(error);
      if(!unsent){state.calls.push({...stamp(error),...state.failure});newTurns++;}
      state.status=unsent ? (action==='repair'?'rejected':'not_started') : 'failed';
      state.reason=error?.stage??'inference';
      store.save(state);
      return result();
    }
    state.calls.push(stamp(response));
    newTurns++;
    if(state.check)state.previousCheck=state.check;
    delete state.coverageGaps;
    delete state.check;
    delete state.changes;
    delete state.candidate;
    if(!state.calls.at(-1).usage||!response?.threadId||!response?.turnId||
      state.calls.some((call,i)=>i<state.calls.length-1&&(call.threadId===response.threadId||call.turnId===response.turnId))){
      state.status='failed';
      state.reason='UNCONFIRMED_USAGE';
    }else{
      try {
        const changes=validateChanges(snapshot,decodeCodeResponse(snapshot,request,response.text,repair));
        state.changes=changes;
        state.candidate=hash(changes);
        state.status='candidate';
        if(prior)evidence.keep(prior,state.candidate);
      } catch {
        state.status='failed';
        state.reason='INVALID_CHANGES';
      }
    }
    store.save(state);
    return result();
  }
  if(!['candidate','verified','rejected','blocked','not_reproduced'].includes(state.status))
    fail('NOT_VERIFIED','No eligible candidate');
  // Only an explicit local verify/apply action can run project code. A green
  // test on the old program cannot distinguish a real fix from a no-op.
  const cached=action==='verify'&&state.status==='candidate'?evidence.take(candidate):undefined;
  const baseline=cached??await evaluate(files);
  stop();
  delete state.coverageGaps;
  state.baseline=baseline;
  if(baseline.ok||!testFailures.has(baseline.code)){
    state.status=baseline.ok?'not_reproduced':'blocked';
    delete state.check;
    store.save(state);
    return result();
  }
  const after={...files,...state.changes};
  const verdict=await evaluate(after,'candidate');
  stop();
  state.check=verdict;
  state.status=verdict.ok?'verified':testFailures.has(verdict.code)?'rejected':'blocked';
  // If removing one edit keeps the tests green, those tests do not show
  // that this edit is needed. Only run copied code in explicit test actions.
  if (verdict.ok) {
    state.coverageGaps=[];
    if(targets.length>1){
      const unavailable=({reverted})=>!reverted.ok&&!testFailures.has(reverted.code);
      const checks=await pairs(targets,async name=>({
        name,reverted:await evaluate({...after,[name]:files[name]}),
      }),rows=>rows.some(unavailable));
      const blocked=checks.find(unavailable);
      if(blocked){
        state.status='blocked';
        state.check=blocked.reverted;
      }
      state.coverageGaps=checks.filter(row=>row.reverted.ok).map(({name,reverted})=>({name,code:reverted.code}));
    }
  }
  stop();
  probeProject(snapshot);
  if (action!=='apply'||state.status!=='verified'||state.coverageGaps.length){
    store.save(state);
    return result();
  }
  state.status='publishing';
  store.save(state);
  try {
    const {changed}=publishProject(snapshot,state.changes);
    state.changed=changed;
    state.published=snapshotHash(shared(after));
    state.status='applied';
  } catch(error) {
    state.status='failed';
    state.reason=error?.code??'PUBLISH_FAILED';
    store.save(state);
    throw error;
  }
  store.save(state);
  return result();
}
