/** Strong validation of accepted text-only branch results. The index is a hint.
 * Its entries can never stand in for the source, live head or human/model review.
 * Bump the protocol when the reader's instructions or available capabilities change.
 */
import { createHash } from 'node:crypto';
import { ToolError } from './store.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const protocol = 'readonly-text-1';

// In chat, only omit a different branch's explicit slice. Changes to unassigned
// text (including shared instructions) must invalidate both readers. In Quick
// each reader sees just its own self-contained section by contract.
function context(source, branches, index) {
  const other = branches[1-index];
  if (!branches[index].from || !other.from) return [source];
  const start = source.indexOf(other.from);
  const end = other.until === undefined ? source.length : source.indexOf(other.until);
  return [source.slice(0,start),source.slice(end)];
}

function index(db) {
  db.exec('CREATE TABLE IF NOT EXISTS reader_index (' +
    'workspace TEXT NOT NULL, fingerprint TEXT NOT NULL, ref TEXT PRIMARY KEY REFERENCES entries(ref)) STRICT;' +
    'CREATE INDEX IF NOT EXISTS reader_match ON reader_index(workspace,fingerprint)');
}

function saved(archive, workspace, key, request, quick, previous) {
  const {db}=archive;
  // Never skip a newer rejection or an outstanding decision to find an older hit.
  const row=db.prepare('SELECT e.run,e.input_version AS v,e.ref,e.body,e.digest,c.receipt,c.briefs,c.input_ref,c.fingerprint ' +
    'FROM reader_index i JOIN entries e ON e.ref=i.ref AND e.workspace=i.workspace ' +
    'JOIN consult_runs c ON c.workspace=e.workspace AND c.run=e.run AND c.input_version=e.input_version ' +
    "WHERE i.workspace=? AND i.fingerprint=? AND e.kind='result' AND e.step=? " +
    (previous ? 'AND i.ref=? ' : '') + 'ORDER BY i.rowid DESC LIMIT 1')
    .get(workspace,key,request.step,...(previous?[previous]:[]));
  if (!row?.receipt) return;
  const {run,v,ref}=row;
  const head=archive.run(workspace,run);
  if (quick && head.input_version!==v) return;
  const scope={workspace,run,inputVersion:v};
  const cutoff=head.last_seq;
  const latest=archive.latestResult(scope,request.step,cutoff);
  if (latest?.ref!==ref || latest.decision!=='accepted' || !archive.coverage(scope,cutoff).coverage?.complete) return;
  const input=archive.scopedRef(workspace,run,row.input_ref);
  const receipt=JSON.parse(row.receipt);
  const original=receipt.results?.find(r=>r.ref===ref && r.step===request.step);
  const brief=JSON.parse(row.briefs).find(b=>b.step===request.step);
  if (receipt.status!=='ready' || !original || original.truncated || JSON.stringify(brief)!==JSON.stringify(request)) return;
  const text=Buffer.from(row.body).toString('utf8');
  if (sha(input.body)!==input.digest || sha(row.body)!==row.digest || text!==original.text ||
      input.kind!=='input' || input.input_version!==v || receipt.inputRef!==row.input_ref)
    throw new ToolError('ARCHIVE_INTEGRITY','Cached source or result has changed');
  if (quick) {
    const raw=db.prepare('SELECT digest,receipt FROM quick_reviews WHERE workspace=? AND run=?').get(workspace,run);
    if (!raw?.receipt) return;
    const job=JSON.parse(raw.receipt);
    if (job.status!=='reviewed' || !job.coverage?.complete || job.throughSeq!==cutoff ||
        !job.results.some(r=>r.ref===ref && r.text===text && r.decision==='accepted')) return;
    if (previous) {
      const source=Buffer.from(input.body).toString('utf8');
      const {model,effort,count}=request;
      if (job.workspace!==workspace||job.run!==run||!job.pair||v!==1||job.inputVersion!==v||
          receipt.inputVersion!==v||job.model!==model||job.effort!==effort||
          sha(JSON.stringify([source,JSON.parse(row.briefs)]))!==row.fingerprint||
          sha(JSON.stringify([source,true,{model,effort},...(count===undefined?[]:[count])]))!==raw.digest||
          !job.results.some(r=>r.step===request.step && r.ref===ref && r.text===text && r.decision==='accepted')) return;
    }
  }
  return {step:request.step,model:request.model,effort:request.effort,text,
    ...(request.count===undefined?{}:{count:request.count}),
    reusedFrom:{run,inputVersion:v,ref},started:false,usage:null};
}

// A partial Quick job has already indexed its own pending copy. Only that
// exact copy can precede its declared accepted source. Never search past any
// other row, even one that no longer joins to an eligible result.
export function retainedQuickCurrent(a,scope,request,kept) {
  const {workspace,run}=scope;
  const src=kept.reusedFrom;
  if(!src?.ref||src.run===run||src.inputVersion!==1||kept.started!==false||
     kept.usage!==null||kept.threadId!==undefined||kept.turnId!==undefined)return false;
  const key=sha(JSON.stringify([protocol,'quick',request,null]));
  const rows=a.db.prepare('SELECT ref FROM reader_index WHERE workspace=? AND fingerprint=? ORDER BY rowid DESC LIMIT 2')
    .all(workspace,key);
  if(rows[0]?.ref!==kept.ref||rows[1]?.ref!==src.ref)return false;
  const hit=saved(a,workspace,key,request,true,src.ref);
  return !!hit && hit.text===kept.text && hit.reusedFrom.run===src.run &&
    hit.reusedFrom.inputVersion===src.inputVersion && hit.reusedFrom.ref===src.ref;
}

export function planReaders(archive,scope,requests,source,branches,{quick,reuse,maxNew,preview=false}) {
  if (!preview) index(archive.db);
  else if (!archive.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reader_index'").get()) reuse=false;
  const {workspace,run}=scope;
  const keys=requests.map((request,i)=>sha(JSON.stringify([protocol,quick?'quick':'chat',request,
    quick?null:[run,context(source,branches,i)]])));
  const hits=requests.map((request,i)=>reuse?saved(archive,workspace,keys[i],request,quick):undefined);
  const needed=hits.filter(h=>!h).length;
  if(needed>maxNew)throw new ToolError('TURN_LIMIT','Not enough verified matches. No new turns started.',{needed,limit:maxNew});
  return {keys,hits,quick};
}

export function readersCurrent(archive,scope,requests,plan) {
  return plan.hits.every((hit,i)=>!hit ||
    saved(archive,scope.workspace,plan.keys[i],requests[i],plan.quick)?.reusedFrom.ref===hit.reusedFrom.ref);
}

export function indexReader(archive,workspace,key,ref) {
  archive.db.prepare('INSERT INTO reader_index VALUES(?,?,?)').run(workspace,key,ref);
}

// A chat request stores materialized briefs, not the original delimiters.
// Retain only its original scoped fingerprint for the missing reader.
export function rememberMissingReader(archive,inputRef,request,key) {
  archive.db.exec('CREATE TABLE IF NOT EXISTS pending_reader_index ('+
    'input_ref TEXT PRIMARY KEY REFERENCES entries(ref), step TEXT NOT NULL, fingerprint TEXT NOT NULL) STRICT');
  archive.db.prepare('INSERT INTO pending_reader_index VALUES(?,?,?)').run(inputRef,request.step,key);
}

export function indexRecoveredReader(archive,job,ref) {
  const {scope,request,requests,quick,prev}=job;
  if(quick){
    // Quick readers are self-contained, including for pre-upgrade partial pairs.
    const {keys}=planReaders(archive,scope,requests,job.text,[],{quick:true,reuse:false,maxNew:2});
    indexReader(archive,scope.workspace,keys[requests.indexOf(request)],ref);
    return;
  }
  const db=archive.db;
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pending_reader_index'").get())return;
  const row=db.prepare('SELECT fingerprint FROM pending_reader_index WHERE input_ref=? AND step=?')
    .get(prev.inputRef,request.step);
  if(!row)return; // Legacy chat history cannot reliably reconstruct slice boundaries.
  indexReader(archive,scope.workspace,row.fingerprint,ref);
  db.prepare('DELETE FROM pending_reader_index WHERE input_ref=?').run(prev.inputRef);
}
