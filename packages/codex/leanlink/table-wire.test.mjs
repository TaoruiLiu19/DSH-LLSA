import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {tableWire,tableReview} from './table-wire.mjs';
import {createPairFlow} from './flow.mjs';

const csv=n=>['order,date,amount',...Array.from({length:n},(_,i)=>'S'+i+',2025-05-0'+(i%9+1)+',30')].join('\n');
const body='source\n'+csv(50);
test('every date is reversible, every row and non-date byte remains in place',()=>{
  const r=tableWire(body+'\n');
  assert.equal(r.rows,50);assert(r.savedBytes>128);
  assert.equal(r.brief.replace(/^\[CSV month\].*\n/m,'').replace(/^(S\d+),(\d\d),/gm,'$1,2025-05-$2,'),body+'\n');
  assert.equal(r.savedBytes,Buffer.byteLength(body+'\n')-Buffer.byteLength(r.brief));
  assert(tableWire(body,{compact:false}).extraTokens>r.extraTokens);
});
test('ambiguous or small tables fall back to literal text',()=>{
  for(const b of [csv(10),body+'\nend',body.replace('2025-05','2025-04'),body.replace('S1,','"S1",'),
    body.replace('S1,','S1,x,'),body.replace('order,date','Date,date'),body.replaceAll('\n','\r\n'),
    body.replace('05-01','05-99'),'[CSV month] '+body]){
    assert.equal(tableWire(b).brief,b);
  }
});
test('coordinator never rewrites candidates, swapped labels, or noncanonical envelopes',()=>{
  const task='sum\n【L】\n'+body+'\n【R】\n'+body;
  const candidates=['L','R'].map(step=>({step,text:body}));
  const brief=JSON.stringify({task,candidates});
  const packed=tableReview(brief);
  assert.equal(packed.rows,100);assert.deepEqual(JSON.parse(packed.brief).candidates,candidates);
  for(const bad of [' '+brief,JSON.stringify({task,candidates,extra:1}),JSON.stringify({task,candidates:candidates.reverse()})])
    assert.equal(tableReview(bad).brief,bad);
});
test('guarded review sees both compressed tables and verifies original evidence on replay',async t=>{
  const dir=mkdtempDisposableSync(join(tmpdir(),'llsa-table-'));
  const calls=[];
  const review=async({step,brief})=>{
    calls.push(step||'main');
    assert.equal(brief.split('[CSV month]').length,step?2:3);
    assert(!brief.includes('2025-05-01'));
    const text=step?'1500':JSON.stringify({L_ok:true,L_check:'ok',L_quote:'',R_ok:true,R_check:'ok',R_quote:'',final:'3000'});
    return {text,threadId:'t'+calls.length,turnId:'u'+calls.length,
      usage:{input_tokens:500,output_tokens:40,cached_input_tokens:0}};
  };
  review.guarded=review.tableWire=true;
  const flow=createPairFlow({home:dir.path,workspace:'csv-test',review});
  t.after(()=>{flow.close();dir.remove()});
  const task={left:'first '+body,right:'second '+body,summary:'total',incremental:true,structured:'auto'};
  const result=await flow.run(task,{maxTurns:3});
  assert.equal(result.final,'3000');
  assert.equal(result.table.rows,100);
  assert.equal(result.calls[0].table.rows,50);
  assert.equal((await flow.run(task,{maxTurns:0})).final,'3000');
  assert.equal(flow.preview({...task,right:task.right.replace('2025-05-01','2025-05-02')}).plannedTurns,2);
  assert.equal(calls.length,3);
});
