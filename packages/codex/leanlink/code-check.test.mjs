import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkCode} from './code-check.mjs';

const js="console.log('PASS')",py="print('PASS')";
async function verify(code,files,options={}){
  const check=await checkCode({files,test:Object.keys(files)[0],...options});
  assert.equal(check.code,code,JSON.stringify(check));
  assert.equal(check.ok,code==='PASS');
  assert.ok(check.elapsedMs>=0&&check.detail.length<=240);
  assert.doesNotMatch(check.detail,/leanlink-test-|[A-Za-z]:[\\/]/u);
}

test('path, type, size and collision checks precede execution',async()=>{
  for(const name of ['/bad.mjs','../bad.mjs','C:/bad.mjs','./t.mjs','bad//x.mjs','NUL/file.mjs',
    'test/node_modules/x.mjs','sub\\x.mjs','t.mjs:stream','a. /t.mjs','a.js','a.mjs\n','bad💊.py'])
    await verify('INPUT',{[name]:js});
  for(const files of [
    {'test.mjs':js,'test.py':py},
    {'test.mjs':js,'Test.mjs':js},
    {'test.mjs':js,'test.mjs/child.mjs':js},
    {'test.mjs':' '.repeat(65537)},
    {'test.mjs':'\ud800'},
    {'test.mjs':{}},
    Object.fromEntries(Array.from({length:26},(_,i)=>[i+'.mjs',js])),
  ])await verify('INPUT',files);
  await verify('INPUT',{'test.mjs':js},{timeoutMs:0});
  await verify('INPUT',{'test.mjs':js},{timeoutMs:30001});
  await verify('INPUT',{'test.mjs':js},{test:'absent.mjs'});
  await verify('INPUT',{'test.mjs':js},{signal:{}});
  await verify('PASS',{'test.mjs':js.padEnd(65536)});
});

test('preflight exercises only the fixed probe, never supplied source or tests',async()=>{
  await verify('PASS',{'nested/t.mjs':'while(true){}','data.mjs':'broken syntax!'},{preflight:true});
  await verify('PASS',{'nested/t.py':'while True: pass','data.py':'broken syntax!'},{preflight:true});
});

test('Node module graph, top-level await, Unicode paths and read-only modules',async()=>{
  await verify('PASS',{
    '测试目录/公开.mjs':"import assert from 'node:assert/strict'; import {n} from '../模块/内容.mjs';assert.equal(await n,3);"+js,
    '模块/内容.mjs':"import {Buffer} from 'node:buffer';export const n=Promise.resolve(Buffer.byteLength('字'))",
  });
  await verify('PASS',{'t.mjs':"if ([typeof process,typeof fetch,typeof WebSocket,typeof require].some(v=>v!=='undefined'))throw Error();"+js});
});

test('Python imports support nested packages, safe regex and an in-memory database',async()=>{
  await verify('PASS',{
    'tests/验收.py':"from demo.app import lookup\nassert lookup()==(1,)\n"+py,
    'demo/app.py':"import sqlite3, re\nfrom .db import query\ndef lookup():\n    assert re.compile('x').match('x')\n    return sqlite3.connect(':memory:').execute(query).fetchone()",
    'demo/db.py':"query='select 1'",
  });
});

test('test syntax errors block billing, including long lines and compile-only errors',async()=>{
  await verify('TEST_SYNTAX',{'nested/t.mjs':"import {n} from '../a.mjs';if( )",'a.mjs':'export const n=1'});
  await verify('TEST_SYNTAX',{'t.mjs':'const ok = ;'});
  await verify('TEST_SYNTAX',{'t.py':'assert 1=='});
  await verify('TEST_SYNTAX',{'t.py':'return False'});
  await verify('TEST_SYNTAX',{'t.py':'x="'+'a'.repeat(35000)});
  await verify('TEST_SYNTAX',{'a.py':'if )','t.py':'if )'},{test:'t.py'});
});

test('target parse failures, missing exports and runtime SyntaxError still allow a real fix',async()=>{
  await verify('TEST_FAILED',{'t.mjs':"import './a.mjs';"+js,'a.mjs':'export const n=;'});
  await verify('TEST_FAILED',{'t.mjs':"import {n} from './a.mjs';"+js,'a.mjs':'export const m=1'});
  await verify('TEST_FAILED',{'t.mjs':"JSON.parse('bad');"+js});
  await verify('TEST_FAILED',{'t.py':'import a\n'+py,'a.py':'if )'});
  await verify('TEST_FAILED',{'t.py':'raise SyntaxError()'});
});

test('an executable JS test may start with a shebang',async()=>{
  await verify('PASS',{'tests/t.mjs':"#!/usr/bin/env node\r\nimport {n} from '../a.mjs';if(n!==1)throw Error();"+js,
    'a.mjs':'export const n=1'});
});

test('a direct print in an imported Python module main guard stays dormant',async()=>{
  await verify('PASS',{'t.py':"from Lib.wrap import f\nassert f('ab')=='AB'\n"+py,
    'Lib/wrap.py':"def f(s): return s.upper()\nif __name__ == '__main__':\n  print(f('demo'))\n"});
  for(const body of [
    "print('live')",
    "if __name__ != '__main__': print('live')",
    "if __name__ == '__main__': pass\nelse: print('live')",
    "if __name__ == '__main__': print(open('bad'))",
    "if __name__ == '__main__': print(print('nested'))",
    "if __name__ == '__main__':\n  if True: print('nested')",
    "if __name__ == '__main__': alias=print",
  ])await verify('RESTRICTED',{'t.py':'import a\n'+py,'a.py':body});
  await verify('TEST_FAILED',{'t.py':'import a\n'+py,
    'a.py':"__name__='__main__'\nif __name__ == '__main__': print('unavailable')"});
});

test('unsupported module imports and file access are rejected',async()=>{
  for(const spec of ['node:fs','node:net','node:child_process','node:worker_threads','node:module','node:vm','../missing.mjs','node:http'])
    await verify('RESTRICTED',{'test.mjs':"import '"+spec+"';"+js});
  for(const code of ['import os','import sys','import socket','import subprocess',"open('data.txt')","import sqlite3\nsqlite3.connect('bad.db')"])
    await verify('RESTRICTED',{'test.py':code+'\n'+py});
});

test('success requires a passing test followed by actual completion',async()=>{
  await verify('TEST_FAILED',{'t.mjs':js+";throw new Error('failed')"});
  await verify('TEST_FAILED',{'t.py':py+'\nassert False'});
  await verify('TEST_FAILED',{'t.mjs':"import './bad.mjs';"+js,'bad.mjs':js});
  await verify('RESTRICTED',{'t.py':'import bad\n'+py,'bad.py':py});
  await verify('TEST_FAILED',{'t.mjs':"import {byteLength} from 'node:buffer';"+js});
  await verify('NO_PASS',{'t.mjs':"console.log('almost PASS')"});
  await verify('NO_PASS',{'t.py':py+"\nprint('not done')"});
  await verify('NO_PASS',{'t.mjs':''});
});

test('output, timers and cancellation stop non-terminating tests',async()=>{
  await verify('OUTPUT_LIMIT',{'t.mjs':"console.log('x'.repeat(40000));"+js});
  await verify('OUTPUT_LIMIT',{'t.py':"print('x'*40000)\n"+py});
  await verify('TIMEOUT',{'t.mjs':js+';while(true){}'},{timeoutMs:300});
  await verify('TIMEOUT',{'t.py':py+'\nwhile True: pass'},{timeoutMs:300});
  await verify('ABORTED',{'t.mjs':js},{signal:AbortSignal.abort()});
  await verify('ABORTED',{'t.py':'while True: pass'},{signal:AbortSignal.timeout(120)});
});

test('a new isolated copy per check, integrity enforcement, cleanup and preflight errors',async()=>{
  const scratch=mkdtempSync(join(tmpdir(),'ll-check-unit-'));
  const key=process.platform==='win32'?'TEMP':'TMPDIR';
  const previous=process.env[key];
  try {
    process.env[key]=scratch;
    assert.equal(tmpdir(),scratch);
    await verify('PASS',{'nested/t.mjs':js});
    assert.deepEqual(readdirSync(scratch),[]);
    await verify('TIMEOUT',{'t.py':'while True: pass'},{timeoutMs:200});
    assert.deepEqual(readdirSync(scratch),[]);
    const pending=verify('INTEGRITY',{'t.mjs':'while(true){}'},{timeoutMs:300});
    const [dir]=readdirSync(scratch);
    writeFileSync(join(scratch,dir,'unexpected.mjs'),'');
    await pending;
    assert.deepEqual(readdirSync(scratch),[]);
    process.env[key]=join(scratch,'missing');
    await verify('PREFLIGHT',{'t.mjs':js},{preflight:true});
    await verify('IO',{'t.mjs':js});
  } finally {
    if(previous===undefined)delete process.env[key];else process.env[key]=previous;
    rmSync(scratch,{recursive:true,force:true});
  }
});
