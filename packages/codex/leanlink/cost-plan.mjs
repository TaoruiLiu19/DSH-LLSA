/** Local, advisory estimates of total input + output tokens. No inference,
 * writes, or billing assumptions. A replay never starts a replacement job. */
import { incrementalReview, quickDigest } from './incremental-review.mjs';
import { tableWire, tableReview } from './table-wire.mjs';
import { dedupeBrief } from './context-dedupe.mjs';
import { reviewContract } from './quick.mjs';
import { currentCostSamples } from './branch-reuse.mjs';
import { compactAnswer, structuredCandidate, structuredReader } from './structured.mjs';

const bytes=s=>Buffer.byteLength(s,'utf8');
// Mixed Chinese, code and tables in the five-case Codex trials. Estimate
// fixed prompt overhead separately so a short turn is never treated as free.
const bodyTokens=n=>Math.ceil(n/3);
const defaults={reader:[480,160],main:[650,380],solo:[500,250]};
// Medians from 19 matching two-reader briefs across both 2026-12-15 runs.
// Exclude six-department hosts. Repack the old answers with today's layout.
// Replace defaults as soon as the workspace has its own reader history.
const v3Extra={input:21,output:59,wireBytes:141};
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

// Estimate historical overhead from the material the coordinator actually
// saw. Earlier versions nested the evidence in a string.
function priorBriefBytes(q,task){
  if(!q.pair)return bytes(task);
  if(q.table)return q.table.sentBytes;
  if(q.deduplication)return q.deduplication.sentBytes;
  if(q.aggregation?.sentBytes!==undefined)return q.aggregation.sentBytes;
  const candidates=q.results.map(({step,text})=>{
    if(q.communication?.layout==='separate')
      return structuredCandidate(step,text,q.readerRevision,{recovery:!!q.recovery});
    return {step,text:q.communication?.mode==='structured'?compactAnswer(text):text};
  });
  return bytes(JSON.stringify({task,candidates}));
}

function sampleHistory(a,{workspace,structured,count},directKeys){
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
        (q.pair&&(!!q.structured!==structured || JSON.stringify(q.directKeys)!==JSON.stringify(directKeys))))continue;
    const task=Buffer.from(row.body).toString('utf8');
    // Vector length participates in the original digest, even in archives
    // whose receipts did not store count. Never price prose from a vector.
    if(q.pair && quickDigest(task,true,q,count,q.incremental===true,q.requireSource,structured,q.directKeys)!==row.digest)continue;
    if(q.structured && q.readerRevision!==structuredReader.readerRevision)continue;
    eligible.push({q,task});
  }
  for(const {q,task} of currentCostSamples(a,eligible)){
    const branches=q.pair&&sections(task);
    if(q.pair&&!branches)continue;
    // Dense tables use a syntax estimate. Do not learn separators as
    // fixed prompt overhead and add them again on the next review.
    for(const {step,usage,error,table} of q.calls){
      if(table || (step==='@main' && q.table))continue;
      if(error||!usage||![usage.input,usage.output].every(n=>Number.isSafeInteger(n)&&n>0))continue;
      let role,material,answerBytes;
      if(step==='@main'){
        role=q.pair?'main':'solo';
        material=priorBriefBytes(q,task);
      }else{
        const branch=branches&&branches.find(b=>b.step===step);
        if(!branch)continue;
        role='reader';material=bytes(branch.brief);
        const answer=q.results.find(item=>item.step===step)?.text;
        // Forecast the complete encoded contribution, including evidence
        // fields and escapes, relative to the placeholder already in the brief.
        if(typeof answer==='string'){
          const item=structured?structuredCandidate(step,answer):{step,text:answer};
          answerBytes=bytes(JSON.stringify(item))-bytes(JSON.stringify({step,text:''}));
        }
      }
      if(Number.isSafeInteger(material)&&material>0)
        samples[role].push({material,overhead:Math.max(0,usage.input-bodyTokens(material)),
          output:usage.output,answerBytes});
    }
  }
  return samples;
}

export function costPlan(a,task,plan,preferred,policy,compact=true){
  const hist=a.db.isTransaction?sampleHistory(a,task,plan.directKeys):a.transaction(()=>sampleHistory(a,task,plan.directKeys),{preview:true});
  const samples=Object.fromEntries(Object.entries(hist).map(([k,h])=>[k,h.length]));
  const coldV3=task.structured && structuredReader.readerRevision===3 && !samples.reader;
  const output=Object.fromEntries(Object.entries(hist).map(([k,h])=>[k,
    middle(h.map(v=>v.output),defaults[k][1])]));
  const candidateBytes=middle(hist.reader.map(row=>row.answerBytes).filter(Number.isSafeInteger),
    3*output.reader+(coldV3?v3Extra.wireBytes:0));
  const predict=(role,n)=>{
    const fixed=defaults[role][0];
    // A shorter revision no longer contains all the dense table/code tokens
    // in an old brief. Scale the observed residual down with the retained
    // bytes, never extrapolate it beyond the length that was observed.
    const adjustment=middle(hist[role].map(({overhead,material})=>
      (overhead-fixed)*Math.min(1,n/material)),0);
    const extra=role==='reader'&&coldV3?v3Extra.input+v3Extra.output:0;
    return fixed+adjustment+extra+bodyTokens(n)+output[role];
  };
  const branches=sections(task.text);
  const dense=branches.reduce((sum,b)=>sum+tableWire(b.brief,{compact:false}).extraTokens,0);
  const solo={calls:1,tokens:predict('solo',bytes(task.text))+dense};
  const managed={calls:plan.plannedTurns,tokens:0,readerTokens:0,mainTokens:0,briefBytes:0};
  if(plan.plannedTurns){
    const candidates=branches.map(({step,brief},i)=>{
      const ref=plan.reuseRefs[i];
      if(!ref){
        const wire=tableWire(brief,{compact});
        managed.readerTokens+=predict('reader',bytes(wire.brief))+wire.extraTokens;
      }
      // Use the actual serialized size on a hit. New answer sizes are unknown.
      const row=ref&&a.db.prepare("SELECT body FROM entries WHERE workspace=? AND ref=? AND kind='result'")
        .get(task.workspace,ref);
      const body=row&&Buffer.from(row.body).toString('utf8');
      if(row&&task.structured)return structuredCandidate(step,body);
      return {step,text:row?body:'x'.repeat(Math.min(4800,candidateBytes))};
    });
    let brief=JSON.stringify({task:task.text,candidates});
    if(task.incremental&&plan.reusedSteps.length){
      const approved=new Set(plan.reusedSteps.filter(step=>step!==task.requireSource));
      brief=incrementalReview({goal:task.text.slice(0,task.text.indexOf('\n【L】\n')+1),branches,candidates,
        approved,brief,contract:reviewContract(['L','R'],true),requireSource:task.requireSource,structured:task.structured}).brief;
    }
    const csv=compact?tableReview(brief):{extraTokens:dense};
    managed.briefBytes=bytes(csv.savedBytes?csv.brief:dedupeBrief(brief).brief);
    managed.mainTokens=predict('main',managed.briefBytes)+csv.extraTokens;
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
