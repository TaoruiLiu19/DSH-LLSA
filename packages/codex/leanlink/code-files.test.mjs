import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProject, validateChanges, probeProject, publishProject } from './code-files.mjs';

const data = {'src/a.mjs':'\uFEFFexport default 1;\r\n','b.mjs':'export default 2;', 'test.mjs':'// public', 'lib.mjs':'// shared'};
const update = {'src/a.mjs':'export default 21;', 'b.mjs':'export default 22;'};
function example(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()),'leanlink-files-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true,maxRetries:3}));
  const path = file=>join(root,file);
  const write = (file,value)=>fs.writeFileSync(path(file),value);
  const read = file=>fs.readFileSync(path(file),'utf8');
  fs.mkdirSync(path('src'));
  for (const [name,text] of Object.entries(data)) write(name,text);
  const options = {root,targets:['src/a.mjs','b.mjs'],test:'test.mjs',context:['lib.mjs']};
  const snapshot = readProject(options);
  const check = (expected=data)=>{
    assert.deepEqual(Object.fromEntries(Object.keys(data).map(file=>[file,read(file)])),expected);
    assert.deepEqual(fs.readdirSync(root).sort(),['b.mjs','lib.mjs','src','test.mjs']);
    assert.deepEqual(fs.readdirSync(path('src')),['a.mjs']);
  };
  return {options,snapshot,path,write,read,check};
}

test('read only selected files, preserve BOM and line endings, probe without editing, publish once', t=>{
  const {snapshot,options,check,path} = example(t);
  assert.deepEqual(snapshot.files,data);
  assert.deepEqual(readProject({...options,targets:['src\\a.mjs','b.mjs']}).files,data);
  for (const part of [snapshot,snapshot.targets,snapshot.context,snapshot.files]) assert.ok(Object.isFrozen(part));
  assert.throws(()=>probeProject({...snapshot}),{code:'INVALID_PROJECT'});
  const before = fs.statSync(path('b.mjs'),{bigint:true});
  probeProject(snapshot);
  check();
  assert.equal(fs.statSync(path('b.mjs'),{bigint:true}).mtimeNs,before.mtimeNs);
  const mutable = {...update};
  const validated = validateChanges(snapshot,mutable);
  mutable['b.mjs'] = 'wrong';
  assert.deepEqual(validated,update);
  assert.ok(Object.isFrozen(validated));
  assert.deepEqual(publishProject(snapshot,validated),{changed:snapshot.targets});
  check({...data,...update});
  assert.throws(()=>publishProject(snapshot,validated),{code:'PROJECT_CONFLICT'});
});

test('source and result limits count UTF-8 bytes including the test and context, ignoring unrelated files', t=>{
  const {options,write} = example(t);
  write('irrelevant.mjs','a'.repeat(65537));
  write('a.py','x=1');
  write('test.py','✓');
  const py = {root:options.root,targets:['a.py'],test:'test.py'};
  write('a.py','a'.repeat(32765));
  const snap = readProject(py);
  validateChanges(snap,{'a.py':'a'.repeat(65533)});
  assert.throws(()=>validateChanges(snap,{'a.py':'a'.repeat(65534)}),{code:'INVALID_CHANGES'});
  write('a.py','a'.repeat(32766));
  assert.throws(()=>readProject(py),{code:'CONTEXT_LIMIT'});
  assert.throws(()=>readProject({...py,afterPublish:true}),{code:'CONTEXT_LIMIT'});
  assert.equal(readProject(py,{afterPublish:true}).files['a.py'].length,32766);
  write('a.py','a'.repeat(65534));
  assert.throws(()=>readProject(py,{afterPublish:true}),{code:'CONTEXT_LIMIT'});
  for (const invalid of [Buffer.from([0xc3,0x28]),'a\0b']) {
    write('a.py',invalid);
    assert.throws(()=>readProject(py),{code:'INVALID_PROJECT'});
  }
});

test('reject path ambiguities, special names, mixed languages and duplicate selections before reading', t=>{
  const {options} = example(t);
  for (const bad of [
    {root:'.'},{root:'//server/share'}, {targets:[]},{targets:Array(9).fill('x.mjs')},
    {context:['B.mjs']},{targets:['one/Café.mjs','one/cafe\u0301.mjs']},{test:'b.mjs'},
    {targets:['src/a.mjs','SRC/b.mjs']},{targets:['dir.mjs','dir.mjs/item.mjs']},
    {test:'test.py'},{test:'test.json'}, {context:Array(17).fill('lib.mjs')},
    ...['','../x.mjs','/a.mjs','src\\..\\x.mjs','C:\\x.mjs','C:x.mjs','src/a.mjs:meta.mjs',
      'NUL.mjs','con .mjs','COM².mjs','src./a.mjs','src//a.mjs','dir /a.mjs','x\0.mjs',
      '.git/hooks/a.mjs','node_modules/a.mjs','file~1.mjs','a.mjs\n'].map(p=>({targets:[p]})),
  ]) assert.throws(()=>readProject({...options,...bad}),{code:'INVALID_PROJECT'});
});

test('reject missing, unchanged, forged or extra targets without partial updates', t=>{
  const {snapshot,check} = example(t);
  for (const candidate of [null,[],{}, {'b.mjs':'x'}, {...update,'test.mjs':'// altered'},
    {...update,[Symbol('x')]:'x'}, {...update,'b.mjs':data['b.mjs']},
    {'src/a.mjs':'x','B.mjs':'y'}, {...update,get 'b.mjs'(){throw Error('getter executed');}},
    ...['','  ','\u200b','\ud800','\0',5].map(text=>({...update,'b.mjs':text})),
  ]) assert.throws(()=>publishProject(snapshot,candidate),{code:'INVALID_CHANGES'});
  check();
});

test('changes to any target, test or context invalidate both write probe and publication', t=>{
  const {options,write,check} = example(t);
  for (const file of Object.keys(data)) {
    const snapshot = readProject(options);
    write(file,'user edit');
    assert.throws(()=>probeProject(snapshot),{code:'PROJECT_CONFLICT'});
    assert.throws(()=>publishProject(snapshot,update),{code:'PROJECT_CONFLICT'});
    check({...data,[file]:'user edit'});
    write(file,data[file]);
  }
});

test('replacement with same bytes but different identity is also a conflict', t=>{
  const {path,snapshot,check,write} = example(t);
  write('tmp',data['b.mjs']);
  fs.renameSync(path('tmp'),path('b.mjs'));
  assert.throws(()=>publishProject(snapshot,update),{code:'PROJECT_CONFLICT'});
  check();
});

test('hard-linked inputs and redirected source directories are refused', t=>{
  const {path,options,snapshot} = example(t);
  fs.linkSync(path('b.mjs'),path('alias.mjs'));
  assert.throws(()=>readProject(options),{code:'INVALID_PROJECT'});
  assert.throws(()=>publishProject(snapshot,update));
  fs.unlinkSync(path('alias.mjs'));
  fs.renameSync(path('src'),path('real'));
  try { fs.symlinkSync(path('real'),path('src'),process.platform==='win32'?'junction':'dir'); }
  catch (error) {
    if (!['EPERM','EACCES'].includes(error.code)) throw error;
    // Some Windows sandboxes disallow creating junctions. Exercise the same
    // lstat branch with a simulated junction in those environments.
    t.diagnostic('Directory link creation denied. Simulating junction metadata.');
    const lstat = fs.lstatSync;
    t.mock.method(fs,'lstatSync',(file,opts)=>{
      const s = lstat(file===path('src')?path('real'):file,opts);
      if (file===path('src')) s.isSymbolicLink = ()=>true;
      return s;
    });
  }
  assert.throws(()=>readProject(options),{code:'INVALID_PROJECT'});
  assert.throws(()=>probeProject(snapshot),{code:'PROJECT_CONFLICT'});
  assert.equal(fs.readFileSync(path('real/a.mjs'),'utf8'),data['src/a.mjs']);
});

test('write probe and staging handle errors without leaving temporary files', t=>{
  const {snapshot,check} = example(t);
  const sync = fs.fsyncSync;
  let count = 0;
  t.mock.method(fs,'fsyncSync',fd=>{
    if (++count % 2 === 0) throw Object.assign(new Error('simulated disk full'),{code:'ENOSPC'});
    return sync(fd);
  });
  assert.throws(()=>probeProject(snapshot),{code:'PROJECT_IO'});
  check();
  assert.throws(()=>publishProject(snapshot,update),{code:'PROJECT_IO'});
  check();
});

test('a failure on the second rename rolls the first back and removes staged files', t=>{
  const {snapshot,path,check} = example(t);
  const rename = fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to === path('b.mjs')) throw Object.assign(new Error('simulated lock'),{code:'EBUSY'});
    return rename(from,to);
  });
  assert.throws(()=>publishProject(snapshot,update),{code:'PROJECT_IO'});
  check();
});

test('a changed test between renames triggers rollback without undoing the concurrent test edit', t=>{
  const {snapshot,write,check} = example(t);
  const rename = fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    write('test.mjs','new user test');
  });
  assert.throws(()=>publishProject(snapshot,update),{code:'PROJECT_CONFLICT'});
  check({...data,'test.mjs':'new user test'});
});

test('modified staging files block the next rename and roll back prior changes', t=>{
  const {snapshot,options,write,check} = example(t);
  const rename = fs.renameSync;
  let first = true;
  t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    if (first) {
      first = false;
      const stage = fs.readdirSync(options.root).find(file=>file.endsWith('.tmp'));
      write(stage,'different staged bytes');
    }
  });
  assert.throws(()=>publishProject(snapshot,update),{code:'PROJECT_CONFLICT'});
  check();
});

test('a separate edit to an already published target is never overwritten during rollback', t=>{
  const {snapshot,path,write,check} = example(t);
  const rename = fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to === path('b.mjs')) {
      write('src/a.mjs','other edit');
      throw Error('simulated lock');
    }
    rename(from,to);
  });
  assert.throws(()=>publishProject(snapshot,update),{code:'ROLLBACK_FAILED'});
  check({...data,'src/a.mjs':'other edit'});
});
