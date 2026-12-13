import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ArtifactFlow } from './artifact-flow.mjs';
import { applyInputDelta } from './input-delta.mjs';

export const ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$';
export const REF_PATTERN = '^ll1:[A-Za-z0-9_-]{22}$';
export const MAX_TEXT_BYTES = 1_048_576;
export const MAX_PAGE_BYTES = 16_384;

// Validate presence only. Never strip embedded formatting from archived evidence.
export function hasVisibleText(text) {
  return typeof text === 'string' && /[^\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
}

export class ToolError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function packet(row) {
  const result = { seq: row.seq, kind: row.kind, inputVersion: row.input_version, ref: row.ref ?? row.target_ref };
  if (row.step !== null) result.step = row.step;
  if (row.byte_count !== null) result.bytes = row.byte_count;
  if (row.decision !== null) result.decision = row.decision;
  return result;
}

// WAL persists on the database. Require an explicit single-host choice,
// retain FULL synchronization, and avoid releases affected by WAL reset.
function enableLocalWal(db,directory){
  const [major,minor,patch]=process.versions.sqlite.split('.').map(Number);
  const supported=major>3 || (major===3 && (minor>51 || minor===51&&patch>=3 ||
    minor===50&&patch>=7 || minor===44&&patch>=6));
  if(!supported || /^[\\/]{2}/u.test(realpathSync.native(directory)))return;
  db.exec('PRAGMA busy_timeout=50');
  try{
    db.prepare('PRAGMA journal_mode=WAL').get();
  }catch(error){
    // Concurrent openers can hold a read lock during a mode transition.
    if(![5,6].includes(error.errcode))throw error;
  }finally{
    db.exec('PRAGMA busy_timeout=8000; PRAGMA synchronous=FULL');
  }
}

export class Archive {
  constructor(home, workspacePin, artifactRoot, {localWal=process.env.CODEX_LEANLINK_LOCAL_WAL==='1'}={}) {
    if (workspacePin !== undefined && !new RegExp(ID_PATTERN).test(workspacePin)) {
      throw new Error('CODEX_LEANLINK_WORKSPACE must be a valid workspace ID');
    }
    if (artifactRoot && workspacePin === undefined) {
      throw new Error('CODEX_LEANLINK_ARTIFACT_ROOT requires a pinned CODEX_LEANLINK_WORKSPACE');
    }
    this.workspacePin = workspacePin;
    this.artifactsEnabled = Boolean(artifactRoot);
    const directory = join(home, 'archive');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'leanlink.sqlite'));
    if(localWal===true){
      try { enableLocalWal(this.db,directory); }
      catch(error){this.db.close();throw error;}
    }
    this.db.exec('PRAGMA busy_timeout = 8000; PRAGMA foreign_keys = ON;');
    this.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        input_version INTEGER NOT NULL,
        last_seq INTEGER NOT NULL,
        PRIMARY KEY (workspace, run)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS entries (
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        seq INTEGER NOT NULL,
        op_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('input', 'checkpoint', 'result', 'review')),
        input_version INTEGER NOT NULL,
        ref TEXT UNIQUE,
        step TEXT,
        byte_count INTEGER,
        body BLOB,
        digest TEXT,
        summary TEXT,
        target_ref TEXT REFERENCES entries(ref),
        decision TEXT,
        reason TEXT,
        PRIMARY KEY (workspace, run, seq),
        UNIQUE (workspace, run, op_id),
        UNIQUE (target_ref),
        FOREIGN KEY (workspace, run) REFERENCES runs(workspace, run)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS entries_step ON entries(workspace, run, step, seq);
      -- Narrow version lookups without indexing checkpoints or review bodies.
      CREATE INDEX IF NOT EXISTS entries_inputs ON entries(workspace, run, input_version)
        WHERE kind = 'input';
      CREATE INDEX IF NOT EXISTS entries_results ON entries(workspace, run, input_version, step, seq)
        WHERE kind = 'result';
      CREATE TABLE IF NOT EXISTS branch_plans (
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        input_version INTEGER NOT NULL,
        steps TEXT NOT NULL,
        PRIMARY KEY (workspace, run, input_version),
        FOREIGN KEY (workspace, run) REFERENCES runs(workspace, run)
      ) STRICT;
    `));
    try {
      this.artifacts = new ArtifactFlow(this, artifactRoot);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  transaction(operation, {preview=false}={}) {
    this.db.exec(preview?'BEGIN':'BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec(preview?'ROLLBACK':'COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  scope(workspace) {
    if (this.workspacePin !== undefined && workspace !== this.workspacePin) {
      throw new ToolError('SCOPE_MISMATCH', 'This server is pinned to a different workspace');
    }
  }

  run(workspace, run) {
    return this.db.prepare('SELECT input_version, last_seq FROM runs WHERE workspace = ? AND run = ?').get(workspace, run);
  }

  scopedRef(workspace, run, ref) {
    const row = this.db.prepare('SELECT * FROM entries WHERE workspace = ? AND run = ? AND ref = ?').get(workspace, run, ref);
    if (!row) throw new ToolError('NOT_FOUND', 'Reference was not found in this workspace and run');
    return row;
  }

  write(tool, args, create, afterInsert) {
    this.scope(args.workspace);
    return this.transaction(() => {
      if (this.artifacts.hasOperation(args.workspace, args.run, args.opId)) {
        throw new ToolError('OP_CONFLICT', 'This opId already names an artifact operation');
      }
      return this.appendEntry(tool, args, create, afterInsert);
    });
  }

  appendEntry(tool, args, create, afterInsert) {
    const {workspace, run, opId} = args;
    this.scope(workspace);
    // The tool validator emits properties in schema order and normalizes defaults.
    const fingerprint = sha256(JSON.stringify([tool, args]));
    const previous = this.db.prepare('SELECT * FROM entries WHERE workspace = ? AND run = ? AND op_id = ?').get(workspace, run, opId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ToolError('OP_CONFLICT', 'This opId already names a different write');
      return packet(previous);
    }
    const current = this.run(workspace, run);
    const entry = create(current);
    const seq = (current?.last_seq ?? 0) + 1;
    const { kind, inputVersion, ref = null, step = null, body = null, summary = null,
      targetRef = null, decision = null, reason = null } = entry;
    const byteCount = body?.length ?? null;
    this.db.prepare(`INSERT INTO runs VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace, run) DO UPDATE SET input_version = excluded.input_version, last_seq = excluded.last_seq`)
      .run(workspace, run, inputVersion, seq);
    this.db.prepare(`INSERT INTO entries (workspace, run, seq, op_id, fingerprint, kind, input_version,
      ref, step, byte_count, body, digest, summary, target_ref, decision, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(workspace, run, seq, opId, fingerprint, kind, inputVersion, ref, step, byteCount,
        body, body === null ? null : sha256(body), summary, targetRef, decision, reason);
    const result = packet({ seq, kind, input_version: inputVersion, ref, step, byte_count: byteCount, target_ref: targetRef, decision });
    afterInsert?.(result);
    return result;
  }

  submit(args) {
    const { workspace, run, steps } = args;
    if ((args.text === undefined) === (args.patches === undefined)) {
      throw new ToolError('INVALID_ARGUMENT', 'Supply exactly one of text or patches');
    }
    if (steps && new Set(steps).size !== steps.length) {
      throw new ToolError('INVALID_ARGUMENT', 'Planned steps must be distinct');
    }
    return this.write('submit', args, current => this.inputEntry(args, current), ({ inputVersion }) => {
      // Resolve the plan only on a new input. Replays keep their original fingerprint
      // and older unplanned versions remain unchanged. An explicit [] ends inheritance.
      const plan = steps ?? (inputVersion > 1
        ? this.plannedSteps({ workspace, run, inputVersion: inputVersion - 1 }) : undefined);
      if (plan?.length) this.db.prepare('INSERT INTO branch_plans VALUES (?, ?, ?, ?)')
        .run(workspace, run, inputVersion, JSON.stringify(plan));
    });
  }

  inputEntry(args, current) {
    const inputVersion = current?.input_version ?? 0;
    if (args.expectedVersion !== inputVersion) {
      throw new ToolError('VERSION_CONFLICT', 'Supply the current input version before replacing input', { inputVersion });
    }
    this.artifacts.assertCanRevise(args.workspace, args.run, inputVersion);
    let text = args.text;
    if (args.patches !== undefined) {
      if (!current) throw new ToolError('INVALID_ARGUMENT', 'Use text for the first input');
      // Resolve only on a fresh write, under the same lock as the version check.
      const base = this.db.prepare(`SELECT body, byte_count, digest FROM entries
        WHERE workspace = ? AND run = ? AND input_version = ? AND kind = 'input'`)
        .get(args.workspace, args.run, inputVersion);
      if (!base?.body || base.body.length !== base.byte_count || base.body.length > MAX_TEXT_BYTES ||
          sha256(base.body) !== base.digest || !isUtf8(base.body)) {
        throw new ToolError('ARCHIVE_INTEGRITY', 'Cannot verify the saved input');
      }
      text = applyInputDelta(Buffer.from(base.body).toString('utf8'), args.patches);
    }
    return { kind: 'input', inputVersion: inputVersion + 1, ref: `ll1:${randomBytes(16).toString('base64url')}`,
      body: Buffer.from(text) };
  }

  checkpoint(args) {
    return this.write('checkpoint', args, current => this.checkpointEntry(args, current));
  }

  checkpointEntry(args, current) {
    if (!current) throw new ToolError('NOT_FOUND', 'Submit this run before saving a step');
    if (args.inputVersion !== current.input_version) {
      throw new ToolError('STALE_INPUT', 'Use the current input version for new work', { inputVersion: current.input_version });
    }
    return { kind: args.kind, inputVersion: args.inputVersion, ref: `ll1:${randomBytes(16).toString('base64url')}`,
      step: args.step, body: Buffer.from(args.text), summary: args.summary ?? null };
  }

  review(args) {
    return this.write('review', args, current => this.reviewEntry(args, current));
  }

  reviewEntry(args, current) {
    if (!hasVisibleText(args.reason)) throw new ToolError('INVALID_ARGUMENT', 'Supply a nonblank review reason');
    const target = this.scopedRef(args.workspace, args.run, args.ref);
    if (this.artifacts.isArtifactRef(args.ref)) {
      throw new ToolError('INVALID_TARGET', 'Use leanlink_review_artifacts to review staged artifacts');
    }
    if (target.kind !== 'result') throw new ToolError('INVALID_TARGET', 'Only saved results can be reviewed');
    if (args.decision === 'accepted' && !hasVisibleText(Buffer.from(target.body).toString('utf8'))) {
      throw new ToolError('INVALID_TARGET', 'Cannot accept a blank result', { step: target.step });
    }
    if (target.input_version !== current.input_version ||
        (args.inputVersion !== undefined && args.inputVersion !== current.input_version)) {
      throw new ToolError('STALE_INPUT', 'Review results for the current input version', { inputVersion: current.input_version });
    }
    if (args.step !== undefined && (target.step !== args.step ||
        this.latestResult(args, args.step, current.last_seq)?.ref !== args.ref)) {
      throw new ToolError('INVALID_TARGET', 'Use the latest result for the specified step', { step: args.step });
    }
    if (this.db.prepare('SELECT 1 FROM entries WHERE target_ref = ?').get(args.ref)) {
      throw new ToolError('ALREADY_REVIEWED', 'This result already has a recorded decision; submit another result for a new review');
    }
    return { kind: 'review', inputVersion: target.input_version, step: target.step,
      targetRef: args.ref, decision: args.decision, reason: args.reason };
  }

  plannedSteps({ workspace, run, inputVersion }) {
    const plan = this.db.prepare('SELECT steps FROM branch_plans WHERE workspace = ? AND run = ? AND input_version = ?')
      .get(workspace, run, inputVersion);
    return plan && JSON.parse(plan.steps);
  }

  latestResult({ workspace, run, inputVersion }, step, cutoff) {
    // Archive-only connections can share a database with a file-enabled host.
    const excludeFiles = this.artifacts.tableExists('artifact_stages')
      ? 'AND NOT EXISTS (SELECT 1 FROM artifact_stages s WHERE s.ref = r.ref)' : '';
    return this.db.prepare(`SELECT r.ref, d.decision FROM entries r
      LEFT JOIN entries d ON d.target_ref = r.ref AND d.seq <= ?
      WHERE r.workspace = ? AND r.run = ? AND r.step = ? AND r.input_version = ? AND r.kind = 'result' AND r.seq <= ?
      ${excludeFiles}
      ORDER BY r.seq DESC LIMIT 1`).get(cutoff, workspace, run, step, inputVersion, cutoff);
  }

  coverage(scope, cutoff) {
    const steps = this.plannedSteps(scope);
    if (!steps) return {};
    const pending = [], rejected = [];
    for (const step of steps) {
      const result = this.latestResult(scope, step, cutoff);
      if (!result?.decision) pending.push(step);
      else if (result.decision === 'rejected') rejected.push(step);
    }
    return { coverage: { pending, rejected, complete: !pending.length && !rejected.length } };
  }

  reviewResults(args,{beforeReview,afterReview}={}) {
    const { workspace, run, inputVersion, opId, results, expectedSeq, newRun } = args;
    this.scope(workspace);
    const steps = new Set();
    let bytes = 0;
    if (newRun !== undefined) {
      if (inputVersion !== 1 || (expectedSeq ?? 0) !== 0 || !hasVisibleText(newRun.text) ||
          new Set(newRun.steps).size !== newRun.steps.length || results.some(r => r.ref !== undefined)) {
        throw new ToolError('INVALID_ARGUMENT', 'A new run needs version 1, unique planned steps, exact input and inline results');
      }
      bytes = Buffer.byteLength(newRun.text);
    }
    for (const { step, text, ref } of results) {
      if (steps.has(step) || (text === undefined) === (ref === undefined) || (text !== undefined && !hasVisibleText(text))) {
        throw new ToolError('INVALID_ARGUMENT', 'Use distinct steps with either nonblank text or a saved ref', { step });
      }
      steps.add(step);
      bytes += Buffer.byteLength(text ?? '');
    }
    if (bytes > MAX_TEXT_BYTES) throw new ToolError('INVALID_ARGUMENT', 'Batch text exceeds 1 MiB');
    return this.transaction(() => {
      beforeReview?.();
      if (this.artifacts.hasOperation(workspace, run, opId)) {
        throw new ToolError('OP_CONFLICT', 'This opId already names an artifact operation');
      }
      // Check the snapshot once, inside BEGIN IMMEDIATE and before any new batch entries.
      // Existing operations must still reach appendEntry for exact replay or OP_CONFLICT.
      let input;
      if (newRun !== undefined) {
        // Save the exact request, plan, results and decisions in one transaction.
        // A fresh opId can never attach this shortcut to a pre-existing run.
        const open = { workspace, run, opId: `#input:${opId}`, expectedVersion: 0, ...newRun };
        input = this.appendEntry('submit', open, current => this.inputEntry(open, current), () => {
          this.db.prepare('INSERT INTO branch_plans VALUES (?, ?, ?, ?)')
            .run(workspace, run, 1, JSON.stringify(newRun.steps));
        });
      } else if (expectedSeq !== undefined && !this.db.prepare(
        'SELECT 1 FROM entries WHERE workspace = ? AND run = ? AND op_id = ?'
      ).get(workspace, run, opId)) {
        const current = this.run(workspace, run);
        if (!current) throw new ToolError('NOT_FOUND', 'Submit this run before reviewing results');
        if (expectedSeq !== current.last_seq) {
          throw new ToolError('SEQ_CONFLICT', 'Run history changed. Look up the latest results before reviewing again',
            { throughSeq: current.last_seq });
        }
      }
      const plan = this.plannedSteps(args);
      const scope = { workspace, run, inputVersion };
      const reviews = results.map(({ step, text, ref, decision, reason }, index) => {
        if (plan && !plan.includes(step)) throw new ToolError('INVALID_ARGUMENT', 'Unplanned step', { step });
        // Internal IDs cannot be supplied by an MCP caller. The first decision binds
        // the public opId to the entire ordered batch, including later decisions.
        if (!ref) {
          const item = { ...scope, opId: `#result:${index}:${opId}`, kind: 'result', step, text };
          ref = this.appendEntry('checkpoint', item, current => this.checkpointEntry(item, current)).ref;
        }
        const review = { ...scope, opId: `#decision:${index}:${opId}`, step, ref, decision, reason };
        return this.appendEntry('review_results', index === 0 ? args : review, current => this.reviewEntry(review, current));
      });
      const throughSeq = reviews.at(-1).seq;
      const outcome = { inputVersion, throughSeq, ...(input ? { inputRef: input.ref } : {}),
        results: reviews.map(({ step, ref, decision }) => ({ step, ref, decision })),
        ...this.coverage(scope, throughSeq) };
      // Local Quick receipts must commit with their decisions. These hooks
      // are internal and synchronous, never supplied by an MCP payload.
      return afterReview ? afterReview(outcome) : outcome;
    });
  }

  lookup({ workspace, run, step, afterSeq = 0, throughSeq, limit = 12 }) {
    this.scope(workspace);
    if (run === undefined) {
      if (step !== undefined || afterSeq !== 0 || (throughSeq !== undefined && throughSeq !== 0)) {
        throw new ToolError('INVALID_ARGUMENT', 'Specify a run to filter by step or page through history');
      }
      // Sequence positions are per run. The latest entry rowid orders activity across runs.
      const rows = this.db.prepare(`SELECT r.run, r.input_version AS inputVersion, r.last_seq AS throughSeq
        FROM runs r JOIN entries e ON e.workspace = r.workspace AND e.run = r.run AND e.seq = r.last_seq
        WHERE r.workspace = ? ORDER BY e.rowid DESC LIMIT ?`).all(workspace, limit);
      return { runs: rows.map(row => ({ ...row })) };
    }
    const current = this.run(workspace, run);
    if (!current) throw new ToolError('NOT_FOUND', 'This workspace and run have no saved input');
    const cutoff = throughSeq ?? current.last_seq;
    if (afterSeq > cutoff || cutoff > current.last_seq) throw new ToolError('INVALID_CURSOR', 'Use sequence positions from this run');
    const bound = this.db.prepare(`SELECT input_version FROM entries WHERE workspace = ? AND run = ? AND seq <= ?
      ORDER BY seq DESC LIMIT 1`).get(workspace, run, cutoff);
    const found = step === undefined
      ? this.db.prepare(`SELECT seq, kind, input_version, ref, target_ref, step, byte_count, summary, decision, reason
          FROM entries WHERE workspace = ? AND run = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`)
        .all(workspace, run, afterSeq, cutoff, limit + 1)
      : this.db.prepare(`SELECT seq, kind, input_version, ref, target_ref, step, byte_count, summary, decision, reason
          FROM entries WHERE workspace = ? AND run = ? AND step = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`)
        .all(workspace, run, step, afterSeq, cutoff, limit + 1);
    const page = found.slice(0, limit);
    const inputVersion = bound?.input_version ?? 0;
    return { inputVersion, throughSeq: cutoff, ...this.coverage({ workspace, run, inputVersion }, cutoff),
      entries: page.map(row => ({ ...packet(row), ...(row.summary === null ? {} : { summary: row.summary }),
        ...(row.reason === null ? {} : { reason: row.reason }) })),
      nextAfterSeq: found.length > limit ? page.at(-1).seq : null };
  }

  read({ workspace, run, ref, start, bytes }) {
    this.scope(workspace);
    const read = () => {
      const row = this.scopedRef(workspace, run, ref);
      const data = Buffer.from(row.body);
      const continuationByte = index => (data[index] & 0xc0) === 0x80;
      if (start > data.length || continuationByte(start)) {
        throw new ToolError('INVALID_CURSOR', 'Use the returned nextStart or another UTF-8 character boundary');
      }
      let end = Math.min(start + bytes, data.length);
      while (end < data.length && continuationByte(end)) end++;
      const output = { ref, inputVersion: row.input_version, start, bytes: end - start, totalBytes: data.length,
        nextStart: end === data.length ? null : end, sha256: row.digest, text: data.toString('utf8', start, end) };
      if (this.artifactsEnabled && end > start && this.artifacts.isArtifactRef(ref)) {
        if (sha256(data) !== row.digest) throw new ToolError('ARTIFACT_INTEGRITY', 'The staged content does not match its archived digest');
        output.readToken = this.artifacts.recordRangeRead(workspace, run, row.input_version, ref, start, end);
      }
      return output;
    };
    return this.artifactsEnabled ? this.transaction(read) : read();
  }
}
