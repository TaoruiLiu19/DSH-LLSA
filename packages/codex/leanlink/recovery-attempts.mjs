// Keep the previous one-shot journal intact when the next missing step was
// demonstrably never submitted. Only a new, explicitly confirmed ticket can
// replace the active reservation. An interrupted write confers no permission.
import {unsubmitted} from '../continuation/provider-code.mjs';
import {createHash} from 'node:crypto';
import {ToolError} from './store.mjs';
import {confirmedMainSetup,usageTotal} from './resume-main.mjs';

const json=JSON.stringify;
const sha=x=>createHash('sha256').update(json(x)).digest('hex');
const key=s=>[s.workspace,s.run,s.inputVersion];
const where=' WHERE workspace=? AND run=? AND input_version=?';
const invalid=()=>{throw new ToolError('RECOVERY_UNAVAILABLE','The saved recovery evidence changed');};
function journal(row){
  return [row.plan,row.initial_consult,row.initial_quick,row.outcome,row.final_quick];
}
function hashState(s,row,local,record){
  return sha([key(s),row.input_ref,row.fingerprint,row.briefs,row.receipt,local?.digest,local?.receipt,
    record.generation,record.prior,record.checkpoint]);
}
export function pendingAttempt(a,s){
  if(!a.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pair_recovery_attempts'").get())return;
  return a.db.prepare('SELECT * FROM pair_recovery_attempts'+where+' ORDER BY generation DESC LIMIT 1').get(...key(s));
}
export function mayRenew(record,saved){
  return !!record && record.prior===json(journal(saved));
}
export function verifiedCheckpoint(s,row,local,record){
  if(!record)return;
  if(record.seal!==hashState(s,row,local,record))invalid();
  return JSON.parse(record.checkpoint);
}

export function setupLost(r){
  return !!r && !r.ref && r.text===undefined && !r.truncated && !r.reusedFrom &&
    r.error==='review_failed' && confirmedMainSetup(r);
}
export function skipped(r){
  return r?.error==='skipped' && unsubmitted(r) && !r.ref && r.text===undefined &&
    r.usage==null && r.accepted!==true && !r.threadId && !r.turnId && !r.observed && !r.reusedFrom;
}
export function noneSent(prev){
  return prev?.status==='failed' && prev.newTurns===0 && prev.results?.length===2 &&
    prev.results.some(setupLost) && prev.results.every(x=>setupLost(x)||skipped(x));
}

// Caller holds the same transaction that saved the terminal attempt. A
// successful missing reader becomes part of the next main-only checkpoint.
export function checkpointFailure(a,job,final){
  const {scope:s,quick}=job;
  const saved=a.db.prepare('SELECT * FROM pair_recovery'+where).get(...key(s));
  if(!saved || saved.plan!==json(job.info) || (quick && saved.final_quick!==json(final)))invalid();
  const outcome=saved.outcome && JSON.parse(saved.outcome);
  const main=quick && final?.status==='incomplete' && confirmedMainSetup(final.mainSetup) &&
    !final.calls.some(c=>c.step==='@main');
  const reader=outcome && (noneSent(outcome) || (outcome.status==='partial' &&
    outcome.results.filter(x=>x.ref).length===1 && outcome.results.some(x=>setupLost(x)||(job.restart && skipped(x)))));
  if(!main&&!reader)return;
  if(quick && (final.status!=='incomplete'||final.final!==undefined))return;
  const row=a.db.prepare('SELECT * FROM consult_runs'+where).get(...key(s));
  const local=quick?a.db.prepare('SELECT * FROM quick_reviews WHERE workspace=? AND run=?').get(s.workspace,s.run):undefined;
  if(row.receipt!==(job.outcome??job.row.receipt) || (quick && local.receipt!==saved.final_quick))invalid();
  const previous=job.info.previousKnownUsage;
  const calls=quick?final.calls:outcome.results.filter(r=>r.started!==false);
  const usage=usageTotal([...calls,...(previous && previous.input+previous.output?[{usage:previous}]:[])]);
  // For a failed retry of the same missing role, recheck the original
  // material and receipts. Preserve this failed attempt in the journal.
  let anchor=job.anchor??job.local?.receipt;
  if(quick && job.outcome){
    const {recovery,...snapshot}=final;
    anchor=json(snapshot);
  }
  const checkpoint=json({anchor,usage,unknown:job.info.previousUsageUnknown || calls.some(c=>c.usage==null)});
  const record={generation:(job.info.generation??0)+1,prior:json(journal(saved)),checkpoint};
  a.db.exec('CREATE TABLE IF NOT EXISTS pair_recovery_attempts ('+
    'workspace TEXT,run TEXT,input_version INTEGER,generation INTEGER,prior TEXT NOT NULL,'+
    'checkpoint TEXT NOT NULL,seal TEXT NOT NULL,PRIMARY KEY(workspace,run,input_version,generation),'+
    'FOREIGN KEY(workspace,run) REFERENCES runs(workspace,run)) STRICT');
  a.db.prepare('INSERT INTO pair_recovery_attempts VALUES(?,?,?,?,?,?,?)')
    .run(...key(s),record.generation,record.prior,checkpoint,hashState(s,row,local,record));
}

export function earlierQuickAttempts(a,s,latest){
  if(!pendingAttempt(a,s))return [];
  const rows=a.db.prepare('SELECT prior FROM pair_recovery_attempts'+where+' ORDER BY generation').all(...key(s));
  // Each checkpoint holds its own start receipt. If it is still the active
  // generation the caller already included that start in its totals.
  if(JSON.parse(rows.at(-1).prior)[2]===latest)rows.pop();
  return rows.map(r=>JSON.parse(r.prior)[2]);
}
