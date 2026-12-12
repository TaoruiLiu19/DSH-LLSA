/**
 * Run a trusted local test on a small copy in the host's restricted environment.
 * These runtime restrictions reduce accidental side effects. Neither Python nor
 * Node's permission model is an OS security boundary. Python has no dedicated
 * memory cap here. Use only trusted projects within an existing restricted host.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedCommand } from './code-sandbox.mjs';

const result = (code, detail = '') => ({ok:code==='PASS', code, detail});
const limit = 32 * 1024;
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/iu;
function validInput(files,test) {
  if (!files || ![Object.prototype,null].includes(Object.getPrototypeOf(files)) ||
      typeof test!=='string' || !Object.hasOwn(files,test) || !/\.(py|mjs)$/u.test(test)) return false;
  const names=Reflect.ownKeys(files);
  if (names.length>25) return false;
  const seen=new Map();
  let size=0;
  for (const name of names) {
    if (typeof name!=='string' || !name.endsWith(test.endsWith('.py')?'.py':'.mjs') ||
        !name.isWellFormed() || Buffer.byteLength(name)>1024) return false;
    const desc=Object.getOwnPropertyDescriptor(files,name);
    if (!desc.enumerable || typeof desc.value!=='string' || !desc.value.isWellFormed() ||
        (size+=Buffer.byteLength(desc.value))>65536) return false;
    let prefix='';
    for(const part of name.split('/')){
      if (!/^[\p{L}\p{N}_@+-][\p{L}\p{N}\p{M}_@+. -]*$/u.test(part) || /[. ]$/u.test(part) ||
          device.test(part.split('.')[0].trimEnd()) || /^node_modules$/iu.test(part) || Buffer.byteLength(part)>255) return false;
      prefix+=part;
      const key=prefix.normalize('NFC').toLowerCase();
      if(seen.has(key) && seen.get(key)!==prefix+(prefix===name?'':'/'))return false;
      seen.set(key,prefix+(prefix===name?'':'/'));
      prefix+='/';
    }
  }
  return true;
}

// Only the designated test has a console binding. The wrapper writes the
// completion token after the test module (including top-level await) returns.
const jsRunner = String.raw`
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert';
const {files,test,done,denied,syntax}=JSON.parse(readFileSync('.check','utf8'));
const href = f => pathToFileURL(resolve(f)).href;
const root=href(test), sources=new Set(files.map(href));
const host=process, send=host.stdout.write.bind(host.stdout);
const reject=()=>{send(denied+'\n');throw new Error('Module is outside the local test scope')};
const builtins=new Set(['node:assert','node:assert/strict','node:buffer']);
const has=Set.prototype.has.call.bind(Set.prototype.has);
const URLConstructor=URL;
// The root always imports console, even when it has no other dependencies.
// Its imports get resolved only after the entire test has parsed successfully.
let parsed=false;
registerHooks({
  resolve(spec,context){
    if(context.parentURL===root)parsed=true;
    if(has(builtins,spec)||(spec==='node:console'&&context.parentURL===root))return {url:spec,shortCircuit:true};
    const url=new URLConstructor(spec,context.parentURL).href;
    if(!has(sources,url)||(url===root&&has(sources,context.parentURL)))return reject();
    return {url,shortCircuit:true};
  },
  load(url,context,next){
    if(url===root){
      const body=readFileSync(test,'utf8').replace(/^#!/u,'//');
      return {shortCircuit:true,format:'module',source:"import console from 'node:console'\n"+body};
    }
    return next(url,context);
  }
});
Object.freeze(assert.strict);Object.freeze(assert);
for(const key of ['process','console','fetch','WebSocket','EventSource','navigator','Worker','require','module']){
  Object.defineProperty(globalThis,key,{value:undefined,writable:false,configurable:false});
}
try { await import(root); }
catch(error){
  if(parsed||!(error instanceof SyntaxError))throw error;
  send(syntax+'\n');
  host.exitCode=1;
}
if(parsed)send(done+'\n');
`;

// Compile copied UTF-8 files only. The importer never adds the checkout or
// working directory to sys.path. Only in-memory SQLite databases are permitted.
const pyRunner = String.raw`
import ast,builtins,importlib.util,json,sys
cfg=json.load(open('.check',encoding='utf8'))
test=cfg['test']
def reject():
    print(cfg['denied'], flush=True)
    raise PermissionError('Operation outside local test scope')
if sys.version_info < (3,10):
    raise RuntimeError('Python 3.10+ required')
allowed=set('csv sqlite3 typing decimal re json io math collections codecs datetime __future__ itertools functools string contextlib bisect dataclasses random'.split())
modules={name:__import__(name) for name in allowed}
sql=modules['sqlite3']
original=sql.connect
def connect(db,**kw):
    if db!=':memory:' or set(kw)-{'isolation_level'}: reject()
    level=kw.get('isolation_level')
    if level is not None and (type(level) is not str or level.upper() not in ('','DEFERRED','IMMEDIATE','EXCLUSIVE')): reject()
    c=original(db,**kw)
    c.execute('PRAGMA temp_store=MEMORY')
    c.set_authorizer(lambda op,*args: sql.SQLITE_DENY if op in (sql.SQLITE_ATTACH,sql.SQLITE_DETACH) else sql.SQLITE_OK)
    return c
sql.connect=connect
sources={}
pkgs=set()
def main_print_names(tree):
    # The module is imported, never launched. Permit only direct print calls
    # in its top-level main guard. Still inspect every argument and the else.
    names=set()
    for stmt in tree.body:
        if not isinstance(stmt,ast.If): continue
        test=stmt.test
        if not (isinstance(test,ast.Compare) and len(test.ops)==1 and isinstance(test.ops[0],ast.Eq)
                and isinstance(test.left,ast.Name) and test.left.id=='__name__'
                and isinstance(test.comparators[0],ast.Constant) and test.comparators[0].value=='__main__'):
            continue
        for item in stmt.body:
            if isinstance(item,ast.Expr) and isinstance(item.value,ast.Call):
                fn=item.value.func
                if isinstance(fn,ast.Name) and fn.id=='print': names.add(fn)
    return names
blocked=set('open exec eval input breakpoint globals locals vars dir getattr setattr delattr hasattr __import__ __builtins__ compile exit quit set_authorizer load_extension enable_load_extension os sys ctypes socket subprocess pathlib importlib FileIO open_code fdopen'.split())
for f in [test]+[path for path in cfg['files'] if path!=test]:
    name=f[:-3].replace('/','.')
    if name.endswith('.__init__'): name=name[:-9]
    if f!=test and (name.split('.')[0] in sys.stdlib_module_names or name in sources): reject()
    try:
        tree=ast.parse(open(f,encoding='utf-8-sig').read(),f)
        if f==test: main=compile(tree,f,'exec')
    except SyntaxError:
        if f!=test: raise
        print(cfg['syntax'], flush=True)
        raise SystemExit(1)
    skipped=main_print_names(tree) if f!=test else set()
    for node in ast.walk(tree):
        if isinstance(node,ast.Name) and (node.id in blocked or (node.id=='print' and f!=test and node not in skipped)): reject()
        if isinstance(node,ast.Attribute) and (node.attr.startswith('__') or (node.attr in blocked and node.attr!='compile')): reject()
        if isinstance(node,ast.alias) and (node.name.startswith('__') and node.name!='__future__' or node.name in blocked): reject()
    if f!=test:
        sources[name]=compile(tree,f,'exec')
        if f.endswith('/__init__.py'): pkgs.add(name)
        while '.' in name:
            name=name.rpartition('.')[0]
            pkgs.add(name)
def safe_import(name,gl=None,lc=None,items=(),level=0):
    if not level:
        if name in modules: return modules[name]
        if name.split('.')[0] in sys.stdlib_module_names: reject()
    return builtins.__import__(name,gl,lc,items,level)
def scope(is_test):
    b={k:v for k,v in vars(builtins).items() if k not in blocked and (is_test or k!='print')}
    b['__import__']=safe_import
    return b
class Local:
    def find_spec(self,name,path,target=None):
        if name in sources or name in pkgs:
            return importlib.util.spec_from_loader(name,self,is_package=name in pkgs)
        reject()
    def create_module(self,spec): return None
    def exec_module(self,module):
        module.__builtins__=scope(False)
        if module.__name__ in sources: exec(sources[module.__name__],module.__dict__)
sys.meta_path=[Local()]
def audit(event,args):
    if event in ('open','compile') or event.startswith(('os.','subprocess.','socket.','ctypes.','shutil.','sys.','winreg.')): reject()
    if event=='sqlite3.connect' and args[0] not in (':memory:',b':memory:'): reject()
    if event=='exec' and args[0] is not main and args[0] not in sources.values(): reject()
sys.addaudithook(audit)
try:
    exec(main,{'__name__':'__main__','__builtins__':scope(True)})
except BaseException as e:
    trace=e.__traceback__
    while trace.tb_next: trace=trace.tb_next
    print(trace.tb_frame.f_code.co_filename,trace.tb_lineno,type(e).__name__,str(e)[:180],file=sys.stderr)
    raise SystemExit(1)
print(cfg['done'], flush=True)
`;

async function run(dir,python,timeoutMs,signal,isolated){
  const args=python?['-I','-S','-B','-X','utf8','-c',pyRunner]:
    ['--permission','--allow-fs-read='+dir,'--max-old-space-size=128','--disallow-code-generation-from-strings',
     '--input-type=module','-e',jsRunner];
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|LANG)$/iu.test(k)));
  let box;
  try {
    if(isolated)box=isolatedCommand(dir,python,args);
  }catch{return {stop:'ISOLATION'}}
  try {
  return await new Promise(resolve=>{
    const child=spawn(box?.command??(python?(process.platform==='win32'?'python':'python3'):process.execPath),box?.args??args,
      {cwd:dir,windowsHide:true,env:box?.env??env,stdio:['ignore','pipe','pipe']});
    let stop,bytes=0,stdout='',stderr='';
    let ready=!box;
    function kill(code){
      stop??=code;
      child.kill('SIGKILL');
    }
    const abort=()=>kill('ABORTED');
    let timer=setTimeout(()=>kill(ready?'TIMEOUT':'ISOLATION'),ready?timeoutMs:20000);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
    for(const stream of [child.stdout,child.stderr]){
      stream.setEncoding('utf8');
      stream.on('data',chunk=>{
        if (stop)return;
        if ((bytes+=Buffer.byteLength(chunk))>limit)kill('OUTPUT_LIMIT');
        else if(stream===child.stdout){
          stdout+=chunk;
          if(!ready&&stdout.startsWith(box.mark)&&stdout.includes('\n')){
            ready=true;
            clearTimeout(timer);
            timer=setTimeout(()=>kill('TIMEOUT'),timeoutMs);
            stdout=stdout.slice(stdout.indexOf('\n')+1);
          }
        }
        else stderr+=chunk;
      });
    }
    child.once('error',()=>{stop??='RUNTIME'});
    child.once('close',status=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if(!ready&&stop!=='ABORTED')stop='ISOLATION';
      resolve({stop,stdout,stderr,status});
    });
  });
  } finally {box?.cleanup()}
}

function unchanged(dir,files,prefix=''){
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    const file=join(dir,entry.name), name=prefix+entry.name;
    const stat=lstatSync(file);
    if(stat.isSymbolicLink())return false;
    if(stat.isDirectory()){
      if(!Object.keys(files).some(f=>f.startsWith(name+'/'))||!unchanged(file,files,name+'/'))return false;
    } else if (!stat.isFile() || stat.nlink!==1 || !Object.hasOwn(files,name) ||
               stat.size!==Buffer.byteLength(files[name]) || readFileSync(file,'utf8')!==files[name])return false;
  }
  return true;
}

async function check({files,test,timeoutMs=7500,preflight=false,signal},isolated){
  if(!validInput(files,test) || !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>30000 ||
    typeof preflight!=='boolean'|| (signal!=null&&!(signal instanceof AbortSignal)))return result('INPUT');
  if(signal?.aborted)return result('ABORTED');
  const python=test.endsWith('.py');
  const done=randomBytes(20).toString('hex'), denied=randomBytes(20).toString('hex');
  const syntax=randomBytes(20).toString('hex');
  const metadata=JSON.stringify({files:Object.keys(files),test,done,denied,syntax});
  const snapshot={...files,'.check':metadata};
  if(preflight){
    for(const name of Object.keys(files))snapshot[name]='';
    snapshot[test]=python?"print('PASS')":"console.log('PASS')";
  }
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'leanlink-test-'));
  try{
    const identity=lstatSync(dir,{bigint:true});
    if(!identity.isDirectory())return result('INTEGRITY');
    for(const [name,body] of Object.entries(snapshot)){
      let base=dir;
      for(const segment of name.split('/').slice(0,-1)){
        base=join(base,segment);
        try{mkdirSync(base,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
        if(!lstatSync(base).isDirectory())return result('INTEGRITY');
      }
      writeFileSync(join(dir,name),body,{flag:'wx',mode:0o600});
    }
    const {stop,stdout,stderr,status}=await run(dir,python,timeoutMs,signal,isolated);
    const current=lstatSync(dir,{throwIfNoEntry:false,bigint:true});
    if(!current?.isDirectory()||current.ino!==identity.ino||current.dev!==identity.dev||
       !unchanged(dir,snapshot)||Object.keys(snapshot).some(name=>!lstatSync(join(dir,name),{throwIfNoEntry:false})))
      return result('INTEGRITY');
    if(stop)return result(stop);
    if(stdout.includes(denied))return result('RESTRICTED');
    if(stdout.includes(syntax))return result('TEST_SYNTAX');
    if(status!==0){
      const message=stderr.split(/\r?\n/u).find(s=>/(?:Error|Exception|Failure)\b[: ]/u.test(s))||'Test exited without success';
      const detail=message.replace(/(?:file:\/\/\/|[A-Za-z]:[\\/]|\/)[^\r\n]*/gu,'<path>').replace(/\p{Cc}/gu,' ').slice(0,240);
      return result('TEST_FAILED',detail);
    }
    const lines=stdout.trimEnd().split(/\r?\n/u);
    return lines.at(-1)===done&&lines.at(-2)==='PASS'?result('PASS'):result('NO_PASS');
  }finally{
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

async function inspect(options,isolated){
  const start=Date.now();
  let outcome;
  try{outcome=await check(options,isolated)}catch{outcome=result('IO')}
  if(options?.preflight&& !outcome.ok&&!['INPUT','ABORTED'].includes(outcome.code))
    outcome=result('PREFLIGHT',outcome.code);
  return {...outcome,elapsedMs:Date.now()-start,...(isolated?{isolation:'mxc-required'}:{})};
}

// Offline trusted fixtures only. No CLI option can select this test backend.
export const checkCode=(options={})=>inspect(options,false);
export const checkIsolated=(options={})=>inspect(options,true);
