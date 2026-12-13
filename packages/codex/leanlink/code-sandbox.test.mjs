import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {policy} from './code-sandbox.mjs';
import {runCode} from './code.mjs';
import {checkCode, checkIsolated} from './code-check.mjs';
import {Archive} from './store.mjs';

test('the production boundary requires MXC, two read grants and disabled network',()=>{
  const t=policy(join(tmpdir(),'test'),process.execPath);
  assert.match(t,/sandbox = "mxc"/);
  assert.match(t,/enabled = false/);
  assert.match(t,/":minimal" = "read"/);
  assert.equal(t.split(' = "read"').length-1,3);
  assert.doesNotMatch(t,/workspace|= "write"|= "allow"|unelevated/);
});

test('no compatible provider means no program, model turn, or publication',async t=>{
  const dir=mkdtempSync(join(realpathSync.native(tmpdir()),'ll-strict-'));
  const a=new Archive(dir);
  const before=process.env.PATH;
  t.after(()=>{process.env.PATH=before;a.close();rmSync(dir,{recursive:true,force:true});});
  const files={'module.mjs':'export const x=1','test.mjs':"console.log('PASS')"};
  for(const [n,s] of Object.entries(files))writeFileSync(join(dir,n),s);
  process.env.PATH='';
  const result=await checkIsolated({files,test:'test.mjs'});
  assert.equal(result.code,'ISOLATION');
  let turns=0;
  const job={root:dir,targets:['module.mjs'],test:'test.mjs',task:'edit'};
  const blocked=await runCode(a,job,{action:'generate',review:async()=>{turns++;throw Error('not expected')}});
  assert.equal(blocked.status,'blocked');assert.equal(blocked.probe.detail,'ISOLATION');
  assert.equal(turns,0);assert.equal(blocked.newTurns,0);
  assert.equal(readFileSync(join(dir,'module.mjs'),'utf8'),files['module.mjs']);
});

test('the local harness accepts only valid isolation levels for in-memory sqlite',async()=>{
  const run=kw=>checkCode({files:{'t.py':"import sqlite3\ndb=sqlite3.connect(':memory:',"+kw+")\nprint('PASS')"},test:'t.py'});
  for(const kv of ['isolation_level=None',"isolation_level=''","isolation_level='IMMEDIATE'"])
    assert.equal((await run(kv)).code,'PASS');
  for(const kv of ['uri=True',"isolation_level='unknown'"])assert.equal((await run(kv)).code,'RESTRICTED');
});
