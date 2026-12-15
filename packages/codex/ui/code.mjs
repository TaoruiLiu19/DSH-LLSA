import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Archive, ToolError, hasVisibleText } from '../leanlink/store.mjs';
import { runCode, codeHistory } from '../leanlink/code.mjs';
import { deadlineHint, providerHint } from './deadline.mjs';

const archiveForUser=()=>new Archive(process.env.CODEX_LEANLINK_HOME||join(homedir(),'.leanlink-codex'),process.env.CODEX_LEANLINK_WORKSPACE);
const clean=text=>text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,'');
const maxLocalTests=4;
const unquotePath=text=>text.trim().replace(/^(["'])(.*)\1$/u,'$2').replace(/^“(.*)”$/u,'$1');
const relativePath=text=>unquotePath(text).replace(/^\.[\\/]/u,'');
const pathKey=name=>name.replaceAll('\\','/').normalize('NFC').toLowerCase();
const hasGaps=r=>!!r.coverageGaps?.length;
const messages={
  'REVIEW_BUSY':'过载保护中，请稍后重新预览。本次没有调用模型。',
  'PROJECT_CONFLICT':'文件有变动，请保留外部修改并重新核对。',
  'PROJECT_IO':'无法读取或暂存，请核对文件、目录和写入权限。',
  'INVALID_PROJECT':'请检查路径、文件类型及重名，不能选择链接或越界文件。',
  'CONTEXT_LIMIT':'材料过长。请减少只读文件，编码后的请求最多 32,768 字节。',
  'INVALID_TASK':'需求不能为空，最多 8,192 字节。',
  'ROLLBACK_FAILED':'未能完整恢复。停止继续操作，请检查每个目标文件和本地备份。',
  'JOB_CONFLICT':'工单已变动，请重新查看原记录。',
  'ABORTED':'已停止，请重新查看工单确认状态。',
  'RECHECK_REQUIRED':'本地测试已增加，请重新检查候选。',
  'COVERAGE_GAP':'测试未覆盖所有改动，已阻止写回。请添加独立回归测试后再次验证。',
};
export function codeError(e){
  return e instanceof ToolError ? (messages[e.code]??e.message) : '本地编程操作失败。请先核对工单和文件状态。';
}
const stateNames={candidate:'已生成，等待审阅',applied:'已通过测试并写回',verified:'复测通过，尚未写回',
  failed:'未完成',blocked:'运行环境或测试未就绪',not_reproduced:'原代码也能通过，请加强测试',
  not_started:'未启动模型，可重新提交',reproduced:'原测试失败已复现',
  rejected:'候选未通过，原文件保留',generating:'生成尚未确认',repairing:'修复尚未确认',publishing:'写回尚未确认，请先核对目录'};
export function describeCode(r) {
  // A newly supplied local test invalidates the previous verdict on reopening.
  const pending=r.status==='candidate'&&!!r.check;
  const status=pending?'本地测试已增加，请用 /check 重新验证候选':
    r.status==='verified'&&hasGaps(r)?'测试未覆盖所有改动，已阻止写回':stateNames[r.status]??r.status;
  const step=r.probe&&!r.probe.ok?'probe':pending?null:r.check?'check':r.baseline?'baseline':null;
  const label={probe:'预检',check:'候选测试',baseline:'原版测试'};
  const detail=r[step];
  const isolation=detail?.code==='ISOLATION'||detail?.detail==='ISOLATION';
  const line=[status,step&&label[step],detail?.file??detail?.tests?.at(-1)?.file,detail?.code,detail?.detail,deadlineHint(r.failure)||providerHint(r.failure)||r.reason,
    detail?.code==='TEST_SYNTAX'&&'这份测试文件有语法错误。请先修正测试再复核。',
    r.reason==='stale'&&'预检期间文件已变化或无法核对，未提交本次请求。请重新预览。',
    isolation&&'无法确认 Windows MXC 隔离，已停止。请从桌面直接打开 LeanLink.cmd，选 9 检查隔离环境。'].filter(Boolean).join('　');
  const tokens=r.calls.some(c=>!c.usage)||['generating','repairing'].includes(r.status)
    ? '用量未确认' : '工单累计 '+r.calls.reduce((n,c)=>n+c.usage.input+c.usage.output,0)+' Token';
  const warning=!pending&&hasGaps(r)?[
    '单独撤回以下任一文件的改动后，现有测试仍能通过。',
    ...r.coverageGaps.map(g=>'  '+g.name),
    r.acceptance?.length>=maxLocalTests?'本地测试已满 4 个，不能替换或移除。请保留原文件，重新规划测试。新工单可能再次计费。':
      '请准备能识别这些改动的独立回归测试，用 /test 添加并复测，不调用模型。',
  ].join('\n'):'';
  return clean([r.workspace+' / '+r.run,line,warning,'本次新增 '+r.newTurns+' 个回合，'+tokens].filter(Boolean).join('\n'));
}

export async function codeDialog(feed,{log,signal,execute=runCode}){
  const next=async prompt=>{
    log(prompt);
    const part=await feed.next();
    if(part.done||signal?.aborted)throw new ToolError('ABORTED','Cancelled');
    return part.value.trim();
  };
  const selected=new Set();
  const list=async (prompt,limit,optional=false)=>{
    while(true){
      const text=await next(prompt);
      if(!text&&optional)return [];
      // Never drop empty entries. The first test is public, all others are private.
      const paths=text.split('|').map(relativePath);
      const keys=paths.map(pathKey);
      if(paths.some(name=>!name))log('路径不能为空。请检查 | 两侧的文件名，重新输入这一行。');
      else if(paths.length>limit)log('这一行最多填写 '+limit+' 个文件，请重新输入。');
      else if(new Set(keys).size!==keys.length||keys.some(key=>selected.has(key)))log('文件重复。目标、测试和只读依赖不能重名，请重新输入这一行。');
      else{
        for(const key of keys)selected.add(key);
        return paths;
      }
    }
  };
  log('只选择可信项目。测试应能重现原错误，成功时最后一行输出 PASS。');
  let root=unquotePath(await next('项目绝对路径，可直接粘贴带引号的目录'));
  while(!root)root=unquotePath(await next('项目目录不能为空，请重新输入绝对路径。'));
  log('以下文件请填项目内的相对路径，多项用 | 分开。所有文件须同为 .mjs 或 .py。');
  const targets=await list('需修改的文件，1 至 8 个',8);
  const [test,...acceptance]=await list('第一项是发给 Codex 的公开测试。可用 | 追加最多 4 个仅在本地执行的测试。',1+maxLocalTests);
  const context=await list('发给 Codex 的只读依赖，最多 16 个。没有则回车',16,true);
  let task=await next('简述修复要求');
  while(!hasVisibleText(task))task=await next('修复要求不能为空，请重新输入。');
  const params={root,targets,test,context,task,acceptance};
  const a=archiveForUser();
  try {
    let receipt;
    const perform=async action=>execute(a,params,{signal,action,candidate:receipt?.candidate,expectedInput:receipt?.input});
    receipt=await perform('preview');
    if(receipt.status==='new'||receipt.status==='not_started'){
      log('工单 '+receipt.run);
      log(clean('将向 Codex 发送需求和以下文件，共 '+receipt.bytes+' 字节。\n'+
        ['修改目标  '+targets.join('、'),context.length&&'只读依赖  '+context.join('、'),'公开测试  '+test].filter(Boolean).join('\n')));
      if(acceptance.length)log('另有 '+acceptance.length+' 个本地测试，不发送给 Codex。');
      if(await next('仅在受限环境且信任原项目时输入 /run。先运行原版测试，复现后调用模型一次。其他输入退出。')!=='/run'){
        log('已取消，本次未运行测试或调用模型。');
        return;
      }
      receipt=await perform('baseline');
      if(receipt.status!=='reproduced'){log(describeCode(receipt));return receipt;}
      log('生成中…');
      receipt=await perform('generate');
      log(describeCode(receipt));
    }else log(describeCode(receipt));
    let viewed;
    while(receipt.probe?.ok!==false&&receipt.candidate&&['candidate','verified','rejected','blocked'].includes(receipt.status)){
      if(viewed!==receipt.candidate){
        const view=await perform('show');
        if(view.candidate!==receipt.candidate||!view.changes)throw new ToolError('JOB_CONFLICT','Changed');
        for(const [name,body] of Object.entries(view.changes))log(clean('── '+name+' ──\n'+body));
        log('以上为候选源码。仅在已审阅代码且运行环境受限时继续。');
        viewed=receipt.candidate;
      }
      const repair=receipt.status==='rejected'&&receipt.calls.length===1;
      const write=receipt.status==='verified'&&!hasGaps(receipt);
      const addTest=params.acceptance.length<maxLocalTests;
      const cmd=await next([
        '/check 复测现有测试。',
        addTest&&'/test 添加一个可信的本地测试并复测。',
        write&&'/apply 复测后写回。',
        repair&&'/repair 发送候选、原需求、只读依赖、公开测试和错误类型，另用一次额度。',
        '其他输入退出。',
      ].filter(Boolean).join('\n'));
      if(cmd==='/test'){
        if(!addTest){log('本地测试已满 4 个，未添加测试。');break;}
        const [name]=await list('输入一个新的本地测试相对路径，留空取消添加。该文件不发送给模型，重新打开工单时需一并提供。',1,true);
        if(!name){log('未添加测试。');continue;}
        params.acceptance.push(name);
      }
      const action=['/test','/check'].includes(cmd)?'verify':repair&&cmd==='/repair'?'repair':write&&cmd==='/apply'?'apply':null;
      if(!action){
        if(cmd==='/apply')log('未满足写回条件，原文件保留。按原参数重新打开工单可继续验证。');
        break;
      }
      receipt=await perform(action);
      log(describeCode(receipt));
    }
    return receipt;
  } finally {a.close();}
}

const help='node ui/code.mjs --root DIR --target FILE [--target FILE] --test FILE [--acceptance FILE] [--context FILE] --task TEXT [--run ID] [--action preview|probe|baseline|generate|show|verify|apply|repair] [--candidate SHA256] [--expected-input SHA256]\nnode ui/code.mjs --history ID';
export async function cli(args,signal){
  const string={type:'string'},list={...string,multiple:true};
  const {values:v}=parseArgs({args,options:{root:string,target:list,test:string,task:string,context:list,action:string,run:string,candidate:string,history:string,acceptance:list,'expected-input':string}});
  if(v.history){
    const archive=archiveForUser();
    try{return codeHistory(archive,v.history);}finally{archive.close();}
  }
  if(!v.root||!v.task||!v.target?.length||!v.test)throw new ToolError('INVALID_ARGUMENT',help);
  const a=archiveForUser();
  try {
    const params={root:resolve(v.root),targets:v.target,test:v.test,context:v.context,task:v.task,run:v.run,acceptance:v.acceptance};
    return await runCode(a,params,{signal,action:v.action,candidate:v.candidate,expectedInput:v['expected-input']});
  }finally{a.close();}
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.includes('--help'))console.log(help);
  else{
    const controller=new AbortController();
    process.once('SIGINT',()=>controller.abort());
    try{
      const receipt=await cli(process.argv.slice(2),controller.signal);
      console.log(JSON.stringify(receipt,null,2));
      if(!receipt.historical&&!['new','reproduced','candidate','verified','applied'].includes(receipt.status))process.exitCode=2;
      if(receipt.status==='new'&&receipt.probe?.ok===false)process.exitCode=2;
      if(receipt.status==='verified'&&receipt.coverageGaps?.length&&!receipt.historical)process.exitCode=2;
    } catch(error){
      console.error(JSON.stringify({error:error instanceof ToolError?error.code:'LOCAL_ERROR',message:codeError(error)}));
      process.exitCode=1;
    }
  }
}
