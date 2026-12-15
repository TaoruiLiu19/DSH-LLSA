// Only the caller's explicit file list is read. No recursive discovery or model-selected paths.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { ToolError, hasVisibleText } from './store.mjs';

const MAX_INPUT = 32768, MAX_RESULT = 65536;
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
const snapshots = new WeakMap();
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/iu;
const info = path => fs.lstatSync(path, {bigint:true});
const same = (a,b) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a,b) => same(a,b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode;
const regular = x => x.isFile() && !x.isSymbolicLink() && x.nlink === 1n;
const fail = (code, message) => { throw new ToolError(code, message); };
const invalid = message => fail('INVALID_PROJECT', message);
const conflict = () => fail('PROJECT_CONFLICT', 'Project changed during review. Read a fresh snapshot before publishing.');

function operation(fn) {
  try { return fn(); }
  catch (e) {
    if (e instanceof ToolError) throw e;
    fail('PROJECT_IO', 'Unable to access the selected project files (' + (e.code ?? 'IO') + ')');
  }
}

function pathKey(name) {
  if (typeof name !== 'string' || !name.isWellFormed() || Buffer.byteLength(name) > 1024)
    invalid('Use short, relative source paths');
  const key = name.replaceAll('\\','/');
  for (const part of key.split('/')) {
    if (!/^[\p{L}\p{N}_@+-][\p{L}\p{N}\p{M}_@+. -]*$/u.test(part) || /[. ]$/u.test(part) ||
        device.test(part.split('.')[0].trimEnd()) || /^node_modules$/iu.test(part) || Buffer.byteLength(part) > 255)
      invalid('Unsafe project path component');
  }
  return key;
}

function checkDirs(dirs) {
  for (const [dir, original] of dirs) {
    const current = info(dir);
    if (!current.isDirectory() || current.isSymbolicLink() || !same(original,current)) conflict();
  }
}

// Capture each ancestor, including the project root's parents, before looking at the file.
function inspectDirs(dirs, dir) {
  let current = parse(dir).root;
  for (const part of ['', ...dir.slice(current.length).split(sep).filter(Boolean)]) {
    if (part) current = join(current,part);
    const entry = info(current);
    if (!entry.isDirectory() || entry.isSymbolicLink()) invalid('Use existing, unlinked project directories');
    if (dirs.has(current) && !same(dirs.get(current),entry)) conflict();
    dirs.set(current,entry);
  }
}

function readFile(file, original, remaining) {
  if (!regular(original) || relative(file, fs.realpathSync.native(file)) !== '')
    invalid('Select regular files without links or path aliases');
  if (original.size > BigInt(remaining)) fail('CONTEXT_LIMIT','Selected inputs exceed the project byte limit');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const first = fs.fstatSync(fd,{bigint:true});
    if (!regular(first) || !unchanged(original,first)) conflict();
    const bytes = Buffer.alloc(Number(first.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd,bytes,offset,bytes.length-offset);
      if (!n) break;
      offset += n;
    }
    if (BigInt(offset) !== first.size || !unchanged(first,fs.fstatSync(fd,{bigint:true})) || !unchanged(first,info(file))) conflict();
    let text;
    try { text = utf8.decode(bytes.subarray(0,offset)); }
    catch { invalid('Selected files must be valid UTF-8'); }
    if (text.includes('\0')) invalid('Binary project files are unsupported');
    return text;
  } finally { fs.closeSync(fd); }
}

export function readProject({root, targets, test, context=[],acceptance=[]}, {afterPublish=false}={}) {
  if (typeof root !== 'string' || !root.isWellFormed() || !isAbsolute(root) || /^[\\/]{2}|\p{Cc}/u.test(root) ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/u.test(root)) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(root))
    invalid('Supply an absolute local project directory');
  root = resolve(root);
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 8 || !Array.isArray(context) || context.length > 16)
    invalid('Select 1–8 targets and up to 16 context files');
  targets = Object.freeze(Array.from(targets,pathKey));
  context = Object.freeze(Array.from(context,pathKey));
  if(!Array.isArray(acceptance)||acceptance.length>4)invalid('Choose at most four additional local tests');
  acceptance=Object.freeze(Array.from(acceptance,pathKey));
  test = pathKey(test);
  const names = [...targets,...context,test,...acceptance], ext = extname(test);
  if (!['.mjs','.py'].includes(ext) || names.some(name=>extname(name)!==ext))
    invalid('Select one language for sources and test (.mjs or .py)');
  const paths = new Map();
  for (const name of names) {
    let prefix = '';
    for (const part of name.split('/')) {
      prefix += part;
      const key = prefix.normalize('NFC').toLowerCase();
      if (paths.has(key) && (prefix===name || paths.get(key)!==prefix+'/'))
        invalid('Targets, test and context must use distinct, unambiguous paths');
      paths.set(key, prefix===name ? name : prefix+'/');
      prefix += '/';
    }
  }
  return operation(()=>{
    const dirs = new Map(), originals = new Map(), files = {};
    let left = afterPublish === true ? MAX_RESULT : MAX_INPUT;
    for (const name of names) {
      const file = join(root,name);
      inspectDirs(dirs,dirname(file));
      const original = info(file);
      if ([...originals.values()].some(other=>same(other,original))) invalid('Duplicate project file');
      files[name] = readFile(file,original,left);
      left -= Number(original.size);
      originals.set(name,original);
    }
    checkDirs(dirs);
    const snapshot = Object.freeze({root,targets,test,context,acceptance,files:Object.freeze(files)});
    snapshots.set(snapshot,{dirs,originals});
    return snapshot;
  });
}

function metadata(snapshot) {
  if (!snapshots.has(snapshot)) invalid('Supply the original local project snapshot');
  return snapshots.get(snapshot);
}

export function validateChanges(snapshot,changes) {
  metadata(snapshot);
  const {targets,context,test,files} = snapshot;
  if (!changes || typeof changes !== 'object' || ![null,Object.prototype].includes(Object.getPrototypeOf(changes)) ||
      Reflect.ownKeys(changes).length !== targets.length)
    fail('INVALID_CHANGES','Return only the requested files');
  let size = [...context,test,...snapshot.acceptance].reduce((sum,k)=>sum + Buffer.byteLength(files[k]),0);
  const result = {};
  for (const name of targets) {
    const value = Object.getOwnPropertyDescriptor(changes,name)?.value;
    if (!hasVisibleText(value) || !value.isWellFormed() || value.includes('\0') || value === files[name])
      fail('INVALID_CHANGES','Every target must contain changed, nonempty UTF-8 source');
    size += Buffer.byteLength(value);
    if (size > MAX_RESULT) fail('INVALID_CHANGES','Updated project exceeds 65536 UTF-8 bytes');
    result[name] = value;
  }
  return Object.freeze(result);
}

// Full comparison includes the read-only context and the test that authorized this result.
function verify(snapshot, installed = new Map()) {
  const {dirs,originals} = metadata(snapshot);
  checkDirs(dirs);
  for (const [name,original] of originals) {
    const file = join(snapshot.root,name);
    const current = info(file), update = installed.get(name);
    if (update ? !same(current,update.info) : !unchanged(current,original)) conflict();
    if (readFile(file,current,MAX_RESULT) !== (update?.text ?? snapshot.files[name])) conflict();
  }
  checkDirs(dirs);
}

function stage(snapshot, name, text, staged) {
  const {dirs,originals} = metadata(snapshot);
  const source = originals.get(name);
  if (!(source.mode & 0o222n)) fail('PROJECT_IO','A selected target is read-only');
  const file = join(dirname(join(snapshot.root,name)),'.leanlink-'+randomUUID()+'.tmp');
  checkDirs(dirs);
  const fd = fs.openSync(file,'wx',0o600);
  try {
    const item = {file,text,info:fs.fstatSync(fd,{bigint:true})};
    staged.add(item);
    fs.writeFileSync(fd,text);
    if (process.platform !== 'win32') fs.fchmodSync(fd,Number(source.mode & 0o777n));
    fs.fsyncSync(fd);
    item.info = fs.fstatSync(fd,{bigint:true});
    return item;
  } finally { fs.closeSync(fd); }
}

function cleanup(snapshot, staged) {
  for (const item of staged) {
    checkDirs(metadata(snapshot).dirs);
    const current = info(item.file);
    if (!same(current,item.info) || !regular(current)) conflict();
    fs.unlinkSync(item.file);
  }
}

// A paid request can spend seconds in account and tool preflight. At
// admission only re-read the selected inputs, without staging more files.
export function projectCurrent(snapshot) {
  return operation(()=>{verify(snapshot);return true;});
}

export function probeProject(snapshot) {
  return operation(()=>{
    verify(snapshot);
    const staged = new Set();
    try {
      for (const name of snapshot.targets) stage(snapshot,name,'',staged);
    } finally { cleanup(snapshot,staged); }
    verify(snapshot);
  });
}

function replace(snapshot, name, item, staged, expected) {
  const {dirs,originals} = metadata(snapshot);
  checkDirs(dirs);
  const current = info(item.file);
  if (!unchanged(current,item.info) || readFile(item.file,current,MAX_RESULT)!==item.text) conflict();
  const target = join(snapshot.root,name);
  checkDirs(dirs);
  const last = info(target);
  if (!regular(last) || !unchanged(last,expected ?? originals.get(name))) conflict();
  fs.renameSync(item.file,target);
  staged.delete(item);
}

// Each rename is atomic. A multi-file update can still be interrupted by a process
// crash. On ordinary errors, restore only files that still contain our own writes.
export function publishProject(snapshot,changes) {
  const result = validateChanges(snapshot,changes);
  return operation(()=>{
    verify(snapshot);
    const staged = new Set(), installed = new Map(), prepared = new Map();
    try {
      for (const name of snapshot.targets) prepared.set(name,stage(snapshot,name,result[name],staged));
      for (const [name,item] of prepared) {
        verify(snapshot,installed);
        replace(snapshot,name,item,staged);
        installed.set(name,item);
      }
      verify(snapshot,installed);
      return {changed:[...installed.keys()]};
    } catch (cause) {
      let incomplete = false;
      for (const [name,item] of [...installed].reverse()) {
        try {
          const original = stage(snapshot,name,snapshot.files[name],staged);
          const file = join(snapshot.root,name);
          const current = info(file);
          if (!same(current,item.info) || readFile(file,current,MAX_RESULT) !== item.text) conflict();
          replace(snapshot,name,original,staged,current);
        } catch { incomplete = true; }
      }
      if (incomplete) fail('ROLLBACK_FAILED','Concurrent change or I/O error. Check the selected targets before retrying.');
      throw cause;
    } finally { cleanup(snapshot,staged); }
  });
}
