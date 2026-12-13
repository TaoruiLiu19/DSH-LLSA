/** Create a local, versioned Codex preview. No profile edits or uploads. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { create } from 'tar';
import { buildCodexMarketplace } from './build-codex-marketplace.mjs';

const defaultRoot=fileURLToPath(new URL('../artifacts/', import.meta.url));
const source=fileURLToPath(new URL('../', import.meta.url));
const inputs=['packages/codex','.gitattributes','LICENSE','package.json','package-lock.json',
  'scripts/build-codex-marketplace.mjs','scripts/pack-codex-candidate.mjs','scripts/smoke-codex-plugin.mjs'];

// A local development build may include uncommitted sources. A verified
// candidate must match the commit, including ignored files copied by fs.cp.
export async function verifyCodexSource(root=source) {
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
  const head=git('rev-parse','--verify','HEAD').trim();
  const dirty=git('status','--porcelain=v1','--untracked-files=all','--',...inputs);
  if(dirty)throw new Error('Uncommitted Codex inputs:\n'+dirty.slice(0,2000));
  const tracked=new Set(git('ls-tree','-rz','--name-only',head,'--',...inputs).split('\0'));
  for(const path of inputs.slice(1))if(!tracked.has(path))throw new Error('Missing release input '+path);
  for(const entry of await readdir(join(root,inputs[0]),{recursive:true,withFileTypes:true})){
    const path=relative(root,join(entry.parentPath,entry.name)).split(sep).join('/');
    if(path.split('/').some(part=>part==='node_modules'||part==='__pycache__')||/\.py[co]$/u.test(path))continue;
    if(!entry.isDirectory()&&(!entry.isFile()||!tracked.has(path)))throw new Error('Untracked or linked input '+path);
  }
  return head;
}

export async function packCodexCandidate(version,output=defaultRoot,{verified=false}={}) {
  const id=/^\d+\.\d+\.\d+-integrated\.([1-9]\d*)$/u.exec(version);
  if(!id)throw new Error('Specify a preview version such as 0.4.3-integrated.15');
  const commit=verified?await verifyCodexSource():undefined;
  const name='dsh-llsa-codex-'+version+'.tgz';
  const root=resolve(output);
  const marketplace=join(root,'codex-integrated-'+id[1]+'-marketplace');
  const file=join(root,name);
  await mkdir(root,{recursive:true});
  // Never merge an old tree into a new release or overwrite an existing archive.
  const existing=await readdir(root);
  if(existing.includes(name)||existing.includes(name+'.sha256'))throw new Error('Archive already exists');
  await mkdir(marketplace);
  await buildCodexMarketplace(marketplace,{pluginVersion:version,dataHome:null,workspace:null});
  const launcher=['@echo off','setlocal DisableDelayedExpansion',
    'call "%~dp0plugins\\leanlink-codex\\ui\\LeanLink.cmd"','endlocal & exit /b %errorlevel%',''].join('\r\n');
  await writeFile(join(marketplace,'LeanLink.cmd'),launcher,{flag:'wx'});
  await writeFile(join(marketplace,'README.md'),[
    '# LeanLink for Codex '+version,'',
    'Windows 用户可双击同目录的 [LeanLink.cmd](LeanLink.cmd)。按回车预览，输入 ? 查看示例。','',
    '在 Codex 聊天中使用请按[安装说明](plugins/leanlink-codex/README.md)注册插件，然后新开对话。','',
    '[English guide](plugins/leanlink-codex/README.en.md)','',
  ].join('\n'),{flag:'wx'});
  const paths=[];
  for(const item of await readdir(marketplace,{recursive:true,withFileTypes:true})){
    if(item.isDirectory())continue;
    if(!item.isFile())throw new Error('Unexpected entry '+item.name);
    const path=relative(marketplace,join(item.parentPath,item.name)).split(sep).join('/');
    if(/(?:^|\/)(?:node_modules|tests?|\..*env)(?:\/|$)|\.test\.|\.sqlite/iu.test(path))throw new Error('Unexpected file '+path);
    paths.push(path);
  }
  await create({cwd:marketplace,file,prefix:'package/',gzip:{mtime:0},portable:true,mtime:new Date('2000-01-01T00:00:00Z'),
    noDirRecurse:true,onWriteEntry:entry=>{entry.stat.mode=0o644;}},paths.sort());
  const sha256=createHash('sha256').update(await readFile(file)).digest('hex');
  if(verified&&commit!==await verifyCodexSource())throw new Error('Source changed during build');
  await writeFile(file+'.sha256',sha256+'  '+name+'\n',{flag:'wx'});
  return {version,marketplace,file,sha256,files:paths.length,...(commit?{commit}:{})};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const args=process.argv.slice(3);
  if(args.length>1||args.some(v=>v!=='--verified'))throw new Error('Expected VERSION [--verified]');
  console.log(JSON.stringify(await packCodexCandidate(process.argv[2],undefined,{verified:args.length===1}),null,2));
}
