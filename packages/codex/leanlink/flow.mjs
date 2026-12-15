/** Optional integration boundary for two self-contained Codex text reviews.
 * The framework chooses its native path before opening an archive. No paid
 * work is inferred from prompt text, and errors never invoke a fallback. */
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Archive, ID_PATTERN, hasVisibleText, ToolError } from './store.mjs';
import { previewQuick, quickReview, chooseExistingFormat } from './quick.mjs';
import { costPlan } from './cost-plan.mjs';
import { rowSnapshot } from './row-totals.mjs';
export { createRowTotals } from './row-totals.mjs';

const invalid=message=>{throw new ToolError('INVALID_ARGUMENT',message);};
export function pairRoute({recurring=false,verifiedCache=false,fresh=false,requireArchive=false,requirePair=false}={}){
  if(![recurring,verifiedCache,fresh,requireArchive,requirePair].every(v=>typeof v==='boolean'))invalid('Expected Boolean routing flags');
  if(fresh && (requireArchive||requirePair))invalid('Use a new, explicit job for a fresh archived review');
  if(requireArchive||requirePair)return 'archive';
  if(fresh||verifiedCache||!recurring)return 'native';
  return 'archive';
}

function taskFor(workspace,{summary,left,right,shared='',count,parallel=true,incremental=false,requireSource,structured=false},maxTurns){
  // Separating the shared rule from the aggregation-only instruction matters:
  // shared input must invalidate both readers, even if the data is unchanged.
  if(![summary,left,right].every(hasVisibleText)||typeof shared!=='string'||
     [summary,left,right,shared].some(s=>/^【[A-Za-z0-9][A-Za-z0-9._-]{0,79}】[ \t]*\r?$/mu.test(s)))
    invalid('Supply a summary and two independent briefs without extra section markers');
  if(!Number.isInteger(maxTurns)||maxTurns<0||maxTurns>3)invalid('Supply a turn budget of 0 to 3');
  if(typeof structured!=='boolean')invalid('Expected a Boolean structured option');
  const section=s=>shared?JSON.stringify({shared,brief:s}):s;
  return {workspace,pair:true,count,parallel,maxTurns,incremental,requireSource,structured,
    text:summary+'\n【L】\n'+section(left)+'\n【R】\n'+section(right)};
}

export function createPairFlow({workspace,home=process.env.CODEX_LEANLINK_HOME||join(homedir(),'.leanlink-codex'),
  localWal,review,patient=false}={}){
  if(typeof patient!=='boolean')invalid('Expected a Boolean patient option');
  if(typeof workspace!=='string'||!new RegExp(ID_PATTERN).test(workspace))invalid('Supply a stable workspace ID');
  const pin=process.env.CODEX_LEANLINK_WORKSPACE;
  if(pin!==undefined&&pin!==workspace)throw new ToolError('SCOPE_MISMATCH','Use the pinned workspace');
  let db,closed=false,active=0;
  function archive(){
    if(closed)invalid('Flow closed');
    return db??=new Archive(home,workspace,undefined,{localWal});
  }
  // Only the host can opt in. Compare two local previews, never two paid runs.
  // Bind the chosen task to Quick's normal digest and reuse checks.
  function select(input,maxTurns,preferred='archive',policy={}){
    if(input.structured!=='auto')return {task:taskFor(workspace,input,maxTurns)};
    const plain=taskFor(workspace,{...input,structured:false},maxTurns);
    if(plain.count!==undefined)return {task:plain,format:{selected:'vector'}};
    const a=archive();
    function option(task){
      const plan=previewQuick(a,{...task,maxTurns:3});
      const cost=costPlan(a,task,plan,preferred,policy);
      const {calls,tokens}=cost.managed;
      return {task,plan,cost,quote:{calls,tokens}};
    }
    return a.transaction(()=>{
      const left=option(plain),right=option({...plain,structured:true});
      const text=left.quote,structured=right.quote;
      // An existing receipt (even an incomplete one) must not be bypassed by
      // changing format. Otherwise do not add calls for a speculative saving.
      const choose=!text.calls && !structured.calls
        ? chooseExistingFormat(a,plain,right.task)==='structured'
        : text.calls>0 && structured.calls<=text.calls &&
          (structured.tokens<text.tokens || (text.calls>maxTurns && structured.calls<=maxTurns));
      const {task,plan,cost}=choose?right:left;
      return {task,plan,cost,format:{selected:choose?'structured':'text',text,structured}};
    },{preview:true});
  }
  const api={
    preview(input,{maxTurns=3}={}){
      const {task,format,plan:priced}=select(rowSnapshot(input).input,maxTurns);
      // An unrestricted forecast may exceed the host budget. Preserve
      // Quick's normal limit error in that case, even with a format choice.
      const plan=priced?.plannedTurns<=maxTurns ? priced : previewQuick(archive(),task);
      return format?{...plan,format}:plan;
    },
    // Local comparison only. Inspect an unrestricted plan without reserving
    // calls, then apply the caller's actual budget to each option.
    estimate(input,{maxTurns=3,...policy}={}){
      const preferred=pairRoute(policy);
      const {task,format,plan:priced,cost}=select(rowSnapshot(input).input,maxTurns,preferred,policy);
      const a=archive();
      const plan=priced??previewQuick(a,{...task,maxTurns:3});
      return {...plan,...(format?{format}:{}),cost:cost??costPlan(a,task,plan,preferred,policy)};
    },
    async run(input,{maxTurns,expected,signal}={}){
      signal?.throwIfAborted();
      const snapshot=rowSnapshot(input);
      const {task,format}=select(snapshot.input,maxTurns);
      const a=archive();
      ++active;
      try{
        const receipt=await quickReview(a,task,{expected,signal,review,patient,isCurrent:snapshot.isCurrent});
        const result=format?{...receipt,format}:receipt;
        // Even a zero-turn replay can yield while the host applies an edit.
        if(snapshot.isCurrent && !snapshot.isCurrent()){
          const {final,...rest}=result;
          return {...rest,historical:true,deliverable:false,reason:'stale'};
        }
        // A user may still inspect a historical receipt using Quick history.
        // An automatic consumer only gets a currently approved result.
        if(result.historical || result.status!=='reviewed'||!result.coverage?.complete){
          const {final,...rest}=result;
          return {...rest,deliverable:false};
        }
        return {...result,deliverable:true};
      }finally{--active;}
    },
    async dispatch(input,{native,maxTurns,nativeParallel=false,signal,autoCost=false,...policy}={}){
      signal?.throwIfAborted();
      if(closed||typeof autoCost!=='boolean'||typeof nativeParallel!=='boolean'||typeof native!=='function')
        invalid('Supply an open flow, a native callback and Boolean policy flags');
      // Opting in certifies that the native callback can solve this task in
      // one comparable turn. Neither task text nor the estimate grants budget.
      if(autoCost && (!Number.isInteger(maxTurns)||maxTurns<0||maxTurns>3))
        invalid('Supply a turn budget of 0 to 3');
      const bound=rowSnapshot(input);
      function checkSource(){
        if(bound.isCurrent && !bound.isCurrent())throw new ToolError('PLAN_CHANGED','Group totals changed. Preview the updated task.');
      }
      async function host(){
        if(!bound.isCurrent)return native();
        const output=await native(bound.input);
        checkSource();
        return output;
      }
      if(pairRoute(policy)==='native'){
        if(autoCost&&!maxTurns)throw new ToolError('TURN_LIMIT','No native turn authorized');
        return host();
      }
      const expected=autoCost?api.estimate(input,{...policy,maxTurns}):api.preview(input,{maxTurns});
      if(autoCost){
        if(expected.cost.route==='blocked')throw new ToolError('TURN_LIMIT',expected.cost.reason);
        if(expected.cost.route==='native')return host();
      }
      // A parallel host can already overlap L and R. Only take over when a
      // whole stage disappears, or when the explicit budget rules out 3 calls.
      if(!autoCost&&nativeParallel&&!policy.requireArchive&&!policy.requirePair&&maxTurns===3&&expected.plannedTurns>=2)return host();
      const result=await api.run(input,{maxTurns,expected,signal});
      checkSource();
      if(!result.deliverable)throw new ToolError('NOT_APPROVED','Check the receipt for '+result.run);
      return result.final;
    },
    close(){
      if(active)invalid('Wait for active reviews to finish');
      if(!closed)db?.close();
      closed=true;
    },
  };
  return api;
}

// Private line protocol for pair_flow.py. Never register this as an MCP tool.
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href && process.argv[2]==='--stdio'){
  const flow=createPairFlow({workspace:process.argv[3],patient:process.argv[4]==='--patient'});
  const input=createInterface({input:process.stdin,terminal:false,crlfDelay:Infinity});
  const controller=new AbortController();
  process.once('SIGINT',()=>{controller.abort();input.close();});
  try{
    for await(const line of input){
      let response;
      try{
        const req=JSON.parse(line);
        if(req.action==='preview')response=flow.preview(req.input,{maxTurns:req.maxTurns});
        else if(req.action==='estimate')response=flow.estimate(req.input,{...req.policy,maxTurns:req.maxTurns});
        else if(req.action==='run'){
          if(req.expected!==undefined && req.expected?.status!=='preview')invalid('Invalid preview');
          response=await flow.run(req.input,{maxTurns:req.maxTurns,expected:req.expected,signal:controller.signal});
        }else invalid('Unknown action');
      }catch(error){
        response={error:error instanceof ToolError?error.code:'LOCAL_FAILURE'};
      }
      process.stdout.write(JSON.stringify(response)+'\n');
    }
  }finally{flow.close();}
}
