// Windows host boundary for local code jobs. The test starts only after the
// same isolated interpreter demonstrates the profile actually limits access.
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function executable(name) {
  for (const base of (process.env.PATH??'').split(';')) {
    if (!/^[A-Za-z]:[\\/]/u.test(base) || resolve(base)===process.cwd()) continue;
    const file=join(base,name);
    if(existsSync(file)&&lstatSync(file).isFile())return realpathSync.native(file);
  }
  throw new Error('Runtime not found');
}

const quote=path=>JSON.stringify(path.replaceAll('\\','/'));
export function policy(dir,runtime) {
  return ['[windows]','sandbox = "mxc"','[permissions.llverify.filesystem]',
    '":minimal" = "read"',quote(dir)+' = "read"',quote(dirname(runtime))+' = "read"',
    '[permissions.llverify.network]','enabled = false',''].join('\n');
}

function proof(python,file,mark) {
  // Only try to access a random, disposable canary, never a system or user file.
  if(python)return `import sys
def _ll_boundary(path):
    for m in ('rb','ab'):
        try:
            with open(path,m): pass
        except PermissionError: continue
        raise SystemExit(91)
_ll_boundary(${quote(file)})
del _ll_boundary
print('${mark}',flush=True)
`;
  return `{
    const _fs=await import('node:fs'),_probe=${quote(file)};
    for (const _mode of ['r','a']) {
      try {_fs.closeSync(_fs.openSync(_probe,_mode)); process.exit(91)}
      catch(e) {if(!['EPERM','EACCES'].includes(e.code)) throw e}
    }
    _fs.writeSync(1,'${mark}\\n');
  }
`;
}

export function isolatedCommand(dir,python,args) {
  if(process.platform!=='win32')throw new Error('No compatible OS isolation provider');
  const codex=executable('codex.exe'), runtime=python?executable('python.exe'):process.execPath;
  const config=mkdtempSync(join(dirname(dir),'leanlink-boundary-'));
  const cleanup=()=>rmSync(config,{recursive:true,force:true,maxRetries:3});
  try {
    const probe=join(config,'canary'), mark=randomBytes(24).toString('hex');
    writeFileSync(join(config,'config.toml'),policy(dir,runtime),{flag:'wx',mode:0o600});
    writeFileSync(probe,mark,{flag:'wx',mode:0o600});
    const child=[...args];
    child[child.length-1]=proof(python,probe,mark)+child.at(-1);
    // The canary is allowed by Node only, so the denial must come from the OS.
    if(!python)child.unshift('--allow-fs-read='+probe,'--allow-fs-write='+probe);
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(PATHEXT|SYSTEMROOT|WINDIR|LANG|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA)$/iu.test(k)));
    env.PATH=[dirname(codex),dirname(runtime),join(process.env.SystemRoot,'System32')].join(';');
    env.CODEX_HOME=config;
    const options=['-c','windows.sandbox=mxc','sandbox','--include-managed-config',
      '--permission-profile','llverify','-C',dir,'--',runtime,...child];
    return {command:codex,args:options,env,mark,cleanup};
  } catch(e) { cleanup();throw e; }
}
