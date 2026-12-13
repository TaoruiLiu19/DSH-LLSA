import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {interactive} from './review.mjs';
import {runCode} from '../leanlink/code.mjs';

// Exercise the real prompt, archive and file snapshots. No project code or model runs.
function fixture(t,{loseCoverageOnApply=false}={}){
  const root=mkdtempSync(join(realpathSync.native(tmpdir()),'ll project '));
  const prior=process.env.CODEX_LEANLINK_HOME;
  process.env.CODEX_LEANLINK_HOME=join(root,'home');
  t.after(()=>{
    if(prior===undefined)delete process.env.CODEX_LEANLINK_HOME;
    else process.env.CODEX_LEANLINK_HOME=prior;
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const files=['a.mjs','part b.mjs','test.mjs','readonly.mjs','private check.mjs','t1.mjs','t2.mjs','t3.mjs','t4.mjs'];
  for(const name of files)writeFileSync(join(root,name),'// original '+name);
  const fixed={'a.mjs':'// fixed a','part b.mjs':'// fixed b'};
  const logs=[],actions=[],requests=[],checks=[];
  const review=async ({brief})=>{
    requests.push(brief);
    return {threadId:'t',turnId:'u',usage:{input_tokens:10,cached_input_tokens:0,output_tokens:2},
      text:JSON.stringify(fixed)};
  };
  const check=async ({test,files,preflight})=>{
    checks.push(test);
    // Only the private regression needs the change to the second file.
    const lost=loseCoverageOnApply&&actions.at(-1)==='apply';
    const target=test==='private check.mjs'&&!lost?'part b.mjs':'a.mjs';
    const ok=preflight||files[target]===fixed[target];
    return {ok,code:ok?'PASS':'TEST_FAILED'};
  };
  const go=(commands,{project=root,targets='a.mjs|part b.mjs',tests='test.mjs',context='',task='修复两个错误'}={})=>
    interactive({
      input:Readable.from([['4',project,targets,tests,context,task,...commands,''].join('\r\n')]),
      log:line=>logs.push(line),
      execute:(archive,params,options)=>{
        actions.push(options.action);
        return runCode(archive,params,{...options,review,check});
      },
    });
  const second=()=>readFileSync(join(root,'part b.mjs'),'utf8');
  return {root,go,logs,actions,requests,checks,second};
}

test('quoted Windows paths preserve spaces and public/private roles before confirmation',async t=>{
  const {root,go,logs,actions,requests,checks}=fixture(t);
  await go(['cancel'],{project:'"'+root+'"',targets:'".\\a.mjs" | "part b.mjs"',
    tests:"'./test.mjs' | \"private check.mjs\"",context:'“readonly.mjs”'});
  assert.deepEqual(actions,['preview']);
  assert.equal(requests.length+checks.length,0);
  const text=logs.join('\n');
  assert.match(text,/修改目标.*a\.mjs.*part b\.mjs/);
  assert.match(text,/公开测试.*test\.mjs/);
  assert.match(text,/只读依赖.*readonly\.mjs/);
  assert.match(text,/1 个本地测试，不发送/);
  assert.doesNotMatch(text,/private check/);
  assert.match(text,/已取消/);
});

test('invalid lines are corrected in place without promoting a private test to public',async t=>{
  const {root,go,logs,actions,requests}=fixture(t);
  await go(['/run','exit'],{project:"'"+root+"'",targets:'a.mjs||part b.mjs\na.mjs|part b.mjs',
    tests:'|private check.mjs\ntest.mjs|private check.mjs',task:'  \n改正结果'});
  assert.deepEqual(actions,['preview','baseline','generate','show']);
  assert.equal(logs.filter(line=>line.includes('路径不能为空')).length,2);
  assert.match(logs.join('\n'),/修复要求不能为空/);
  assert.equal(JSON.parse(requests[0]).publicTest,'// original test.mjs');
  assert.equal(JSON.parse(requests[0]).task,'改正结果');
  assert.doesNotMatch(requests[0],/private check/);
});

test('an uncovered file blocks apply even though the candidate passed all selected tests',async t=>{
  const {go,logs,actions,requests,second}=fixture(t);
  const receipt=await go(['/run','/check','/apply']);
  assert.equal(receipt.status,'verified');
  assert.equal(receipt.coverageGaps[0].name,'part b.mjs');
  assert.deepEqual(actions,['preview','baseline','generate','show','verify']);
  assert.equal(requests.length,1);
  assert.equal(second(),'// original part b.mjs');
  const summary=logs.find(line=>line.includes('已阻止写回'));
  assert.match(summary,/单独撤回.*\n\s*part b\.mjs/);
  assert.match(summary,/\/test.*不调用模型/);
  assert.match(summary,/工单累计 12 Token/);
  assert.doesNotMatch(logs.join('\n'),/复测通过，尚未写回|\/apply/);
});

test('cancelling or pasting multiple local tests has no effect, then one quoted test enables explicit apply',async t=>{
  const {go,logs,actions,requests,second}=fixture(t);
  const receipt=await go(['/run','/check','/test','','/test','t1.mjs|t2.mjs','".\\private check.mjs"','/apply']);
  assert.equal(receipt.status,'applied');
  assert.deepEqual(receipt.acceptance,['private check.mjs']);
  assert.deepEqual(actions,['preview','baseline','generate','show','verify','verify','apply']);
  assert.equal(requests.length,1);
  assert.equal(second(),'// fixed b');
  assert.equal(logs.filter(line=>line.includes('// fixed b')).length,1);
  assert.equal(logs.filter(line=>line.includes('/apply')).length,1);
});

test('an empty root or a duplicate across file roles can be fixed without restarting the job',async t=>{
  const {go,root,logs,actions,requests}=fixture(t);
  const receipt=await go(['/run','/test','".\\T1.mjs"','private check.mjs','exit'],{
    project:'""\n'+root,tests:'a.mjs|t1.mjs\ntest.mjs|t1.mjs',
  });
  assert.match(logs.join('\n'),/项目目录不能为空/);
  assert.equal(logs.filter(line=>line.includes('文件重复')).length,2);
  assert.deepEqual(receipt.acceptance,['t1.mjs','private check.mjs']);
  assert.deepEqual(actions,['preview','baseline','generate','show','verify']);
  assert.equal(requests.length,1);
});

test('a new coverage gap on the final check withdraws the apply prompt and leaves files untouched',async t=>{
  const {go,logs,actions,second}=fixture(t,{loseCoverageOnApply:true});
  const receipt=await go(['/run','/check','/apply','exit'],{tests:'test.mjs|private check.mjs'});
  assert.deepEqual(actions,['preview','baseline','generate','show','verify','apply']);
  assert.equal(receipt.coverageGaps[0].name,'part b.mjs');
  assert.equal(second(),'// original part b.mjs');
  assert.equal(logs.filter(line=>line.includes('/apply')).length,1);
  assert.match(logs.at(-2),/已阻止写回/);
  assert.doesNotMatch(logs.at(-1),/\/apply/);
});

test('the fourth local test is the last, without suggesting a fifth or allowing a write',async t=>{
  const {go,logs,actions,second}=fixture(t);
  const tests='test.mjs|t1.mjs|t2.mjs|t3.mjs|t4.mjs';
  await go(['/run','/check','/test'],{tests:tests+'|private check.mjs\n'+tests});
  assert.match(logs.join('\n'),/最多填写 5 个文件/);
  assert.match(logs.join('\n'),/已满 4 个，不能替换或移除/);
  assert.doesNotMatch(logs.join('\n'),/\/test|\/apply/);
  assert.deepEqual(actions,['preview','baseline','generate','show','verify']);
  assert.equal(second(),'// original part b.mjs');
});

test('reopening with an extra local test hides stale results and asks for a fresh check',async t=>{
  const {go,logs,requests,actions,second}=fixture(t);
  await go(['/run','/check','exit']);
  logs.length=0;
  const receipt=await go(['/apply'],{tests:'test.mjs|private check.mjs'});
  assert.equal(receipt.status,'candidate');
  assert.match(logs.join('\n'),/本地测试已增加.*\/check/);
  assert.doesNotMatch(logs.join('\n'),/单独撤回|候选测试.*PASS|\/apply/);
  assert.deepEqual(actions.slice(-2),['preview','show']);
  assert.equal(requests.length,1);
  assert.equal(second(),'// original part b.mjs');
});

test('unquoting a path never resolves a parent traversal or runs project code',async t=>{
  const {go,actions,requests,checks}=fixture(t);
  await assert.rejects(go(['/run'],{targets:'".\\..\\a.mjs"'}),/不能选择链接或越界文件/);
  assert.deepEqual(actions,['preview']);
  assert.equal(requests.length+checks.length,0);
});
