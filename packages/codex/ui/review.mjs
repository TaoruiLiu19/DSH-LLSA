import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Archive, ID_PATTERN, ToolError } from '../leanlink/store.mjs';
import { noneSent } from '../leanlink/recovery-attempts.mjs';
import { previewQuick, quickReview, previewResume, resumeQuick, canDeliver } from '../leanlink/quick.mjs';
import { codeDialog, codeError } from './code.mjs';
import { listRecent, readRecent, formatRecent } from './history.mjs';
import { readTaskFile, validateText, maxBytes } from './input.mjs';
import { deadlineHint, providerHint } from './deadline.mjs';
import { checkIsolated } from '../leanlink/code-check.mjs';

const clean=text=>stripVTControlCharacters(text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Bidi_Control}]/gu,'');
const oneLine=value=>clean(String(value??'').split(/[\r\n\u0085\u2028\u2029]/u,1)[0]).trim();
const openArchive=()=>new Archive(process.env.CODEX_LEANLINK_HOME||join(homedir(),'.leanlink-codex'),process.env.CODEX_LEANLINK_WORKSPACE);
const runID=new RegExp(ID_PATTERN);

export function formatReceipt(r) {
  const lines = ['工作区 ' + r.workspace + '    工单 ' + r.run];
  if (r.replayed) lines.push('已取回原回执，本次没有调用模型。');
  if (r.historical) lines.push('这份回执属于旧记录，请按工单查看最新进度。');
  if (r.recovery) {
    if(r.recovery.kind==='restart')lines.push('原工单没有发出模型请求，本轮按确认预算重新审核。');
    else if(r.recovery.kind==='main')lines.push('沿用两份分审结果，仅恢复主审。');
    else lines.push('补缺记录保留了原分支 '+oneLine(r.recovery.kept)+'，未重复调用该审阅者。');
    if(r.recovery.previousUsageUnknown) lines.push('原工单部分用量无法确认。下方用量仅统计补缺流程。');
  } else if (r.reused?.length) lines.push('已复用验收过的分审结果  ' + r.reused.map(row=>row.step).join('、') + '。未重复调用这些审阅者。');
  if (r.historical && r.status==='reviewed' && !r.final) {
    lines.push('原验收依据已变更或无法重新核实，已隐藏汇总。');
  } else if (r.status === 'reviewed' || r.status === 'disputed') {
    if (r.status === 'disputed') lines.push('分审与汇总有分歧，未发布总结果。请核对原文和记录。');
    else {
      lines.push('', r.final, '');
      if (r.directKeys?.length && r.coverage?.complete) lines.push(r.copiedKeys?.length ?
        '已原样复制审核通过的字段 '+r.copiedKeys.map(oneLine).join('、')+'。' :
        '本轮未直接复制字段，主审生成了完整答案。');
      if (r.pair || r.calls?.length === 3) lines.push('以下验收的是分审答案，原题的判定请看上方汇总。');
    }
    lines.push(r.coverage.complete ? '全部验收通过' : '有未通过或待审项');
    for (const row of r.results) {
      lines.push((row.decision === 'accepted' ? '通过  ' : '退回  ') + row.step + '  ' + row.reason, row.ref);
      if (row.quote) lines.push('原文摘录  ' + row.quote);
    }
  } else {
    const rows=[...(r.results??[]),...(r.calls??[])];
    const failure=r.mainSetup ?? r.failure ?? rows.find(providerHint) ?? rows.find(row=>row.stage||row.error);
    const accountHint = new Map([
      ['identity','当前登录方式不符合要求，请在本机 Codex 使用 ChatGPT 账号登录。'],
      ['unavailable','未读取到登录账号，请核对本机 Codex 登录状态。'],
      ['transport','账号查询通信失败，请检查本机 Codex 连接。'],
      ['reconnect','本机 Codex 重连失败，请检查服务状态。'],
    ]).get(failure?.accountIssue);
    const stage = failure?.reason ?? failure?.stage ?? (r.reason==='partial' ? failure?.error : r.reason) ?? r.reason ?? r.status;
    const hint = new Map([
      ['account','无法确认 ChatGPT 账号，请检查本机 Codex 登录和网络。'],
      ['stopped','复核已取消或超时。'], ['cancelled','复核已取消。'],
      ['deadline','等待超时。已提交的请求仍可能产生费用。'],
      ['runtime','Codex 运行中断，未获得完整答复。'],
      ['partial','只收到部分分审结果，未发布总结果。'],
      ['invalid_vector','分审结果不符合整数列表要求，未予验收。'],
      ['review_failed','分审未完成。'], ['invalid_response','分审答复或用量无法核验。'],
      ['answer_too_long','分审答案超长，请缩短输出要求。'], ['input_too_long','汇总材料超长。'],
      ['stale','原工单已有更新。'], ['unconfirmed','正在处理或未能确认上次的结果。'],
      ['inference','未获得可核验的模型答复。'], ['tools','当前审阅环境无法隔离外部工具。'],
      ['UNVERIFIED_QUOTE','无法从对应分段中确认退回依据，未发布总结果。'],
    ]).get(stage);
    lines.push('本次复核未完成。' + (deadlineHint(failure) || providerHint(failure) || accountHint || hint || '请核对工单记录。'));
    if(r.mainSetup?.started===false)lines.push('两份分审已保留，主审请求尚未提交。');
    const restart=r.pair && r.reason==='failed' && noneSent({...r,status:'failed'});
    if(restart&&!r.historical)lines.push('两侧均未提交。可在原工单预览恢复，确认后才会发出新请求。');
    if(failure?.telemetry?.retries)lines.push('本轮连接重试 '+failure.telemetry.retries+' 次，未额外发起审核。');
    if(r.status==='incomplete'&&(!r.recovery||restart||r.mainSetup||rows.some(x=>x.started===false&&(x.error==='review_failed'||x.error==='skipped')))&&!r.historical&&
        (restart||r.reason==='partial'||(r.pair&&(r.mainSetup?.started===false||r.calls?.at(-1)?.step==='@main')&&['deadline','runtime','response_invalid'].includes(r.reason))))
      lines.push('可从菜单 7 按编号预览补缺，或在菜单 6 输入工单 ID '+oneLine(r.run)+'。');
    else lines.push('已保留工单。请先检查已有记录，避免重复扣费。');
  }
  const known=r.calls?.filter(c=>c.usage)??[];
  const unknown=r.status==='unconfirmed'||known.length<(r.calls?.length??0);
  if (unknown) lines.push('有用量无法确认。请勿直接重发，程序不会自动重试付费请求。');
  if (known.length) {
    const sum=k=>known.reduce((n,c)=>n+c.usage[k],0);
    lines.push('', (r.recovery?'补缺流程':'原任务')+(unknown?'已核对 ':'共 ') + known.length + ' 次模型调用。未命中输入 ' + (sum('input')-sum('cached')) +
      '，缓存输入 ' + sum('cached') + '，输出 ' + sum('output') + ' Token。');
  }
  return clean(lines.join('\n'));
}

function pressureHint({pressure}){
  if(!pressure)return '';
  if(pressure.busy)return '过载保护中，已有任务在执行，请稍后重新预览。';
  const wait=Math.ceil(pressure.retryAfterMs/1000);
  return '过载保护中，'+(wait?'预计等待 '+wait+' 秒后':'')+'串行执行。';
}

export function formatPlan(plan) {
  const why={
    replay:'找到同内容的工单，可直接取回。',
    sections:'没有两份可分别提交且大小合适的分段。',
    duplicate:'两段内容重复。',
    short:'至少一段较短，单人即可核对。',
    two_lists:'两段均有至少五条不同内容行和八十个字母、汉字或数字。',
    budget:'复用后双人流程仍会超出本次回合上限。',
  };
  const reuse=plan.pair&&plan.plannedTurns>0&&plan.plannedTurns<3?
    '可复用 '+(3-plan.plannedTurns)+' 份分审结果'+(plan.reusedSteps?.length?'（'+plan.reusedSteps.map(oneLine).join('、')+'）':'')+'。':'';
  const mode=plan.incremental?'增量主审，'+(plan.structured?'结构化分审。':'普通文本分审。'):'';
  const copy=plan.directKeys?.length?'仅在核验通过且符合条件时复制顶层字段 '+plan.directKeys.map(oneLine).join('、')+'。':'';
  return mode+copy+'预计'+(plan.pair?'双人分审加汇总':'单人复核')+'，新增最多 '+plan.plannedTurns+' 次模型调用。'+reuse+(why[plan.routeReason]??'')+pressureHint(plan);
}

function resumePreview(plan) {
  const summary=Array.from(oneLine(plan.summary));
  const lines=['工作区 '+oneLine(plan.workspace)+'    工单 '+oneLine(plan.run)];
  if(summary.length) lines.push('原工单摘要「'+summary.slice(0,80).join('')+(summary.length>80?'…':'')+'」');
  if(plan.kind==='restart')lines.push('原工单两侧都未提交，将按原材料重新发起双分审及主审。');
  else if(plan.kind==='main')lines.push('两份分审结果已完成，将重新核验引用，仅恢复主审。');
  else lines.push('保留分支 '+oneLine(plan.kept)+'，原缺失分支 '+oneLine(plan.missing)+'。');
  if(plan.pressure)lines.push(pressureHint(plan));
  const known=plan.previousKnownUsage;
  if(known)lines.push('原工单已核对输入 '+known.input+'（含缓存 '+known.cached+'），输出 '+known.output+' Token。');
  if(plan.previousUsageUnknown)lines.push('原工单部分用量无法确认，已提交的请求可能已计费。');
  lines.push(plan.plannedTurns===0?'已有补缺记录，仅取回执，新增 0 次模型调用。':
    plan.kind==='restart'?'确认后新增最多 3 次模型调用。':
    plan.kind==='main'?'仅重新汇总，新增最多 1 次模型调用。':
    '仅补缺失分支并重新汇总，新增最多 '+plan.plannedTurns+' 次模型调用。');
  return lines.join('\n');
}

// Run the same compulsory isolation proof as a code job with fixed
// smoke tests only. A preflight is never authorization for a later job.
async function checkEnvironment(check, signal, log){
  log('正在检查 Windows MXC，仅运行内置探针。不读取项目，不调用模型。');
  const checks=[];
  for(const [runtime,test] of [['Node.js','probe.mjs'],['Python','probe.py']]){
    if(signal.aborted)break;
    const result=await check({test,files:{[test]:''},preflight:true,signal});
    if(signal.aborted)break;
    const ok=result.ok===true && result.code==='PASS' && result.isolation==='mxc-required';
    checks.push({runtime,ok});
    log(runtime+' · '+(ok?'MXC 预检通过':'未能确认 MXC 隔离，该语言的代码任务会停止'));
  }
  const ok=checks.length===2 && checks.every(r=>r.ok);
  if(signal.aborted)log('检查已取消。');
  else if(!ok)log('若在受限终端内启动，请从 Windows 桌面直接打开 LeanLink.cmd 再选 9。仍失败时请检查 Codex 和对应运行时的安装。文本预览可单独使用。');
  return {status:signal.aborted?'cancelled':ok?'ready':'blocked',checks,newTurns:0};
}

export async function interactive({ input=process.stdin, log=console.log, review=quickReview, execute, check=checkIsolated,
  previewResume:preview=previewResume, resumeQuick:resume=resumeQuick }={}) {
  const io=createInterface({input,crlfDelay:Infinity,terminal:false});
  const controller=new AbortController();
  const stop=()=>{controller.abort();io.close();};
  process.once('SIGINT',stop);
  let archive;
  try {
    log('LeanLink  ·  Codex 复核与编程\n');
    const workspace=process.env.CODEX_LEANLINK_WORKSPACE??'quick';
    log('使用本机 Codex 账号额度，工单保存在本机。仅提交可以发送的材料。');
    log('回车或 5  自动选择单人或双人，先离线预览，确认后最多调用 3 次。');
    log('8  从文件导入并预览       7  看最近工单、用量或按编号补缺');
    log('1  单人复核，最多 1 次    2  双人分审加汇总，最多 3 次');
    log('3  增量复核，最多 2 次    6  按工单 ID 补缺或重启，最多 3 次');
    log('A  高级双审，选择分审格式和字段复用，先免费预览，最多 3 次');
    log('4  修复代码，写回前需确认    9  检查 Windows 代码隔离，不调用模型');
    log('输入 ? 查看示例。相同任务优先取回原回执。按 Ctrl+C 退出。');
    let pair, limited, auto, advanced, bytes=0;
    const lines=[];
    const feed=io[Symbol.asyncIterator]();
    const submit=async text=>{
      const size=validateText(text);
      if(controller.signal.aborted)return;
      if(advanced?.directKeys && (!/^【L】[ \t]*$/mu.test(text) || !/^【R】[ \t]*$/mu.test(text)))
        throw new ToolError('TEXT_INPUT','字段复制需要独占一行的【L】和【R】分段标题。未调用模型。');
      archive=openArchive();
      log('正在核对工单…');
      const task={text,pair,parallel:true,workspace,...(limited?{maxTurns:2}:{}),...(auto?{auto:true}:{}),...advanced};
      let expected;
      if(auto || advanced){
        expected=previewQuick(archive,task);
        if(advanced)task.maxTurns=expected.plannedTurns;
        log('本次题面 '+size.toLocaleString('en-US')+' 字节。'+formatPlan(expected));
        if(expected.plannedTurns){
          const serial=expected.pair&&expected.plannedTurns===3&&!expected.pressure?.serial;
          log('输入 /confirm 确认发送。'+(serial?'也可输入 /serial 确认串行分审。':'')+'其他输入取消。');
          const action=(await feed.next()).value;
          if(serial&&action==='/serial')task.parallel=false;
          else if(action!=='/confirm'){log('已取消，未调用模型。');return;}
        }
      }
      if(controller.signal.aborted)return;
      io.close();
      const result=await review(archive,task,{signal:controller.signal,expected});
      log(formatReceipt(result));
      return result;
    };
    for await(const line of feed) {
      if(pair===undefined){
        const mode=line.trim()||'5';
        if(mode==='?'||mode==='？'){
          log('先按回车，再粘贴问题。示例中的两份材料可独立复核。');
          log('把两段金额相加。\n【a】\n求第一天总额，收入 5 元和 10 元。\n【b】\n求第二天总额，收入 8 元和 7 元。\n/run');
          log('自动模式会把这道短题交给一人。指定双人请选择 2。选 1、2、3 时 /run 直接发送。');
          log('选 A 可固定双审并开启增量主审。若要原样复制 JSON 字段，请选 A 后再选 3，使用【L】和【R】。');
          log('请选择 1 至 9、A，或按回车开始。');
          continue;
        }
        if(mode==='9')return await checkEnvironment(check,controller.signal,log);
        if(mode==='4'){
          try{return await codeDialog(feed,{log,signal:controller.signal,execute});}
          catch(error){throw new ToolError('CODE_JOB',codeError(error));}
        }
        if(mode==='8'){
          log('粘贴本机 UTF-8 文件的绝对路径，支持 txt、md、csv、log、json。留空退出。');
          const raw=(await feed.next()).value;
          if(!raw?.trim()||controller.signal.aborted)return;
          const file=readTaskFile(raw);
          log('已读取 '+oneLine(file.name)+'，'+file.bytes+' 字节。确认后将发送全部正文。');
          log('输入一行要求，文件中已有要求可直接按回车。题面共限 24,000 字节。');
          const question=(await feed.next()).value;
          if(question===undefined)return;
          auto=true;
          pair=false;
          return await submit((question.trim()?question+'\n\n':'')+file.text);
        }
        if(mode==='6'||mode==='7'){
          let run;
          if(mode==='7'){
            archive=openArchive();
            const rows=listRecent(archive,workspace);
            log(formatRecent(rows));
            if(!rows.length)return;
            log('输入编号看回执，输入 r 加编号预览补缺（例如 r1）。留空退出。');
            while(true){
              const pick=(await feed.next()).value?.trim();
              if(!pick||controller.signal.aborted)return;
              const match=/^(r?)([1-9]\d?)$/iu.exec(pick);
              const row=match&&rows[Number(match[2])-1];
              if(!row){log('请输入列表中的编号，例如 1。');continue;}
              run=row.run;
              if(match[1])break;
              const receipt=readRecent(archive,workspace,run);
              log(formatReceipt(receipt));
              log('可继续输入编号，留空退出。');
            }
          }else{
            log('输入双人复核的工单 ID，按回车离线预览。留空退出。');
            run=(await feed.next()).value?.trim();
          }
          if(!run||controller.signal.aborted)return;
          if(!runID.test(run))throw new ToolError('INVALID_ARGUMENT','工单 ID 格式有误，请按原回执输入。');
          archive??=openArchive();
          const scope={workspace,run};
          const plan=preview(archive,scope);
          if(plan?.status!=='preview'||plan.run!==run||plan.workspace!==scope.workspace||
              !(plan.kind==='restart'?[0,3]:plan.kind==='main'?[0,1]:[0,2]).includes(plan.plannedTurns)||!plan.ticket)
            throw new ToolError('PLAN_CHANGED','补缺计划无法确认。未调用模型，请重新预览。');
          log(resumePreview(plan));
          let patient=false;
          if(plan.plannedTurns>0){
            const wait=process.env.CODEX_LEANLINK_RETRY_GRACE==='1'?'210 秒，遇到连续连接重试时最多 270 秒':'210 秒';
            log('输入 /confirm 确认补缺。若此前等待超时，可输入 /confirm patient 确认并将单次等待延长至 '+wait+'。其他输入取消。');
            const action=(await feed.next()).value;
            patient=action==='/confirm patient';
            if(!patient && action!=='/confirm'){log('已取消，未调用模型。');return;}
          }
          if(controller.signal.aborted)return;
          io.close();
          const result=await resume(archive,{...scope,maxTurns:plan.plannedTurns,ticket:plan.ticket},{signal:controller.signal,patient});
          log(formatReceipt(result));
          return result;
        }
        if(mode.toUpperCase()==='A'){
          log('高级双审 · 首次完整审核，修改时可复用未变的分审结果。');
          log('1  普通文本分审    2  结构化分审，保留核算依据和例外    3  结构化分审并复制 JSON 字段 L、R');
          log('选择 1、2 或 3。其他输入退出。');
          const choice=(await feed.next()).value?.trim();
          if(controller.signal.aborted || !['1','2','3'].includes(choice)){
            log('已取消，未调用模型。');
            return;
          }
          advanced={incremental:true,structured:choice!=='1',...(choice==='3'?{directKeys:['L','R']}:{})};
        }else if(!['1','2','3','5'].includes(mode)){log('请选择 1 至 9、A，或输入 ? 查看示例。');continue;}
        auto=mode==='5';
        pair=!!advanced || ['2','3'].includes(mode);
        limited=mode==='3';
        log('粘贴题面，最后另起一行输入 /run '+(auto||advanced?'预览。':'发送。'));
        if(advanced?.directKeys)
          log('先写汇总要求，最终 JSON 须保留顶层字段 L、R。用独占一行的【L】和【R】分隔两份材料，每侧要求 answer 只给完整 JSON 对象或数组。有例外或不符合条件时，由主审生成完整答案。');
        else if(pair||auto)log('先写汇总要求，再用独占一行的【a】和【b】分隔两份任务。各自写明问题和所需材料。');
      } else if(line==='/run'){
        if (!lines.length){log('请先输入问题和材料。');continue;}
        return await submit(lines.join('\n'));
      } else {
        bytes+=Buffer.byteLength(line)+Number(lines.length>0);
        if(bytes>maxBytes)throw new ToolError('TEXT_INPUT','题面超过 24,000 个 UTF-8 字节，请缩短或拆分材料。未调用模型。');
        lines.push(line);
      }
    }
  } finally {
    process.off('SIGINT',stop);
    io.close();
    archive?.close();
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const receipt=await interactive();
    if((receipt?.calls && !receipt.targets && !receipt.checks && !canDeliver(receipt)) || (receipt?.targets && receipt.status!=='applied') || (receipt?.checks && receipt.status!=='ready'))process.exitCode=2;
  }
  catch (error) {
    const messages=new Map([
      ['REVIEW_BUSY','过载保护中，请稍后重新预览。本次没有调用模型。'],
      ['RECOVERY_UNAVAILABLE','无法补缺。请核对工作区和工单 ID。支持确认未提交的原工单、保留一侧补缺或恢复未完成的主审。'],
      ['PLAN_CHANGED','预览后工单或调用计划发生变化，请重新预览。'],
      ['TURN_LIMIT','预计调用次数与可用上限不符。已停止，本次没有调用模型。请重新预览。'],
      ['INVALID_ARGUMENT','请检查题面和工单 ID。双人任务需要恰好两个不同的分段标题，例如单独一行的【a】和【b】，每段都要有内容。'],
      ['ARCHIVE_INTEGRITY','存档校验未通过。请先检查工单和原始记录。'],
    ]);
    console.error(messages.get(error?.code) ?? (error instanceof ToolError ? oneLine(error.message) :
      '无法完成复核。请检查本地 Codex 登录、工作区和工单记录。'));
    process.exitCode=1;
  }
}
