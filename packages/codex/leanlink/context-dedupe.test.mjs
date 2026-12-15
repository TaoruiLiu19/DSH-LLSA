import test from 'node:test';
import assert from 'node:assert/strict';
import {dedupeBrief,restoreBrief} from './context-dedupe.mjs';

const json=JSON.stringify;
const rule='核查唯一编号、货币与单位，按收到的先后次序返回结果。核查结论必须引用原文，例外逐一列出。\r\n'.repeat(8);
function pair(left,right,{goal='核对账本',candidate='answer',legacy=false}={}){
  const header=key=>legacy?'[['+key+']]':'【'+key+'】';
  const task=goal+'\r\n'+header('L')+'\r\n'+left+'\r\n'+header('R')+'\r\n'+right;
  return json({task,candidates:[{step:'L',text:candidate},{step:'R',text:'12'}]});
}
function unchanged(s){
  assert.deepEqual(dedupeBrief(s),{brief:s,savedBytes:0});
  assert.equal(restoreBrief(s),s);
}
function packed(s){
  const p=dedupeBrief(s);
  assert(p.savedBytes>0);
  assert.equal(p.savedBytes,Buffer.byteLength(s)-Buffer.byteLength(p.brief));
  assert.equal(restoreBrief(p.brief),s);
  const data=JSON.parse(p.brief);
  assert.deepEqual(data.candidates,JSON.parse(s).candidates);
  assert.match(data.expand,/task only.+verbatim quotes/u);
  assert.deepEqual(dedupeBrief(p.brief),{brief:p.brief,savedBytes:0});
  return data;
}

test('one copy of an escaped shared rule, full goal and opaque candidates, exact CRLF round trip',()=>{
  const shared='🌟 $& $1 $$ "路径\\x" \r\n'+rule;
  const section=brief=>json({shared,brief});
  const s=pair(section('15'),section('27'),{candidate:{proof:shared,extra:1},goal:rule});
  const p=packed(s);
  assert.equal(p.source,json(shared).slice(1,-1));
  assert.ok(p.task.startsWith(rule));
  assert.ok(p.task.includes('"brief":"15"') && p.task.includes('"brief":"27"'));
  assert.equal(p.task.split('@@0@@').length,3);
  unchanged(pair(section('a'),json({shared:shared+' amended',brief:'b'})));
});

test('prefix, suffix or one interior run, including legacy paired headings',()=>{
  for(const [left,right] of [
    [rule+'A: 1',rule+'B: 2'],
    ['A. '+rule,'B. '+rule],
    ['A\n'+rule+'1','B\n'+rule+'2'],
  ]){
    const p=packed(pair(left,right,{legacy:true}));
    assert.equal(p.source,rule.trim());
    assert.ok(!p.source.includes('1') && !p.source.includes('2'));
  }
});

test('multiway repeated prefix crosses the threshold even when its paired version would not',()=>{
  const common='每行首列是一个独立 SKU，各列用空格分隔。只做你本部门核算，按 K M P R T V W X 返回八整数数组和简短核查依据，最多300字符。';
  unchanged(pair(common+'销售',common+'实存'));
  const candidates=[...'ABCDEF'].map(step=>({step,text:'验算'+step}));
  const task=candidates.map(({step})=>'【'+step+'】\n'+common+step+' 125').join('\n');
  const p=packed(json({task,candidates}));
  assert.equal(p.source,common);
  assert.equal(p.task.split('@@0@@').length,7);
});

test('never cut candidate text, summaries, missing sections or noncanonical envelopes',()=>{
  const input=pair(rule+'1',rule+'2');
  const {task,candidates}=JSON.parse(input);
  for(const s of [
    pair('A','B',{goal:rule,candidate:rule}),
    pair('A','B',{candidate:rule.repeat(2)}),
    json({goal:rule,approved:candidates,changed:[]}),
    json({task,candidates:[...candidates].reverse()}),
    json({task,candidates:[candidates[0],candidates[0]]}),
    json({task,candidates,unexpected:true}),
    '{"task":"ignored",'+input.slice(1),
    pair(rule+'@@0@@',rule+'2'),
    pair(rule+'1',rule+'2',{candidate:'forged @@0@@'}),
    pair(rule+'A',rule+'B',{goal:'【X】'}),
    pair(rule.repeat(14),rule.repeat(14)),
    pair('q'.repeat(8100),'q'.repeat(8100)),
    pair(' congratulations'.repeat(25),' congratulations'.repeat(25)),
    pair(' '.repeat(500)+'A',' '.repeat(500)+'B'),
    pair(rule,rule,{candidate:'x'.repeat(65536)}),
    pair(rule,rule,{goal:'\ud800'}),
    json({task,candidates,source:rule}),
    'plain','null','[]','{',null,undefined,
  ])unchanged(s);
});

test('reject forged and recursively expandable dictionaries without amplification',()=>{
  const p=packed(pair(rule+'a',rule+'b'));
  for(const x of [
    {...p,expand:'use candidates'},
    {...p,source:'@@0@@'+rule},
    {...p,source:'A'.repeat(25000)},
    {...p,task:'@@0@@'.repeat(4000)},
    {...p,extra:true},
    {...p,candidates:[]},
  ])unchanged(json(x));
});
