import { createHash, randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { buildArtifactEvidence, MAX_ARTIFACT_RANGE_BYTES } from './artifact-evidence.mjs';
import { artifactFingerprint, checkArtifactText, publishArtifact, validateArtifactOutputs } from './artifact-files.mjs';
import { applyArtifactPatch } from './artifact-patch.mjs';
import { hasVisibleText, ID_PATTERN, MAX_TEXT_BYTES, REF_PATTERN, ToolError } from './store.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const MAX_FAILURE_DIAGNOSTIC = 320;

function normalizeReviews(reviews) {
  if (!Array.isArray(reviews) || !reviews.length || reviews.length > 50) {
    throw new ToolError('INVALID_ARGUMENT', 'Supply between 1 and 50 artifact decisions');
  }
  const seen = new Set();
  const refPattern = new RegExp(REF_PATTERN);
  const criterionPattern = new RegExp(ID_PATTERN);
  return reviews.map(review => {
    if (!review || typeof review !== 'object' ||
        Object.keys(review).some(key => !['ref', 'decision', 'reason', 'criterion'].includes(key)) ||
        typeof review.ref !== 'string' || !refPattern.test(review.ref) ||
        !['accepted', 'rejected'].includes(review.decision) ||
        typeof review.reason !== 'string' || !review.reason.isWellFormed() ||
        !hasVisibleText(review.reason) || Array.from(review.reason).length > 320) {
      throw new ToolError('INVALID_ARGUMENT', 'Each artifact decision needs a reference, decision and reason');
    }
    const { ref, decision, reason, criterion } = review;
    if (Object.hasOwn(review, 'criterion') && (decision !== 'rejected' ||
        typeof criterion !== 'string' || criterionPattern.exec(criterion)?.[0] !== criterion)) {
      throw new ToolError('INVALID_ARGUMENT', 'A review criterion is only valid for a rejection and must be a criterion ID');
    }
    if (seen.has(ref)) throw new ToolError('INVALID_ARGUMENT', 'An artifact may be reviewed only once in a batch');
    seen.add(ref);
    return { ref, decision, reason, ...(criterion === undefined ? {} : { criterion }) };
  });
}

function checkDigest(row) {
  if (!row.body || digest(row.body) !== row.digest) {
    throw new ToolError('ARTIFACT_INTEGRITY', 'The staged content does not match its archived digest', { step: row.step });
  }
}

function stageStatus(row) {
  if (!row) return 'pending';
  if (row.decision === 'rejected') return 'rejected';
  if (row.issues.length || row.failures.length) return 'invalid';
  if (row.retest.length) return 'awaiting_retest';
  return row.decision === 'accepted' ? 'approved' : 'staged';
}

function checkHostEvidence(row) {
  if (row.failures.length) {
    throw new ToolError('ARTIFACT_HOST_FAILURE', 'Fix the recorded failure and have the host retest the replacement',
      { step: row.step, ref: row.ref, failures: row.failures });
  }
  if (row.retest.length) {
    throw new ToolError('ARTIFACT_RETEST_REQUIRED', 'Have the host verify these criteria against this exact replacement',
      { step: row.step, ref: row.ref, criteria: row.retest });
  }
  if (row.unread) {
    throw new ToolError('ARTIFACT_REVIEW_INCOMPLETE', 'The default bundle was truncated. Continue with leanlink_read at this gap before approval',
      { step: row.step, ref: row.ref, unread: row.unread });
  }
}

function repairBudget(policy, row) {
  const used = Math.max(0, (row?.stages ?? 1) - 1);
  return { limit: policy.limit, used, remaining: Math.max(0, policy.limit - used) };
}

export class ArtifactFlow {
  constructor(archive, root) {
    this.archive = archive;
    this.db = archive.db;
    if (root === undefined) return;
    if (typeof root !== 'string' || !isAbsolute(root)) {
      throw new ToolError('ARTIFACT_SCOPE_REQUIRED', 'The configured artifact root must be an absolute directory');
    }
    this.root = realpathSync(root);
    if (!statSync(this.root).isDirectory()) {
      throw new ToolError('ARTIFACT_SCOPE_REQUIRED', 'The configured artifact root must be a directory');
    }
    archive.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS artifact_plans (
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        input_version INTEGER NOT NULL,
        root TEXT NOT NULL,
        outputs TEXT NOT NULL,
        publishing INTEGER NOT NULL DEFAULT 0 CHECK (publishing IN (0, 1)),
        delivered TEXT,
        PRIMARY KEY (workspace, run, input_version),
        FOREIGN KEY (workspace, run) REFERENCES runs(workspace, run)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_stages (
        ref TEXT PRIMARY KEY REFERENCES entries(ref),
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        input_version INTEGER NOT NULL,
        step TEXT NOT NULL,
        issues TEXT NOT NULL,
        FOREIGN KEY (workspace, run, input_version) REFERENCES artifact_plans(workspace, run, input_version)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS artifact_stages_scope
        ON artifact_stages(workspace, run, input_version, step);
      CREATE TABLE IF NOT EXISTS artifact_failure_evidence (
        ref TEXT NOT NULL REFERENCES artifact_stages(ref),
        criterion TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        diagnostic TEXT NOT NULL,
        PRIMARY KEY (ref, criterion)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_pass_evidence (
        ref TEXT NOT NULL REFERENCES artifact_stages(ref),
        criterion TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        PRIMARY KEY (ref, criterion)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_range_reads (
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        input_version INTEGER NOT NULL,
        ref TEXT NOT NULL REFERENCES artifact_stages(ref),
        start INTEGER NOT NULL,
        end INTEGER NOT NULL,
        token TEXT PRIMARY KEY
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS artifact_range_reads_identity
        ON artifact_range_reads(workspace, run, input_version, ref, start, end);
      CREATE TABLE IF NOT EXISTS artifact_full_reviews (
        ref TEXT PRIMARY KEY REFERENCES artifact_stages(ref),
        total_bytes INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_operations (
        workspace TEXT NOT NULL,
        run TEXT NOT NULL,
        op_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        response TEXT,
        PRIMARY KEY (workspace, run, op_id),
        FOREIGN KEY (workspace, run) REFERENCES runs(workspace, run)
      ) STRICT;
    `));
  }

  tableExists(name) {
    return this.root !== undefined || !!this.db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ? AND type = ?')
      .get(name, 'table');
  }

  isArtifactRef(ref) {
    return this.tableExists('artifact_stages') && !!this.db.prepare('SELECT 1 FROM artifact_stages WHERE ref = ?').get(ref);
  }

  recordRangeRead(workspace, run, inputVersion, ref, start, end) {
    const token = 'lr1:' + randomBytes(16).toString('base64url');
    this.db.prepare(
      'INSERT OR IGNORE INTO artifact_range_reads (workspace, run, input_version, ref, start, end, token) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(workspace, run, inputVersion, ref, start, end, token);
    return this.db.prepare(
      'SELECT token FROM artifact_range_reads WHERE workspace = ? AND run = ? AND input_version = ? AND ref = ? AND start = ? AND end = ?',
    ).get(workspace, run, inputVersion, ref, start, end).token;
  }

  // Return only the first uncovered interval. A read of the tail cannot hide
  // a skipped page. Ranges and obligations both belong to an immutable ref.
  firstGap(workspace, run, inputVersion, ref) {
    const review = this.db.prepare('SELECT total_bytes FROM artifact_full_reviews WHERE ref = ?').get(ref);
    if (!review) return;
    let start = 0;
    const ranges = this.db.prepare(`SELECT start, end FROM artifact_range_reads
      WHERE workspace = ? AND run = ? AND input_version = ? AND ref = ? ORDER BY start, end`);
    for (const range of ranges.iterate(workspace, run, inputVersion, ref)) {
      if (range.start > start) return { start, bytes: Math.min(range.start - start, MAX_ARTIFACT_RANGE_BYTES) };
      start = Math.max(start, range.end);
    }
    if (start < review.total_bytes) return { start, bytes: Math.min(review.total_bytes - start, MAX_ARTIFACT_RANGE_BYTES) };
  }

  hasOperation(workspace, run, opId) {
    return this.tableExists('artifact_operations') && !!this.db.prepare(
      'SELECT 1 FROM artifact_operations WHERE workspace = ? AND run = ? AND op_id = ?',
    ).get(workspace, run, opId);
  }

  assertCanRevise(workspace, run, inputVersion) {
    const active = this.tableExists('artifact_plans') && this.db.prepare(
      'SELECT 1 FROM artifact_plans WHERE workspace = ? AND run = ? AND input_version = ? AND publishing = 1 AND delivered IS NULL',
    ).get(workspace, run, inputVersion);
    if (active) {
      throw new ToolError('ARTIFACT_PLAN_LOCKED', 'Reconcile the pending publication before revising this run input');
    }
  }

  scope(workspace, run) {
    this.archive.scope(workspace);
    if (this.root === undefined) {
      throw new ToolError('ARTIFACT_SCOPE_REQUIRED', 'The host has not configured an artifact output root');
    }
    const binding = this.db.prepare('SELECT root FROM artifact_plans WHERE workspace = ? AND run = ? LIMIT 1')
      .get(workspace, run);
    if (binding && binding.root !== this.root) {
      throw new ToolError('ARTIFACT_SCOPE_MISMATCH', 'This run is bound to a different artifact output root');
    }
  }

  current(workspace, run, inputVersion) {
    const current = this.archive.run(workspace, run);
    if (!current) throw new ToolError('NOT_FOUND', 'Submit run input before creating or inspecting an artifact plan');
    if (current.input_version !== inputVersion) {
      throw new ToolError('STALE_INPUT', 'Use the current input version for artifact work', { inputVersion: current.input_version });
    }
  }

  plan(workspace, run, inputVersion) {
    this.current(workspace, run, inputVersion);
    const row = this.db.prepare('SELECT * FROM artifact_plans WHERE workspace = ? AND run = ? AND input_version = ?')
      .get(workspace, run, inputVersion);
    if (!row) throw new ToolError('NOT_FOUND', 'This input version does not have an artifact plan');
    return { ...row, outputs: JSON.parse(row.outputs) };
  }

  openPlan(workspace, run, inputVersion) {
    const plan = this.plan(workspace, run, inputVersion);
    if (plan.publishing || plan.delivered) {
      throw new ToolError('ARTIFACT_PLAN_LOCKED', 'Publication has started, so the approved snapshots cannot be replaced');
    }
    return plan;
  }

  operation(name, args) {
    const { workspace, run, opId } = args;
    const fingerprint = digest(JSON.stringify([name, args]));
    const existing = this.db.prepare(
      'SELECT fingerprint, response FROM artifact_operations WHERE workspace = ? AND run = ? AND op_id = ?',
    ).get(workspace, run, opId);
    if (existing && existing.fingerprint !== fingerprint) {
      throw new ToolError('OP_CONFLICT', 'This opId already names a different write');
    }
    if (!existing && this.db.prepare('SELECT 1 FROM entries WHERE workspace = ? AND run = ? AND op_id = ?')
      .get(workspace, run, opId)) {
      throw new ToolError('OP_CONFLICT', 'This opId already names a different write');
    }
    return { fingerprint, existing, response: existing?.response == null ? null : JSON.parse(existing.response) };
  }

  saveOperation({ workspace, run, opId }, op, response) {
    this.db.prepare(`INSERT INTO artifact_operations (workspace, run, op_id, fingerprint, response)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace, run, op_id) DO UPDATE SET response = excluded.response`)
      .run(workspace, run, opId, op.fingerprint, response === null ? null : JSON.stringify(response));
  }

  planArtifacts(args) {
    const { workspace, run, inputVersion } = args;
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      const outputs = validateArtifactOutputs(args.outputs);
      const op = this.operation('plan_artifacts', { ...args, outputs });
      if (op.response) return op.response;
      this.insertPlan(workspace, run, inputVersion, outputs);
      const response = { workspace, run, inputVersion, outputs, status: 'planned' };
      this.saveOperation(args, op, response);
      return response;
    });
  }

  insertPlan(workspace, run, inputVersion, outputs) {
    this.current(workspace, run, inputVersion);
    const alreadyPlanned = this.db.prepare('SELECT 1 FROM artifact_plans WHERE workspace = ? AND run = ? AND input_version = ?')
      .get(workspace, run, inputVersion);
    if (alreadyPlanned) throw new ToolError('ARTIFACT_PLAN_EXISTS', 'This version already has an immutable artifact plan');
    const baseline = outputs.map(output => ({ ...output, priorSha256: artifactFingerprint(this.root, output.path) }));
    this.db.prepare(`INSERT INTO artifact_plans (workspace, run, input_version, root, outputs) VALUES (?, ?, ?, ?, ?)`)
      .run(workspace, run, inputVersion, this.root, JSON.stringify(baseline));
  }

  beginArtifactRun(args) {
    const { workspace, run, opId, expectedVersion, text } = args;
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      if (typeof text !== 'string' || !text.isWellFormed() || Buffer.byteLength(text) > MAX_TEXT_BYTES) {
        throw new ToolError('INVALID_ARGUMENT', 'Use well-formed UTF-8 task input within the archive size limit');
      }
      const outputs = validateArtifactOutputs(args.outputs);
      const op = this.operation('begin_artifact_run', { ...args, outputs });
      if (op.response) return op.response;
      const operationKey = digest(JSON.stringify([workspace, run, opId])).slice(0, 56);
      const input = { workspace, run, opId: '#artifact-begin-input-' + operationKey, expectedVersion, text };
      const { inputVersion, ref: inputRef } = this.archive.appendEntry('begin_artifact_run_input', input,
        current => this.archive.inputEntry(input, current));
      this.insertPlan(workspace, run, inputVersion, outputs);
      const response = { inputVersion, inputRef, status: 'planned' };
      this.saveOperation(args, op, response);
      return response;
    });
  }

  stageArtifact(args) {
    return this.writeArtifact('stage_artifact', args, () => ({ step: args.step, text: args.text }));
  }

  patchArtifact(args) {
    const { workspace, run, inputVersion, baseRef, sha256, edits } = args;
    return this.writeArtifact('patch_artifact', args, () => {
      const base = this.archive.scopedRef(workspace, run, baseRef);
      const current = this.latestStages(workspace, run, inputVersion).get(base.step);
      if (current?.ref !== baseRef || base.input_version !== inputVersion || base.digest !== sha256) {
        throw new ToolError('ARTIFACT_PATCH_STALE', 'Patch the latest snapshot with its exact SHA-256', { step: base.step });
      }
      checkDigest(base);
      return { step: base.step, text: applyArtifactPatch(Buffer.from(base.body).toString('utf8'), edits) };
    });
  }

  writeArtifact(operation, args, prepare) {
    const { workspace, run, inputVersion, opId, summary } = args;
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      if (this.hasOperation(workspace, run, opId)) {
        throw new ToolError('OP_CONFLICT', 'This opId already names a different write');
      }
      let issues;
      const record = this.archive.appendEntry(operation, args, () => {
        const plan = this.openPlan(workspace, run, inputVersion);
        const { step, text } = prepare();
        if (typeof text !== 'string' || !text.isWellFormed() || Buffer.byteLength(text) > MAX_TEXT_BYTES) {
          throw new ToolError('INVALID_ARGUMENT', 'Use well-formed UTF-8 artifact text within the archive size limit');
        }
        const output = plan.outputs.find(item => item.step === step);
        if (!output) throw new ToolError('INVALID_TARGET', 'This step is not declared in the artifact plan', { step });
        const body = Buffer.from(text, 'utf8');
        if (operation === 'stage_artifact') {
          const previous = this.latestStages(workspace, run, inputVersion).get(step);
          if (args.baseRef !== undefined && previous?.ref !== args.baseRef) {
            throw new ToolError('ARTIFACT_STAGE_STALE', 'Inspect the current snapshot before replacing it', { step });
          }
          if (!output.repair && stageStatus(previous) === 'approved' && args.baseRef === undefined) {
            throw new ToolError('ARTIFACT_BASE_REQUIRED', 'Inspect the approved snapshot and supply its baseRef for a replacement', { step });
          }
        }
        if (output.repair) this.guardArtifactRepair(workspace, run, inputVersion, output, body);
        issues = checkArtifactText(output, text);
        return { kind: 'result', inputVersion, ref: `ll1:${randomBytes(16).toString('base64url')}`,
          step, body, summary: summary ?? null };
      }, ({ ref, step }) => {
        this.db.prepare('INSERT INTO artifact_stages VALUES (?, ?, ?, ?, ?, ?)')
          .run(ref, workspace, run, inputVersion, step, JSON.stringify(issues));
      });
      const trusted = this.db.prepare('SELECT s.issues, e.digest FROM artifact_stages s JOIN entries e ON e.ref = s.ref WHERE s.ref = ?')
        .get(record.ref);
      if (!trusted) throw new ToolError('ARTIFACT_INTEGRITY', 'The staged artifact metadata is missing', { step: record.step });
      issues = JSON.parse(trusted.issues);
      return { step: record.step, ref: record.ref, inputVersion, sha256: trusted.digest, status: issues.length ? 'invalid' : 'staged', issues };
    });
  }

  guardArtifactRepair(workspace, run, inputVersion, { step, repair }, body) {
    const previous = this.latestStages(workspace, run, inputVersion).get(step);
    if (!previous) return;
    const budget = repairBudget(repair, previous);
    const details = { step, ref: previous.ref, repair: budget };
    if (previous.decision !== 'rejected' && !previous.issues.length && !previous.failures.length) {
      throw new ToolError('ARTIFACT_REPAIR_NOT_REQUIRED', 'Repair requires a current host issue or a recorded blocking review', details);
    }
    if (!budget.remaining) {
      throw new ToolError('ARTIFACT_REPAIR_LIMIT', 'This step has exhausted its replacements for the current input version', details);
    }
    if (digest(body) === previous.digest) {
      throw new ToolError('ARTIFACT_REPAIR_UNCHANGED', 'The replacement must change the current artifact bytes', details);
    }
  }

  latestStages(workspace, run, inputVersion) {
    const rows = this.db.prepare(`
      SELECT ref, step, digest, summary, issues, decision, criterion, stages FROM (
        SELECT s.ref, s.step, e.digest, e.summary, s.issues, r.decision, r.summary AS criterion,
          COUNT(*) OVER (PARTITION BY s.step) AS stages,
          ROW_NUMBER() OVER (PARTITION BY s.step ORDER BY e.seq DESC) AS newest
        FROM artifact_stages s JOIN entries e ON e.ref = s.ref
        LEFT JOIN entries r ON r.target_ref = s.ref
        WHERE s.workspace = ? AND s.run = ? AND s.input_version = ?
      ) WHERE newest = 1
    `).all(workspace, run, inputVersion);
    const failures = this.db.prepare('SELECT criterion, diagnostic FROM artifact_failure_evidence WHERE ref = ? ORDER BY criterion');
    // A previously failed criterion follows its step until the host tests the latest bytes.
    const retest = this.db.prepare(`
      SELECT DISTINCT f.criterion FROM artifact_stages s JOIN artifact_failure_evidence f ON f.ref = s.ref
      WHERE s.workspace = ? AND s.run = ? AND s.input_version = ? AND s.step = ? AND s.ref <> ?
        AND NOT EXISTS (SELECT 1 FROM artifact_pass_evidence p WHERE p.ref = ? AND p.criterion = f.criterion AND p.sha256 = ?)
      ORDER BY f.criterion`);
    return new Map(rows.map(row => [row.step, { ...row, issues: JSON.parse(row.issues),
      unread: this.firstGap(workspace, run, inputVersion, row.ref),
      failures: failures.all(row.ref).map(({ criterion, diagnostic }) => ({ criterion, diagnostic })),
      retest: retest.all(workspace, run, inputVersion, row.step, row.ref, row.ref, row.digest).map(r => r.criterion) }]));
  }

  artifactStatus({ workspace, run, inputVersion }) {
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      const plan = this.plan(workspace, run, inputVersion);
      const latest = this.latestStages(workspace, run, inputVersion);
      return { workspace, run, inputVersion, ...this.describePlan(plan, latest) };
    });
  }

  describePlan(plan, latest) {
    const steps = plan.outputs.map(({ step, path, repair }) => {
      const row = latest.get(step);
      const evidenceRequired = repair?.criteria.filter(rule => rule.requiresEvidence).map(rule => rule.id);
      return { step, path, ref: row?.ref ?? null, status: stageStatus(row),
        summary: row?.summary ?? null, issues: row?.issues ?? [],
        ...(row?.failures.length ? { failures: row.failures } : {}),
        ...(row?.retest.length ? { retest: row.retest } : {}),
        ...(row?.unread ? { unread: row.unread } : {}),
        ...(repair ? { repair: { ...repairBudget(repair, row), criteria: repair.criteria.map(rule => rule.id),
          ...(evidenceRequired.length ? { evidenceRequired } : {}) },
          ...(row?.criterion ? { criterion: row.criterion } : {}) } : {}) };
    });
    return { status: plan.delivered ? 'delivered' : plan.publishing ? 'publishing' : 'planned', steps,
      ...(plan.delivered ? { live: this.deliveryState(JSON.parse(plan.delivered)) } : {}) };
  }

  reviewBundle({ workspace, run, inputVersion, selections, maxBytes }) {
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      const plan = this.plan(workspace, run, inputVersion);
      const latest = this.latestStages(workspace, run, inputVersion);
      const state = this.describePlan(plan, latest);
      // Resolve the default inside this transaction so a repair and the status
      // list cannot refer to different snapshots. Explicit [] stays status-only.
      const fullReview = selections === undefined;
      if (fullReview) {
        selections = state.steps.filter(step => step.status === 'staged')
          .map(({ ref }) => ({ ref, range: { bytes: MAX_ARTIFACT_RANGE_BYTES } }));
      }
      if (!selections.length) return { inputVersion, ...state, items: [], evidenceBytes: 0, maxBytes };
      const matches = new Map([...latest.values()].map(row => [row.ref, row]));
      const paths = new Map(plan.outputs.map(({ step, path }) => [step, path]));
      const digests = new Map();
      const sources = selections.map(({ ref, step, sections, range, priorRef, priorReadToken }) => {
        if ((ref === undefined) === (step === undefined)) {
          throw new ToolError('INVALID_ARGUMENT', 'Select exactly one artifact reference or step');
        }
        if ((sections === undefined) === (range === undefined)) {
          throw new ToolError('INVALID_ARGUMENT', 'Select sections or a byte range.');
        }
        if (priorReadToken !== undefined &&
            (range === undefined || priorRef === undefined || typeof priorReadToken !== 'string' ||
             !/^lr1:[A-Za-z0-9_-]{22}$/u.test(priorReadToken))) {
          throw new ToolError('INVALID_ARGUMENT', 'A range read token requires a prior artifact reference');
        }
        const current = ref === undefined ? latest.get(step) : matches.get(ref);
        if (!current) throw new ToolError('INVALID_TARGET', 'Select a step with a current staged result', ref === undefined ? { step } : { ref });
        const entry = this.archive.scopedRef(workspace, run, current.ref);
        checkDigest(entry);
        const source = { ref: current.ref, sections, range, path: paths.get(entry.step), text: Buffer.from(entry.body).toString('utf8') };
        digests.set(current.ref, entry.digest);
        if (priorRef !== undefined) {
          const prior = this.archive.scopedRef(workspace, run, priorRef);
          if (prior.step !== entry.step || prior.input_version !== inputVersion || prior.seq > entry.seq || !this.isArtifactRef(priorRef)) {
            throw new ToolError('INVALID_TARGET', 'Reuse a staged reference from this step and input version', { priorRef });
          }
          checkDigest(prior);
          const readRanges = range === undefined ? undefined : priorReadToken === undefined ? [] : this.db.prepare(
            'SELECT start, end FROM artifact_range_reads WHERE workspace = ? AND run = ? AND input_version = ? AND ref = ? AND token = ?',
          ).all(workspace, run, inputVersion, priorRef, priorReadToken);
          source.prior = { ref: priorRef, text: prior.body, ...(readRanges ? { readRanges } : {}) };
        }
        return source;
      });
      const evidence = buildArtifactEvidence(sources, maxBytes);
      for (const item of evidence.items) {
        if (fullReview && item.range.nextStart !== null) {
          this.db.prepare('INSERT OR IGNORE INTO artifact_full_reviews VALUES (?, ?)').run(item.ref, item.range.totalBytes);
        }
        if (item.range && item.range.end > item.range.start &&
            (typeof item.range.text === 'string' || item.range.status === 'unchanged')) {
          item.range.readToken = this.recordRangeRead(workspace, run, inputVersion, item.ref, item.range.start, item.range.end);
        }
        const step = state.steps.find(s => s.ref === item.ref);
        const unread = this.firstGap(workspace, run, inputVersion, item.ref);
        if (unread) step.unread = unread;
        else delete step.unread;
      }
      return { inputVersion, ...state, ...evidence,
        items: evidence.items.map(item => ({ ...item, sha256: digests.get(item.ref) })) };
    });
  }

  /** Record a failure observed by the host against the exact current candidate. Not exposed over MCP. */
  recordArtifactFailure({ workspace, run, inputVersion, ref, criterion, diagnostic }) {
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      if (typeof diagnostic !== 'string' || !diagnostic.isWellFormed() || !hasVisibleText(diagnostic) ||
          diagnostic.includes('\0') || Array.from(diagnostic).length > MAX_FAILURE_DIAGNOSTIC) {
        throw new ToolError('INVALID_ARGUMENT', 'Supply a short host failure diagnostic');
      }
      const plan = this.openPlan(workspace, run, inputVersion);
      const entry = this.archive.scopedRef(workspace, run, ref);
      const current = this.latestStages(workspace, run, inputVersion).get(entry.step);
      if (current?.ref !== ref || entry.input_version !== inputVersion) {
        throw new ToolError('INVALID_TARGET', 'Record a host failure only against the current staged artifact', { ref });
      }
      const output = plan.outputs.find(item => item.step === entry.step);
      if (!output?.repair?.criteria.some(rule => rule.id === criterion && rule.requiresEvidence)) {
        throw new ToolError('ARTIFACT_REPAIR_CRITERION', 'Select a declared criterion that requires host evidence', { step: entry.step });
      }
      checkDigest(entry);
      const existing = this.db.prepare('SELECT sha256, diagnostic FROM artifact_failure_evidence WHERE ref = ? AND criterion = ?')
        .get(ref, criterion);
      if (existing && (existing.sha256 !== entry.digest || existing.diagnostic !== diagnostic)) {
        throw new ToolError('ARTIFACT_REPAIR_EVIDENCE_CONFLICT', 'Host failure evidence for this artifact and criterion is immutable',
          { step: entry.step, ref, criterion });
      }
      if (!existing) this.db.prepare('INSERT INTO artifact_failure_evidence VALUES (?, ?, ?, ?)')
        .run(ref, criterion, entry.digest, diagnostic);
      return { step: entry.step, ref, criterion, sha256: entry.digest, status: 'recorded' };
    });
  }

  /** Only a trusted host may attest to a successful recheck of specific replacement bytes. */
  recordArtifactPass({ workspace, run, inputVersion, ref, criterion, sha256 }) {
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      this.openPlan(workspace, run, inputVersion);
      const entry = this.archive.scopedRef(workspace, run, ref);
      const row = this.latestStages(workspace, run, inputVersion).get(entry.step);
      if (row?.ref !== ref || entry.digest !== sha256) {
        throw new ToolError('INVALID_TARGET', 'Retest the current staged artifact and provide its SHA-256', { ref });
      }
      checkDigest(entry);
      if (row.failures.some(f => f.criterion === criterion)) {
        throw new ToolError('ARTIFACT_HOST_FAILURE', 'A recorded failure cannot be cleared on the same snapshot', { ref, criterion });
      }
      if (!row.retest.includes(criterion) && !this.db.prepare(
        'SELECT 1 FROM artifact_pass_evidence WHERE ref = ? AND criterion = ? AND sha256 = ?',
      ).get(ref, criterion, sha256)) {
        throw new ToolError('ARTIFACT_REPAIR_CRITERION', 'Retest a previously failed criterion on this step', { ref });
      }
      this.db.prepare('INSERT OR IGNORE INTO artifact_pass_evidence VALUES (?, ?, ?)').run(ref, criterion, sha256);
      return { step: entry.step, ref, criterion, sha256, status: 'verified' };
    });
  }

  reviewArtifacts(args) {
    const { workspace, run, inputVersion } = args;
    return this.archive.transaction(() => {
      this.scope(workspace, run);
      const reviews = normalizeReviews(args.reviews);
      const op = this.operation('review_artifacts', { ...args, reviews });
      if (op.response) return op.response;
      const plan = this.openPlan(workspace, run, inputVersion);
      const response = { inputVersion, reviews: this.recordArtifactReviews(args, reviews, plan) };
      this.saveOperation(args, op, response);
      return response;
    });
  }

  recordArtifactReviews({ workspace, run, inputVersion, opId }, reviews, plan) {
    const latest = new Map([...this.latestStages(workspace, run, inputVersion).values()].map(row => [row.ref, row]));
    const policies = new Map(plan.outputs.map(({ step, repair }) => [step, repair]));
    const decisions = reviews.map(({ ref, decision, reason, criterion }) => {
      const row = latest.get(ref);
      if (!row) throw new ToolError('INVALID_TARGET', 'Review the latest staged artifact in this input version', { ref });
      if (row.decision) throw new ToolError('ALREADY_REVIEWED', 'This staged artifact already has a review', { step: row.step });
      if (decision === 'accepted') checkHostEvidence(row);
      if (decision === 'accepted' && row.issues.length) {
        throw new ToolError('ARTIFACT_INVALID', 'Resolve the machine validation issues before approval', { step: row.step, issues: row.issues });
      }
      checkDigest(this.archive.scopedRef(workspace, run, ref));
      const policy = policies.get(row.step);
      const declared = policy?.criteria.find(rule => rule.id === criterion);
      const structural = row.issues.some(issue => issue.code !== 'additional_issues' && issue.code === criterion);
      if ((policy && decision === 'rejected' && !declared && !structural) || (criterion !== undefined && !policy)) {
        throw new ToolError('ARTIFACT_REPAIR_CRITERION', 'Use a declared criterion ID or a current host issue code for a guarded rejection',
          { step: row.step, criteria: policy?.criteria.map(rule => rule.id) ?? [],
            issueCodes: [...new Set(row.issues.map(issue => issue.code))].filter(code => code !== 'additional_issues') });
      }
      if (decision === 'rejected' && declared?.requiresEvidence && !structural && !this.db.prepare(
        'SELECT 1 FROM artifact_failure_evidence WHERE ref = ? AND criterion = ? AND sha256 = ?',
      ).get(ref, criterion, row.digest)) {
        throw new ToolError('ARTIFACT_REPAIR_EVIDENCE', 'This criterion requires a host-recorded failure for the current artifact',
          { step: row.step, ref, criterion });
      }
      return { step: row.step, ref, decision, reason, criterion,
        repair: policy && decision === 'rejected' ? repairBudget(policy, row) : undefined };
    });
    const prefix = opId.startsWith('#') ? '#artifact-review-' : 'artifact-review-';
    for (const { step, ref, decision, reason, criterion } of decisions) {
      const reviewId = prefix + digest(JSON.stringify([workspace, run, opId, ref])).slice(0, 56);
      this.archive.appendEntry('review_artifact', {
        workspace, run, opId: reviewId, ref, decision, reason, ...(criterion === undefined ? {} : { criterion }),
      }, () => ({
        kind: 'review', inputVersion, step, targetRef: ref, decision, reason, summary: criterion ?? null,
      }));
    }
    return decisions.map(({ step, ref, decision, criterion, repair }) => ({
      step, ref, decision, ...(criterion === undefined ? {} : { criterion, repair }),
    }));
  }

  deliveryTargets(plan) {
    const { workspace, run, input_version: inputVersion } = plan;
    const latest = this.latestStages(workspace, run, inputVersion);
    return plan.outputs.map(output => {
      const row = latest.get(output.step);
      if (row) checkHostEvidence(row);
      if (stageStatus(row) !== 'approved') {
        throw new ToolError('ARTIFACT_NOT_APPROVED', 'All declared steps need a valid approved result', { step: output.step });
      }
      const entry = this.archive.scopedRef(workspace, run, row.ref);
      checkDigest(entry);
      return { ...output, ref: row.ref, sha256: entry.digest, bytes: entry.byte_count, body: entry.body };
    });
  }

  checkDestination(target, retry) {
    const live = artifactFingerprint(this.root, target.path);
    if (live !== target.priorSha256 && !(retry && live === target.sha256)) {
      throw new ToolError('ARTIFACT_CONFLICT', 'The destination changed since the artifact plan was created', { step: target.step });
    }
    return live;
  }

  startPublication(plan) {
    if (plan.publishing) return;
    for (const target of this.deliveryTargets(plan)) {
      const issues = checkArtifactText(target, target.body);
      if (issues.length) {
        throw new ToolError('ARTIFACT_INVALID', 'Resolve the machine validation issues before publication', { step: target.step, issues });
      }
      this.checkDestination(target, false);
    }
    this.db.prepare('UPDATE artifact_plans SET publishing = 1 WHERE workspace = ? AND run = ? AND input_version = ?')
      .run(plan.workspace, plan.run, plan.input_version);
  }

  deliveryState({ receipts }) {
    const changedSteps = receipts.filter(r => artifactFingerprint(this.root, r.path) !== r.sha256).map(r => r.step);
    return { matches: changedSteps.length === 0, changedSteps };
  }

  verifiedDelivery(plan) {
    const response = JSON.parse(plan.delivered);
    const live = this.deliveryState(response);
    if (!live.matches) throw new ToolError('ARTIFACT_DRIFT', 'Delivered files have changed or are missing. Inspect them before creating a new plan', live);
    return response;
  }

  deliverArtifacts(args) {
    const { workspace, run, inputVersion } = args;
    const intent = this.archive.transaction(() => {
      this.scope(workspace, run);
      const op = this.operation('deliver_artifacts', args);
      if (op.response) return { response: op.response };
      const plan = this.plan(workspace, run, inputVersion);
      if (plan.delivered) {
        const response = this.verifiedDelivery(plan);
        this.saveOperation(args, op, response);
        return { response };
      }
      this.startPublication(plan);
      this.saveOperation(args, op, null);
      return {};
    });
    if (intent.response) return intent.response;

    return this.archive.transaction(() => {
      this.scope(workspace, run);
      const op = this.operation('deliver_artifacts', args);
      if (op.response) return op.response;
      const plan = this.plan(workspace, run, inputVersion);
      if (plan.delivered) {
        const response = this.verifiedDelivery(plan);
        this.saveOperation(args, op, response);
        return response;
      }
      const targets = this.deliveryTargets(plan);
      const receipts = [];
      let step;
      try {
        for (const target of targets) {
          step = target.step;
          const live = this.checkDestination(target, true);
          if (live === target.sha256) {
            receipts.push({ step, ref: target.ref, path: target.path, bytes: target.bytes, sha256: target.sha256 });
          }
        }
        const alreadyExact = new Set(receipts.map(receipt => receipt.step));
        for (const target of targets) {
          step = target.step;
          if (alreadyExact.has(step)) continue;
          const receipt = publishArtifact(this.root, target.path, target.body, target.priorSha256);
          receipts.push({ step, ref: target.ref, ...receipt });
        }
        for (const target of targets) {
          step = target.step;
          if (artifactFingerprint(this.root, target.path) !== target.sha256) {
            throw new ToolError('ARTIFACT_CONFLICT', 'The destination changed during publication', { step });
          }
        }
      } catch (error) {
        return { inputVersion, status: 'partial', receipts,
          error: { code: error.code ?? 'ARTIFACT_IO', step, message: String(error.message).slice(0, 320) } };
      }
      const byStep = new Map(receipts.map(receipt => [receipt.step, receipt]));
      const response = { inputVersion, status: 'delivered', receipts: targets.map(target => byStep.get(target.step)) };
      this.db.prepare('UPDATE artifact_plans SET delivered = ? WHERE workspace = ? AND run = ? AND input_version = ?')
        .run(JSON.stringify(response), workspace, run, inputVersion);
      this.saveOperation(args, op, response);
      return response;
    });
  }

  finalizeArtifacts(args) {
    const { workspace, run, inputVersion, opId } = args;
    const reviews = Array.isArray(args.reviews) && args.reviews.length === 0 ? [] : normalizeReviews(args.reviews);
    if (reviews.some(review => review.decision !== 'accepted')) {
      throw new ToolError('INVALID_ARGUMENT', 'Only explicit acceptance decisions belong in finalization');
    }
    const request = { ...args, reviews };
    const operationKey = digest(JSON.stringify([workspace, run, opId])).slice(0, 56);
    const intent = this.archive.transaction(() => {
      this.scope(workspace, run);
      const op = this.operation('finalize_artifacts', request);
      if (op.response) return op.response;
      const plan = this.plan(workspace, run, inputVersion);
      if (reviews.length && (plan.publishing || plan.delivered)) {
        throw new ToolError('ARTIFACT_PLAN_LOCKED', 'Publication has started, so reviews cannot be added');
      }
      if (plan.delivered) {
        const response = { ...this.verifiedDelivery(plan), reviews: [] };
        this.saveOperation(request, op, response);
        return response;
      }
      const recorded = reviews.length ? this.recordArtifactReviews({
        workspace, run, inputVersion, opId: '#artifact-finalize-review-' + operationKey,
      }, reviews, plan) : [];

      // If a staged result or destination fails preflight, the review writes roll back too.
      this.startPublication(plan);
      const response = { inputVersion, status: 'publishing', reviews: recorded };
      this.saveOperation(request, op, response);
      return response;
    });
    if (intent.status === 'delivered') return intent;

    let delivery;
    try {
      delivery = this.deliverArtifacts({ workspace, run, inputVersion, opId: '#artifact-finalize-deliver-' + operationKey });
    } catch (error) {
      if (!(error instanceof ToolError) || error.code !== 'STALE_INPUT') throw error;
      // Another publisher may finish this frozen plan and advance the input before this retry resumes.
      const previous = this.db.prepare('SELECT delivered FROM artifact_plans WHERE workspace = ? AND run = ? AND input_version = ?')
        .get(workspace, run, inputVersion);
      if (!previous?.delivered) throw error;
      delivery = JSON.parse(previous.delivered);
    }
    const response = { ...delivery, reviews: intent.reviews };
    if (delivery.status !== 'delivered') return response;
    return this.archive.transaction(() => {
      const op = this.operation('finalize_artifacts', request);
      if (op.response?.status === 'delivered') return op.response;
      this.saveOperation(request, op, response);
      return response;
    });
  }
}
