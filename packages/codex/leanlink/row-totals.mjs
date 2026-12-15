// Local, normalized rows only. The host owns filtering, currency, versions
// and duplicate resolution. A branch may depend only on group sums/counts.
import {ToolError,hasVisibleText} from './store.mjs';

const invalid=message=>{throw new ToolError('INVALID_ARGUMENT',message)};
function key(s){
  if(!hasVisibleText(s)||!s.isWellFormed())invalid('Expected a nonempty row ID or group');
  return s;
}

// Only handles issued by this module can resolve to a live local table.
// Plain strings remain immutable snapshots and JSON input cannot provide code.
const bindings=new WeakMap();
export function rowSnapshot(input){
  const left=bindings.get(input?.left),right=bindings.get(input?.right);
  if(!left && !right)return {input};
  const snapshot=Object.freeze({...input,left:left?left():input.left,right:right?right():input.right});
  return {input:snapshot,isCurrent:()=> (!left || left()===snapshot.left) && (!right || right()===snapshot.right)};
}

export function createRowTotals(initial=[]){
  const rows=new Map(),groups=new Map();

  function apply(batch){
    if(!batch || typeof batch!=='object' || Array.isArray(batch) ||
       Object.keys(batch).some(k=>k!=='upsert'&&k!=='remove'))invalid('Use upsert and remove');
    const {upsert=[],remove=[]}=batch;
    if(!Array.isArray(upsert)||!Array.isArray(remove))invalid('Supply row and ID lists');
    const pending=new Map(),dirty=new Map();
    // Do not modify the table until the entire batch, including totals, is valid.
    for(const r of upsert){
      if(!r || Object.keys(r).length!==3 || !['id','group','amount'].every(k=>Object.hasOwn(r,k)) ||
         !Number.isSafeInteger(r.amount))invalid('Each row needs id, group and a safe integer amount');
      const id=key(r.id);
      if(pending.has(id))invalid('Duplicate row ID');
      pending.set(id,{group:key(r.group),amount:r.amount});
    }
    for(const id of remove){
      if(pending.has(key(id))||!rows.has(id))invalid('Conflicting or missing row ID');
      pending.set(id,null);
    }
    function add({group,amount},sign){
      const g=dirty.get(group)??groups.get(group)??{total:0n,count:0};
      dirty.set(group,{total:g.total+BigInt(sign)*BigInt(amount),count:g.count+sign});
    }
    for(const [id,next] of pending){
      const previous=rows.get(id);
      if(previous && next && previous.group===next.group && previous.amount===next.amount){
        pending.delete(id);
        continue;
      }
      if(previous)add(previous,-1);
      if(next)add(next,1);
    }
    for(const g of dirty.values()){
      if(!Number.isSafeInteger(Number(g.total)))invalid('Unsafe group total');
    }
    for(const [id,row] of pending)row?rows.set(id,row):rows.delete(id);
    for(const [group,g] of dirty)g.count?groups.set(group,g):groups.delete(group);
    return {changedRows:pending.size,affectedGroups:[...dirty.keys()].sort()};
  }

  function selected(scope){
    if(scope===undefined)return;
    if(!Array.isArray(scope))invalid('Expected a list of group names');
    return [...new Set(Array.from(scope,key))].sort();
  }
  function project(keys){
    return (keys??[...groups.keys()].sort()).map(group=>{
      const g=groups.get(group);
      return {group,total:g?Number(g.total):0,count:g?.count??0};
    });
  }
  function totals(scope){return project(selected(scope))}
  function reader(question,scope){
    if(!hasVisibleText(question)||!question.isWellFormed())invalid('Supply an aggregation question');
    // Stable content is the dependency key. No unrelated rows, global version
    // or timestamp should invalidate an independently verifiable section.
    const keys=selected(scope);
    return ()=>JSON.stringify({question,groupTotals:project(keys)});
  }
  function brief(question,scope){return reader(question,scope)()}
  function branch(question,scope){
    const handle=Object.freeze(Object.create(null));
    bindings.set(handle,reader(question,scope));
    return handle;
  }
  apply({upsert:initial});
  return {apply,totals,brief,branch};
}
