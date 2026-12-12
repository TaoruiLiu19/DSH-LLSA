// A single-use handoff inside one open archive. Never persist authorization
// to skip an isolation probe, a candidate test or a publication check.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const testFailures=new Set(['TEST_FAILED','TIMEOUT','OUTPUT_LIMIT']);
const recent=new WeakMap();

export function handoff(archive,scope,check,now=()=>performance.now()){
  const key=createHash('sha256').update(JSON.stringify([
    scope,process.platform,process.execPath,process.cwd(),process.env.PATH,process.env.TEMP,
    process.env.TMP,process.env.SystemRoot,
  ])).digest('hex');
  return {
    clear(){recent.delete(archive);},
    keep(baseline,candidate=null){
      if(baseline.ok||baseline.code!=='TEST_FAILED')return;
      recent.set(archive,{key,check,candidate,time:now(),baseline:structuredClone(baseline)});
    },
    take(candidate=null){
      const entry=recent.get(archive);
      recent.delete(archive);
      if(!entry||entry.key!==key||entry.check!==check||entry.candidate!==candidate)return;
      const age=now()-entry.time;
      if(age<0||age>(candidate?120000:30000))return;
      return {...entry.baseline,reused:true,elapsedMs:0};
    },
  };
}

// Fixed waves cap the number of active interpreters. Join both processes
// before propagating an exception and preserve declaration order.
export async function pairs(items,work,finished){
  const results=[];
  for(let start=0; start<items.length; start+=2){
    const jobs=items.slice(start,start+2).map(async item=>work(item));
    const wave=await Promise.allSettled(jobs);
    const exception=wave.find(row=>row.status==='rejected');
    if(exception)throw exception.reason;
    results.push(...wave.map(row=>row.value));
    if(finished(results))break;
  }
  return results;
}

export function evaluator(snapshot,check,signal,stop){
  const {targets,context,test,acceptance}=snapshot;
  return async(data,mode='serial')=>{
    const start=performance.now();
    const preflight=mode==='probe';
    const files=preflight?[test]:[test,...acceptance];
    const one=async file=>{
      stop();
      const selection=Object.fromEntries([...targets,...context,file].map(k=>[k,data[k]]));
      const outcome=await check({files:selection,test:file,preflight,signal});
      stop();
      return {file,outcome};
    };
    const rows=[];
    if(mode==='candidate'||mode==='baseline'){
      // Before the first paid generation, a real failure in the public test
      // must not mask an unusable private test. Rechecks can still fail fast.
      rows.push(...await pairs(files,one,batch=>batch.some(r=>!r.outcome.ok &&
        (mode==='candidate'||!testFailures.has(r.outcome.code)))));
    }else{
      for(const file of files){
        const row=await one(file);
        rows.push(row);
        if(!row.outcome.ok)break;
      }
    }
    const chosen=rows.find(r=>!r.outcome.ok&&!testFailures.has(r.outcome.code))??
      rows.find(r=>!r.outcome.ok)??rows.at(-1);
    const tests=rows.map(({file,outcome})=>({file,code:outcome.code,elapsedMs:outcome.elapsedMs}));
    return {...chosen.outcome,file:chosen.file,tests,elapsedMs:Math.round(performance.now()-start)};
  };
}
