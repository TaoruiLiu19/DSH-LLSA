// A wire view only. Keep the signed-in thread IDs, timing and counters in
// consult_runs. A repeat with compact=false can retrieve the full receipt.
export function chatReceipt(receipt) {
  if (!Array.isArray(receipt.results)) return receipt;
  const {results,...header}=receipt;
  const rows=results.map(({threadId,turnId,usage,timing,telemetry,model,effort,...data})=>data);
  const sameModel=results.every(r=>r.model===results[0].model&&r.effort===results[0].effort);
  if (sameModel && results[0]?.model) {
    header.model=results[0].model;
    header.effort=results[0].effort;
  } else {
    for (const [i,row] of rows.entries()) {
      if (results[i].model) row.model=results[i].model;
      if (results[i].effort) row.effort=results[i].effort;
    }
  }
  const active=results.filter(x=>x.started!==false&&!x.reusedFrom);
  const keys=['input','cached','output'];
  const counted=active.filter(x=>keys.every(k=>Number.isSafeInteger(x.usage?.[k])&&x.usage[k]>=0)
    &&x.usage.cached<=x.usage.input&&x.usage.input+x.usage.output>0);
  const totals=Object.fromEntries(keys.map(k=>[k,counted.reduce((n,r)=>n+r.usage[k],0)]));
  const safe=keys.every(k=>Number.isSafeInteger(totals[k]));
  const unknown=active.filter(r=>!counted.includes(r)).map(r=>r.step);
  const key=receipt.replayed?'originalUsage':'usage';
  const view={...header,results:rows,[key]:safe&&!unknown.length?totals:null};
  if(unknown.length){
    view.unknownUsageSteps=unknown;
    if(counted.length&&safe)view[receipt.replayed?'knownOriginalUsage':'knownUsage']=totals;
  }
  return view;
}
