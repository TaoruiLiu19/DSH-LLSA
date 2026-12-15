/** Local, advisory estimates of total input + output tokens. No inference,
 * writes, or billing assumptions. A replay never starts a replacement job. */
import { incrementalReview, quickDigest } from './incremental-review.mjs';
import { reviewContract } from './quick.mjs';
import { currentCostSamples } from './branch-reuse.mjs';
import { compactAnswer, structuredReader } from './structured.mjs';

const bytes=s=>Buffer.byteLength(s,'utf8');
// Mixed Chinese, code and tables in the five-case Codex trials. Estimate
// fixed prompt overhead separately so a short turn is never treated as free.
const bodyTokens=n=>Math.ceil(n/3);
const defaults={reader:[480,160],main:[650,380],solo:[500,250]};
const middle=(items,fallback)=>{
  if(!items.length)return fallback;
  items.sort((a,b)=>a-b);
  return Math.round((items[(items.length-1)>>1]+items[items.length>>1])/2);
};

function sections(text){
  const l=text.indexOf('\n【L】\n'),r=text.indexOf('\n【R】\n');
  if(l<0||r<=l)return;
  return [{step:'L',brief:text.slice(l+4,r+1)},{step:'R',brief:text.slice(r+4)}];
}

function sampleHistory(a,{workspace,structured,count}){
  const samples={reader:[],main:[],solo:[]};
  if(!a.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='quick_reviews'").get())return samples;
  const recent=a.db.prepare(`SELECT q.receipt,q.digest,i.body,r.last_seq FROM quick_reviews q
    JOIN runs r ON r.workspace=q.workspace AND r.run=q.run
    JOIN entries i ON i.workspace=q.workspace AND i.run=q.run AND i.kind='input' AND i.input_version=1
    WHERE q.workspace=? AND r.input_version=1 AND q.receipt IS NOT NULL
    ORDER BY q.rowid DESC LIMIT 24`).all(workspace);
  const eligible=[];
  for(const row of recent){
    const q=JSON.parse(row.receipt);
    if(q.status!=='reviewed'||!q.coverage?.complete||q.throughSeq!==row.last_seq||
        q.model!=='gpt-6.2-sol'||q.effort!=='medium'||!Array.isArray(q.calls)||
        (q.pair&&!!q.structured!==structured))continue;
    const task=Buffer.from(row.body).toString('utf8');
    // Vector length participates in the original digest, even in archives
    // whose receipts did not store count. Never price prose from a vector.
    if(q.pair && quickDigest(task,true,q,count,q.incremental===true,q.requireSource,structured)!==row.digest)continue;
    if(q.structured && q.readerRevision!==structuredReader.readerRevision)continue;
    eligible.push({q,task});
  }
  for(const {q,task} of currentCostSamples(a,eligible)){
    const branches=q.pair&&sections(task);
    if(q.pair&&!branches)continue;
    for(const {step,usage,error} of q.calls){
      if(error||!usage||![usage.input,usage.output].every(n=>Number.isSafeInteger(n)&&n>0))continue;
      let role,material,answerBytes;
      if(step==='@main'){
        role=q.pair?'main':'solo';
        material=q.pair?(q.aggregation?.sentBytes??bytes(JSON.stringify({task,
          candidates:q.results.map(({step,text})=>({step,
            text:q.communication?.mode==='structured'?compactAnswer(text):text}))}))):bytes(task);
      }else{
        const branch=branches&&branches.find(b=>b.step===step);
        if(!branch)continue;
        role='reader';material=bytes(branch.brief);
        const answer=q.results.find(item=>item.step===step)?.text;
        if(typeof answer==='string')answerBytes=bytes(structured?compactAnswer(answer):answer);
      }
      if(Number.isSafeInteger(material)&&material>0)
        samples[role].push({material,overhead:Math.max(0,usage.input-bodyTokens(material)),
          output:usage.output,answerBytes});
    }
  }
  return samples;
}

export function costPlan(a,task,plan,preferred,policy){
  const hist=a.db.isTransaction?sampleHistory(a,task):a.transaction(()=>sampleHistory(a,task),{preview:true});
  const samples=Object.fromEntries(Object.entries(hist).map(([k,h])=>[k,h.length]));
  const output=Object.fromEntries(Object.entries(hist).map(([k,h])=>[k,
    middle(h.map(v=>v.output),defaults[k][1])]));
  const candidateBytes=middle(hist.reader.map(row=>row.answerBytes).filter(Number.isSafeInteger),3*output.reader);
  const predict=(role,n)=>{
    const fixed=defaults[role][0];
    // A shorter revision no longer contains all the dense table/code tokens
    // in an old brief. Scale the observed residual down with the retained
    // bytes, never extrapolate it beyond the length that was observed.
    const adjustment=middle(hist[role].map(({overhead,material})=>
      (overhead-fixed)*Math.min(1,n/material)),0);
    // Relative to the default reader, including the shorter instructions.
    const extra=role==='reader'&&task.structured&&!samples.reader?24:0;
    return fixed+adjustment+extra+bodyTokens(n)+output[role];
  };
  const solo={calls:1,tokens:predict('solo',bytes(task.text))};
  const managed={calls:plan.plannedTurns,tokens:0,readerTokens:0,mainTokens:0,briefBytes:0};
  if(plan.plannedTurns){
    const branches=sections(task.text);
    const candidates=branches.map(({step,brief},i)=>{
      const ref=plan.reuseRefs[i];
      if(!ref)managed.readerTokens+=predict('reader',bytes(brief));
      // Use the actual serialized size on a hit. New answer sizes are unknown.
      const row=ref&&a.db.prepare("SELECT body FROM entries WHERE workspace=? AND ref=? AND kind='result'")
        .get(task.workspace,ref);
      const body=row&&Buffer.from(row.body).toString('utf8');
      const text=row?(task.structured?compactAnswer(body):body):'x'.repeat(Math.min(4800,candidateBytes));
      return {step,text};
    });
    let brief=JSON.stringify({task:task.text,candidates});
    if(task.incremental&&plan.reusedSteps.length){
      const approved=new Set(plan.reusedSteps.filter(step=>step!==task.requireSource));
      brief=incrementalReview({goal:task.text.slice(0,task.text.indexOf('\n【L】\n')+1),branches,candidates,
        approved,brief,contract:reviewContract(['L','R'],true),requireSource:task.requireSource}).brief;
    }
    managed.briefBytes=bytes(brief);
    managed.mainTokens=predict('main',managed.briefBytes);
    managed.tokens=managed.readerTokens+managed.mainTokens;
  }
  const result=(route,code,reason)=>({route,code,reason,solo,managed,samples,approximate:true,
    unit:'Estimated input + output tokens. Not a price quote or a limit.'});
  if(preferred==='archive'&&!managed.calls)
    return result('archive','replay','Inspect the existing receipt without starting a new turn.');
  if(!task.maxTurns)return result('blocked','budget','No new turn is authorized.');
  if(preferred==='native')return result('native','host','The host routing policy selects its native path.');
  const required=policy.requirePair||policy.requireArchive;
  if(managed.calls>task.maxTurns)
    return required?result('blocked','budget','The required review exceeds the turn budget.'):
      result('native','budget','Only the single turn fits the authorized budget.');
  if(required)return result('archive','required','The host requires an archived or independent review.');
  if(managed.tokens<solo.tokens)return result('archive','managed','The managed review has the lower token estimate.');
  return result('native','solo','The single turn has the lower or equal estimate.');
}
