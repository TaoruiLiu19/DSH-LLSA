// Optional MCP route to the managed coordinator. A model can request a
// preview, but only the MCP client's form response can authorize a paid run.
import { randomBytes } from 'node:crypto';
import { sanitizeTelemetry } from '../continuation/provider-code.mjs';
import { createPairFlow } from './flow.mjs';
import { previewResume, resumeQuick } from './quick.mjs';
import { managedArgs } from './tools.mjs';
import { hasVisibleText, ToolError } from './store.mjs';

const fail = (code, message) => { throw new ToolError(code, message); };
const bool = {type:'boolean', title:'确认使用本次列明的 Codex 额度', default:false};
function fallback({task,plan}) {
  return '客户端不支持原生额度确认，未派工。可在支持表单的 Codex 中重新预览，或'+
    (task ? '在本地用 PairFlow。输入沿用原任务，将 format 改为 structured='+JSON.stringify(task.structured)+
      '，将 serial 改为 parallel='+task.parallel+'。用 plan = flow.preview(input) 预览，批准后用 flow.run(input, {expected: plan, maxTurns: plan.plannedTurns})。'
      : '在本地运行 node leanlink/quick.mjs --workspace '+plan.workspace+' --resume '+plan.run+
        ' --preview。只有获准后才能将 --preview 改为 --ticket <预览票据> --max-turns <预览次数>。');
}
const changed = () => fail('PLAN_CHANGED', 'Reopen the preview in this connection. No new turns started.');

function asInput({format = 'auto', serial = false, ...input}) {
  return {...input, structured:format === 'auto' ? 'auto' : format === 'structured', parallel:!serial};
}

// Never expose thread IDs, raw branch answers, recovery tokens or raw RPC messages.
function compact(r) {
  const {workspace,run,inputVersion,throughSeq,status,historical,newTurns,reason,replayed,coverage,copiedKeys} = r;
  const deliverable = r.pair === true && status === 'reviewed' && !historical && coverage?.complete === true &&
    r.deliverable !== false && hasVisibleText(r.final);
  const totals = {input:0,cached:0,output:0}, unknown = [];
  const calls = Array.isArray(r.calls) ? r.calls : [];
  for (const {step,usage} of calls) {
    if (!usage || !Object.keys(totals).every(k => Number.isSafeInteger(usage[k]) && usage[k] >= 0) ||
        usage.cached > usage.input || usage.input + usage.output === 0) unknown.push(step);
    else for (const k of Object.keys(totals)) totals[k] += usage[k];
  }
  const complete = !unknown.length && status !== 'unconfirmed' && Object.values(totals).every(Number.isSafeInteger);
  const failed = [...(r.results ?? []), ...calls].find(x => x.error && x.error !== 'skipped') ?? r.mainSetup ?? r.failure;
  return {workspace,run,inputVersion,throughSeq,status,historical,reason,replayed,newTurns,deliverable,
    ...(deliverable ? {final:r.final} : {}), coverage, copiedKeys, reused:r.reused?.map(x => x.step),
    results:r.results?.map(({step,ref,decision,reason,quote})=>({step,ref,decision,reason,quote})),
    [replayed ? 'originalUsage' : 'usage']:complete ? totals : null,
    ...(!complete && calls.length>unknown.length && Object.values(totals).every(Number.isSafeInteger)
      ? {[replayed ? 'knownOriginalUsage' : 'knownUsage']:totals} : {}),
    ...(unknown.length ? {unknownUsageSteps:unknown} : {}),
    ...(r.recovery ? {previousUsageUnknown:r.recovery.previousUsageUnknown,previousKnownUsage:r.recovery.previousKnownUsage} : {}),
    ...(failed ? {failure:{step:failed.step,stage:failed.stage,reason:failed.reason,accountIssue:failed.accountIssue,
      accepted:failed.accepted,deadlineStage:failed.deadlineStage,providerCode:failed.providerCode,httpStatus:failed.httpStatus,
      telemetry:sanitizeTelemetry(failed.telemetry)}} : {})};
}

function budgetForm({plan,task}) {
  const {workspace,run,model='gpt-6.2-sol',effort='medium',plannedTurns,previousUsageUnknown}=plan;
  const action = task ? '双分审及主审' : '恢复审核';
  const estimate = plan.cost?.managed?.tokens;
  const cost = Number.isSafeInteger(estimate) ? '预计 '+estimate+' tokens，实际用量可能不同。' : '';
  const warning = previousUsageUnknown ? '上次有用量未知的调用，补审可能重复计费。' : '';
  return {mode:'form',message:'LeanLink '+action+'，工作区 '+workspace+'，工单 '+run+'。'+
    '使用 '+model+'（'+effort+'），最多新增 '+plannedTurns+' 次模型调用。'+cost+warning+'是否同意？',
    requestedSchema:{type:'object',properties:{approve:bool},required:['approve']}};
}

export function createManagedPair(archive, {home,review,now=Date.now}={}) {
  // Tickets are local to one stdio connection. Keep the complete task out
  // of the model's follow-up call and limit the lifetime of its cached input.
  const tickets = new Map();
  const open = workspace => createPairFlow({workspace,home,review});
  function execute({plan,task},signal) {
    const maxTurns = plan.plannedTurns;
    if (task) {
      const flow = open(plan.workspace);
      return flow.run(task,{expected:plan,maxTurns,signal}).then(compact).finally(()=>flow.close());
    }
    const {workspace,run,inputVersion,ticket}=plan;
    return resumeQuick(archive,{workspace,run,inputVersion,ticket,maxTurns},{signal,review}).then(compact);
  }
  function prepare(args,canConfirm) {
    const {workspace,action,input,run,ticket,maxTurns} = managedArgs(args);
    archive.scope(workspace);
    for (const [id,v] of tickets) if (v.expires <= now()) tickets.delete(id);
    if (action === 'confirm') {
      const item=tickets.get(ticket);
      if (!item || item.plan.workspace !== workspace) changed();
      if (maxTurns !== item.plan.plannedTurns) fail('TURN_LIMIT','Use the exact preview budget');
      tickets.delete(ticket);
      if (!canConfirm) return {response:{status:'unavailable',newTurns:0,message:fallback(item)}};
      let used=false;
      return {form:budgetForm(item),unavailable:()=>({status:'unavailable',newTurns:0,message:fallback(item)}), approved(selection,signal) {
        if (used || item.expires <= now()) changed();
        used=true;
        if (selection?.action !== 'accept' || selection.content?.approve !== true ||
            Object.keys(selection.content).length !== 1)
          return {status:'cancelled',newTurns:0};
        const deadline=AbortSignal.timeout(20_000+maxTurns*110_000);
        return execute(item,signal?AbortSignal.any([signal,deadline]):deadline);
      }};
    }
    let task,plan;
    if(action === 'preview') {
      task=asInput(input);
      const flow=open(workspace);
      try { plan=flow.estimate(task,{maxTurns:3,requirePair:true}); }
      finally { flow.close(); }
    } else plan=previewResume(archive,{workspace,run,inputVersion:1});
    const {plannedTurns,missing,kind,previousUsageUnknown,previousKnownUsage,reusedSteps,pressure}=plan;
    if (plannedTurns===0) return {replay:signal=>execute({plan,task},signal)};
    if (!Number.isInteger(plannedTurns) || plannedTurns<1 || plannedTurns>3) changed();
    const response = {workspace,run:plan.run,status:'preview',newTurns:0,plannedTurns,
      missing,kind,previousUsageUnknown,previousKnownUsage,reusedSteps,pressure,
      format:plan.format?.selected,estimatedTokens:plan.cost?.managed.tokens,directKeys:plan.directKeys};
    if(!canConfirm) return {response:{...response,confirmation:'unavailable',message:fallback({plan,task})}};
    const id=randomBytes(32).toString('hex');
    if(tickets.size>=8)tickets.delete(tickets.keys().next().value);
    tickets.set(id,{plan,task,expires:now()+10*60_000});
    return {response:{...response,ticket:id}};
  }
  return {prepare};
}
