import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {temporaryTextProfile,textModel} from './text-profile.mjs';

const name='gpt-6.2-sol';
const row={slug:name,tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',experimental_supported_tools:['clock'],
  supported_reasoning_levels:['medium'],base_instructions:'keep',model_messages:{example:'keep'},other:42};
const data={models:[row,{...row,slug:'other'}]};

test('text profile changes only tool declarations for one recognized model',()=>{
  const isolated=textModel(data,name);
  assert.deepEqual(isolated.models,[{...row,tool_mode:null,apply_patch_tool_type:null,experimental_supported_tools:[]}]);
  assert.equal(row.tool_mode,'code_mode_only');
  assert.equal(textModel(data,'other'),undefined);
  for(const obj of [null,{}, {models:[row,row]}, {models:[{...row,tool_mode:'new'}]},
      {models:[{...row,experimental_supported_tools:['future']}]}, {models:[{...row,apply_patch_tool_type:'future'}]}])
    assert.equal(textModel(obj,name),undefined);
});

test('bundled model selection is offline, isolated and removed on close or failure',async()=>{
  let home;
  const run=async(cmd,args,{env,cwd})=>{
    home=cwd;
    assert.equal(cmd,'codex');
    assert.deepEqual(args,['debug','models','--bundled']);
    assert.equal(env.CODEX_HOME,cwd);
    assert.equal(env.CODEX_THREAD_ID,undefined);
    assert.equal(env.OPENAI_API_KEY,undefined);
    assert.equal(env.USERPROFILE,cwd);
    return {stdout:JSON.stringify(data)};
  };
  const p=await temporaryTextProfile(name,undefined,{run});
  try {
    const file=JSON.parse(p.args[1].slice('model_catalog_json='.length));
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),textModel(data,name));
  } finally { await p.close(); }
  assert.ok(!existsSync(home));
  for(const fail of [()=>({stdout:'not json'}),()=>{throw Error('unavailable');}]){
    assert.equal(await temporaryTextProfile(name,undefined,{run:async(...args)=>{await run(...args);return fail();}}),undefined);
    assert.ok(!existsSync(home));
  }
});
