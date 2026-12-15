import { createHash } from 'node:crypto';
import { hasVisibleText, ToolError } from './store.mjs';
import { planReaders, readersCurrent, indexReader, rememberMissingReader } from './branch-reuse.mjs';
import { checkCount, vectorContract, vectorText } from './review-vector.mjs';
import { structuredContract, structuredText, structuredReader } from './structured.mjs';
import { prepareResume, runResume } from './resume.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const invalid = message => new ToolError('INVALID_ARGUMENT', message);
const maxMaterial = 32768;
const preview = 1200;

// Optional delimiters let the coordinator send a long source once. Never guess
// which occurrence to use or include a neighbouring branch on a missing match.
function material(text, branch) {
  const { brief, from, until } = branch;
  if (!hasVisibleText(brief)) throw invalid('Supply a self-contained verification question for each branch');
  if (from === undefined) {
    if (until !== undefined) throw invalid('Use from with until');
    return brief;
  }
  const start = text.indexOf(from);
  if (start < 0 || start !== text.lastIndexOf(from)) throw invalid('from must be unique in the input');
  const end = until === undefined ? text.length : text.indexOf(until);
  if (end < start + from.length || (until !== undefined && end !== text.lastIndexOf(until))) {
    throw invalid('until must follow from and occur exactly once in the stored text. For the final section omit until. No reviewers started.');
  }
  return brief + '\n\nSource material\n' + text.slice(start, end);
}

// Called inside a write transaction. Quick also reserves its input in that
// transaction, so a budget miss leaves no unusable run or receipt behind.
export function reserveConsult(archive, { workspace, run, text, inputVersion, branches, reuse = false, maxNew = 2 }, quick = false) {
  archive.scope(workspace);
  const db = archive.db;
  const steps = branches.map(b => b.step);
  if (new Set(steps).size !== 2 || branches.length !== 2 || (text === undefined) === (inputVersion === undefined)) {
    throw invalid('Use two distinct branches and either exact text for a new run or inputVersion for an existing one');
  }
  if (text !== undefined && (!hasVisibleText(text) || Buffer.byteLength(text) > 1048576)) throw invalid('Supply exact input up to 1 MiB');
  if (!db.isTransaction) throw new Error('A review reservation requires a transaction');
  db.exec(`CREATE TABLE IF NOT EXISTS consult_runs (
    workspace TEXT NOT NULL, run TEXT NOT NULL, input_version INTEGER NOT NULL,
    fingerprint TEXT NOT NULL, input_ref TEXT NOT NULL REFERENCES entries(ref),
    briefs TEXT NOT NULL, receipt TEXT,
    PRIMARY KEY(workspace, run, input_version),
    FOREIGN KEY(workspace, run) REFERENCES runs(workspace, run)
  ) STRICT`);
  const version = inputVersion ?? 1;
  const scope = { workspace, run, inputVersion: version };
  const current = archive.run(workspace, run);
  const saved = db.prepare('SELECT * FROM consult_runs WHERE workspace=? AND run=? AND input_version=?').get(workspace, run, version);
  const input = current && db.prepare("SELECT ref,body,digest FROM entries WHERE workspace=? AND run=? AND input_version=? AND kind='input'")
    .get(workspace, run, version);
  if (input && sha(input.body) !== input.digest) throw new ToolError('ARCHIVE_INTEGRITY', 'Saved input digest differs');
  if (inputVersion !== undefined && !input) throw new ToolError('NOT_FOUND', 'Submit this input first');
  const source = text ?? Buffer.from(input.body).toString('utf8');
  const requests = branches.map(branch => {
    const { step, model = 'gpt-6.2-sol', effort = 'medium' } = branch;
    const brief = material(source, branch);
    if (Buffer.byteLength(brief) > maxMaterial) throw invalid('Limit each reviewer to 32768 UTF-8 bytes');
    // Keep legacy fingerprints unchanged while isolating each vector length.
    if(quick && branch.structured===true){
      if(branch.count!==undefined)throw invalid('Select a vector or a structured answer');
      return {step,model,effort,brief,...structuredReader};
    }
    if (branch.count === undefined) return { step, model, effort, brief };
    checkCount(branch.count);
    return { step, model, effort, brief, count: branch.count };
  });
  const digest = sha(JSON.stringify([source, requests]));
  if (saved) {
    if (saved.fingerprint !== digest) throw new ToolError('CONSULT_CONFLICT', 'This input version already used its reviewer budget. Inspect the original run.');
    // Never resubmit an unconfirmed paid turn, including after server restart.
    const receipt = saved.receipt ? JSON.parse(saved.receipt) : { inputVersion: version, status: 'unconfirmed', inputRef: saved.input_ref };
    return { replay: { ...receipt, replayed: true, newTurns:0, currentSeq: current.last_seq, currentVersion: current.input_version } };
  }
  let inputRef = input?.ref;
  if (text !== undefined) {
    if (current) throw new ToolError('VERSION_CONFLICT', 'Run exists. Inspect it before delegating.');
    const args = { workspace, run, expectedVersion: 0, opId: '#consult-input', text };
    inputRef = archive.appendEntry('consult_input', args, prev => archive.inputEntry(args, prev)).ref;
    db.prepare('INSERT INTO branch_plans VALUES (?,?,?,?)').run(workspace, run, 1, JSON.stringify(steps));
  } else {
    if (current.input_version !== version) throw new ToolError('STALE_INPUT', 'Use the current input version');
    const plan = archive.plannedSteps(scope);
    if (!plan || steps.some(step => !plan.includes(step) || archive.latestResult(scope, step, current.last_seq))) {
      throw new ToolError('INVALID_TARGET', 'Use two planned steps without prior results');
    }
  }
  const plan=planReaders(archive,scope,requests,source,branches,{quick,reuse,maxNew});
  db.prepare('INSERT INTO consult_runs VALUES (?,?,?,?,?,?,NULL)')
    .run(workspace, run, version, digest, inputRef, JSON.stringify(requests));
  return { scope, requests, inputRef, seq: current?.last_seq ?? 1, plan };
}

export function counts(usage) {
  if (!usage) return null;
  const {input_tokens: input, cached_input_tokens: cached, output_tokens: output} = usage;
  if (![input, cached, output].every(v => Number.isSafeInteger(v) && v >= 0) || cached > input || input + output === 0) return null;
  for (const [value, limit] of [[usage.reasoning_output_tokens, output], [usage.cache_write_input_tokens, input - cached]]) {
    if (value != null && (!Number.isSafeInteger(value) || value < 0 || value > limit)) return null;
  }
  return { input, cached, output };
}

// Do not trust a contradictory "not started" flag over an acceptance,
// turn ID or meter. Any such failure must remain visible in the budget.
export function unsubmitted(error) {
  return error?.started === false && (error.accepted === false || error.accepted === undefined) &&
    error.turnId == null && error.usage == null &&
    !['progress','answer','terminal','usage'].some(key=>error.observed?.[key]===true);
}

async function execute(request, review, signal, current, retried = false) {
  const { step, model, effort, count } = request;
  const branch = { step, model, effort, ...(count === undefined ? {} : { count }),
    ...(request.structured?{structured:true}:{}), ...(retried ? { setupAttempts: 2 } : {}) };
  if (signal?.aborted) return { ...branch, error: 'cancelled', started: false, usage: null };
  try {
    const options = request.structured ? {contract:structuredContract(request.readerRevision ?? 1)} :
      count === undefined ? undefined : { contract: vectorContract(count) };
    const { text, usage, threadId, turnId } = await review({ ...request, signal }, { ...options, beforeSubmit:current });
    const tokens = counts(usage);
    if (signal?.aborted) return { ...branch, error: 'cancelled', started: true, usage: tokens };
    if (!tokens || !hasVisibleText(text) || !text.isWellFormed() || Buffer.byteLength(text) > 65536 || !threadId || !turnId) {
      return { ...branch, error: 'invalid_response', started: true, usage: tokens };
    }
    const checked = request.structured ? structuredText(text) : count === undefined ? text : vectorText(text, count);
    if (checked === undefined)
      return { ...branch, error:request.structured?'invalid_structure':'invalid_vector', started:true, threadId, turnId, usage:tokens };
    return { ...branch, text:checked, threadId, turnId, usage: tokens };
  } catch (error) {
    // Only the local preflight can be repeated, never a turn or unknown failure.
    if (!retried && unsubmitted(error) && !signal?.aborted && error.setupRetryable === true &&
        (error.reason === undefined || error.reason === 'runtime') &&
        (error.stage === undefined || ['startup','preflight'].includes(error.stage))) {
      if (current && !current()) return { ...branch, error:'stale', started:false, usage:null };
      return execute(request, review, signal, current, true);
    }
    return { ...branch, error: signal?.aborted ? 'cancelled' : 'review_failed',
      ...(error?.stage ? { stage: error.stage } : {}),
      ...failureDetails(error),
      started: !unsubmitted(error), usage: counts(error?.usage) };
  }
}

export function failureDetails(error) {
  const info={};
  if (['deadline','cancelled','runtime','stale'].includes(error?.reason)) info.reason=error.reason;
  if (info.reason==='deadline') {
    if (['setup','admission','inference','completion','usage','cleanup'].includes(error.deadlineStage))
      info.deadlineStage=error.deadlineStage;
    if(info.deadlineStage==='setup' && error.started!==undefined && !unsubmitted(error))delete info.deadlineStage;
    if (['overall','idle','rpc','cleanup'].includes(error.deadlineKind)) info.deadlineKind=error.deadlineKind;
    const keys=['progress','answer','terminal','usage'];
    if (keys.every(k=>typeof error.observed?.[k]==='boolean'))
      info.observed=Object.fromEntries(keys.map(k=>[k,error.observed[k]]));
  }
  if (['transport','reconnect','unavailable','identity'].includes(error?.accountIssue)) info.accountIssue=error.accountIssue;
  if (typeof error?.accepted==='boolean') info.accepted=error.accepted;
  for (const field of ['threadId','turnId']) {
    if (typeof error?.[field]==='string'&&/^[a-z0-9_-]{1,96}$/iu.test(error[field])) info[field]=error[field];
  }
  return info;
}

const builtin=(request, options)=>import('../continuation/reviewer.mjs').then(m=>m.reviewOnce(request,options));
export function continueReserved(archive,job,{review,signal,patient=false}={}){
  const base=review??builtin;
  const worker=patient?(request,options)=>base(request,{...options,patient}):base;
  return runResume(archive,job,(request,current)=>execute(request,worker,signal,current),signal);
}

export async function consult(archive, args, { signal, review, stopOnIncomplete = false, parallel = !stopOnIncomplete } = {}) {
  if(args.resume!==undefined){
    const preview=args.resume==='preview';
    if((!preview&&args.resume!=='confirm')||args.inputVersion===undefined||
       ['branches','text','reuse','serial'].some(k=>args[k]!==undefined)||
       (preview?(args.ticket!==undefined||args.maxNew!==0):(args.maxNew!==1||!args.ticket)))
      throw invalid('Preview with inputVersion and maxNew=0. Confirm explicitly with the ticket and maxNew=1.');
    const job=prepareResume(archive,{...args,maxTurns:args.maxNew},{preview});
    if(preview||job.replay)return job.replay??job;
    return continueReserved(archive,job,{review,signal});
  }
  if(!Array.isArray(args.branches)||args.ticket!==undefined)throw invalid('Supply two branches for a new pair');
  if (typeof parallel !== 'boolean') throw invalid('Expected a boolean parallel option');
  const reserved = archive.transaction(()=>reserveConsult(archive, args));
  return runReserved(archive,reserved,{signal,review,stopOnIncomplete,parallel});
}

export async function runReserved(archive, reserved, { signal, review, isCurrent, stopOnIncomplete = false, parallel = !stopOnIncomplete, patient = false } = {}) {
  if (reserved.replay) return reserved.replay;
  const { scope, requests, inputRef, seq, plan } = reserved;
  const { workspace, run, inputVersion } = scope;
  // Keep the original review identity for the built-in admission handshake.
  const base = review ?? builtin;
  const worker = patient ? (request, options) => base(request, { ...options, patient }) : base;
  const answers = [];
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const currentPlan = () => {
    const head = archive.run(workspace, run);
    return (!isCurrent || isCurrent()) && head.input_version === inputVersion &&
      head.last_seq === seq && readersCurrent(archive,scope,requests,plan);
  };
  const dispatch = async (i, previous, release) => {
    const request = requests[i];
    if (!currentPlan()) {
      return { step: request.step, error: 'stale', started: false, usage: null };
    }
    // A missing first answer must not discard an already verified second
    // reader. Only skip work that would actually dispatch another request.
    if (plan.hits[i] && !signal?.aborted) return plan.hits[i];
    if (stopOnIncomplete && previous && (!previous.text || Array.from(previous.text).length > preview)) {
      // The bounded client cannot adjudicate a partial or truncated pair.
      return { step: request.step, error: 'skipped', started: false, usage: null };
    }
    if (review || !parallel) return execute(request, worker, signal, currentPlan);
    const timing = { startMs:elapsed(), acceptedMs:null, endMs:null };
    const timed = (r, options) => worker(r, { ...options,
      onAccepted() { timing.acceptedMs = elapsed(); release?.(); },
      onCompleted() { timing.endMs = elapsed(); },
    });
    return { ...await execute(request, timed, signal, currentPlan), timing };
  };
  if (parallel && !plan.hits.some(Boolean)) {
    // Let the first Codex process authenticate and open its thread before
    // starting the second. Only their independent turns need to overlap.
    // Injected readers have no Codex startup handshake. Yield once so a
    // synchronous revision or cancellation can still prevent dispatch.
    const ready = Promise.withResolvers();
    const first = dispatch(0, undefined, ready.resolve);
    const gate = review ? new Promise(resolve => setImmediate(resolve)) : ready.promise;
    // A terminal failure before admission can still save the second turn.
    const second = Promise.race([first, gate]).then(previous => dispatch(1, previous));
    const settled = await Promise.allSettled([first, second]);
    const failed = settled.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
    answers.push(...settled.map(item => item.value));
  } else {
    for (const i of requests.keys()) answers.push(await dispatch(i, answers[i-1]));
  }
  return archive.transaction(() => {
    const stale = !currentPlan();
    const results = answers.map(({ text, ...metadata }, i) => {
      if (!text || stale) return metadata;
      const record = { ...scope, opId: '#consult-result-' + inputVersion + '-' + i, step: metadata.step, kind: 'result', text };
      const { ref } = archive.appendEntry('consult_result', record, prev => archive.checkpointEntry(record, prev));
      indexReader(archive,workspace,plan.keys[i],ref);
      const chars = Array.from(text);
      return { ...metadata, ref, text: chars.slice(0, preview).join(''), ...(chars.length > preview ? { truncated: true } : {}) };
    });
    const ready = results.filter(r => r.ref).length;
    const status = stale ? 'stale' : ready === 2 ? 'ready' : ready === 1 ? 'partial' : 'failed';
    if(status==='partial'&&!plan.quick){
      const i=results.findIndex(row=>!row.ref);
      rememberMissingReader(archive,inputRef,requests[i],plan.keys[i]);
    }
    const receipt = { inputVersion, inputRef, throughSeq: stale ? seq : seq + ready, status, results,
      newTurns:answers.filter(r=>r.started!==false).length };
    archive.db.prepare('UPDATE consult_runs SET receipt=? WHERE workspace=? AND run=? AND input_version=?')
      .run(JSON.stringify(receipt), workspace, run, inputVersion);
    return receipt;
  });
}
