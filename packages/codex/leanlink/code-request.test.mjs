import test from 'node:test';
import assert from 'node:assert/strict';
import {codeRequest,codeModel,decodeCodeResponse} from './code-request.mjs';

const large='// '+'x'.repeat(1540)+'\n';
const edit=(old,replacement)=>({old,new:replacement});
function job(sources,repair) {
  const snapshot={
    targets:Object.keys(sources),context:['read.mjs'],test:'test.mjs',acceptance:['secret.mjs'],
    files:{...sources,'read.mjs':'read-only','test.mjs':'public','secret.mjs':'DO_NOT_SEND'}
  };
  const request=codeRequest(snapshot,'fix',repair);
  const decode=text=>decodeCodeResponse(snapshot,request,text,repair);
  return {request,snapshot,decode,reply:response=>decode(JSON.stringify(response))};
}
const bad=fn=>assert.throws(fn,e=>e.code==='INVALID_CHANGES');

test('preserve brief and full response shape for short files, byte threshold is UTF-8',()=>{
  const {request,reply}=job({'a.mjs':'x'.repeat(1535)});
  assert.deepEqual(codeModel,{model:'gpt-6.2-sol',effort:'medium'});
  assert.equal(request.format,'full');
  assert.equal(request.contract.schema.properties['a.mjs'].type,'string');
  assert.deepEqual(JSON.parse(request.brief),{
    task:'fix',source:{'a.mjs':'x'.repeat(1535),'read.mjs':'read-only'},publicTest:'public',edit:['a.mjs']
  });
  const results={'a.mjs':'export const obj={"a":"b:c\""}'};
  assert.deepEqual(reply(results),results);
  assert.equal(job({'a.mjs':'界'.repeat(512)}).request.format,'patch');
  bad(()=>reply({'a.mjs':[edit('x','y')]}));
  bad(()=>reply({'a.mjs':'  '}));
  bad(()=>reply({'a.mjs':'x'.repeat(1535)}));
});

test('mixed fields use the original text for every match and preserve literals',()=>{
  const source=large+'first second third\n';
  const {request,reply}=job({'a.mjs':source,'b.mjs':'b'});
  assert.equal(request.format,'mixed');
  assert.deepEqual(request.contract.schema.properties['a.mjs'].items.required,['old','new']);
  assert.equal(request.contract.schema.properties['b.mjs'].type,'string');
  assert.equal(request.contract.schema.properties['a.mjs'].items.additionalProperties,false);
  const changes=reply({'a.mjs':[edit('first','second'),edit('second','$$& 初'),edit(' third','')],'b.mjs':'B'});
  assert.deepEqual(changes,{'a.mjs':large+'second $$& 初\n','b.mjs':'B'});
  bad(()=>reply({'a.mjs':source+'x','b.mjs':'B'}));
  bad(()=>reply({'a.mjs':[],'b.mjs':'B'}));
  bad(()=>reply({'a.mjs':[edit('first','new'),edit('new','never')],'b.mjs':'B'}));
});

test('reject missing, ambiguous, unordered, overlapping, repeated, empty and overlong edits',()=>{
  const {reply}=job({'a.mjs':large+'abcde aaaa 0123456789'});
  for(const rows of [
    [edit('nope','n')],[edit('aaa','y')],[edit('cd','C'),edit('b','B')],
    [edit('bc','b'),edit('cd','c')],[edit('bc','b'),edit('bc','x')],[edit('','z')],
    [edit('bc','bc')],[edit('bc','\0')],[edit('bc','\ud800')],[edit('bc',null)],
    [edit('bc','x'.repeat(16385))],Array.from({length:9},(_,i)=>edit(String(i),'-')),
    [{old:'bc',new:'n',extra:1}],[{old:'bc'}],[null],true,null
  ])bad(()=>reply({'a.mjs':rows}));
  assert.deepEqual(reply({'a.mjs':[edit('bc','-'),edit('de','+')]})['a.mjs'],large+'a-+ aaaa 0123456789');
});

test('reject invalid JSON, hidden targets, duplicate response keys and oversized replies',()=>{
  const {decode,reply}=job({'a.mjs':large+'abc'});
  const patch=[edit('abc','ok')];
  for(const response of [{},{'bad.mjs':patch},{'a.mjs':patch,'test.mjs':'new test'},
    {'a.mjs':patch,'read.mjs':'new context'},{'a.mjs':patch,'secret.mjs':'new test'},null,[]])bad(()=>reply(response));
  bad(()=>decode('{"a.mjs":[{"old":"abc","new":"1","new":"2"}]}'));
  bad(()=>decode('{"a.mjs":{},"a.mjs":[{"old":"abc","new":"2"}]}'));
  bad(()=>decode('{'));
  bad(()=>decode(' '.repeat(524288)+'{}'));
});

test('homogeneous LF or CRLF lines stay uniform, mixed files use literal matching',()=>{
  const crlf=large.replaceAll('\n','\r\n')+'one\r\ntwo\r\n';
  const win=job({'a.mjs':crlf});
  assert.equal(win.reply({'a.mjs':[edit('one\ntwo','two\none')]})['a.mjs'],crlf.replace('one\r\ntwo','two\r\none'));
  const unix=job({'a.mjs':large+'one\ntwo\n'});
  assert.equal(unix.reply({'a.mjs':[edit('one\r\ntwo','two\r\none')]})['a.mjs'],large+'two\none\n');
  const mixed=job({'a.mjs':large+'foo\r\nbar'});
  bad(()=>mixed.reply({'a.mjs':[edit('foo\nbar','new')]}));
  bad(()=>mixed.reply({'a.mjs':[edit('foo\r','new')]}));
  bad(()=>mixed.reply({'a.mjs':[edit('\nbar','new')]}));
  assert.equal(mixed.reply({'a.mjs':[edit('foo\r\nbar','new')]})['a.mjs'],large+'new');
});

test('repair against failed candidate can keep a correct file but must change something',()=>{
  const repair={code:'TIMEOUT',changes:{'a.mjs':'let x=false','b.mjs':'correct'}};
  const {request,reply,snapshot}=job({'a.mjs':'bad','b.mjs':'bad'},repair);
  assert.equal(request.format,'patch');
  assert.doesNotMatch(request.brief,/secret|DO_NOT_SEND/);
  assert.deepEqual(JSON.parse(request.brief).source,{...repair.changes,'read.mjs':'read-only'});
  const good={'a.mjs':[edit('false','true')],'b.mjs':[]};
  assert.deepEqual(reply(good),{'a.mjs':'let x=true','b.mjs':'correct'});
  bad(()=>reply({'a.mjs':[],'b.mjs':[]}));
  bad(()=>reply({'a.mjs':[edit('let x=false','bad')],'b.mjs':[]}));
  bad(()=>reply({'a.mjs':[edit('bad','other')],'b.mjs':[]}));
  bad(()=>decodeCodeResponse(snapshot,request,JSON.stringify(good),{...repair,changes:{...repair.changes,'a.mjs':'let y=false'}}));
});
