// A review covers the original input and exact result entries, never just a
// sequence number or the reduced prompt. Revalidate in the decision transaction.
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { ToolError, hasVisibleText } from './store.mjs';
import { quickDigest } from './incremental-review.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const json=JSON.stringify;
const changed=()=>{throw new ToolError('PLAN_CHANGED','The review evidence changed. Inspect the original run.');};
const present=(db,name)=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const where=' WHERE workspace=? AND run=? AND input_version=?';

function snapshot(a,scope,{pending,reviewed,digest}){
  const {workspace,run}=scope, inputVersion=1;
  const s={workspace,run,inputVersion};
  const head=a.run(workspace,run);
  const row=a.db.prepare('SELECT * FROM consult_runs'+where).get(workspace,run,inputVersion);
  if(head?.input_version!==inputVersion || !row?.receipt)return;
  const pair=JSON.parse(row.receipt), requests=JSON.parse(row.briefs);
  // Read input, results and decisions in one bounded, version-scoped query.
  const entries=a.db.prepare('SELECT kind,seq,step,ref,body,digest,byte_count,target_ref,decision,reason FROM entries'+where+
    " AND kind IN ('input','result','review') ORDER BY seq LIMIT 6").all(workspace,run,inputVersion);
  if(entries.length!==(reviewed?5:3))return;
  for(const entry of entries){
    if(entry.kind!=='review' && (!isUtf8(entry.body) || entry.body.length!==entry.byte_count))return;
  }
  const source=entries[0];
  const text=Buffer.from(source.body).toString('utf8');
  if(source.kind!=='input'||source.ref!==row.input_ref||hash(source.body)!==source.digest||
     pair.inputRef!==row.input_ref || pair.inputVersion!==inputVersion || pair.status!=='ready' ||
     requests.length!==2 || pair.results.length!==2 || head.last_seq!==pair.throughSeq+(reviewed?2:0) ||
     !same(a.plannedSteps(s),requests.map(x=>x.step)) || hash(json([text,requests]))!==row.fingerprint)return;
  if(pending && (pending.text!==text || pending.requests!==row.briefs || pending.seq!==head.last_seq ||
      pending.inputRef!==row.input_ref))return;
  if(reviewed && (reviewed.workspace!==workspace || reviewed.run!==run || reviewed.inputVersion!==inputVersion ||
     reviewed.throughSeq!==head.last_seq || !reviewed.pair || reviewed.results?.length!==2 ||
     !reviewed.coverage?.complete || !hasVisibleText(reviewed.final) ||
     quickDigest(text,true,reviewed,requests[0].count,!!reviewed.incremental,reviewed.requireSource,
       !!reviewed.structured,reviewed.directKeys)!==digest))return;
  for(const [i,item] of pair.results.entries()){
    const {step,ref,text:body}=item;
    if(item.truncated || !ref || step!==requests[i].step)return;
    const e=entries.find(entry=>entry.ref===ref);
    if(!e || e.seq>pair.throughSeq)return;
    const expected=(pending?.results??reviewed.results)[i];
    if(e.kind!=='result'||e.step!==step||hash(e.body)!==e.digest||
       Buffer.from(e.body).toString('utf8')!==body||expected.step!==step||expected.ref!==ref||expected.text!==body)return;
    if(reviewed){
      const approval=entries.find(entry=>entry.kind==='review' && entry.target_ref===ref);
      if(approval?.seq!==pair.throughSeq+i+1 || expected.decision!=='accepted'||approval?.step!==step||approval.decision!=='accepted'||
         approval.reason!==expected.reason)return;
    }
  }
  return hash(json([workspace,run,inputVersion,digest,row.input_ref,row.fingerprint,row.receipt]));
}

function inspect(a,fn) {
  try{return a.db.isTransaction?fn():a.transaction(fn,{preview:true});}
  catch(error){
    if(error instanceof ToolError || error instanceof TypeError || error instanceof SyntaxError)return false;
    throw error;
  }
}

export function prepareBinding(a,job,results,seq,inputRef,brief,contract) {
  const {workspace,run}=job.scope;
  const pending={text:job.text,requests:json(job.branches),results,seq,inputRef};
  const read=()=>inspect(a,()=>{
    const row=a.db.prepare('SELECT digest,receipt FROM quick_reviews WHERE workspace=? AND run=?').get(workspace,run);
    if(!job.digest || row?.digest!==job.digest || row.receipt!==(job.priorReceipt??null))return;
    return snapshot(a,job.scope,{pending,digest:job.digest});
  });
  const evidence=read();
  if(!evidence)changed();
  const request=hash(json([evidence,brief,contract]));
  return {
    check(){
      if(read()!==evidence || hash(json([evidence,brief,contract]))!==request)changed();
    },
    seal(receipt){
      if(!a.db.isTransaction)changed();
      receipt.binding={version:1,evidence,request};
      // Separate commitment prevents deleting a receipt field from opting a
      // new run back into pre-upgrade replay. No write during preview.
      a.db.exec('CREATE TABLE IF NOT EXISTS review_bindings (workspace TEXT, run TEXT, input_version INTEGER,'+
        ' receipt_sha TEXT NOT NULL, PRIMARY KEY(workspace,run,input_version),'+
        ' FOREIGN KEY(workspace,run) REFERENCES runs(workspace,run)) STRICT');
      a.db.prepare('INSERT INTO review_bindings VALUES (?,?,1,?)').run(workspace,run,hash(json(receipt)));
    },
  };
}

// Check the local approval only. Incremental ancestry is checked separately,
// along each omitted branch, so a renewed source terminates that dependency.
export function bindingCurrent(a,receipt,scope=receipt,history){
  if(receipt.status!=='reviewed')return true;
  // Cache only inside the caller's synchronous database snapshot.
  if(!a.db.isTransaction)history=undefined;
  const key=history && 'binding:'+json([scope.workspace,scope.run]);
  if(history?.has(key))return history.get(key)===json(receipt);
  const valid=!!inspect(a,()=>{
    const {workspace,run}=scope;
    const stored=present(a.db,'review_bindings')&&a.db.prepare('SELECT receipt_sha FROM review_bindings'+where).get(workspace,run,1);
    if(!stored && !receipt.binding && !receipt.pair && !receipt.directKeys && !receipt.reviewProtocol)return true;
    if(!present(a.db,'consult_runs'))return false;
    const record=a.db.prepare('SELECT digest,receipt FROM quick_reviews WHERE workspace=? AND run=?').get(workspace,run);
    if(!record?.receipt || !same(JSON.parse(record.receipt),receipt))return false;
    if(stored){
      if(receipt.binding?.version!==1 || hash(record.receipt)!==stored.receipt_sha)return false;
    }else if(receipt.binding!==undefined || receipt.reviewProtocol!==undefined || receipt.directKeys!==undefined)return false;
    const evidence=snapshot(a,scope,{reviewed:receipt,digest:record.digest});
    return !!evidence && (!stored || evidence===receipt.binding.evidence);
  });
  if(valid)history?.set(key,json(receipt));
  return valid;
}
