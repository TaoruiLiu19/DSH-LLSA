import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const execute = promisify(execFile);
const knownTools = new Set(['request_user_input_async', 'send_message_to_user_async', 'clock',
  'literature_search_query', 'multi_agent_v2_in_code_mode']);

// Narrow the locally bundled tool catalogue for this one text reader. Never
// fabricate model entries, change instructions, capabilities unrelated to tools,
// or modify the logged-in profile. An unknown catalogue uses the normal defaults.
export function textModel(catalogue,model) {
  if (model !== 'gpt-6.2-sol' || !Array.isArray(catalogue?.models)) return;
  const matches=catalogue.models.filter(row=>row?.slug===model);
  if(matches.length!==1)return;
  const row=matches[0];
  if(row.tool_mode!=='code_mode_only' || row.apply_patch_tool_type!=='freeform' ||
    !Array.isArray(row.experimental_supported_tools) ||
    !row.experimental_supported_tools.every(tool=>knownTools.has(tool)))return;
  return {models:[{...row,tool_mode:null,apply_patch_tool_type:null,experimental_supported_tools:[]}]};
}

export async function temporaryTextProfile(model,signal,{run=execute}={}) {
  if (model!=='gpt-6.2-sol' || process.env.CODEX_LEANLINK_STANDARD_TOOLS==='1') return;
  const home=await mkdtemp(join(tmpdir(),'leanlink-catalog-'));
  const close=()=>rm(home,{recursive:true,force:true,maxRetries:3});
  let keep=false;
  try {
    const env=Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG)$/iu.test(k)));
    Object.assign(env,{CODEX_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,
      TEMP:home,TMP:home,TMPDIR:home});
    const {stdout}=await run('codex',['debug','models','--bundled'],{
      env,cwd:home,timeout:6000,maxBuffer:16*1024*1024,signal,windowsHide:true,encoding:'utf8',
    });
    const selected=textModel(JSON.parse(stdout),model);
    if (!selected) return;
    const file=join(home,'text.json');
    await writeFile(file,JSON.stringify(selected),{mode:0o600,flag:'wx'});
    keep=true;
    return {args:['-c','model_catalog_json='+JSON.stringify(file.replaceAll('\\','/'))],close};
  } catch {
    signal?.throwIfAborted();
    return;
  } finally {
    if (!keep) await close();
  }
}
