/** Optional integration boundary for two self-contained Codex text reviews.
 * The framework chooses its native path before opening an archive. No paid
 * work is inferred from prompt text, and errors never invoke a fallback. */
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Archive, ID_PATTERN, hasVisibleText, ToolError } from './store.mjs';
import { previewQuick, quickReview } from './quick.mjs';

const invalid=message=>{throw new ToolError('INVALID_ARGUMENT',message);};
export function pairRoute({recurring=false,verifiedCache=false,fresh=false,requireArchive=false}={}){
  if(![recurring,verifiedCache,fresh,requireArchive].every(v=>typeof v==='boolean'))invalid('Expected Boolean routing flags');
  if(fresh && requireArchive)invalid('Use a new, explicit job for a fresh archived review');
  if(requireArchive)return 'archive';
  if(fresh||verifiedCache||!recurring)return 'native';
  return 'archive';
}

function taskFor(workspace,{summary,left,right,shared='',count,parallel=true},maxTurns){
  // Separating the shared rule from the aggregation-only instruction matters:
  // shared input must invalidate both readers, even if the data is unchanged.
  if(![summary,left,right].every(hasVisibleText)||typeof shared!=='string'||
     [summary,left,right,shared].some(s=>/^【[A-Za-z0-9][A-Za-z0-9._-]{0,79}】[ \t]*\r?$/mu.test(s)))
    invalid('Supply a summary and two independent briefs without extra section markers');
  if(!Number.isInteger(maxTurns)||maxTurns<0||maxTurns>3)invalid('Supply a turn budget of 0 to 3');
  const section=s=>shared?JSON.stringify({shared,brief:s}):s;
  return {workspace,pair:true,count,parallel,maxTurns,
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
  const api={
    preview(input,{maxTurns=3}={}){
      return previewQuick(archive(),taskFor(workspace,input,maxTurns));
    },
    async run(input,{maxTurns,expected,signal}={}){
      signal?.throwIfAborted();
      const task=taskFor(workspace,input,maxTurns);
      const a=archive();
      ++active;
      try{
        const result=await quickReview(a,task,{expected,signal,review,patient});
        // A user may still inspect a historical receipt using Quick history.
        // An automatic consumer only gets a currently approved result.
        if(result.historical || result.status!=='reviewed'||!result.coverage?.complete){
          const {final,...rest}=result;
          return {...rest,deliverable:false};
        }
        return {...result,deliverable:true};
      }finally{--active;}
    },
    async dispatch(input,{native,maxTurns,nativeParallel=false,signal,...policy}={}){
      signal?.throwIfAborted();
      if(closed||typeof nativeParallel!=='boolean'||typeof native!=='function')
        invalid('Supply an open flow, a native callback and Boolean policy flags');
      if(pairRoute(policy)==='native')return native();
      const expected=api.preview(input,{maxTurns});
      // A parallel host can already overlap L and R. Only take over when a
      // whole stage disappears, or when the explicit budget rules out 3 calls.
      if(nativeParallel&&!policy.requireArchive&&maxTurns===3&&expected.plannedTurns>=2)return native();
      const result=await api.run(input,{maxTurns,expected,signal});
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
