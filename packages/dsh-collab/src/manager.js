// @ts-check
import { randomUUID, createHash } from 'node:crypto';
import { ProtocolRegistry, selectEncoding, decodePacket, renderChinese, projectInput } from './protocol.js';
import { VERIFICATION_SCOPE, normalizeContract, canonicalHash, executeComputation, resultMismatches } from './computation.js';
import { normalizeQualityEvidence, MIN_EVIDENCE_SAMPLES, TASK_TYPES } from './encoding-policy.js';
import { NativeInputs, scopedOutputChanges } from './native-inputs.js';
import { isSharedCoordinatorRun, summarizeAccounting } from './accounting.js';
import { MoneyBudget } from './money-budget.js';
import { exportRunUsage } from './usage-export.js';
import { HudProjection } from './hud-projection.js';
import { hudLabel } from './hud-label.js';
import { runAgentCsvStep } from './csv-agent-step.js';
import { runCsvBatch, validateCsvBatch } from './csv-workflow-batch.js';
import { executeSectionLookup, normalizeSectionLookup } from './section-lookup.js';
import { MANAGED_CHILD_GUIDANCE } from './text-assets.js';
import { eligibleObservation } from './tool-observation.js';
import { normalizeWorkReview, workReviewScope, sameWorkReview, executeWorkReview, reviewErrorShape, reviewSummary, workReviewSourceText, workReviewResultText } from './work-review.js';

/** @typedef {import('./types.js').JsonValue} JsonValue */
/** @typedef {{signal?: AbortSignal, deferSchedule?: boolean,
 * sectionDispatch?: {selector:string,title:string,sourceId:string|null,startByte:number,endByte:number},
 * artifactDispatch?: {path:string,selector:string,priorSha256:string|null},
 * sectionLookup?: {inputRef:string,title:string,lookup:ReturnType<typeof normalizeSectionLookup>}|null,
 * reviewBinding?: object}} DelegationOptions */
/**
 * @typedef {object} ManagerOptions
 * @property {import('./store.js').CollaborationStore} store
 * @property {ProtocolRegistry} [registry]
 * @property {(text: string) => number} [countTokens]
 * @property {string} [counterName]
 * @property {import('./types.js').Backend|null} [backend]
 * @property {number} [maxActiveChildren]
 * @property {number} [maxRunTokens]
 * @property {number} [maxOutputTokens]
 * @property {number} [closeTimeoutMs]
 * @property {ReadonlyArray<Readonly<Record<string, unknown>>>} [qualityEvidence]
 * @property {number} [minEvidenceSamples]
 * @property {boolean} [explicitEvidenceRefs]
 * @property {boolean} [groupSectionResults]
 * @property {boolean} [groupChildResults]
 * @property {boolean} [allowPaidManagedChildren]
 * @property {boolean} [parallelWriters]
 * @property {object|null} [moneyPolicy]
 * @property {(job: {input: Buffer, steps: JsonValue[], signal?: AbortSignal}) => Promise<{output: Buffer, receipt: object}>} [csvExecutor]
 * @property {boolean} [csvDefaultEnabled]
 * @property {boolean} [webCollaboration]
 */

const uid = prefix => `${prefix}-${randomUUID()}`;
/** @param {string} code @param {string} message @returns {never} */
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const copy = value => JSON.parse(JSON.stringify(value));
const ACTIVE = new Set(['starting', 'running', 'stopping']);
const WRITERS = new Set(['implementer', 'tester']);
const RETRYABLE = new Set(['failed', 'cancelled', 'unknown', 'rejected']);
const INLINE_EVIDENCE_LIMIT = 4096;
export const SECTION_DELEGATION_LIMITS = Object.freeze({ sections: 12, selector: 160, objective: 480, rules: 4, rule: 240 });
export const ARTIFACT_DELEGATION_LIMITS = Object.freeze({ outputs: 12, path: 180, inputRefs: 4, bytes: 20 * 1024 });
const WHOLE_TASK_OBJECTIVE = 'Execute or check the requested result using the bound complete input snapshot, including later corrections and constraints. You are the execution child: coordination, acknowledgements and acceptance belong to the parent; do not create agents. Preserve the exact requested output format. For a specified JSON object, publish that object itself as the final result, without wrappers, repeated field checklists or extra metadata. Record separately any intermediate checkpoint explicitly requested and evidence needed to support actual actions; do not invent test success. The parent independently verifies and accepts the result.';
const isWholeTask = item => item.wholeTask === true || item.objective === WHOLE_TASK_OBJECTIVE;
const evidenceDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const COMPACT_GUIDANCE = 'Use collab_publish for public steps and final results. Preserve numbers, negations, errors, constraints and evidence. Use collab_send for necessary managed communication. Send concise structured facts, not encrypted text. Query collab_history for a prior step. A successful final submission ends the child turn; do not send the same result again. Parent acceptance is still required. Published facts are claims unless backed by tool evidence.';
export const NATIVE_WORKER_GUIDANCE = 'This is a native Superagent ticket worker. Use collab_publish with final=false only for requested checkpoints or distinct evidence. Keep failed checks and their actual results visible, fix the work, and rerun the relevant checks before delivery. Use orchestrator_report for formal ticket delivery; collab_publish is not ticket completion. Preserve numbers, negations, errors, constraints and evidence. Query collab_history for prior recorded steps; published facts remain claims unless backed by tool evidence.';

/** Host orchestration; backend owns actual DSH handles. No model reasoning is fabricated. */
export class CollaborationManager {
  /** @param {ManagerOptions} options */
  constructor({ store, registry = new ProtocolRegistry(), countTokens, counterName = 'heuristic', backend = null, maxActiveChildren = 2, maxRunTokens = 200000, maxOutputTokens = 4096, closeTimeoutMs = 10000, qualityEvidence = [], minEvidenceSamples = MIN_EVIDENCE_SAMPLES, explicitEvidenceRefs = false, groupSectionResults = false, groupChildResults = false, allowPaidManagedChildren = false, parallelWriters = false, moneyPolicy = null, csvExecutor, csvDefaultEnabled = false, webCollaboration = false }) {
    if (typeof explicitEvidenceRefs !== 'boolean') fail('INVALID_ARGUMENT','explicitEvidenceRefs must be boolean');
    this.explicitEvidenceRefs = explicitEvidenceRefs;
    this.groupSectionResults = groupSectionResults === true;
    // Opt-in: coalesce plain collab_delegate child completions into one parent
    // notification once the sibling batch is idle. Avoids waking a coordinator
    // (and replaying its large context) once per child result.
    this.groupChildResults = groupChildResults === true;
    this.childResultBuckets = new Map();
    this.allowPaidManagedChildren = allowPaidManagedChildren === true;
    this.store = store; this.registry = registry; this.countTokens = countTokens; this.counterName = counterName;
    this.backend = backend; this.maxActiveChildren = maxActiveChildren; this.parallelWriters = parallelWriters; this.maxRunTokens = maxRunTokens; this.maxOutputTokens = maxOutputTokens;
    this.csvExecutor = csvExecutor;
    this.csvControllers = new Map();
    this.csvDefaultEnabled = Boolean(csvExecutor && csvDefaultEnabled);
    this.csvPolicy = new Map();
    this.webCollaboration = webCollaboration === true;
    /** @type {any} */
    this.reviewWorkspace = null;
    this.webAdvisor = null;
    this.webPending = new Map();
    this.qualityEvidence = normalizeQualityEvidence([...qualityEvidence]);
    if (!Number.isSafeInteger(minEvidenceSamples) || minEvidenceSamples < MIN_EVIDENCE_SAMPLES) fail('INVALID_ARGUMENT', 'Encoding evidence requires at least five samples');
    this.minEvidenceSamples = minEvidenceSamples;
    this.bindings = new Map(); this.handles = new Map(); this.pending = new Map(); this.finalEvents = new Map(); this.held = new Set(); this.reservations = new Map(); this.bridge = null; this.closing = false;
    this.recoverableReady = new Map();
    this.toolPolicies = new Map();
    this.coordinatorBoundaries = new Map();
    this.moneyHolds = new Set();
    this.nativeInputs = new NativeInputs(store);
    this.runLimits = new Map();
    this.moneyBudget = moneyPolicy ? new MoneyBudget(store, moneyPolicy) : null;
    this.hud = new HudProjection(store);
    this.starting = new Set(); this.settlements = new Map(); this.delivering = new Set(); this.closed = false; this.closePromise = null;
    if (!Number.isSafeInteger(closeTimeoutMs) || closeTimeoutMs < 1) fail('INVALID_ARGUMENT', 'closeTimeoutMs must be a positive safe integer');
    this.closeTimeoutMs = closeTimeoutMs;
    for (const run of store.listRuns()) {
      const plans = new Map();
      const dispatched = new Set();
      for (const agent of store.getAgents(run.id)) this.bindings.set(agent.id, agent);
      for (const event of this.#events(run.id)) {
        if (event.kind === 'work_planned') plans.set(event.attemptId, event.payload);
        if (event.kind === 'delegation_input' || event.kind === 'activation_settled') dispatched.add(event.attemptId);
        if (event.kind === 'run_limits') this.runLimits.set(run.id, event.payload);
        if (event.kind === 'csv_workflow_policy') this.csvPolicy.set(run.id, event.payload.enabled === true);
        if (event.kind === 'dispatch_hold') event.payload.paused ? this.held.add(run.id) : this.held.delete(run.id);
        if (event.kind === 'dispatch_hold') {
          if (!event.payload.paused) this.moneyHolds.delete(run.id);
          else if (/^(MONEY_|money_budget)/.test(event.payload.reason ?? '')) this.moneyHolds.add(run.id);
        }
        if (event.kind === 'final_result' && event.payload.actorId) this.finalEvents.set(event.payload.actorId, event);
      }
      const calls = new Map(store.usageSummary(run.id).usage.map(call => [call.callId, call]));
      for (const request of store.listRequests(run.id)) {
        const usage = calls.get(request.callId);
        if (usage?.inputTokens != null && usage?.outputTokens != null) continue;
        const estimate = request.estimate;
        if (Number.isSafeInteger(estimate) && estimate >= 0) {
          const known = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
          this.reservations.set(request.callId, { runId:run.id, estimate, tokens:Math.max(0,estimate-known), recovered:true,
            tokenAdmission: request.tokenAdmission });
        } else this.held.add(run.id); // No bound for an unaccounted historical request: do not silently grant more work.
      }
      for (const item of store.getWorkItems(run.id)) {
        if (ACTIVE.has(item.state) || (item.state === 'ready' && dispatched.has(item.attemptId))) {
          store.saveWorkItem({ ...item, state: 'unknown', recovery: 'Previous process ended; inspect actual DSH and tool state before retry.' });
          store.appendEvent({ runId: run.id, stepId: item.id, attemptId: item.attemptId, kind: 'recovery_required', payload: { state: 'unknown', previousState: item.state } });
          continue;
        }
        if (item.state === 'submitted' && item.reviewBinding && (item.reviewState ?? 'pending') === 'pending') {
          // A crash between child settlement and receipt persistence leaves the
          // review marked pending forever otherwise. Fail closed and let the
          // coordinator reject and retry (with acceptUnknown only after consent).
          const reviewError = { code: 'REVIEW_INTERRUPTED', message: 'The previous process ended before this review recorded a result. Reject the item and retry; set review.acceptUnknown=true only after confirming prior usage may have been billed.' };
          store.saveWorkItem({ ...item, reviewState: 'failed', reviewError });
          store.appendEvent({ runId: run.id, stepId: item.id, attemptId: item.attemptId, kind: 'work_review_result',
            payload: { workItemId: item.id, state: 'failed', mode: item.reviewBinding.mode, workspace: item.reviewBinding.workspace, run: item.reviewBinding.run, error: reviewError } });
          continue;
        }
        const plan = plans.get(item.attemptId);
        if (item.state !== 'ready' || !item.childId || item.sectionDispatch || item.artifactDispatch ||
            plan?.id !== item.id || plan.childId !== item.childId ||
            plan.parentId !== item.parentId || plan.inputVersion !== item.inputVersion) continue;
        const candidates = this.recoverableReady.get(run.id) ?? new Map();
        candidates.set(item.id, item.attemptId);
        this.recoverableReady.set(run.id, candidates);
      }
    }
  }
  status() {
    return { name: 'dsh-collab', version: '0.4.1', purpose: '紧凑通信与可追溯协作，不是保密加密', dshVersion: '0.2.2-rc.1 (integration target)', counter: this.counterName,
      mode: this.backend ? 'managed_tools' : 'local', bridge: this.bridge?.compatibility() ?? null,
      capabilities: { persistentHistory: true, adaptiveEncoding: true, qualityGatedEncoding: true, deterministicChinese: true, managedDelegation: !!this.backend, hostComputation: true, directHostCompletion: true, hostCsvWorkflow: !!this.csvExecutor, computationVersions: ['1','2','3'], receiptBoundAcceptance: true, computationVerificationScope: 'bound_contract_fields_only', realModelSavingsVerified: false, automaticLanguageLearning: false },
      encodingPolicy: { minimumSamples: this.minEvidenceSamples, configuredEvidence: this.qualityEvidence.length, defaultFallback: 'json' },
      limitations: ['自由文本保留原文；中文字段由模板展开', '词典需要评测后发布，不会在线猜测新语义', this.bridge?.compatibility().capabilities?.domainEvents ? '已记录原生领域事件、报告与验收；不记录隐藏思维链' : '旧版桥接仅捕获已接入的报告通道'] };
  }
  listRuns() { return this.store.listRuns().map(r => ({ ...r, paused: this.held.has(r.id), usage: this.store.usageSummary(r.id) })); }
  *#events(runId) {
    // Freeze one committed watermark across all pages; a partial first page is never the whole run.
    const asOfSeq = this.store.highWater(runId); let afterSeq = 0;
    while (afterSeq < asOfSeq) {
      const page = this.store.listEvents(runId, { asOfSeq, afterSeq, limit:1000 });
      if (!page.length) break;
      for (const event of page) yield event;
      const next = page.at(-1).runSeq;
      if (next <= afterSeq) fail('INVALID_EVENT_CURSOR', 'Event pagination did not advance');
      afterSeq = next;
    }
  }
  /** @param {string} id */
  describeRun(id) {
    const run = this.store.getRun(id); if (!run) fail('NOT_FOUND', 'Run not found');
    const events = [...this.#events(id)], usage = this.store.usageSummary(id);
    const hud=this.hud.snapshot(id);
    return { v:1,seq:hud.seq,now:hud.now,hud,run: { ...run, paused: this.held.has(id) }, agents: this.store.getAgents(id), workItems: this.store.getWorkItems(id), events, usage,
      csvWorkflow: { available: !!this.csvExecutor, enabled: this.isCsvWorkflowEnabled(id) },
      accounting: summarizeAccounting(this.store.listRequests(id), usage.usage, events),
      moneyBudget: this.moneyBudget?.snapshot(id) ?? { enabled: false } };
  }
  /** @param {string} runId */
  exportRunUsage(runId) {
    return exportRunUsage(this.store, runId);
  }
  /** @param {string} sessionId @param {{runId?: string, ticketId?: string, assignmentId?: string, title?: string, assignmentTitle?:string, threadTitle?:string}} [details] */
  bindRoot(sessionId, details = {}) {
    const prior = this.bindings.get(sessionId);
    if (prior && (!details.runId || prior.runId === details.runId)) return prior;
    if (prior?.parentId) fail('FORBIDDEN', 'A child cannot be rebound as a root');
    if(prior && prior.runId!==details.runId) this.hud.accept(prior.runId,{kind:'agent.cancel',agentId:sessionId,reason:'assignment_rebound',at:new Date().toISOString()});
    const id = details.runId ?? `run-${sessionId}`;
    if (!this.store.getRun(id)) {
      this.store.createRun({ id, ticketId: details.ticketId ?? `local-${sessionId}`, assignmentId: details.assignmentId ?? 'local', title: details.title ?? 'DSH 协作会话', source: details.ticketId ? 'superagent' : 'dsh', rootSessionId: sessionId });
    }
    if (this.csvDefaultEnabled && !this.csvPolicy.has(id) && !this.store.getAgents(id).some(agent => !agent.parentId)) {
      this.setRunCsvWorkflowEnabled(id, true);
    }
    const label=hudLabel({assignmentTitle:details.assignmentTitle ?? details.title,threadTitle:details.threadTitle,role:'coordinator'});
    const agent = this.store.saveAgent({ id: sessionId, runId: id, parentId: null, role: 'coordinator', hudLabel:label, state: 'active', managed: true });
    this.bindings.set(sessionId, agent); this.hud.register(agent); return agent;
  }
  binding(sessionId) { return this.bindings.get(sessionId); }
  /** Native ticket completion belongs to Superagent, independently of a live bridge connection. */
  isNativeTicketRoot(sessionId) {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.parentId) return false;
    const run = this.store.getRun(binding.runId);
    return run?.source === 'superagent' && !isSharedCoordinatorRun(run);
  }
  compactGuidance(sessionId) { return this.isNativeTicketRoot(sessionId) ? NATIVE_WORKER_GUIDANCE : COMPACT_GUIDANCE; }
  isCsvWorkflowEnabled(runId) { return !!this.csvExecutor && this.csvPolicy.get(runId) === true; }
  setCsvWorkflowEnabled(sessionId, enabled) {
    const binding = this.binding(sessionId);
    if (!binding || binding.parentId) fail('FORBIDDEN', 'Only the owning coordinator can change its run policy.');
    return this.setRunCsvWorkflowEnabled(binding.runId, enabled);
  }
  setRunCsvWorkflowEnabled(runId, enabled) {
    if (!this.store.getRun(runId)) fail('NOT_FOUND', 'Run not found');
    if (!this.csvExecutor || this.closing) fail('CSV_WORKFLOW_UNAVAILABLE', 'The local CSV executor is unavailable.');
    if (typeof enabled !== 'boolean') fail('INVALID_ARGUMENT', 'CSV workflow state must be a boolean.');
    if (enabled !== this.isCsvWorkflowEnabled(runId)) {
      this.store.appendEvent({ runId, stepId: 'csv-policy', kind: 'csv_workflow_policy', payload: { enabled } });
      this.csvPolicy.set(runId, enabled);
      if (!enabled) for (const item of this.store.getWorkItems(runId)) {
        if (item.state !== 'ready' || !item.csvWorkflow) continue;
        this.store.appendEvent({ runId, stepId: item.id, attemptId: item.attemptId, kind: 'csv_workflow_cancelled',
          payload: { reason: 'CSV_WORKFLOW_DISABLED' } });
        this.store.saveWorkItem({ ...item, state: 'cancelled' });
        this.pending.delete(item.attemptId);
      }
    }
    return { enabled };
  }
  /** Persist the complete version before checking the evidence for any old work. */
  syncNativeInput(runId, snapshot) {
    const current = this.nativeInputs.register(runId, snapshot);
    const previous = this.nativeInputs.history(runId).at(-2)?.payload;
    const items = this.store.getWorkItems(runId);
    const candidates = items.filter(item => item.inputVersion === previous?.version && !item.staleInput &&
      item.state === 'succeeded' && item.artifactDispatch && item.evidenceScope === 'assigned' && !item.dependsOn.length);
    const revalidated = candidates.length ? this.#revalidateScopedOutputs(runId, snapshot, current, previous, candidates) : new Set();
    for (const item of items) {
      if (item.inputVersion === current.version || item.staleInput || revalidated.has(item.id)) continue;
      this.store.saveWorkItem({ ...item, state: 'rejected', staleInput: true });
      if (item.childId) this.hud.accept(runId,{kind:'agent.cancel',agentId:item.childId,reason:'input_invalidated',at:new Date().toISOString()});
      this.store.appendEvent({ runId, stepId: item.id, attemptId: item.attemptId, kind: 'input_invalidated',
        payload: { previousVersion: item.inputVersion ?? null, currentVersion: current.version, resultEventId: item.resultEventId ?? null } });
      this.pending.delete(item.childId ?? item.attemptId);
      this.csvControllers.get(item.attemptId)?.abort();
      this.webPending.get(item.childId)?.abort();
      const handle = this.handles.get(item.childId);
      if (handle) handle.dispose().catch(error => { this.lastError = error.message; });
    }
    return current;
  }

  #revalidateScopedOutputs(runId, snapshot, current, previous, candidates) {
    const verified = new Set();
    const run = this.store.getRun(runId);
    let changed, evidence, paths;
    try {
      changed = scopedOutputChanges(JSON.parse(this.store.readArtifact(previous.artifactRef).toString('utf8')), JSON.parse(snapshot.text));
      if (!changed) return verified;
      const scope = this.bridge?.localArtifactWorkspace?.(run.ticketId);
      // The previous receipt does not describe mutable workspace inputs. Restrict reuse to explicitly assigned immutable refs.
      if (!scope || scope.inputs?.length || [...changed].some(path => !scope.files.includes(path))) return verified;
      paths = scope.files;
      evidence = this.bridge.localArtifactEvidence(run.ticketId);
    } catch {
      return verified;
    }
    const files = new Map(evidence.files.map(file => [file.path, file]));
    const issues = new Set(evidence.structuralChecks?.issues?.map(issue => issue.path));
    const sourceRefs = input => new Set([...(input.sections ?? []), ...(input.tables ?? [])].map(row => row.artifactRef));
    const oldRefs = sourceRefs(previous), newRefs = sourceRefs(current);
    for (const item of candidates) {
      const { path } = item.artifactDispatch;
      if (changed.has(path) || !paths.includes(path) || issues.has(path) || item.parentId !== run.rootSessionId ||
          !item.inputRefs.every(ref => oldRefs.has(ref) && newRefs.has(ref))) continue;
      const assessment = this.store.getEvent(item.verificationEventId);
      const final = this.store.getEvent(item.resultEventId);
      const saved = assessment?.payload.workspaceArtifact;
      const live = files.get(path);
      // Reuse is limited to the exact child output. A workspace revision may incorporate other inputs.
      if (assessment?.kind !== 'result_assessment' || assessment.runId !== runId || assessment.stepId !== item.id ||
          assessment.attemptId !== item.attemptId || assessment.payload.actorId !== item.parentId ||
          !assessment.payload.accepted || assessment.payload.resultEventId !== final?.id ||
          final?.kind !== 'final_result' || final.runId !== runId || final.attemptId !== item.attemptId ||
          final.payload.actorId !== item.childId || final.payload.provenance !== 'host_staged_artifact' ||
          !saved || !live || saved.path !== path || saved.sha256 !== live.sha256 || saved.bytes !== live.bytes ||
          final.payload.artifactRef !== `sha256:${saved.sha256}`) continue;
      this.store.revalidateArtifactAssessment(item, current.version, assessment);
      verified.add(item.id);
    }
    return verified;
  }
  isCurrentInput(item) {
    const current = this.nativeInputs.current(item.runId);
    return !item.staleInput && (!current || item.inputVersion === current.version);
  }
  /** @param {string} runId @param {{maxOutputTokens: number, maxRunTokens: number}} limits */
  setRunLimits(runId, limits) {
    if (!this.store.getRun(runId) || !limits || Object.keys(limits).some(key => !['maxOutputTokens','maxRunTokens'].includes(key))
      || !Number.isSafeInteger(limits.maxOutputTokens) || limits.maxOutputTokens < 1 || limits.maxOutputTokens > this.maxOutputTokens
      || !Number.isSafeInteger(limits.maxRunTokens) || limits.maxRunTokens < 1 || limits.maxRunTokens > this.maxRunTokens) fail('INVALID_ARGUMENT','Invalid per-run limits');
    const prior=this.runLimits.get(runId);
    if (prior) fail('IMMUTABLE_LIMITS','Per-run limits are fixed when the task is created');
    const saved=copy(limits);this.store.appendEvent({runId,stepId:'local-task',kind:'run_limits',payload:saved});this.runLimits.set(runId,saved);
  }
  /** @param {string} sessionId @param {string[]} allowedNames */
  setToolPolicy(sessionId, allowedNames) {
    // Host API only: no model-facing tool can change declaration policy.
    if (typeof sessionId !== 'string' || !sessionId || !Array.isArray(allowedNames)
      || allowedNames.some(name => typeof name !== 'string' || !/^collab_[a-z_]+$/.test(name))
      || new Set(allowedNames).size !== allowedNames.length) fail('INVALID_ARGUMENT', 'Expected a session ID and unique collaboration tool names');
    this.toolPolicies.set(sessionId, new Set(allowedNames));
  }
  hasAssignedEvidence(sessionId) {
    const binding = this.bindings.get(sessionId);
    return Boolean(binding?.parentId && this.#item(binding.runId, binding.workItemId).evidenceScope === 'assigned');
  }
  isArtifactChild(sessionId) {
    const binding = this.bindings.get(sessionId);
    return Boolean(binding?.parentId && this.#item(binding.runId, binding.workItemId).artifactDispatch);
  }
  #paidChildRoute() {
    if (this.backend?.canStartFree?.() === true) return false;
    if (!this.allowPaidManagedChildren) {
      fail('FREE_CHILD_UNAVAILABLE', 'No free local model is configured. Use a supported local computation or execute the task in this worker.');
    }
    return true;
  }
  isToolAvailable(sessionId, toolName) {
    const policy = this.toolPolicies.get(sessionId);
    if (policy && !policy.has(toolName)) return false;
    const binding = this.bindings.get(sessionId);
    if (toolName.startsWith('collab_review_')) return Boolean(binding) && !binding.parentId;
    if (toolName === 'collab_delegate_task') {
      return !!binding && !binding.parentId && !!this.nativeInputs.current(binding.runId) &&
        !!this.backend && (this.allowPaidManagedChildren || this.backend.canStartFree?.() === true);
    }
    if (toolName === 'collab_delegate_sections') {
      return !!binding && !binding.parentId &&
        (!!this.nativeInputs.current(binding.runId)?.sections?.length || this.#canDelegateArtifacts(binding));
    }
    if (toolName === 'collab_accept_sections') {
      if (!this.groupSectionResults || !binding || binding.parentId) return false;
      const input = this.nativeInputs.current(binding.runId);
      return !!input && (!!input.sections?.length || this.store.eventsByKind(binding.runId, 'section_batch_planned')
        .some(batch => batch.payload.artifactOutputs && batch.payload.parentId === sessionId && batch.payload.inputVersion === input.version));
    }
    const item = binding?.workItemId ? this.store.getWorkItems(binding.runId).find(work => work.id === binding.workItemId) : null;
    if (item?.evidenceScope === 'assigned' && ['collab_consult_web', 'collab_csv_workflow'].includes(toolName)) return false;
    if (toolName === 'collab_consult_web') {
      return this.#canConsultWeb(binding, item) &&
        !this.store.eventsByKind(binding.runId, 'web_consultation_requested')
          .some(event => event.stepId === item.id && event.attemptId === item.attemptId);
    }
    if (toolName === 'collab_csv_workflow') {
      if (!binding || !this.isCsvWorkflowEnabled(binding.runId)) return false;
      if (!binding.parentId) return true;
      if (!item?.csvStepAllowed || item.computation || item.attemptId !== binding.attemptId || !['starting','running'].includes(item.state)
        || this.finalEvents.has(sessionId) || !this.isCurrentInput(item)) return false;
      return item.inputRefs.some(ref => {
        try { return this.store.getArtifact(ref).mediaType.startsWith('text/csv'); }
        catch { return false; }
      });
    }
    if (binding?.parentId && item?.computation) {
      if (item.attemptId !== binding.attemptId || !ACTIVE.has(item.state) || this.finalEvents.has(sessionId)) return false;
      return (item.completionMode === 'model-copy' ? ['collab_compute','collab_publish'] : ['collab_complete_computation']).includes(toolName);
    }
    if (['collab_compute','collab_complete_computation'].includes(toolName)) return false;
    if (binding?.parentId) {
      if (this.finalEvents.has(sessionId) || (item && !this.isCurrentInput(item))) return false;
      if (item?.evidenceScope === 'assigned') return ['collab_read_evidence', 'collab_history', 'collab_publish'].includes(toolName);
      return ['collab_read_evidence', 'collab_history', 'collab_publish', 'collab_send'].includes(toolName);
    }
    return true;
  }
  #canDelegateArtifacts(binding) {
    if (!this.groupSectionResults || !this.isNativeTicketRoot(binding.id) ||
        !this.nativeInputs.current(binding.runId) || !this.backend ||
        (!this.allowPaidManagedChildren && this.backend.canStartFree?.() !== true) ||
        typeof this.bridge?.writeDelegatedArtifact !== 'function' || typeof this.bridge.localArtifactEvidence !== 'function') return false;
    const run = this.store.getRun(binding.runId);
    const row = this.bridge.snapshot(run.ticketId).tickets[0];
    return !!row && !row.ticket.ended && row.assignmentId === run.assignmentId && row.workerSessionId === binding.id &&
      !!this.bridge.localArtifactWorkspace?.(run.ticketId)?.files?.length;
  }
  authorize(sessionId, runId) { const b = this.bindings.get(sessionId); if (!b || b.runId !== runId) fail('FORBIDDEN', 'Agent is not bound to this run'); return b; }
  #saveAgent(agent) { this.store.saveAgent(agent); this.bindings.set(agent.id, agent); this.hud.register(agent); return agent; }
  #item(runId, id) { const item = this.store.getWorkItems(runId).find(x => x.id === id); if (!item) fail('NOT_FOUND', 'Unknown work item'); return item; }
  #current(binding) { if (!binding.workItemId) return null; const item = this.#item(binding.runId, binding.workItemId); if (item.attemptId !== binding.attemptId || item.revalidatedFrom) fail('STALE_ATTEMPT', 'Old activation cannot update the current attempt'); if (!this.isCurrentInput(item)) fail('STALE_INPUT', 'Task inputs changed; retry against the current input version'); return item; }
  #event(binding, stepId, kind, payload, parents = []) {
    this.#current(binding);
    return this.store.appendEvent({ runId: binding.runId, stepId, attemptId: binding.attemptId ?? 'root', kind, payload: { ...copy(payload), actorId: binding.id }, parents });
  }
  attachWebAdvisor(advisor) {
    if (this.webAdvisor !== advisor) {
      for (const controller of this.webPending.values()) controller.abort();
      this.webAdvisor = advisor;
    }
  }
  #canConsultWeb(binding, item) {
    if (!this.webCollaboration || !this.webAdvisor || this.closing || !binding?.parentId || !item ||
        item.computation || item.csvWorkflow || item.childId !== binding.id || item.attemptId !== binding.attemptId ||
        !['starting', 'running'].includes(item.state) || this.finalEvents.has(binding.id) ||
        this.bindings.get(binding.parentId)?.runId !== binding.runId) return false;
    return this.store.getRun(binding.runId)?.source === 'superagent' && this.isCurrentInput(item) &&
      this.nativeInputs.current(binding.runId)?.webConsultationEnabled === true;
  }
  /** @param {string} sessionId @param {string} question @param {{signal?: AbortSignal, assertSession?: () => void}} [options] */
  async consultWeb(sessionId, question, { signal, assertSession } = {}) {
    question = typeof question === 'string' ? question.trim() : '';
    if (!question || !question.isWellFormed() || Buffer.byteLength(question) > 1024) {
      fail('INVALID_WEB_QUESTION', 'Provide one short question of at most 1024 UTF-8 bytes.');
    }
    assertSession?.();
    if (signal?.aborted || !this.isToolAvailable(sessionId, 'collab_consult_web')) {
      return { status: 'unavailable', code: 'WEB_CONSULTATION_UNAVAILABLE' };
    }
    const binding = this.bindings.get(sessionId);
    const item = this.#current(binding);
    const scope = { runId: binding.runId, workItemId: item.id, attemptId: item.attemptId, inputVersion: item.inputVersion };
    const request = this.#event(binding, item.id, 'web_consultation_requested', {
      ...scope, questionBytes: Buffer.byteLength(question), questionHash: createHash('sha256').update(question).digest('hex'),
    });
    const controller = new AbortController();
    this.webPending.set(sessionId, controller);
    const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(65_000), ...(signal ? [signal] : [])]);
    const isCurrent = () => {
      if (requestSignal.aborted) return false;
      try {
        assertSession?.();
        return this.#canConsultWeb(binding, this.#current(binding));
      } catch { return false; }
    };
    let cancel;
    try {
      const cancelled = new Promise((_, reject) => {
        cancel = () => reject(Object.assign(new Error('Web consultation cancelled'), { code: 'CHILD_CONSULTATION_CANCELLED' }));
        requestSignal.addEventListener('abort', cancel, { once: true });
      });
      const answer = await Promise.race([this.webAdvisor.ask({ ...scope, question, signal: requestSignal, isCurrent }), cancelled]);
      if (!isCurrent()) fail('CHILD_CONSULTATION_STALE', 'The input or attempt changed before the reply arrived.');
      const markdown = answer?.markdown;
      if (typeof markdown !== 'string' || !markdown.trim() || !markdown.isWellFormed() || Buffer.byteLength(markdown) > 2048 ||
          typeof answer.consultationId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(answer.consultationId) ||
          !['manual', 'open-webui'].includes(answer.provider)) {
        fail('INVALID_WEB_ADVICE', 'The advisor did not return valid Markdown.');
      }
      const artifact = this.store.putArtifact(markdown, { mediaType: 'text/markdown; charset=utf-8' });
      const detail = { ...scope, consultationId: answer.consultationId, artifactRef: artifact.id,
        bytes: artifact.bytes, provider: answer.provider, provenance: 'unverified_web_advice' };
      this.#event(binding, item.id, 'web_consultation_received', detail, [request.id]);
      const data = Buffer.from(markdown, 'utf8');
      let previewEnd = Math.min(data.length, 768);
      while (previewEnd < data.length && (data[previewEnd] & 0xc0) === 0x80) previewEnd--;
      return { status: 'ready', ...detail, markdownPreview: data.toString('utf8', 0, previewEnd),
        nextStart: previewEnd < data.length ? previewEnd : null };
    } catch (error) {
      const code = /^(?:CHILD_CONSULTATION_[A-Z_]+|ADVISOR_[A-Z_]+|INVALID_WEB_ADVICE)$/.test(error?.code)
        ? error.code : 'WEB_CONSULTATION_FAILED';
      if (!this.closed) this.store.appendEvent({ runId: scope.runId, stepId: item.id, attemptId: item.attemptId,
        kind: 'web_consultation_unavailable', payload: { ...scope, actorId: sessionId, code }, parents: [request.id] });
      return { status: 'unavailable', code };
    } finally {
      requestSignal.removeEventListener('abort', cancel);
      this.webPending.delete(sessionId);
    }
  }
  /** @param {string} sessionId @param {{inputRef: string, steps: JsonValue[]}} args @param {{signal?: AbortSignal}} [options] */
  async runCsvStep(sessionId, { inputRef, steps }, { signal } = {}) {
    const binding = this.binding(sessionId);
    if (!binding?.parentId) fail('FORBIDDEN', 'Only an active child can run an in-place CSV step.');
    if (!this.isCsvWorkflowEnabled(binding.runId)) fail('CSV_WORKFLOW_DISABLED', 'Local CSV processing is off for this run.');
    if (!this.isToolAvailable(sessionId, 'collab_csv_workflow')) fail('FORBIDDEN', 'CSV processing is unavailable in this task phase.');
    const item = this.#current(binding);
    const assertCurrent = () => {
      if (this.closed || this.binding(sessionId)?.attemptId !== binding.attemptId ||
        this.binding(binding.parentId)?.runId !== binding.runId || this.finalEvents.has(sessionId) ||
        !['starting','running'].includes(this.#current(binding).state)) fail('STALE_ATTEMPT', 'The child can no longer publish a CSV result.');
    };
    return runAgentCsvStep({ binding, item, inputRef, steps, csvExecutor: this.csvExecutor,
      readArtifact: (runId, ref) => this.readArtifact(runId, ref), assertCurrent, store: this.store, signal });
  }
  select(payload, modelProfile = 'unverified', taskType = 'generic') {
    if (!TASK_TYPES.includes(taskType)) fail('INVALID_ARGUMENT', 'Unknown encoding task type');
    return selectEncoding(payload, { registry: this.registry, countTokens: this.countTokens, counterName: this.counterName, modelProfile,
      taskType, ...(payload && !Array.isArray(payload)&&Array.isArray(payload.result)?{bodyField:'result'}:{}),qualityEvidence: this.qualityEvidence, minEvidenceSamples: this.minEvidenceSamples });
  }
  /** @param {string} sessionId @param {{stepId?: string, result: JsonValue, final?: boolean, parents?: string[], receiptId?: string}} options */
  publish(sessionId, { stepId, result, final = false, parents = [], receiptId }, callId = undefined) {
    const binding = this.bindings.get(sessionId); if (!binding) fail('FORBIDDEN', 'No managed run');
    if (final && this.isNativeTicketRoot(sessionId)) {
      fail('NATIVE_REPORT_REQUIRED', 'Native Superagent ticket workers may publish evidence checkpoints with final=false only. Fix and rerun failed checks, then use orchestrator_report for formal delivery. This call did not archive or submit a result.');
    }
    const item = this.#current(binding);
    if (!item?.artifactDispatch && ['stopping','cancelled'].includes(item?.state)) {
      fail('STALE_ATTEMPT', 'A cancelled activation cannot publish a result');
    }
    const existingFinal = this.finalEvents.get(sessionId);
    if (final && existingFinal?.runId === binding.runId && existingFinal.attemptId === (binding.attemptId ?? 'root')) fail('ALREADY_SUBMITTED', 'Final result already submitted');
    if (item?.artifactDispatch) {
      if (!final || !['starting', 'running'].includes(item.state)) fail('INVALID_ARTIFACT_OUTPUT', 'Use a final on the current running draft attempt');
      const { path } = item.artifactDispatch;
      const rejections = this.#artifactRejections(item);
      const previous = rejections.at(1) ?? (callId && rejections.find(event => event.payload.callId === callId));
      if (previous) return this.#artifactRejectionResult(previous);
      if (typeof result !== 'object' || !result || Array.isArray(result)
          || Object.keys(result).some(key => !['content', 'summary'].includes(key))
          || typeof result.content !== 'string' || !result.content.trim() || !result.content.isWellFormed()
          || result.content.includes('\u0000') || Buffer.byteLength(result.content) > ARTIFACT_DELEGATION_LIMITS.bytes
          || (result.summary !== undefined && (typeof result.summary !== 'string' || result.summary.length > 280))) {
        return this.#rejectArtifact(binding, item, [{ path, code: 'invalid_text_result',
          message: 'Supply nonempty UTF-8 content up to 20 KiB and an optional summary up to 280 characters.' }], rejections, callId);
      }
      if (typeof this.bridge?.validateDelegatedArtifact === 'function') {
        const run = this.store.getRun(item.runId);
        const issues = this.bridge.validateDelegatedArtifact({ ticketId: run.ticketId, assignmentId: run.assignmentId,
          workerSessionId: item.parentId, inputVersion: item.inputVersion, path, content: result.content });
        if (issues.length) return this.#rejectArtifact(binding, item, issues, rejections, callId);
      }
      const artifact = this.store.putArtifact(result.content, { mediaType: 'text/plain; charset=utf-8' });
      const receipt = { path, bytes: artifact.bytes, sha256: artifact.sha256, artifactRef: artifact.id };
      const event = this.#event(binding, stepId || item.id, 'final_result', {
        result: { ...receipt, ...(typeof result.summary === 'string' ? { summary: result.summary.trim() } : {}) }, artifactRef: artifact.id,
        provenance: 'host_staged_artifact', final: true,
      }, parents);
      this.finalEvents.set(sessionId, event);
      return { eventId: event.id, stepId: event.stepId, runId: binding.runId, artifactRef: artifact.id, submitted: true };
    }
    const artifact = this.store.putArtifact(JSON.stringify(result), { mediaType: 'application/json' });
    let verification;
    if (item?.computation || item?.sectionLookup) {
      try {
        const receipt = this.#validatedReceipt(binding, item, receiptId);
        const mismatches = resultMismatches(result, receipt.result);
        if (mismatches.length) {
          throw Object.assign(new Error('Claim differs from required host-computed fields'), { code: 'RESULT_MISMATCH', mismatches });
        }
        verification = { status: 'passed', receiptId, contractHash: receipt.contractHash, resultArtifactRef: artifact.id, verifiedFields: Object.keys(receipt.result), scope: VERIFICATION_SCOPE };
      } catch (error) {
        const event = this.#event(binding, stepId || item.id, 'validation_failed', { result, artifactRef: artifact.id, provenance: 'agent_claim', requestedFinal: final, receiptId: receiptId ?? null, error: { code: error.code ?? 'VALIDATION_ERROR', message: error.message, mismatches: error.mismatches ?? [] } }, parents);
        return { eventId: event.id, stepId: event.stepId, runId: binding.runId, artifactRef: artifact.id, submitted: false, validation: 'failed', error: event.payload.error };
      }
    }
    const event = this.#event(binding, stepId || item?.id || 'root-result', final ? 'final_result' : 'step_result', { result, artifactRef: artifact.id, provenance: verification ? 'host_verified_fields' : 'agent_claim', final, ...(verification ? { verification } : {}) }, parents);
    if (final) {
      this.finalEvents.set(sessionId, event);
      this.webPending.get(sessionId)?.abort();
    }
    return { eventId: event.id, stepId: event.stepId, runId: binding.runId, artifactRef: artifact.id, submitted: true, ...(verification ? { verification } : {}) };
  }
  #artifactRejections(item) {
    return this.store.eventsByKind(item.runId, 'validation_failed').filter(event => event.stepId === item.id &&
      event.attemptId === item.attemptId && event.payload.provenance === 'host_artifact_checks');
  }
  #rejectArtifact(binding, item, issues, prior, callId) {
    const event = this.#event(binding, item.id, 'validation_failed', {
      provenance: 'host_artifact_checks', issues, retry: prior.length === 0, ...(callId ? { callId } : {}),
    });
    return this.#artifactRejectionResult(event);
  }
  #artifactRejectionResult(event) {
    return { eventId: event.id, stepId: event.stepId, runId: event.runId, submitted: false,
      validation: 'artifact_checks_failed', retry: event.payload.retry, issues: event.payload.issues };
  }
  #boundContract(item) {
    // The append-only task definition is authoritative; work-item rows are mutable projections.
    const planned = [...this.#events(item.runId)].find(event => event.kind === 'work_planned' && event.stepId === item.id && event.attemptId === item.attemptId);
    if (!planned?.payload.computation || canonicalHash(planned.payload.computation) !== item.contractHash || canonicalHash(item.computation) !== item.contractHash) fail('INVALID_CONTRACT', 'Current task does not match its immutable computation contract');
    return normalizeContract(planned.payload.computation);
  }
  #runComputation(item) {
    if (item.sectionLookup) {
      const contract = this.#boundSectionLookup(item);
      return executeSectionLookup(contract, this.readArtifact(item.runId, contract.inputRef).data);
    }
    const contract = this.#boundContract(item);
    const meta = this.store.getArtifact(contract.inputRef);
    if (meta.bytes > 2 * 1024 * 1024) fail('INPUT_TOO_LARGE', 'Computation input exceeds 2 MiB');
    const { data } = this.readArtifact(item.runId, contract.inputRef);
    return { ...executeComputation(contract, data), inputRef: contract.inputRef };
  }
  #boundSectionLookup(item) {
    const planned = this.store.eventsByKind(item.runId, 'work_planned')
      .find(event => event.stepId === item.id && event.attemptId === item.attemptId);
    const contract = planned?.payload.sectionLookup;
    if (!contract || canonicalHash(contract) !== item.contractHash || canonicalHash(item.sectionLookup) !== item.contractHash ||
        contract.title !== item.sectionDispatch?.title || item.inputRefs?.length !== 1 || item.inputRefs[0] !== contract.inputRef) {
      fail('INVALID_CONTRACT', 'The section lookup no longer matches its bound source and immutable plan.');
    }
    return contract;
  }
  /** @param {string} sessionId @param {Record<string, never>} [options] */
  compute(sessionId, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).length) fail('INVALID_ARGUMENT', 'collab_compute accepts no plan overrides; the task contract is already bound');
    const binding = this.bindings.get(sessionId); if (!binding) fail('FORBIDDEN', 'No managed run');
    const item = this.#current(binding);
    if (!item?.computation && !item?.sectionLookup) fail('NO_COMPUTATION_CONTRACT', 'No computation contract was bound to this work item');
    if (!ACTIVE.has(item.state)) fail('INVALID_STATE', 'Compute is only available during the current activation');
    if (this.finalEvents.has(sessionId)) fail('ALREADY_SUBMITTED', 'Final result already submitted');
    const computed = this.#runComputation(item);
    const receipt = { ...computed, runId: binding.runId, workItemId: item.id, attemptId: item.attemptId, actorId: sessionId, resultHash: canonicalHash(computed.result), provenance: 'host_computation', verificationScope: VERIFICATION_SCOPE };
    const receiptArtifact = this.store.putArtifact(JSON.stringify(receipt), { mediaType: 'application/json' });
    const event = this.#event(binding, item.id, 'computation_receipt', { ...receipt, artifactRef: receiptArtifact.id });
    return { receiptId: event.id, result: computed.result, contractHash: computed.contractHash, inputRef: computed.inputRef, verificationScope: VERIFICATION_SCOPE };
  }
  /** @param {string} sessionId @param {{stepId?: string, checkpointStepId?: string}} [options] */
  completeComputation(sessionId, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => !['stepId','checkpointStepId'].includes(key))
      || ['stepId','checkpointStepId'].some(key=>Object.hasOwn(options,key)&&(typeof options[key]!=='string'||!options[key].trim()))) {
      fail('INVALID_ARGUMENT', 'Only optional nonempty stepId and checkpointStepId are accepted; computed values and contracts cannot be supplied');
    }
    // Keep both the receipt and final event. The model never copies or edits the result.
    const receipt = this.compute(sessionId, {});
    const checkpoint=options.checkpointStepId?this.publish(sessionId,{stepId:options.checkpointStepId,result:/** @type {JsonValue} */(receipt.result),receiptId:receipt.receiptId,final:false}):null;
    const published = this.publish(sessionId, { stepId: options.stepId, result: /** @type {JsonValue} */ (receipt.result), receiptId: receipt.receiptId, final: true,parents:checkpoint?[checkpoint.eventId]:[] });
    if (!published.submitted || !('verification' in published) || !published.verification) fail('COMPUTATION_PUBLICATION_FAILED', 'Host result did not pass its bound receipt validation');
    return { submitted: true, eventId: published.eventId, artifactRef: published.artifactRef,
      receiptId: receipt.receiptId, verifiedFields: published.verification.verifiedFields,
      verificationScope: VERIFICATION_SCOPE };
  }
  #validatedReceipt(binding, item, receiptId) {
    if (typeof receiptId !== 'string' || !receiptId) fail('RECEIPT_REQUIRED', 'A host computation receipt is required');
    const event = this.store.getEvent(receiptId), receipt = event?.payload;
    if (!event || event.kind !== 'computation_receipt' || event.runId !== binding.runId || event.stepId !== item.id || event.attemptId !== item.attemptId || receipt?.actorId !== binding.id || receipt.runId !== binding.runId || receipt.workItemId !== item.id || receipt.attemptId !== item.attemptId || receipt.provenance !== 'host_computation') fail('INVALID_RECEIPT', 'Receipt must be host-issued for this run, work item, attempt, and actor');
    const computed = this.#runComputation(item);
    if (receipt.toolVersion !== computed.toolVersion || receipt.inputRef !== computed.inputRef || receipt.contractHash !== computed.contractHash || receipt.resultHash !== canonicalHash(computed.result) || canonicalHash(receipt.result) !== receipt.resultHash) fail('INVALID_RECEIPT', 'Receipt does not match the bound input, rule, or exact result');
    // Also verify persisted receipt bytes: a digest identifies bytes, never semantic correctness.
    const { artifactRef, ...persisted } = receipt;
    if (this.store.readArtifact(artifactRef).toString('utf8') !== JSON.stringify(persisted)) fail('INVALID_RECEIPT', 'Receipt artifact differs from its immutable host event');
    return receipt;
  }
  #validatedFinal(item) {
    const binding = this.bindings.get(item.childId), final = this.store.getEvent(item.resultEventId);
    if (!binding || binding.attemptId !== item.attemptId || !final || final.kind !== 'final_result' || final.runId !== item.runId || final.attemptId !== item.attemptId || final.payload.actorId !== item.childId || this.finalEvents.get(item.childId)?.id !== final.id) fail('VALIDATION_REQUIRED', 'Acceptance requires the current child final result');
    const verification = final.payload.verification;
    if (verification?.status !== 'passed' || final.payload.provenance !== 'host_verified_fields' || verification.resultArtifactRef !== final.payload.artifactRef) fail('VALIDATION_REQUIRED', 'Final result has no bound host validation');
    const receipt = this.#validatedReceipt(binding, item, verification.receiptId);
    if (verification.contractHash !== receipt.contractHash || canonicalHash(verification.verifiedFields) !== canonicalHash(Object.keys(receipt.result)) || resultMismatches(final.payload.result, receipt.result).length || this.store.readArtifact(final.payload.artifactRef).toString('utf8') !== JSON.stringify(final.payload.result)) fail('VALIDATION_REQUIRED', 'Final result differs from its host validation');
    return verification;
  }
  /** Host-only review facts: verify persisted receipts again; never certify business-rule choice. */
  computationReview(runId, workItemId) {
    const item=this.#item(runId,workItemId);
    if((!item.computation&&!item.sectionLookup)||item.state!=='succeeded'||!this.isCurrentInput(item))return null;
    const verification=this.#validatedFinal(item),receipt=this.store.getEvent(verification.receiptId);
    const input=this.nativeInputs.current(runId);
    const contract=item.sectionLookup ? this.#boundSectionLookup(item) : this.#boundContract(item);
    const table=item.sectionLookup ? item.sectionDispatch : input?.tables?.find(t=>t.artifactRef===contract.inputRef);
    const proof={receiptId:receipt.id,receiptRef:receipt.payload.artifactRef,verificationScope:VERIFICATION_SCOPE,
      contract,result:receipt.payload.result,...(item.sectionLookup?{modelCalls:0}:{}),
      ...(table?{source:{binding:'exact_slice_of_current_input',inputVersion:input.version,sourceId:table.sourceId,sourceHash:table.sourceHash,startByte:table.startByte,endByte:table.endByte}}:{})};
    return Buffer.byteLength(JSON.stringify(proof))<=4096?proof:{receiptId:proof.receiptId,receiptRef:proof.receiptRef,verificationScope:VERIFICATION_SCOPE,detail:'Read the immutable receipt for its rule and result; omitted here because it exceeds the compact review limit.'};
  }
  recordToolResult(sessionId, toolName, result, toolCallId, identity = null) {
    const binding = this.bindings.get(sessionId); if (!binding) return;
    const version = identity?.scope?.runId === binding.runId && this.nativeInputs.current(binding.runId)?.version;
    const reusable = eligibleObservation(toolName, result, toolCallId, identity, binding, version);
    const artifact = this.store.putArtifact(JSON.stringify(result), { mediaType: 'application/json' });
    return this.store.appendEvent({ runId: binding.runId, stepId: binding.workItemId ?? `tool-${toolCallId}`, attemptId: binding.attemptId ?? 'root', kind: 'tool_observation', payload: { actorId: sessionId, toolName, toolCallId, artifactRef: artifact.id, provenance: 'host_tool_result', ...(identity ? { toolIdentity: identity } : {}), ...(reusable ? { observedInputVersion: version } : {}) } });
  }
  /** @param {string} runId @param {string} stepId @param {import('./types.js').StepQuery} [opts] @param {string} [sessionId] */
  inspect(runId, stepId, opts = {}, sessionId) {
    const binding = sessionId && this.bindings.get(sessionId);
    const scoped = binding?.parentId && this.#item(binding.runId, binding.workItemId).evidenceScope === 'assigned';
    if (scoped && binding.runId !== runId) fail('FORBIDDEN', 'History belongs to another run');
    if (scoped) this.#current(binding);
    const view = this.store.inspectStep(runId, stepId, scoped ? { ...opts, attemptId: binding.attemptId } : opts);
    if (view.event) {
      const payload = view.event.payload;
      view.chinese = renderChinese(payload.result ?? payload);
      if (view.event.kind === 'validation_failed') {
        view.verification = { status: 'failed', error: payload.error, scope: VERIFICATION_SCOPE };
        view.chinese = `验证失败；以下为保留的原始声明。${view.chinese}`;
      } else if (payload.verification) {
        view.verification = payload.verification;
        view.chinese = `仅按绑定规则核对字段：${(payload.verification.verifiedFields ?? []).join('、')}；未验证输入真实性、规则语义或其他声明。${view.chinese}`;
      }
      view.explanationSource = 'deterministic_fields_and_original_text';
      view.generatedAt = new Date().toISOString();
    }
    return view;
  }
  isWebAdviceArtifact(runId, ref) {
    return this.webCollaboration && this.store.eventsByKind(runId, 'web_consultation_received')
      .some(event => event.payload.artifactRef === ref);
  }
  /** @param {string} runId @param {string} ref @param {import('./types.js').ArtifactRange} [options] @param {string} [sessionId] */
  readArtifact(runId, ref, options = {}, sessionId) {
    ref = this.nativeInputs.resolve(runId, ref);
    // Only host-owned envelope fields grant access. A model's result can mention any string;
    // mentioning another run's digest must not turn it into readable evidence.
    const binding = sessionId && this.bindings.get(sessionId);
    const item = binding?.parentId && this.#item(binding.runId, binding.workItemId);
    const scoped = item && item.evidenceScope === 'assigned';
    if (scoped && binding.runId !== runId) fail('FORBIDDEN', 'Evidence belongs to another run');
    if (scoped) this.#current(binding);
    let referenced = !!(scoped && item.inputRefs.includes(ref));
    for (const event of referenced ? [] : this.#events(runId)) {
      if (event.payload?.artifactRef !== ref && !event.inputRefs?.includes(ref)) continue;
      if (scoped && !item.inputRefs.includes(ref) &&
          (event.attemptId !== binding.attemptId || event.payload.actorId !== sessionId)) continue;
      if (event.kind === 'web_consultation_received' && binding?.parentId &&
          (event.payload.actorId !== sessionId || event.attemptId !== binding.attemptId)) continue;
      referenced = true;
      break;
    }
    if (!referenced) fail('FORBIDDEN', 'Artifact is not referenced by this run');
    const meta = this.store.getArtifact(ref); if (!meta) fail('NOT_FOUND', 'Artifact not found');
    const range = { ...options };
    if (range.end !== undefined && Number.isSafeInteger(range.end)) range.end = Math.min(range.end, meta.bytes);
    return { data: this.store.readArtifact(ref, range), mediaType: meta.mediaType ?? 'application/octet-stream', totalBytes: meta.bytes };
  }
  /** @param {string} sessionId @param {{stepId?: string, text: string, maxEntries?: number}} options */
  prepareLog(sessionId, { stepId, text, maxEntries = 80 }) {
    const b = this.bindings.get(sessionId); if (!b) fail('FORBIDDEN', 'No managed run');
    const raw = this.store.putArtifact(text, { mediaType: 'text/plain; charset=utf-8' });
    const projection = projectInput(text, { kind: 'log', artifactRef: raw.id, maxEntries });
    const event = this.#event(b, stepId ?? uid('log'), 'log_projection', { artifactRef: raw.id, projection });
    return { eventId: event.id, projection, artifactRef: raw.id };
  }
  async send(sessionId, args) { return this.#send(sessionId, args); }
  /** @param {{inputVersion?: string, parents: string[], projection?: object}} [batchReceipt] */
  async #send(sessionId, { targetId, result, stepId, messageId = uid('msg'), taskType = 'generic' }, hostDelivery = false, batchReceipt) {
    const sender = this.bindings.get(sessionId); if (!sender) fail('FORBIDDEN', 'No managed run');
    const recipient = this.authorize(targetId, sender.runId);
    const item = this.#current(sender), target = this.#current(recipient);
    if (!hostDelivery && (item?.evidenceScope === 'assigned' || target?.evidenceScope === 'assigned')) {
      fail('FORBIDDEN', 'Assigned-evidence children receive their assigned inputs and publish their result through the host');
    }
    const projection = batchReceipt?.projection ?? (item?.computation && !hostDelivery
      ? { claim: result, provenance: 'agent_claim', verification: { status: 'unverified', scope: VERIFICATION_SCOPE } } : result);
    // Contract-bound results always use the exact-computation route, irrespective of a model's task label.
    const selected = this.select(projection, this.backend?.modelProfile?.(targetId) ?? 'unverified', item?.computation ? 'exact-computation' : taskType);
    const artifact = this.store.putArtifact(JSON.stringify(result), { mediaType: 'application/json' });
    const committed = this.store.commitMessage({ event: { runId: sender.runId, stepId: stepId ?? uid('message'), attemptId: sender.attemptId ?? 'root', kind: 'agent_message', payload: { sender: sessionId, recipient: targetId, result, artifactRef: artifact.id, provenance: hostDelivery ? 'host_delivery' : 'agent_claim', selected: { packet: selected.packet, instructions: selected.instructions, metrics: selected.metrics } }, ...(batchReceipt ? { parents: batchReceipt.parents } : {}) },
      message: { id: messageId, logicalMessageId: messageId, sender: sessionId, recipient: targetId, projection: { text: selected.modelInput ?? `${selected.instructions}\n${selected.text}`, packet: selected.packet }, deliveryRevision: 1, ...(batchReceipt?.inputVersion ? { sectionBatchInputVersion: batchReceipt.inputVersion } : {}) } });
    await this.deliver(committed.message);
    return { messageId, eventId: committed.event.id, status: this.store.getMessage(messageId).status, codec: selected.codec, metrics: selected.metrics };
  }
  async deliver(message) {
    if (this.closed) return { unknown:true, note:'Manager closed before delivery' };
    if (!this.backend) return { queued: true };
    if (['inbox_persisted', 'included_in_request', 'cancelled'].includes(message.status) || this.delivering.has(message.id)) return { duplicate: true };
    if (message.sectionBatchInputVersion && this.nativeInputs.current(message.runId)?.version !== message.sectionBatchInputVersion) {
      this.store.markDelivery(message.id, 'cancelled', { reason: 'input_changed' });
      return { cancelled: true };
    }
    const binding = this.authorize(message.recipient, message.runId); this.#current(binding);
    this.delivering.add(message.id);
    try {
      const receipt = await this.backend.deliver({ recipientId: message.recipient, senderId: message.sender, runId: message.runId, messageId: message.id, text: message.projection.text });
      if (this.closed) return { unknown:true, note:'Delivery settled after shutdown deadline' };
      this.store.markDelivery(message.id, 'inbox_persisted', { receipt }); return receipt;
    } catch (e) {
      if (!this.closed) this.store.markDelivery(message.id, 'unknown', { error: String(e.message), note: 'Check persisted DSH inbox before retrying' }); throw e;
    } finally { this.delivering.delete(message.id); }
  }
  async flushOutbox(runId) {
    const results = [];
    for (const m of this.store.listOutbox({ runId, states: ['queued', 'unknown'] })) {
      if (!this.backend?.getAgent?.(m.recipient)) continue;
      try { results.push(await this.deliver(m)); } catch (e) { results.push({ messageId: m.id, error: e.message }); }
    }
    return results;
  }
  async delegateCsvBatch(parent, { objective, sources, steps, dependsOn, retryOf }, options) {
    const batch = validateCsvBatch(sources, steps);
    return this.delegate(parent, { objective, dependsOn, retryOf, inputRefs: batch.sources.map(source => source.inputRef),
      csvWorkflow: batch }, options);
  }
  #dependencyAccepted(dependency, inputVersion) {
    return dependency?.state === 'succeeded' && !dependency.staleInput && !dependency.discarded &&
      (dependency.inputVersion ?? null) === (inputVersion ?? null);
  }
  #dependencyBlockers(item, workItems) {
    const byId = new Map(workItems.map(work => [work.id, work]));
    const pending = item.dependsOn.filter(id => !this.#dependencyAccepted(byId.get(id), item.inputVersion));
    if (!pending.length) return [];
    const visited = new Set([item.id]);
    const blockers = [];
    for (const id of pending) {
      if (visited.has(id)) continue;
      visited.add(id);
      const dependency = byId.get(id);
      const reason = !dependency ? 'missing'
        : dependency.staleInput || (dependency.inputVersion ?? null) !== (item.inputVersion ?? null) ? 'stale_input'
        : dependency.discarded ? 'discarded' : undefined;
      const upstream = !reason && dependency.state === 'ready'
        ? (dependency.dependsOn ?? []).filter(other => !this.#dependencyAccepted(byId.get(other), item.inputVersion)) : [];
      if (upstream.length) pending.push(...upstream);
      else blockers.push({ workItemId: id, state: dependency?.state ?? null, ...(reason ? { reason } : {}) });
    }
    // A persisted graph from an older version may have a cycle with no actionable leaf.
    return blockers.length ? blockers : item.dependsOn.filter(id => !this.#dependencyAccepted(byId.get(id), item.inputVersion))
      .map(id => ({ workItemId: id, state: byId.get(id)?.state ?? null, reason: 'dependency_cycle' }));
  }
  workStatus(item, workItems = undefined) {
    const report = {
      workItemId: item.id, runId: item.runId, childId: item.childId,
      attemptId: item.attemptId, state: item.state,
    };
    if (item.discarded) return { ...report, discarded: true, nextAction: 'This review was discarded and is not evidence.' };
    if (item.state === 'submitted') {
      const event = item.resultEventId && this.store.getEvent(item.resultEventId);
      const batch = item.artifactDispatch && this.#sectionBatchFor(item);
      if (item.reviewBinding) {
        const review = reviewSummary(item);
        const nextAction = item.reviewState === 'reviewed'
          ? 'The independent review accepted this result. Proceed with the normal acceptance decision.'
          : item.reviewState === 'rejected'
            ? `Independent review rejected this result (${review.receiptId}). Reject it and retry with changed content; do not accept it.`
            : `Independent review is ${item.reviewState === 'failed' ? 'incomplete: ' + (item.reviewError?.code ?? 'REVIEW_FAILED') : 'pending'}. Do not accept this result until its review is deliverable.`;
        return { ...report, eventId: item.resultEventId,
          ...(event?.payload?.artifactRef ? { evidenceRefs: [event.payload.artifactRef] } : {}),
          review, nextAction };
      }
      return { ...report, eventId: item.resultEventId,
        ...(event?.payload?.artifactRef ? { evidenceRefs: [event.payload.artifactRef] } : {}),
        nextAction: batch
          ? `Review ${item.artifactDispatch.selector} from delivered batch ${batch.id} with collab_accept_sections.`
          : 'Use the delivered result or collab_history with eventId. Call collab_accept once with the correct acceptance decision.' };
    }
    if (item.state === 'succeeded') return { ...report, assessmentEventId: item.verificationEventId, nextAction: 'Reuse the already assessed result. Do not delegate the same work again.' };
    if ((item.state === 'rejected' || item.state === 'failed') && item.artifactDispatch?.path && this.isCurrentInput(item)) {
      const { path, selector } = item.artifactDispatch;
      const retry = { tool: 'collab_delegate_sections', input: this.nativeInputs.current(item.runId)?.handle,
        outputs: [{ path, retryOf: item.id }] };
      const batch = this.#sectionBatchFor(item);
      const approve = batch && { batchId: batch.id, reviews: [{ section: selector, accepted: true,
        reason: 'Wrote this output myself', workspaceSha256: '<sha256 of the saved revision>' }] };
      return { ...report, ...(item.resultEventId ? { eventId: item.resultEventId } : {}),
        ...(batch ? { batchId: batch.id } : {}), retry,
        nextAction: `This declared output ${item.state === 'rejected' ? 'was rejected' : 'has no result because its child failed'}. Retry it with collab_delegate_sections(${JSON.stringify(retry)}).`
          + (approve ? ` If you wrote the file yourself, close this slot out with collab_accept_sections(${JSON.stringify(approve)});` : '')
          + ` a ${item.state} item does not block ready by itself.` };
    }
    if (RETRYABLE.has(item.state)) return { ...report, ...(item.resultEventId ? { eventId: item.resultEventId } : {}),
      nextAction: 'Retry only with a changed approach and retryOf set to this workItemId.' };
    if (item.state === 'ready' && item.dependsOn?.length) {
      const blockedBy = this.#dependencyBlockers(item, workItems ?? this.store.getWorkItems(item.runId));
      if (blockedBy.length) return { ...report, blockedBy, nextAction: blockedBy.some(blocker => blocker.reason === 'dependency_cycle')
        ? 'Resolve the recorded prerequisite cycle before this work can start.'
        : 'Resolve the listed prerequisites first. Assess any submitted result or retry the failed prerequisite. This work starts automatically after its prerequisites are accepted.' };
    }
    return { ...report, nextAction: 'The host will deliver this result automatically. Do not poll or redelegate the same work.' };
  }
  acceptedWholeTaskResult(sessionId, workItemId) {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.parentId) fail('FORBIDDEN', 'Only the native worker can reference its accepted result');
    const item = this.#item(binding.runId, workItemId);
    if (item.parentId !== sessionId || !item.inputVersion || !this.isCurrentInput(item)
      || !isWholeTask(item) || item.state !== 'succeeded') {
      fail('RESULT_NOT_READY', 'Reference an accepted whole-task result for the current inputs');
    }
    const final = item.resultEventId && this.store.getEvent(item.resultEventId);
    const assessment = item.verificationEventId && this.store.getEvent(item.verificationEventId);
    if (final?.kind !== 'final_result' || final.runId !== item.runId || final.attemptId !== item.attemptId
      || final.payload.actorId !== item.childId || assessment?.kind !== 'result_assessment'
      || assessment.runId !== item.runId || assessment.stepId !== item.id || assessment.payload.actorId !== sessionId
      || assessment.payload.accepted !== true || assessment.payload.resultEventId !== final.id) {
      fail('RESULT_NOT_READY', 'The recorded final and assessment do not match this work item');
    }
    return final.payload.result;
  }
  /** @param {{signal?: AbortSignal}} [options] */
  async delegateSections(parent, { input, sections, objective, rules = [], retries = [], lookup = undefined, review = undefined }, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    if (this.closing) fail('CLOSING', 'Plugin is draining');
    const binding = this.bindings.get(parent.id);
    if (!binding || binding.parentId) fail('FORBIDDEN', 'Only the native task coordinator can delegate sections');
    const current = this.nativeInputs.current(binding.runId);
    if (!current || input !== current.handle) fail('STALE_INPUT', 'Use the complete input handle from the current section list');
    if (!this.isToolAvailable(parent.id, 'collab_delegate_sections') || !current.sections?.length) fail('FORBIDDEN', 'Section delegation is unavailable for this task');
    if (lookup === undefined) {
      this.#paidChildRoute();
      if (!this.backend) fail('UNAVAILABLE', 'DSH backend is not connected');
    }
    const lookupRule = lookup === undefined ? null : normalizeSectionLookup(lookup);
    const requestedReview = review === undefined ? undefined : normalizeWorkReview(review);

    const limits = SECTION_DELEGATION_LIMITS;
    const validText = (value, limit) => typeof value === 'string' && value.length <= limit && Boolean(value.trim());
    if (!validText(objective, limits.objective) || !Array.isArray(rules) || rules.length > limits.rules ||
      !rules.every(rule => validText(rule, limits.rule))) {
      fail('INVALID_ARGUMENT', `Use an objective of up to ${limits.objective} characters and at most ${limits.rules} rules of up to ${limits.rule} characters each`);
    }
    if (!Array.isArray(sections) || !sections.length || sections.length > limits.sections ||
      !sections.every(section => validText(section, limits.selector))) {
      fail('INVALID_ARGUMENT', 'Provide between one and twelve section handles or exact titles');
    }
    const indexed = current.sections.map((section, index) => ({ ...section, selector: `s${index + 1}` }));
    const findSection = value => {
      const selector = value.trim();
      const handle = indexed.find(section => section.selector === selector);
      const matches = handle ? [handle] : indexed.filter(section => section.title === selector);
      if (matches.length !== 1) fail('INVALID_SECTION', 'Choose a unique current section handle or exact title');
      return matches[0];
    };
    const selected = new Map(sections.map(value => {
      const section = findSection(value);
      return [section.selector, section];
    }));
    if (!Array.isArray(retries) || retries.length > selected.size) fail('INVALID_ARGUMENT', 'Choose at most one previous work item for each selected section');
    const retryBySection = new Map();
    const retryIds = new Set();
    for (const retry of retries) {
      if (!validText(retry?.section, limits.selector) || !validText(retry?.workItemId, 100)) fail('INVALID_ARGUMENT', 'Each retry requires a section and a previous work item ID');
      const { selector } = findSection(retry.section);
      if (!selected.has(selector) || retryBySection.has(selector) || retryIds.has(retry.workItemId)) fail('INVALID_ARGUMENT', 'Each retry must match a distinct selected section and previous work item');
      const previous = this.#item(binding.runId, retry.workItemId);
      if (previous.parentId !== parent.id) fail('FORBIDDEN', 'Retry only your own work item');
      if (!previous.sectionDispatch) {
        fail(previous.artifactDispatch ? 'INVALID_SECTION' : 'FORBIDDEN', previous.artifactDispatch
          ? `Retry a declared output with collab_delegate_sections({input, outputs:[{path: ${JSON.stringify(previous.artifactDispatch.path)}, retryOf: ${JSON.stringify(previous.id)}}]}), not with section retries.`
          : 'Retry only your own section work');
      }
      if (previous.inputVersion === current.version && previous.sectionDispatch.selector !== selector) fail('INVALID_SECTION', 'Retry the same section for an unchanged input');
      retryBySection.set(selector, previous);
      retryIds.add(previous.id);
    }

    const acceptance = rules.map(rule => rule.trim());
    const assignments = [...selected.values()].map(({ selector, title, artifactRef, sourceId, startByte, endByte }) => {
      const { data } = this.readArtifact(binding.runId, artifactRef);
      const sectionLookup = lookupRule ? { inputRef: artifactRef, title, lookup: lookupRule } : null;
      // Preflight all selected artifacts before committing any work items or calling a model.
      if (sectionLookup) executeSectionLookup(sectionLookup, data);
      const description = `Apply the shared objective to this assigned Markdown section only. Section title: ${JSON.stringify(title)}.\nShared objective: ${objective.trim()}`;
      const previous = retryBySection.get(selector);
      // A retry without an explicit `review` keeps the previous item's review
      // binding, so unchanged branches stay reusable after requirements change.
      const scope = workReviewScope(binding.runId, `section:${selector}:${title}`);
      const reviewBinding = requestedReview ? Object.freeze({ ...requestedReview, ...scope }) : previous?.reviewBinding;
      // A failed/rejected/cancelled item with a retry request is dispatched
      // again even when the wording is unchanged; only live or accepted work
      // is reused verbatim.
      const reused = Boolean(previous && !RETRYABLE.has(previous.state) && this.isCurrentInput(previous) && previous.objective === description &&
        JSON.stringify(previous.acceptance) === JSON.stringify(acceptance) &&
        canonicalHash(previous.sectionLookup ?? null) === canonicalHash(sectionLookup) &&
        sameWorkReview(previous.reviewBinding, reviewBinding));
      if (previous && !reused && !RETRYABLE.has(previous.state)) fail('INVALID_STATE', 'Only failed, rejected or interrupted section work can be retried');
      return { selector, description, artifactRef, previous, reused, sectionLookup, reviewBinding,
        sectionDispatch: { selector, title, sourceId: sourceId ?? null, startByte, endByte } };
    });

    // Persist every validated assignment before any child can run or report a result.
    const planned = await Promise.all(assignments.map(async ({ selector, description, artifactRef, previous, reused, sectionDispatch, sectionLookup, reviewBinding }) => {
      if (reused) return { selector, ...this.#reuseSection(parent, previous) };
      const status = await this.delegate(parent, {
        objective: description, acceptance, inputRefs: [artifactRef], evidenceScope: 'assigned', retryOf: previous?.id,
      }, { signal, deferSchedule: true, sectionDispatch, sectionLookup, reviewBinding });
      return { selector, ...status };
    }));
    const members = planned.map(({ workItemId }) => this.#item(binding.runId, workItemId));
    const grouped = this.groupSectionResults && members.length > 1
      && !planned.some(status => 'reused' in status && status.reused)
      && members.every(item => item.state === 'ready' && item.evidenceScope === 'assigned' && item.dependsOn.length === 0);
    const batchId = grouped ? uid('sections') : null;
    if (batchId) {
      this.store.appendEvent({ id: batchId, runId: binding.runId, stepId: batchId, kind: 'section_batch_planned',
        payload: { parentId: parent.id, inputVersion: current.version,
          members: members.map(({ id, attemptId }) => ({ workItemId: id, attemptId })) } });
    }
    await this.schedule(binding.runId);
    if (this.closed) fail('CLOSING', 'Plugin closed during section dispatch');
    return {
      ...(batchId ? { batchId, delivery: 'grouped', waiting: !this.held.has(binding.runId) } : {}),
      workItems: planned.map(status => ({ section: status.selector, workItemId: status.workItemId,
        state: this.#item(binding.runId, status.workItemId).state,
        executionKind: this.#item(binding.runId, status.workItemId).executionKind,
        ...(lookupRule ? { modelCalls: 0 } : {}),
        ...('reused' in status && status.reused ? { reused: true } : {}) })),
      nextAction: batchId
        ? 'The host will deliver the section batch when ready. Assess each result with collab_accept_sections before reporting the combined result.'
        : 'Wait for the automatically delivered results, then assess each by work item ID before reporting the combined result.',
    };
  }
  /** Plan independent declared text outputs. Only the host writes accepted drafts. @param {{signal?: AbortSignal}} [options] */
  async delegateArtifacts(parent, { input, outputs, rules = [] , review = undefined }, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    if (this.closing) fail('CLOSING', 'Plugin is draining');
    const binding = this.bindings.get(parent.id);
    if (!binding || !this.isToolAvailable(parent.id, 'collab_delegate_sections') || !this.#canDelegateArtifacts(binding)) {
      fail('FORBIDDEN', 'Declared artifact delegation is unavailable for this worker');
    }
    const run = this.store.getRun(binding.runId);
    const current = this.nativeInputs.current(run.id);
    if (input !== current.handle) fail('STALE_INPUT', 'Use the current input handle from the worker context');
    const limits = ARTIFACT_DELEGATION_LIMITS;
    const scope = this.bridge.localArtifactWorkspace(run.ticketId);
    const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;
    if (!Array.isArray(outputs) || !outputs.length || outputs.length > limits.outputs ||
        !Array.isArray(rules) || rules.length > SECTION_DELEGATION_LIMITS.rules ||
        !rules.every(rule => text(rule, SECTION_DELEGATION_LIMITS.rule))) fail('INVALID_ARGUMENT', 'Supply up to twelve declared outputs and four concise shared rules');
    const paths = new Set();
    const requests = outputs.map(({ path, objective, inputRefs = [], retryOf }) => {
      if (!text(path, limits.path) || !scope.files.includes(path) || paths.has(path.toLowerCase()) ||
          !text(objective, SECTION_DELEGATION_LIMITS.objective) || !Array.isArray(inputRefs) ||
          inputRefs.length > limits.inputRefs || (retryOf !== undefined && !text(retryOf, 100))) {
        fail('INVALID_ARTIFACT_OUTPUT', 'Choose distinct declared output paths, one concise objective per file and only needed source references');
      }
      paths.add(path.toLowerCase());
      const refs = [...new Set(inputRefs.map(ref => this.nativeInputs.resolve(run.id, ref, { currentOnly: true })))];
      if (refs.includes(current.artifactRef)) fail('INVALID_ARGUMENT', 'Provide individual source references for each output');
      for (const ref of refs) this.readArtifact(run.id, ref);
      return { path, objective: objective.trim(), inputRefs: refs, retryOf };
    });
    const acceptance = rules.map(rule => rule.trim());
    const requestedReview = review === undefined ? undefined : normalizeWorkReview(review);
    const planHash = canonicalHash({ requests: requests.map(({ retryOf, ...request }) => ({ ...request, retryOf: retryOf ?? null })), acceptance,
      review: requestedReview ?? null });
    const batches = this.store.eventsByKind(run.id, 'section_batch_planned').filter(batch =>
      batch.payload.artifactOutputs && batch.payload.parentId === parent.id && batch.payload.inputVersion === current.version);
    const existing = batches.find(batch => batch.payload.planHash === planHash);
    if (existing) {
      const workItems = existing.payload.members.map(member => {
        const item = this.#item(run.id, member.workItemId);
        if (item.attemptId !== member.attemptId) fail('STALE_RESULT', 'This output plan was replaced by a newer attempt.');
        return item;
      });
      for (const item of workItems) this.#reuseSection(parent, item);
      await this.schedule(run.id);
      if (this.closed) fail('CLOSING', 'Plugin closed during output dispatch');
      await this.#notifyBatch(existing);
      return this.#artifactBatchStatus(existing, workItems, true);
    }
    const work = this.store.getWorkItems(run.id);
    const liveFiles = this.bridge.localArtifactEvidence(run.ticketId).files;
    const drafts = requests.map((request, index) => {
      const peer = work.find(item => item.artifactDispatch?.path === request.path);
      const priorDigest = liveFiles.find(file => file.path === request.path)?.sha256 ?? null;
      if (request.retryOf) {
        if (!peer || peer.id !== request.retryOf || peer.parentId !== parent.id || !RETRYABLE.has(peer.state)) {
          fail('INVALID_ARTIFACT_RETRY', `Retry only your failed, rejected or interrupted output at its original declared path: collab_delegate_sections({input, outputs:[{path: ${JSON.stringify(request.path)}, retryOf: ${JSON.stringify(request.retryOf)}}]}), where retryOf is the previous work item for this path.`);
        }
        const previousBatch = this.#sectionBatchFor(peer);
        if (this.isCurrentInput(peer) && previousBatch && !this.store.getMessage(`${previousBatch.id}-results`)) {
          fail('INVALID_ARTIFACT_RETRY', 'Wait for the previous batch result before retrying a failed output.');
        }
      } else if (peer) fail('DUPLICATE_ARTIFACT_OUTPUT', `This output already has an owner (${peer.id}, ${peer.state}). Retry that work item if the output needs replacement: collab_delegate_sections({input, outputs:[{path: ${JSON.stringify(request.path)}, retryOf: ${JSON.stringify(peer.id)}}]}).`);
      const scope = workReviewScope(run.id, `artifact:${request.path}`);
      const reviewBinding = requestedReview ? Object.freeze({ ...requestedReview, ...scope }) : peer?.reviewBinding;
      return { ...request, reviewBinding, artifactDispatch: { path: request.path, selector: `s${index + 1}`, priorSha256: priorDigest } };
    });
    const plans = drafts.map(({ artifactDispatch, inputRefs, objective, retryOf, reviewBinding }) => this.#prepareDelegation(parent, {
      objective, role: 'implementer', acceptance, inputRefs, evidenceScope: 'assigned', retryOf,
    }, { signal, artifactDispatch, reviewBinding }));
    if (plans.some(plan => plan.reused)) fail('DUPLICATE_ARTIFACT_OUTPUT', 'A staged output has an existing owner');
    const items = plans.map(plan => plan.item);
    const id = uid('outputs');
    const batch = this.store.planArtifactBatch(plans, { id, runId: run.id, stepId: id, kind: 'section_batch_planned',
      payload: { parentId: parent.id, inputVersion: current.version, artifactOutputs: true, planHash,
        members: items.map(item => ({ workItemId: item.id, attemptId: item.attemptId })) } });
    for (const { item, agent } of plans) {
      this.bindings.set(agent.id, agent);
      this.hud.register(agent);
      this.pending.set(item.childId, { parent, item });
    }
    await this.schedule(run.id);
    if (this.closed) fail('CLOSING', 'Plugin closed during output dispatch');
    return this.#artifactBatchStatus(batch, items);
  }
  #artifactBatchStatus(batch, items, reused = false) {
    const held = this.held.has(batch.runId);
    return { batchId: batch.id, delivery: 'grouped', waiting: !held &&
      !this.store.getMessage(`${batch.id}-results`), ...(reused ? { reused: true } : {}),
    workItems: items.map(({ id }) => {
      const item = this.#item(batch.runId, id);
      return { section: item.artifactDispatch.selector, path: item.artifactDispatch.path, workItemId: id, state: item.state };
    }),
    nextAction: held ? 'The run is paused. Check the run status and report the blocker.'
      : 'The host delivers one result batch. Review the staged files and apply approved outputs with collab_accept_sections. Retry individual failures only.' };
  }
  #reuseSection(parent, item) {
    if (item.state === 'ready' && !this.pending.has(item.childId)) {
      // A persisted but never-started section may be recovered after a restart.
      this.pending.set(item.childId, { item, parent });
    }
    return { ...this.workStatus(item), reused: true };
  }
  #sectionBatchFor(item) {
    return this.store.eventsByKind(item.runId, 'section_batch_planned')
      .find(event => event.payload.members.some(member => member.attemptId === item.attemptId));
  }
  #sectionBatchState(batch) {
    const { runId, payload } = batch;
    if (this.bindings.get(payload.parentId)?.runId !== runId ||
        this.nativeInputs.current(runId)?.version !== payload.inputVersion) return;
    const work = this.store.getWorkItems(runId);
    const items = payload.members.map(member => work.find(item => item.attemptId === member.attemptId));
    const submitted = items.filter(item => item?.state === 'submitted' && item.settlementEventId);
    const failed = payload.artifactOutputs ? items.filter(item => item && RETRYABLE.has(item.state)) : [];
    const pending = items.some(item => item && (ACTIVE.has(item.state) || item.state === 'ready' ||
      (item.state === 'submitted' && (!item.settlementEventId ||
        (item.reviewBinding && item.reviewState !== 'reviewed' && item.reviewState !== 'rejected' && item.reviewState !== 'failed')))));
    const memberIds = new Set(payload.members.map(member => member.workItemId));
    const attention = this.hud.load(runId).agents[payload.parentId]?.attention.length;
    const individual = !this.groupSectionResults || this.held.has(runId) || attention ||
      items.some(item => !item || (!payload.artifactOutputs && RETRYABLE.has(item.state)) || item.state === 'stopping' ||
        (item.state === 'ready' && !this.pending.has(item.childId))) ||
      work.some(item => item.dependsOn?.some(id => memberIds.has(id))) ||
      this.store.eventsByKind(runId, 'section_batch_individual').some(event => event.stepId === batch.id);
    return { submitted, failed, pending, individual };
  }
  /** A successful grouped dispatch deliberately ends the worker turn until its reply enters a request. */
  isAwaitingSectionBatch(sessionId, runId) {
    const binding = this.bindings.get(sessionId);
    if (!this.groupSectionResults || this.closing || !binding || binding.parentId || binding.runId !== runId) return false;
    return this.store.eventsByKind(runId, 'section_batch_planned').some(batch => {
      if (batch.payload.parentId !== sessionId) return false;
      const state = this.#sectionBatchState(batch);
      if (!state || (state.individual && !batch.payload.artifactOutputs)) return false;
      if (state.pending) return true;
      if (!state.submitted.length && !state.failed.length) return false;
      const reply = this.store.getMessage(`${batch.id}-results`);
      return !reply || reply.status === 'queued' || reply.status === 'inbox_persisted';
    });
  }
  #childResult(item, result) {
    const event = this.store.getEvent(item.resultEventId);
    return { workItemId: item.id, state: item.state, eventId: event.id, ...(this.explicitEvidenceRefs ? {
      stepId: event.stepId, attemptId: event.attemptId, evidenceRefs: [event.payload.artifactRef],
    } : {}), result, ...(item.reviewBinding ? { review: reviewSummary(item) } : {}), ...((item.computation || item.sectionLookup) ? { verification: event.payload.verification ??
      { status: 'missing', scope: VERIFICATION_SCOPE } } : {}) };
  }
  async #notifyBatch(batch) {
    const state = this.#sectionBatchState(batch);
    if (!state || !this.backend?.getAgent?.(batch.payload.parentId)) return;
    const { runId, payload } = batch;
    const messageId = `${batch.id}-results`;
    const committed = this.store.getMessage(messageId);
    if (committed) {
      await this.deliver(committed);
      return;
    }
    if (state.individual && !payload.artifactOutputs) {
      if (!this.store.eventsByKind(runId, 'section_batch_individual').some(event => event.stepId === batch.id)) {
        this.store.appendEvent({ runId, stepId: batch.id, kind: 'section_batch_individual', parents: [batch.id],
          payload: { parentId: payload.parentId } });
      }
      for (const item of state.submitted) {
        if (!this.isCurrentInput(item)) return;
        const messageId = `${item.attemptId}-section-result`;
        const existing = this.store.getMessage(messageId);
        if (existing) { await this.deliver(existing); continue; }
        const final = this.store.getEvent(item.resultEventId);
        await this.#send(item.childId, { targetId: item.parentId, stepId: `${item.id}:delivery`, messageId,
          result: this.#childResult(item, final.payload.result) }, true,
        { inputVersion: payload.inputVersion, parents: [final.id] });
      }
      return;
    }
    if (state.pending || (!state.submitted.length && !state.failed.length)) return;
    const results = state.submitted.map(item => {
      const final = this.store.getEvent(item.resultEventId);
      const result = this.#childResult(item, final.payload.result);
      if (Buffer.byteLength(JSON.stringify(result.result)) > 4096) {
        result.result = { readThrough: 'collab_history', artifactRef: final.payload.artifactRef };
      }
      const output = item.artifactDispatch;
      return output ? { section: output.selector, path: output.path, ...result }
        : { section: item.sectionDispatch.selector, ...result };
    });
    for (const item of state.failed) {
      const settlement = item.settlementEventId && this.store.getEvent(item.settlementEventId);
      const rejected = !settlement?.payload.finalEventId && this.#artifactRejections(item).at(-1);
      results.push({ section: item.artifactDispatch.selector, path: item.artifactDispatch.path,
        workItemId: item.id, eventId: settlement?.id ?? null, state: item.state,
        result: rejected ? { execution_status: 'artifact_checks_failed', issues: rejected.payload.issues }
          : { execution_status: settlement?.payload.stopReason === 'completed' ? 'missing_final_result' : settlement?.payload.stopReason ?? item.state,
            diagnostic: String(settlement?.payload.diagnostic ?? item.recovery ?? 'No complete output was submitted.').slice(0, 240) } });
    }
    const report = { kind: 'section_batch_results', batchId: batch.id, results };
    // The immutable delivery and its final events keep the complete proofs. Only
    // the model-facing copy shares the verification scope across host lookups.
    const projection = state.submitted.every(item => item.sectionLookup) && results.every(row => row.verification?.status === 'passed')
      ? { ...report, verificationScope: VERIFICATION_SCOPE, results: results.map(({ verification, ...row }) =>
        ({ ...row, verification: { status: verification.status, receiptId: verification.receiptId, verifiedFields: verification.verifiedFields } })) }
      : undefined;
    await this.#send(payload.parentId, { targetId: payload.parentId, stepId: batch.id, messageId, result: report }, true,
    { inputVersion: payload.inputVersion, parents: [batch.id, ...results.map(result => result.eventId).filter(Boolean)], projection });
  }
  /** Resume durable group notifications and leave human follow-ups free to enter an active batch. */
  async resumeSectionResults(sessionId) {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.parentId) return false;
    const batches = this.store.eventsByKind(binding.runId, 'section_batch_planned')
      .filter(event => event.payload.parentId === sessionId && this.#sectionBatchState(event));
    const parent = this.backend?.getAgent?.(sessionId);
    let resumed = false;
    if (parent && !this.held.has(binding.runId)) {
      for (const batch of batches.filter(event => event.payload.artifactOutputs)) {
        for (const { workItemId, attemptId } of batch.payload.members) {
          const item = this.#item(binding.runId, workItemId);
          if (item.attemptId !== attemptId || item.state !== 'ready' || this.pending.has(item.childId)) continue;
          this.#reuseSection(parent, item);
          resumed = true;
        }
      }
    }
    if (resumed) await this.schedule(binding.runId);
    if (this.closed) return false;
    for (const batch of batches) await this.#notifyBatch(batch);
    return batches.some(batch => this.#sectionBatchState(batch)?.pending);
  }
  /** Review distinct current result events with the same gates as individual acceptance. */
  acceptSections(parentId, { batchId, reviews }) {
    const binding = this.bindings.get(parentId);
    if (!binding || binding.parentId) fail('FORBIDDEN', 'Section review is unavailable for this parent');
    const batch = this.store.getEvent(batchId);
    if (!batch || batch.runId !== binding.runId || batch.kind !== 'section_batch_planned' || batch.payload.parentId !== parentId) {
      fail('FORBIDDEN', 'Review only a section batch owned by this parent');
    }
    if (this.nativeInputs.current(binding.runId)?.version !== batch.payload.inputVersion) {
      fail('STALE_INPUT', 'Use the results for the current task input');
    }
    if (!this.isToolAvailable(parentId, 'collab_accept_sections')) fail('FORBIDDEN', 'Section review is unavailable for this parent');
    if (!Array.isArray(reviews) || reviews.length < 1 || reviews.length > batch.payload.members.length) {
      fail('INVALID_ARGUMENT', 'Review each selected work item at most once');
    }
    const shortReviews = reviews.some(review => review?.section !== undefined);
    if (shortReviews || batch.payload.artifactOutputs) {
      const message = this.store.getMessage(`${batch.id}-results`);
      const notice = message && this.store.getEvent(message.eventId);
      if (!notice || notice.runId !== binding.runId || notice.kind !== 'agent_message' || notice.stepId !== batch.id ||
          notice.payload.provenance !== 'host_delivery' || notice.payload.recipient !== parentId ||
          notice.payload.result?.batchId !== batch.id || !['inbox_persisted', 'included_in_request'].includes(message.status)) {
        fail('STALE_RESULT', 'Section references require the delivered result from this batch');
      }
      // Resolve against exactly what the parent received, never the newest attempt for a section.
      const delivered = new Map(notice.payload.result.results.map(row => [row.section, row]));
      reviews = reviews.map(review => {
        if (review.section === undefined && !batch.payload.artifactOutputs) return review;
        if (review.section === undefined && (!review.workItemId || !review.eventId)) {
          fail('INVALID_ARGUMENT', 'Choose a short batch selector or give both the work item and result event IDs.');
        }
        const row = review.section !== undefined ? delivered.get(review.section)
          : notice.payload.result.results.find(row => row.workItemId === review.workItemId);
        if (!row) fail('STALE_RESULT', 'Choose a section present in this batch result');
        if ((review.workItemId !== undefined && review.workItemId !== row.workItemId) ||
            (review.eventId !== undefined && review.eventId !== row.eventId)) {
          fail('INVALID_ARGUMENT', 'Conflicting result references. Check the delivered batch and review its intended section.');
        }
        return { ...review, workItemId: row.workItemId, eventId: row.eventId };
      });
    }
    if (new Set(reviews.map(review => review.workItemId)).size !== reviews.length) {
      fail('INVALID_ARGUMENT', 'Review each selected work item at most once');
    }
    for (const review of reviews) {
      const member = batch.payload.members.find(member => member.workItemId === review.workItemId);
      const item = member && this.#item(binding.runId, member.workItemId);
      if (!item || item.parentId !== parentId || item.attemptId !== member.attemptId ||
          item.resultEventId !== review.eventId || !item.settlementEventId || !this.isCurrentInput(item)) {
        fail('STALE_RESULT', 'Each assessment must bind an exact, current result event from this batch');
      }
      if (typeof review.accepted !== 'boolean' || typeof review.reason !== 'string' || !review.reason.trim() || review.reason.length > 400) {
        fail('INVALID_ARGUMENT', 'Each assessment requires a decision and a reason up to 400 characters');
      }
      if (review.workspaceSha256 !== undefined && (!batch.payload.artifactOutputs || !review.accepted ||
          typeof review.workspaceSha256 !== 'string' || review.workspaceSha256.length !== 64 || !/^[a-f0-9]{64}$/u.test(review.workspaceSha256))) {
        fail('INVALID_ARGUMENT', 'workspaceSha256 requires approval of a declared output and its exact SHA-256');
      }
      const state = review.accepted ? 'succeeded' : 'rejected';
      // A rejected or failed declared output may be closed out by the coordinator who corrected the file.
      const takeover = review.accepted === true && (item.state === 'rejected' || item.state === 'failed') &&
        !item.discarded && Boolean(item.artifactDispatch);
      if (item.state !== 'submitted' && !takeover && (!item.verificationEventId || item.state !== state || item.discarded)) {
        fail('INVALID_STATE', 'Each result must be submitted or already assessed with the same decision');
      }
    }
    const assessments = reviews.map(({ workItemId, accepted, reason, section, workspaceSha256 }) => {
      try {
        const assessment = this.accept(parentId, { workItemId, accepted, reason, workspaceSha256 },
          { deferSchedule: true, artifactBatchId: batch.payload.artifactOutputs ? batch.id : undefined });
        return section ? { section, state: assessment.state,
          ...('workspaceArtifact' in assessment && assessment.workspaceArtifact ? { workspaceArtifact: assessment.workspaceArtifact } : {}),
          ...(assessment.nextAction ? { nextAction: assessment.nextAction } : {}) } : { workItemId, ...assessment };
      } catch (error) {
        if (!batch.payload.artifactOutputs) throw error;
        const message = error.code === 'ARTIFACT_CONFLICT'
          ? 'Output changed since dispatch. Read it with artifact_read. To keep the reviewed file, approve this result with workspaceSha256 and a reason. Otherwise reject this result with collab_accept_sections, then retry its path with collab_delegate_sections and retryOf.'
          : error.message;
        return { workItemId, ...(section ? { section } : {}), state: this.#item(binding.runId, workItemId).state,
          error: { code: error.code ?? 'ARTIFACT_ACCEPTANCE_FAILED', message: String(message).slice(0, 320) } };
      }
    });
    this.schedule(binding.runId).catch(error => { this.lastError = error.message; });
    return { assessments };
  }
  /** @param {DelegationOptions} [options] */
  async delegate(parent, request, options = {}) {
    const { signal, deferSchedule, sectionDispatch, sectionLookup } = options;
    const plan = this.#prepareDelegation(parent, request, options);
    if (plan.reused) {
      if (sectionDispatch) return this.#reuseSection(parent, plan.reused);
      let item = plan.reused;
      if (this.recoverableReady.has(item.runId)) {
        await this.resumeQueuedWork(parent.id);
        if (this.closed) return this.workStatus({ ...item, state: 'unknown' });
        item = this.#item(item.runId, item.id);
      }
      return { ...this.workStatus(item), reused: true };
    }
    const { item, event, agent } = plan;
    this.store.saveWorkItem(item);
    this.store.appendEvent(event);
    if (agent) this.#saveAgent(agent);
    this.pending.set(item.childId ?? item.attemptId, { item, parent, signal: (item.csvWorkflow || sectionLookup) ? signal : undefined });
    if (deferSchedule) return this.workStatus(item);
    await this.schedule(item.runId);
    if (this.closed) return this.workStatus({ ...item, state: 'unknown' });
    const scheduled = this.#item(item.runId, item.id);
    const result = item.csvWorkflow && scheduled.resultEventId ? this.store.getEvent(scheduled.resultEventId) : null;
    return { ...this.workStatus(scheduled),
      ...(result ? { eventId: result.id, result: result.payload.result ?? result.payload.error } : {}) };
  }
  /** @param {DelegationOptions} options */
  #prepareDelegation(parent, { objective, wholeTask = false, role = 'researcher', dependsOn = [], acceptance = [], inputRefs = [], evidenceScope = undefined, workItemId = undefined, retryOf = undefined, computation = undefined, completionMode = undefined, csvWorkflow = undefined, csvStepAllowed = false, taskType = undefined, maxOutputTokens = this.maxOutputTokens }, options) {
    const { signal, sectionDispatch, sectionLookup, artifactDispatch, reviewBinding } = options;
    signal?.throwIfAborted();
    if (this.closing) fail('CLOSING', 'Plugin is draining');
    const b = this.bindings.get(parent.id) ?? this.bindRoot(parent.id);
    maxOutputTokens=Math.min(maxOutputTokens,this.runLimits.get(b.runId)?.maxOutputTokens??this.maxOutputTokens);
    if (b.parentId) fail('DEPTH_LIMIT', 'MVP delegation is owned by the root coordinator');
    if (!['researcher', 'reviewer', 'implementer', 'tester'].includes(role)) fail('INVALID_ROLE', 'Unsupported role');
    if (typeof wholeTask !== 'boolean') fail('INVALID_ARGUMENT', 'wholeTask must be boolean');
    if (wholeTask) {
      if (objective !== undefined) fail('INVALID_ARGUMENT', 'Choose wholeTask or a narrower objective, not both');
      if (!this.nativeInputs.current(b.runId)) fail('INVALID_ARGUMENT', 'wholeTask requires a current native task input snapshot');
      objective = WHOLE_TASK_OBJECTIVE;
    }
    if (typeof objective !== 'string' || !objective.trim()) fail('INVALID_ARGUMENT', 'Objective required');
    const old = retryOf ? this.#item(b.runId, retryOf) : null;
    if (old?.artifactDispatch && old.artifactDispatch.path !== artifactDispatch?.path) {
      fail('INVALID_ARTIFACT_RETRY', 'Use collab_delegate_sections with outputs to retry the assigned output path');
    }
    const scope = evidenceScope ?? old?.evidenceScope ?? 'run';
    if (!['run', 'assigned'].includes(scope)) fail('INVALID_ARGUMENT', 'Unknown evidence scope');
    if (scope === 'assigned' && (wholeTask || (!inputRefs.length && !artifactDispatch))) {
      fail('INVALID_ARGUMENT', 'Assigned evidence requires a focused objective and explicit inputRefs');
    }
    const csv = csvWorkflow;
    if ((csv || csvStepAllowed) && !this.isCsvWorkflowEnabled(b.runId)) fail('CSV_WORKFLOW_DISABLED', 'Local CSV processing is off for this run.');
    if (csv && (!this.csvExecutor || computation || old?.computation)) fail('INVALID_CSV_WORKFLOW', 'CSV work requires a configured local executor and a single workflow.');
    if (!csv && !sectionLookup && !this.backend) fail('UNAVAILABLE', 'DSH backend is not connected');
    const executionKind = csv ? undefined : sectionLookup ? 'host-section-lookup'
      : this.#paidChildRoute() ? 'paid-model' : 'free-local-model';
    taskType=taskType??old?.taskType??'generic';
    if(!TASK_TYPES.includes(taskType))fail('INVALID_ARGUMENT','Unknown encoding task type');
    const mode = completionMode ?? old?.completionMode ?? 'host';
    if (!['host', 'model-copy'].includes(mode)) fail('INVALID_ARGUMENT', 'completionMode must be host or model-copy');
    if (old && !RETRYABLE.has(old.state)) fail('INVALID_STATE', 'Only a failed, rejected or interrupted work item can be retried');
    const id = old?.id ?? workItemId ?? uid('work');
    if (!old && this.store.getWorkItems(b.runId).some(x => x.id === id)) fail('DUPLICATE_WORK', 'Work item already exists');
    if (dependsOn.length) {
      const byId = new Map(this.store.getWorkItems(b.runId).map(work => [work.id, work]));
      const pending = [...dependsOn];
      const visited = new Set();
      for (const dep of pending) {
        if (dep === id) fail('DEPENDENCY_CYCLE', 'Task cannot depend on itself directly or through a prerequisite');
        if (visited.has(dep)) continue;
        visited.add(dep);
        const prerequisite = byId.get(dep);
        if (!prerequisite) fail('NOT_FOUND', 'Unknown work item');
        pending.push(...(prerequisite.dependsOn ?? []));
      }
      for (const dep of dependsOn) {
        if (byId.get(dep).state === 'submitted') fail('DEPENDENCY_ASSESSMENT_REQUIRED', `Dependency ${dep} has a result awaiting YOUR assessment. It will not unblock by polling. Either inspect and accept/reject it with collab_accept first, or, if this new child must help decide acceptance, use dependsOn:[] and pass the recorded result through inputRefs. No child was created.`);
      }
    }
    const nativeInput = this.nativeInputs.current(b.runId);
    inputRefs = [...new Set(inputRefs.map(ref => this.nativeInputs.resolve(b.runId, ref, { currentOnly: true })))];
    if (scope === 'assigned' && nativeInput && inputRefs.includes(nativeInput.artifactRef)) {
      fail('INVALID_ARGUMENT', 'Assigned evidence must use individual source artifacts, not the complete native input');
    }
    if (scope === 'run' && nativeInput && !inputRefs.includes(nativeInput.artifactRef)) inputRefs.push(nativeInput.artifactRef);
    for (const ref of inputRefs) this.readArtifact(b.runId, ref);
    const rawContract = computation ?? old?.computation;
    const contract = rawContract ? normalizeContract({ ...rawContract, inputRef: this.nativeInputs.resolve(b.runId, rawContract.inputRef, { currentOnly: true }) }) : null;
    if (contract && !inputRefs.includes(contract.inputRef)) fail('INVALID_CONTRACT', 'Computation inputRef must be an authorized task inputRef');
    if (sectionLookup && (contract || csv || !sectionDispatch || scope !== 'assigned' ||
        inputRefs.length !== 1 || inputRefs[0] !== sectionLookup.inputRef)) {
      fail('INVALID_CONTRACT', 'Section lookup must be bound to its exact assigned source.');
    }
    if (csvStepAllowed && (csv || contract || !inputRefs.some(ref => this.store.getArtifact(ref).mediaType.startsWith('text/csv')))) {
      fail('INVALID_CSV_WORKFLOW', 'A child CSV step requires an explicitly assigned CSV artifact.');
    }
    if (csv) {
      const csvRefs = csv.sources ? validateCsvBatch(csv.sources, csv.steps).sources.map(source => source.inputRef) : [csv.inputRef];
      if (!Array.isArray(csv.steps) || csv.steps.length < 1 || csv.steps.length > 8 ||
        csvRefs.some(ref => !inputRefs.includes(ref) || !this.store.getArtifact(ref).mediaType.startsWith('text/csv'))) {
        fail('INVALID_CSV_WORKFLOW', 'CSV work requires authorized CSV artifacts and 1–8 steps.');
      }
    }
    // Native retries are explicit; reissuing the same operation must not add another
    // child to the assignment's required work. Distinct scopes and named work stay separate.
    const delegationKey = nativeInput && !csv && !workItemId
      ? canonicalHash({ wholeTask, role, objective: objective.trim(), dependsOn, acceptance, inputRefs, evidenceScope: scope,
        taskType, computation: contract, completionMode: mode, csvStepAllowed, maxOutputTokens,
        ...(sectionDispatch ? { sectionDispatch } : {}), ...(sectionLookup ? { sectionLookup } : {}),
        ...(artifactDispatch ? { artifactDispatch } : {}), ...(reviewBinding ? { reviewBinding } : {}) }) : null;
    if (delegationKey && !old) {
      const existing = this.store.getWorkItems(b.runId).find(item => item.parentId === parent.id &&
        item.inputVersion === nativeInput.version && !item.staleInput &&
        (item.delegationKey === delegationKey || (wholeTask && isWholeTask(item) && item.role === role)));
      if (existing) return { reused: existing };
    }
    const attemptId = uid('try'); const childId = csv ? null : uid('collab');
    const item = { id, runId: b.runId, objective, role, dependsOn, acceptance, inputRefs, inputVersion: nativeInput?.version ?? null, taskType,attemptId, childId, parentId: parent.id, state: 'ready', maxOutputTokens, epoch: (old?.epoch ?? 0) + 1, ...(wholeTask ? { wholeTask: true } : {}), ...(scope === 'assigned' ? { evidenceScope: scope } : {}), ...(delegationKey ? { delegationKey } : {}), ...(contract ? { computation: contract, contractHash: canonicalHash(contract), completionMode: mode } : {}), ...(csv ? { csvWorkflow: copy(csv) } : {}), ...(csvStepAllowed ? { csvStepAllowed: true } : {}), ...(sectionDispatch ? { sectionDispatch } : {}),
      ...(sectionLookup ? { sectionLookup, contractHash: canonicalHash(sectionLookup) } : {}),
      ...(artifactDispatch ? { artifactDispatch } : {}),
      ...(reviewBinding ? { reviewBinding, reviewState: 'pending' } : {}), ...(executionKind ? { executionKind } : {}) };
    if (this.moneyBudget) Object.assign(item, { moneyContract: { policyId:this.moneyBudget.policy.id,
      currency:this.moneyBudget.policy.currency, maxBranchCost:this.moneyBudget.policy.maxBranchCost,
      scope:'work_item_including_retries', sharedPeriodAndRunLimits:true } });
    // Record observed state, not a guessed model-failure diagnosis.
    const retry = old ? { retryOfAttemptId: old.attemptId,
      retryReason: old.staleInput ? 'input_changed' : old.state === 'unknown' ? 'recovery_unknown' :
        old.state === 'cancelled' ? 'cancelled' : old.state === 'rejected' ? 'acceptance_rejected' : 'execution_failed' } : {};
    const event = { runId: b.runId, stepId: id, attemptId, kind: 'work_planned', payload: { ...item, ...retry } };
    const agent = childId ? { id: childId, runId: b.runId, parentId: parent.id, role,
      hudLabel:hudLabel({assignmentTitle:sectionDispatch?.title ?? objective,role}), state: 'planned',
      workItemId: id, attemptId, epoch: item.epoch, managed: true } : null;
    return { item, event, agent };
  }
  async #executeCsv(item, signal) {
    const { runId, attemptId, csvWorkflow } = item;
    const event = (kind, payload, parents = []) => this.store.appendEvent({ runId, stepId: item.id, attemptId, kind, payload, parents });
    const current = () => {
      if (this.closed || this.bindings.get(item.parentId)?.runId !== runId) return false;
      const stored = this.#item(runId, item.id);
      return stored.attemptId === attemptId && this.isCurrentInput(stored);
    };
    try {
      signal.throwIfAborted();
      const receipt = { provenance: 'host_csv_workflow', contractHash: canonicalHash(csvWorkflow) };
      if (csvWorkflow.sources) {
        const completed = await runCsvBatch({ ...csvWorkflow, csvExecutor: this.csvExecutor, signal,
          readArtifact: ref => this.readArtifact(runId, ref),
          assertCurrent: () => { if (!current()) fail('STALE_INPUT', 'The work item changed during execution.'); } });
        if (!current()) return;
        signal.throwIfAborted();
        const refs = new Map();
        const outputs = completed.map(({ label, inputRef, output, receipt: detail }) => {
          const outputArtifactRef = refs.get(inputRef) ?? this.store.putArtifact(output, { mediaType: 'text/csv' }).id;
          refs.set(inputRef, outputArtifactRef);
          return { label, inputRef, outputArtifactRef, ...detail };
        });
        const result = { outputs, modelCalls: 0 };
        const manifest = this.store.putArtifact(result, { mediaType: 'application/json' });
        this.store.submitHostCsvWorkItem(item, { receipt, result, artifactRef: manifest.id,
          outputRefs: outputs.map(output => output.outputArtifactRef) });
      } else {
        const { data } = this.readArtifact(runId, csvWorkflow.inputRef);
        const { output, receipt: detail } = await this.csvExecutor({ input: data, steps: copy(csvWorkflow.steps), signal });
        if (!current()) return;
        signal.throwIfAborted();
        const artifact = this.store.putArtifact(output, { mediaType: 'text/csv' });
        const result = { ...detail, outputArtifactRef: artifact.id, modelCalls: 0 };
        this.store.submitHostCsvWorkItem(item, { receipt: { ...receipt, inputRef: csvWorkflow.inputRef },
          result, artifactRef: artifact.id, outputRefs: [] });
      }
    } catch (error) {
      if (!current()) return;
      if (signal.aborted) {
        const cancelled = event('csv_workflow_cancelled', { reason: 'CSV_WORKFLOW_INTERRUPTED' });
        this.store.saveWorkItem({ ...item, state: 'cancelled', resultEventId: cancelled.id });
        return;
      }
      const failure = event('csv_workflow_failed', { provenance: 'host_csv_workflow',
        error: { code: error.code ?? 'CSV_EXECUTION_FAILED', message: String(error.message ?? error).slice(0, 500),
          ...(error.ruleCode ? { ruleCode: error.ruleCode } : {}),
          ...(error.sourceLabel ? { sourceLabel: error.sourceLabel } : {}),
          ...(Number.isInteger(error.step) ? { step: error.step } : {}) } });
      this.store.saveWorkItem({ ...item, state: 'failed', resultEventId: failure.id });
    }
  }
  /** Restore a persisted dispatch only after its parent and the same native assignment are live. */
  resumeQueuedWork(sessionId) {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.parentId || !this.recoverableReady.has(binding.runId)) return;
    return this.schedule(binding.runId);
  }
  #restoreQueuedWork(runId) {
    const candidates = this.recoverableReady.get(runId);
    if (!candidates?.size) return;
    const run = this.store.getRun(runId);
    const parentId = run.rootSessionId;
    const parent = this.backend?.getAgent?.(parentId);
    if (typeof parent !== 'object' || parent === null || !('id' in parent) || parent.id !== parentId ||
        this.bindings.get(parentId)?.runId !== runId) return;
    if (run.source === 'superagent') {
      const row = this.bridge?.snapshot(run.ticketId).tickets.find(candidate => candidate.assignmentId === run.assignmentId);
      const assignment = row?.ticket.assignments?.at(-1);
      if (row?.workerSessionId !== parentId || row.ticket.ended || row.ticket.attention || row.ticket.undelivered?.length ||
          assignment?.id !== run.assignmentId || assignment.state !== 'running') return;
      const input = this.bridge?.inputSnapshot?.(run.ticketId, run.assignmentId);
      if (!input || input.version !== this.nativeInputs.current(runId)?.version) return;
    }
    const byId = new Map(this.store.getWorkItems(runId).map(item => [item.id, item]));
    for (const [id, attemptId] of candidates) {
      const item = byId.get(id);
      const child = item && this.bindings.get(item.childId);
      if (item?.state === 'ready' && item.attemptId === attemptId && item.parentId === parentId && this.isCurrentInput(item) &&
          child?.runId === runId && child.attemptId === attemptId && child.parentId === parentId && !this.pending.has(item.childId)) {
        this.pending.set(item.childId, { item, parent });
      }
      candidates.delete(id);
    }
    this.recoverableReady.delete(runId);
  }
  async schedule(runId) {
    if (this.closing || this.held.has(runId)) return;
    this.#restoreQueuedWork(runId);
    for (const [pendingId, request] of this.pending) {
      if (this.closing || this.held.has(runId)) return;
      let { item, parent } = request; if (item.runId !== runId) continue;
      const { childId } = item;
      const current = this.#item(runId, item.id);
      if (current.attemptId !== item.attemptId || current.state !== 'ready') { this.pending.delete(pendingId); continue; }
      const tasks = this.store.getWorkItems(runId);
      if (tasks.filter(x => ACTIVE.has(x.state)).length >= this.maxActiveChildren) return;
      const dependencies = item.dependsOn.map(dep => tasks.find(t => t.id === dep));
      if (!dependencies.every(dep => this.#dependencyAccepted(dep, item.inputVersion))) continue;
      if (item.csvWorkflow) {
        this.pending.delete(pendingId);
        this.store.saveWorkItem({ ...item, state: 'running' });
        const controller = new AbortController();
        this.csvControllers.set(item.attemptId, controller);
        const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
        const completion = this.#executeCsv(item, signal).finally(() => {
          this.csvControllers.delete(item.attemptId);
          this.settlements.delete(pendingId);
        });
        this.settlements.set(pendingId, completion);
        await completion;
        continue;
      }
      if (item.sectionLookup) {
        this.pending.delete(pendingId);
        this.store.saveWorkItem({ ...item, state: 'running' });
        let result;
        try {
          request.signal?.throwIfAborted();
          this.completeComputation(childId);
          result = { stopReason: 'completed', output: [], modelCalls: 0 };
        } catch (error) {
          result = { stopReason: request.signal?.aborted ? 'aborted' : 'error', output: [],
            diagnostic: error.message, modelCalls: 0 };
        }
        await this.settle(childId, result, { reschedule: false });
        continue;
      }
      // One writer at a time is a safety default for a shared workspace; a deployment whose children own
      // separate files opts into running them together instead of paying the whole serial tail.
      if (!this.parallelWriters && WRITERS.has(item.role) && tasks.some(t =>
        ACTIVE.has(t.state) && WRITERS.has(t.role) && !(item.artifactDispatch && t.artifactDispatch))) continue;
      if (this.store.usageSummary(runId).totalTokens >= (this.runLimits.get(runId)?.maxRunTokens??this.maxRunTokens)) { this.pause(runId, true, 'token_budget'); return; }
      this.pending.delete(pendingId);
      const assigned = item.evidenceScope === 'assigned';
      const csvResults = (assigned ? [] : dependencies.filter(dep => dep.csvWorkflow))
        .map(dep => this.store.getEvent(dep.resultEventId)?.payload);
      const labelledCsv = csvResults.flatMap(result => result?.result?.outputs?.map(output => ({
        label: output.label, ref: output.outputArtifactRef,
      })) ?? []);
      const csvOutputs = csvResults.flatMap(result => result?.result?.outputs
        ? result.result.outputs.map(output => output.outputArtifactRef) : [result?.artifactRef]).filter(Boolean);
      if (csvOutputs.length) item = { ...item, inputRefs: [...new Set([...item.inputRefs, ...csvOutputs])] };
      this.store.saveWorkItem({ ...item, state: 'starting' });
      this.#saveAgent({ ...this.bindings.get(childId), state: 'starting' });
      const completion = item.completionMode === 'model-copy'
        ? 'Call collab_compute with {}. Publish the exact returned result fields and receiptId using collab_publish final=true.'
        : 'Call collab_complete_computation once. If the objective requests a named checkpoint, pass checkpointStepId equal to the exact requested public step name (for example checkpoint), not the computation operation as/result key, so the host records the actual result there before final submission; otherwise pass {}. The host computes and publishes the exact bound result directly; do not copy or recalculate values. Successful submission ends this turn.';
      const native = this.nativeInputs.current(runId);
      const labelledRefs = new Set(labelledCsv.map(output => output.ref));
      const refs = [...item.inputRefs.filter(ref => !labelledRefs.has(ref)).map(ref => native?.artifactRef === ref ? native.handle : ref), ...labelledCsv];
      const sources = assigned && !item.computation ? item.inputRefs.map(ref => this.store.getArtifact(ref)) : [];
      let inline = [];
      if (sources.length && sources.every(source => /^(text\/|application\/json\b)/u.test(source.mediaType))
        && sources.reduce((sum, source) => sum + source.bytes, 0) <= INLINE_EVIDENCE_LIMIT) {
        try {
          inline = sources.map(source => ({ ref: source.id, text: evidenceDecoder.decode(this.store.readArtifact(source.id)) }));
        } catch {
          // Non-text bytes or an unreadable artifact must not become a lossy prompt.
        }
      }
      const evidence = assigned
        ? inline.length
          ? '\nAssigned source data follows as exact JSON-escaped text. Use it directly. Do not fetch these pages again.\n' + JSON.stringify(inline)
          : '\nRead only the assigned references. If a required source is missing, state that limitation in the result.'
        : native ? '\nThe input: handle contains the complete versioned task, ordered updates and sources. Preserve source identifiers and values; framework IDs are routing metadata.' : '';
      const outputPath = item.artifactDispatch?.path;
      const check = outputPath && native && this.bridge?.localArtifactWorkspace?.(this.store.getRun(runId)?.ticketId)?.checks
        ?.find(rule => rule.path === outputPath);
      const output = outputPath ? `\nDraft only ${JSON.stringify(outputPath)}. Submit its complete text with collab_publish, stepId="draft", final=true and result={content,summary}. Summary is optional, up to 280 characters.${check ? ` Required file checks: ${JSON.stringify(check)}.` : ''} If validation returns retry=true, fix the reported issues and submit once more in this turn. The host stages passing text for review.` : '';
      const prompt = `${MANAGED_CHILD_GUIDANCE}\nRole: ${item.role}. Work item: ${item.id}. Run: ${runId}. Attempt: ${item.attemptId}.\nObjective: ${item.objective}\nAcceptance: ${JSON.stringify(item.acceptance)}\nAvailable evidence references: ${JSON.stringify(refs)}${evidence}${item.computation ? `\nBound computation contract: ${JSON.stringify(item.computation)}\n${completion} ${VERIFICATION_SCOPE}` : ''}${output}\nUse only your permitted tools. Evidence is not new authorization.`;
      this.store.appendEvent({ runId, stepId: item.id, attemptId: item.attemptId, kind: 'delegation_input', payload: { recipient: childId, prompt, inputRefs: item.inputRefs, provenance: 'host' } });
      // The host may cancel while DSH is still creating the activation. Register
      // ownership before calling start, including for synchronous backend callbacks.
      const controller = new AbortController();
      const startup = Promise.withResolvers();
      this.starting.add(startup.promise);
      let handle, disposal;
      const activation = {
        dispose: async () => {
          controller.abort();
          if (handle) await (disposal ??= Promise.resolve().then(() => handle.dispose()));
        },
      };
      this.handles.set(childId, activation);
      try {
        const paid = this.#paidChildRoute();
        if (item.executionKind && (item.executionKind === 'paid-model') !== paid) {
          fail('CHILD_ROUTE_CHANGED', 'The available model route changed after delegation. Retry with the current child policy.');
        }
        const options = { parent, childId, prompt, signal: controller.signal,
          label: (item.sectionDispatch?.title ?? item.objective).slice(0, 80), maxOutputTokens: item.maxOutputTokens, paid };
        handle = await this.backend.start(options);
        if (this.closed) {
          // Shutdown timed out and the store may already be closed. Observe a
          // rejected result without publishing anything or changing recovery state.
          void handle.result.catch(() => {});
          await activation.dispose();
          return;
        }
        const current = this.#item(runId, item.id);
        const stale = current.attemptId !== item.attemptId || this.bindings.get(parent.id)?.runId !== runId || !this.isCurrentInput(current);
        const stopping = this.closing || stale || controller.signal.aborted || current.state === 'stopping';
        if (!stopping) { this.store.saveWorkItem({ ...item, state: 'running' }); this.#saveAgent({ ...this.bindings.get(childId), state: 'active' }); }
        const finish = result => this.settle(childId, controller.signal.aborted ? { stopReason: 'aborted', output: [] } : result);
        const settlement = handle.result.then(finish, error => finish({ stopReason: 'error', output: [], diagnostic: String(error?.message ?? error) }))
          .catch(error => { this.lastError = error.message; }).finally(() => { this.settlements.delete(childId); });
        this.settlements.set(childId, settlement);
        if (stopping) await activation.dispose().catch(error => { this.lastError = String(error); });
      } catch (e) {
        if (!this.closed) await this.settle(childId, controller.signal.aborted
          ? { stopReason: 'aborted', output: [] }
          : { stopReason: 'error', output: [], diagnostic: String(e?.message ?? e) }, { reschedule: false });
      } finally {
        this.starting.delete(startup.promise);
        startup.resolve(undefined);
      }
    }
  }
  async settle(childId, result, { reschedule = true } = {}) {
    this.webPending.get(childId)?.abort();
    if (this.closed) return { unknown:true, note:'Activation settled after shutdown deadline' };
    const binding = this.bindings.get(childId); if (!binding) return;
    this.handles.delete(childId);
    let previous;
    for (const event of this.#events(binding.runId)) if (event.kind === 'activation_settled' && event.attemptId === binding.attemptId && event.payload.agentId === childId) { previous=event; break; }
    if (previous) return { duplicate: true, eventId: previous.id };
    const item = this.#item(binding.runId, binding.workItemId);
    const stale = item.attemptId !== binding.attemptId || this.bindings.get(binding.parentId)?.runId !== binding.runId || !this.isCurrentInput(item);
    if(stale || result.stopReason==='aborted') this.hud.accept(binding.runId,{kind:'agent.cancel',agentId:childId,reason:stale?'stale_activation':'cancelled',at:new Date().toISOString()});
    const final = this.finalEvents.get(childId);
    const output = (result.output ?? []).filter(x => x.type !== 'reasoning');
    const raw = this.store.putArtifact(JSON.stringify({ ...result, output }), { mediaType: 'application/json' });
    const event = this.store.appendEvent({ runId: binding.runId, stepId: item.id, attemptId: binding.attemptId, kind: 'activation_settled', payload: { agentId: childId, stopReason: result.stopReason, finalEventId: final?.id ?? null, artifactRef: raw.id, stale, diagnostic: result.diagnostic ?? null } });
    this.#saveAgent({ ...binding, state: 'settled' });
    if (stale) return;
    const batch = (item.sectionDispatch || item.artifactDispatch) && this.#sectionBatchFor(item);
    const missingFinal = result.stopReason === 'completed' && (isWholeTask(item) || batch || item.sectionLookup) && !final;
    const state = result.stopReason === 'completed' && !missingFinal ? 'submitted' : result.stopReason === 'aborted' ? 'cancelled' : 'failed';
    // Keep what the failed output left in the workspace, so a later coordinator takeover can
    // prove the approved file is a different revision.
    const failedWorkspaceArtifact = state === 'failed' && item.artifactDispatch ? this.#workspaceRevision(item) : undefined;
    let settled = this.store.saveWorkItem({ ...item, state, resultEventId: final?.id ?? event.id, settlementEventId: event.id,
      ...(failedWorkspaceArtifact !== undefined ? { failedWorkspaceArtifact } : {}) });
    if (state === 'submitted' && settled.reviewBinding) settled = await this.#applyWorkReview(settled);
    const publicResult = final?.payload.result ?? { execution_status: missingFinal ? 'missing_final_result' : result.stopReason, outcome: 'inconclusive', summary: item.computation ? 'No host-validated final result was submitted.' : output.filter(x => x.type === 'text').map(x => x.text).join('\n').slice(0, 1200), raw_ref: raw.id, note: 'No structured final result; full output archived.' };
    if (!this.closing && this.backend?.getAgent?.(binding.parentId)) {
      try {
        if (!batch && this.groupChildResults) await this.#queueChildResult(settled, publicResult);
        else if (!batch || (!item.artifactDispatch && state !== 'submitted')) await this.#send(childId, {
          targetId: binding.parentId, stepId: `${item.id}:delivery`, taskType: item.taskType ?? 'generic',
          result: this.#childResult(settled, publicResult),
        }, true);
        if (batch) await this.#notifyBatch(batch);
      }
      catch (e) { this.lastError = e.message; }
    }
    if (reschedule) await this.schedule(binding.runId);
  }
  /** True while another plain child of the same parent is still executing or awaiting its own review. */
  #hasLiveChildSibling(item) {
    return this.store.getWorkItems(item.runId).some((other) => other.id !== item.id && other.parentId === item.parentId &&
      (ACTIVE.has(other.state) || other.state === 'ready' ||
        (other.state === 'submitted' && other.reviewBinding && (other.reviewState ?? 'pending') === 'pending')));
  }
  /**
   * Coalesce plain collab_delegate results for one parent. The parent is woken
   * once with all sibling results instead of once per child; acceptance still
   * binds each exact workItemId/result event through the normal collab_accept.
   */
  async #queueChildResult(settled, publicResult) {
    const key = `${settled.runId}\u0000${settled.parentId}`;
    let bucket = this.childResultBuckets.get(key);
    if (!bucket) { bucket = { id: uid('delegates'), items: [] }; this.childResultBuckets.set(key, bucket); }
    if (!bucket.items.some((row) => row.workItemId === settled.id && row.attemptId === settled.attemptId)) {
      bucket.items.push({ workItemId: settled.id, attemptId: settled.attemptId, childId: settled.childId,
        result: this.#childResult(settled, publicResult) });
    }
    if (this.#hasLiveChildSibling(settled)) return;
    this.childResultBuckets.delete(key);
    const inputVersion = this.nativeInputs.current(settled.runId)?.version;
    this.store.appendEvent({ id: bucket.id, runId: settled.runId, stepId: bucket.id, kind: 'delegate_batch_planned',
      payload: { parentId: settled.parentId, inputVersion: inputVersion ?? null,
        members: bucket.items.map(({ workItemId, attemptId }) => ({ workItemId, attemptId })) } });
    const results = bucket.items.map(({ result }) => {
      if (Buffer.byteLength(JSON.stringify(result.result)) <= 4096) return result;
      const final = this.store.getEvent(result.eventId);
      return { ...result, result: { readThrough: 'collab_history', artifactRef: final?.payload?.artifactRef } };
    });
    await this.#send(settled.childId, {
      targetId: settled.parentId, stepId: bucket.id, messageId: `${bucket.id}-results`,
      result: { kind: 'delegate_batch_results', batchId: bucket.id, results },
    }, true, { ...(inputVersion ? { inputVersion } : {}), parents: [bucket.id, ...results.map((row) => row.eventId).filter(Boolean)] });
  }
  /**
   * Run the host-managed review for one submitted work item. A review problem
   * never crashes settlement: it is recorded fail-closed and blocks acceptance.
   */
  async #applyWorkReview(item) {
    const binding = item.reviewBinding;
    const record = (payload) => this.store.appendEvent({ runId: item.runId, stepId: item.id, attemptId: item.attemptId,
      kind: 'work_review_result', payload: { workItemId: item.id, ...payload } });
    if (!this.reviewWorkspace) {
      const error = { code: 'REVIEW_UNAVAILABLE', message: 'The review workspace is not connected' };
      record({ state: 'failed', mode: binding.mode, workspace: binding.workspace, run: binding.run, error });
      return this.store.saveWorkItem({ ...item, reviewState: 'failed', reviewError: error });
    }
    try {
      const final = this.store.getEvent(item.resultEventId);
      const sourceText = workReviewSourceText(this.store, item);
      const resultText = workReviewResultText(final?.payload?.result);
      const outcome = await executeWorkReview(this, { item, binding, sourceText, resultText });
      const receipt = outcome.receipt;
      const reviewed = receipt.deliverable === true;
      const view = {
        state: reviewed ? 'reviewed' : 'rejected', mode: outcome.mode,
        workspace: binding.workspace, run: binding.run,
        receiptId: receipt.id, deliverable: reviewed,
        ...(reviewed && typeof receipt.final === 'string' ? { final: receipt.final } : {}),
        plannedCalls: outcome.preview?.choices?.[outcome.mode]?.plannedCalls ?? null,
      };
      record({ ...view,
        results: (receipt.results ?? []).map(({ step, decision, reason, quote, reusedFrom }) => ({
          step, decision, reason, quote, ...(reusedFrom ? { reusedFrom } : {}) })),
        copiedKeys: receipt.copiedKeys ?? [], usage: receipt.usage ?? null, cost: receipt.cost ?? null });
      return this.store.saveWorkItem({ ...item, reviewState: view.state, reviewReceiptId: receipt.id,
        reviewDeliverable: reviewed, reviewMode: outcome.mode,
        ...(reviewed && typeof receipt.final === 'string' ? { reviewFinal: receipt.final } : {}) });
    } catch (error) {
      const shape = reviewErrorShape(error);
      record({ state: 'failed', mode: binding.mode, workspace: binding.workspace, run: binding.run, error: shape });
      return this.store.saveWorkItem({ ...item, reviewState: 'failed', reviewError: shape });
    }
  }
  /** The workspace revision of one declared output, or undefined when the host cannot report it. */
  #workspaceRevision(item) {
    const path = item.artifactDispatch?.path;
    const run = item.runId && this.store.getRun(item.runId);
    if (!path || !run?.ticketId || typeof this.bridge?.localArtifactEvidence !== 'function') return undefined;
    try {
      if (!this.bridge.localArtifactWorkspace?.(run.ticketId)?.files?.includes(path)) return undefined;
      const file = this.bridge.localArtifactEvidence(run.ticketId)?.files?.find(entry => entry?.path === path);
      return file ? { path, sha256: file.sha256, bytes: file.bytes } : null;
    } catch { return undefined; }
  }
  /** The revision this output left behind when it was rejected or when its child failed; null = absent. */
  #priorWorkspaceSha256(item) {
    if (item.state === 'failed' && 'failedWorkspaceArtifact' in item) {
      return item.failedWorkspaceArtifact?.sha256 ?? null;
    }
    const rejection = item.state === 'rejected' && item.verificationEventId && this.store.getEvent(item.verificationEventId);
    if (!rejection || !('rejectedWorkspaceArtifact' in (rejection.payload ?? {}))) return undefined;
    return rejection.payload.rejectedWorkspaceArtifact?.sha256 ?? null;
  }
  /** Archive the exact workspace revision the coordinator saved, without writing to the workspace. */
  #archiveSavedRevision(item, parentId, workspaceSha256) {
    const run = this.store.getRun(item.runId);
    const { path } = item.artifactDispatch;
    if (typeof this.bridge?.readDelegatedArtifactRevision !== 'function') {
      fail('UNAVAILABLE', 'This host cannot verify a saved output revision. Use a compatible bundle or retry the path.');
    }
    const scope = { ticketId: run.ticketId, assignmentId: run.assignmentId, workerSessionId: parentId, inputVersion: item.inputVersion, path };
    const { content, ...workspaceArtifact } = this.bridge.readDelegatedArtifactRevision({ ...scope, expectedSha256: workspaceSha256 });
    const saved = this.store.putArtifact(content, { mediaType: 'text/plain; charset=utf-8' });
    if (workspaceArtifact.path !== path || workspaceArtifact.sha256 !== workspaceSha256 ||
        saved.id !== `sha256:${workspaceSha256}` || saved.bytes !== workspaceArtifact.bytes) {
      fail('VALIDATION_REQUIRED', 'Archived revision does not match the approved workspace bytes');
    }
    return { workspaceArtifact, artifactRef: saved.id };
  }
  #commitArtifact(item, parentId, workspaceSha256) {
    const run = this.store.getRun(item.runId);
    const planned = this.store.eventsByKind(item.runId, 'work_planned').find(event =>
      event.stepId === item.id && event.attemptId === item.attemptId);
    const final = this.store.getEvent(item.resultEventId);
    const draft = final?.payload.result;
    const { path, priorSha256 } = item.artifactDispatch;
    if (!planned?.payload.artifactDispatch || canonicalHash(item.artifactDispatch) !== canonicalHash(planned.payload.artifactDispatch) ||
        final?.kind !== 'final_result' || final.runId !== item.runId || final.attemptId !== item.attemptId ||
        final.payload.actorId !== item.childId || final.payload.provenance !== 'host_staged_artifact' ||
        draft?.path !== path || draft.artifactRef !== final.payload.artifactRef ||
        draft.artifactRef !== `sha256:${draft.sha256}` || typeof this.bridge?.writeDelegatedArtifact !== 'function') {
      fail('VALIDATION_REQUIRED', 'Acceptance requires the current host-staged output for this work item');
    }
    const { data } = this.readArtifact(item.runId, draft.artifactRef);
    if (data.length !== draft.bytes || createHash('sha256').update(data).digest('hex') !== draft.sha256) {
      fail('VALIDATION_REQUIRED', 'Staged output bytes no longer match the recorded digest');
    }
    if (workspaceSha256 !== undefined) {
      return { ...this.#archiveSavedRevision(item, parentId, workspaceSha256), stagedArtifactRef: draft.artifactRef };
    }
    const scope = { ticketId: run.ticketId, assignmentId: run.assignmentId, workerSessionId: parentId, inputVersion: item.inputVersion, path };
    const receipt = this.bridge.writeDelegatedArtifact({ ...scope, content: evidenceDecoder.decode(data), expectedSha256: draft.sha256, priorSha256 });
    if (receipt?.path !== path || receipt.bytes !== draft.bytes || receipt.sha256 !== draft.sha256) {
      fail('VALIDATION_REQUIRED', 'Workspace receipt does not match the staged output');
    }
    return { workspaceArtifact: { path, bytes: receipt.bytes, sha256: receipt.sha256 } };
  }
  accept(parentId, { workItemId, accepted, reason, evidenceRefs = [], discard = false, workspaceSha256 = undefined }, { deferSchedule = false, artifactBatchId = undefined } = {}) {
    const b = this.bindings.get(parentId); if (!b) fail('FORBIDDEN', 'No managed run');
    const item = this.#item(b.runId, workItemId);
    if (!this.isCurrentInput(item)) fail('STALE_INPUT', `Cannot accept a result from an earlier task input version. Call collab_delegate with retryOf=${JSON.stringify(item.id)}, an objective and acceptance criteria for the current inputs; then assess that new attempt.`);
    if (item.parentId !== parentId) fail('FORBIDDEN', 'Only the Agent that delegated this work can assess it');
    if (item.artifactDispatch && (discard || !artifactBatchId || this.#sectionBatchFor(item)?.id !== artifactBatchId)) {
      fail('ARTIFACT_BATCH_REVIEW_REQUIRED', 'Assess staged file outputs from the delivered batch using collab_accept_sections');
    }
    if (typeof accepted !== 'boolean') fail('INVALID_ARGUMENT', 'accepted must be a boolean');
    if (typeof discard !== 'boolean') fail('INVALID_ARGUMENT', 'discard must be a boolean');
    if (typeof reason !== 'string' || !reason.trim()) fail('INVALID_ARGUMENT', 'Recorded acceptance reason required');
    if (discard && accepted) fail('INVALID_ARGUMENT', 'Discarding a result requires accepted=false');
    if (accepted && item.reviewBinding && item.reviewState !== 'reviewed') {
      if (item.reviewState === 'rejected') {
        fail('REVIEW_REJECTED', `The independent review rejected work item ${item.id} (receipt ${item.reviewReceiptId}). Reject it and retry the work with changed content; a rejected review is not acceptable evidence.`);
      }
      if (item.reviewState === 'failed') {
        fail('REVIEW_FAILED', `The independent review for work item ${item.id} did not complete (${item.reviewError?.code ?? 'REVIEW_FAILED'}: ${item.reviewError?.message ?? 'unknown error'}). Reject the result and retry with a review binding (set review.acceptUnknown=true only after confirming an unknown prior call).`);
      }
      fail('REVIEW_PENDING', `The independent review for work item ${item.id} has not completed; wait for its result before accepting.`);
    }
    const sameDecision = item.state === 'succeeded' ? accepted : item.state === 'rejected' && !accepted;
    if (item.verificationEventId && sameDecision && Boolean(item.discarded) === discard) {
      const workspaceArtifact = item.artifactDispatch && this.store.getEvent(item.verificationEventId)?.payload.workspaceArtifact;
      if (workspaceSha256 !== undefined && workspaceArtifact?.sha256 !== workspaceSha256)
        fail('IMMUTABLE_ASSESSMENT', 'This output already has a recorded approval for a different revision');
      return { eventId: item.verificationEventId, state: item.state, ...(discard ? { discarded: true } : {}),
        ...(workspaceArtifact ? { workspaceArtifact } : {}) };
    }
    for (const ref of evidenceRefs) this.readArtifact(b.runId, ref);
    if (discard) {
      const peers = this.store.getWorkItems(b.runId).filter(other => other.inputVersion === item.inputVersion);
      const hasAcceptedTask = peers.some(other => other.parentId === parentId && isWholeTask(other) && other.state === 'succeeded');
      const hasDependants = peers.some(other => other.dependsOn?.includes(item.id));
      if (!item.inputVersion || !hasAcceptedTask || hasDependants || isWholeTask(item) || item.role !== 'reviewer'
        || item.computation || item.csvWorkflow || (item.state !== 'submitted' && !RETRYABLE.has(item.state))) {
        fail('CANNOT_DISCARD_WORK', 'Discard is for an unused, finished supplemental review with no dependants after the whole-task result was accepted');
      }
      const parents = item.resultEventId ? [item.resultEventId] : [];
      const event = this.#event(b, workItemId, 'result_assessment', {
        accepted: false, reason, evidenceRefs, resultEventId: item.resultEventId ?? null,
        previousState: item.state, disposition: 'discarded', provenance: 'coordinator_assessment',
      }, parents);
      this.store.saveWorkItem({ ...item, state: 'rejected', discarded: true, verificationEventId: event.id });
      return { eventId: event.id, state: 'rejected', discarded: true,
        nextAction: 'Do not use this review as evidence. If all remaining required work is accepted, report your checked final result.' };
    }
    if (item.state !== 'submitted') {
      if (!(accepted && (item.state === 'rejected' || item.state === 'failed') && item.artifactDispatch)) {
        fail('INVALID_STATE', 'Work item ' + item.id + ' is ' + item.state + '. ' + this.workStatus(item).nextAction);
      }
      if (workspaceSha256 === undefined) {
        fail('APPROVAL_SHA_REQUIRED', `Work item ${item.id} is ${item.state}. Retry its declared path with collab_delegate_sections({input, outputs:[{path: ${JSON.stringify(item.artifactDispatch.path)}, retryOf: ${JSON.stringify(item.id)}}]}), or approve the revision you saved yourself with workspaceSha256 and a reason.`);
      }
    }
    // A rejected or failed declared output refuses plain approval: it has no staged bytes to apply.
    // The coordinator may close it out only by approving a revision they saved in the workspace.
    const reopening = accepted && (item.state === 'rejected' || item.state === 'failed') && Boolean(item.artifactDispatch);
    const priorWorkspaceSha256 = reopening ? this.#priorWorkspaceSha256(item) : undefined;
    const settlement = item.state === 'failed' ? (this.store.getEvent(item.resultEventId)?.payload ?? {}) : null;
    const takeover = reopening ? {
      previousState: item.state,
      priorEventId: item.state === 'rejected' ? (item.verificationEventId ?? null) : (item.resultEventId ?? null),
      priorReason: item.state === 'rejected'
        ? ((item.verificationEventId && this.store.getEvent(item.verificationEventId)?.payload?.reason) || null)
        : (settlement.diagnostic || (settlement.finalEventId ? null : 'missing_final_result') || settlement.stopReason || null),
      priorWorkspaceSha256,
    } : null;
    if (takeover) {
      const unchanged = priorWorkspaceSha256 !== undefined
        ? priorWorkspaceSha256 === workspaceSha256
        : item.state === 'rejected' && this.store.getEvent(item.resultEventId)?.payload?.result?.sha256 === workspaceSha256;
      if (unchanged) {
        fail('ARTIFACT_UNCHANGED', `The workspace file is unchanged since this output was ${item.state}. Correct the file first, or retry its path with collab_delegate_sections and retryOf.`);
      }
    }
    const verification = accepted && (item.computation || item.sectionLookup) ? this.#validatedFinal(item) : null;
    if (accepted && item.csvWorkflow) {
      const final = this.store.getEvent(item.resultEventId);
      const receipt = final?.parents?.length === 1 ? this.store.getEvent(final.parents[0]) : null;
      if (final?.kind !== 'final_result' || receipt?.kind !== 'csv_workflow_receipt' ||
        receipt.runId !== item.runId || receipt.stepId !== item.id || receipt.attemptId !== item.attemptId ||
        receipt.payload.contractHash !== canonicalHash(item.csvWorkflow) ||
        final.payload.artifactRef !== receipt.payload.artifactRef) fail('VALIDATION_REQUIRED', 'Acceptance requires the current host CSV receipt.');
      this.readArtifact(item.runId, receipt.payload.artifactRef);
      if (item.csvWorkflow.sources) {
        const outputs = receipt.payload.result.outputs;
        if (!Array.isArray(outputs) || outputs.length !== item.csvWorkflow.sources.length ||
          outputs.some((output, index) => output.inputRef !== item.csvWorkflow.sources[index].inputRef ||
            output.label !== item.csvWorkflow.sources[index].label || !receipt.inputRefs.includes(output.outputArtifactRef))) {
          fail('VALIDATION_REQUIRED', 'Acceptance requires all labelled batch artifacts.');
        }
        for (const output of outputs) this.readArtifact(item.runId, output.outputArtifactRef);
      }
    }
    // A submitted output applies its staged bytes; a reopened one only ever archives the saved revision.
    const artifact = !accepted || !item.artifactDispatch ? null
      : reopening ? this.#archiveSavedRevision(item, parentId, workspaceSha256)
      : this.#commitArtifact(item, parentId, workspaceSha256);
    const workspaceArtifact = artifact?.workspaceArtifact;
    // Record the revision that was turned down so a later takeover can prove the file changed.
    const rejectionRevision = !accepted && item.artifactDispatch ? this.#workspaceRevision(item) : undefined;
    const assessment = { accepted, reason, evidenceRefs, resultEventId: item.resultEventId,
      provenance: 'coordinator_assessment', ...(verification ? { verification } : {}),
      ...(rejectionRevision !== undefined ? { rejectedWorkspaceArtifact: rejectionRevision } : {}),
      ...(takeover ? { takeover: { ...takeover, workspaceSha256 } } : {}) };
    const event = artifact
      ? this.store.commitArtifactAssessment(item, { ...assessment, actorId: parentId, ...artifact })
      : this.#event(b, workItemId, 'result_assessment', assessment, [item.resultEventId]);
    if (!artifact) this.store.saveWorkItem({ ...item, state: accepted ? 'succeeded' : 'rejected', verificationEventId: event.id });
    if (!deferSchedule) this.schedule(b.runId).catch(e => { this.lastError = e.message; });
    const ready = accepted && item.inputVersion && this.store.getWorkItems(b.runId)
      .every(work => work.discarded || (work.inputVersion === item.inputVersion && work.state === 'succeeded'));
    const reusable = ready && isWholeTask(item) && this.bridge?.compatibility().capabilities?.acceptedTaskResult;
    return { eventId: event.id, state: accepted ? 'succeeded' : 'rejected',
      ...(workspaceArtifact ? { workspaceArtifact } : {}),
      ...(reusable ? { workItemId, nextAction: 'For an unchanged local JSON answer, call orchestrator_report with state=ready and work_item_id. Supply summary instead if you revised the result.' }
        : ready ? { nextAction: workspaceArtifact ? 'Check and submit the completed native files with artifact_check and submit_for_review=true.'
          : 'If the final answer satisfies the user request, send it to the coordinator with orchestrator_report state=ready now.' } : {}) };
  }
  /** @param {string} runId @param {boolean} paused @param {string} [reason] */
  pause(runId, paused, reason = 'operator') {
    if (!this.store.getRun(runId)) fail('NOT_FOUND', 'Run not found');
    paused ? this.held.add(runId) : this.held.delete(runId);
    if (!paused) this.moneyHolds.delete(runId);
    else if (/^(MONEY_|money_budget)/.test(reason)) this.moneyHolds.add(runId);
    this.store.appendEvent({ runId, stepId: 'dispatch', kind: 'dispatch_hold', payload: { paused, reason, runningOperationsNotFrozen: true } });
    if (!paused) this.schedule(runId).catch(e => { this.lastError = e.message; });
    return { runId, paused, runningOperationsNotFrozen: true };
  }
  /** @param {string} runId @param {string} agentId */
  async interrupt(runId, agentId) {
    const binding = this.authorize(agentId, runId); if (!binding.parentId) fail('INVALID_ARGUMENT', 'Interrupt a managed child, not the root');
    const handle = this.handles.get(agentId); if (!handle) fail('UNAVAILABLE', 'Activation handle is unavailable; inspect its recorded state');
    const item = this.#current(binding);
    if (item.state !== 'stopping') {
      this.store.saveWorkItem({ ...item, state: 'stopping' });
      this.webPending.get(agentId)?.abort();
      this.store.appendEvent({ runId, stepId: item.id, attemptId: item.attemptId, kind: 'interrupt_requested', payload: { agentId } });
    }
    await handle.dispose(); return { interrupted: true, agentId };
  }
  async interruptCsvWorkItem(runId, workItemId) {
    const item = this.#item(runId, workItemId);
    if (item.csvWorkflow && item.state === 'ready') {
      this.pending.delete(item.attemptId);
      const event = this.store.appendEvent({ runId, stepId: item.id, attemptId: item.attemptId, kind: 'csv_workflow_cancelled',
        payload: { reason: 'CSV_WORKFLOW_INTERRUPTED' } });
      this.store.saveWorkItem({ ...item, state: 'cancelled', resultEventId: event.id });
      return { interrupted: true, workItemId };
    }
    const controller = this.csvControllers.get(item.attemptId);
    if (!item.csvWorkflow || !controller || !ACTIVE.has(item.state)) fail('UNAVAILABLE', 'No active local CSV work item.');
    this.store.saveWorkItem({ ...item, state: 'stopping' });
    controller.abort();
    await this.settlements.get(item.attemptId);
    return { interrupted: true, workItemId };
  }
  /**
   * Whether this binding belongs to a run the plugin schedules.
   *
   * True for a managed child, an `super-` run (LLSA worker or the shared coordinator), and a Superagent ticket.
   * A plain conversation is bound to `run-<sessionId>` with neither, and keeps its ordinary Harness tools.
   * @param {{runId: string, parentId?: string|null}} binding
   */
  isManagedRun(binding) {
    if (binding.parentId || binding.runId.startsWith('super-')) return true;
    return this.store.getRun(binding.runId)?.source === 'superagent';
  }
  canUseTool(sessionId, toolName) {
    const b = this.bindings.get(sessionId); if (!b) return;
    if (b.parentId) {
      try {
        if (this.#current(b).evidenceScope === 'assigned' && !toolName.startsWith('collab_')) {
          return 'Use the assigned evidence and collaboration tools for this branch.';
        }
      } catch (error) { return error.message; }
    }
    if (toolName.startsWith('collab_') && !this.isToolAvailable(sessionId,toolName)) return 'This tool is not available for the current task phase and host policy.';
    const final = this.finalEvents.get(sessionId);
    const nativeReport = !b.parentId && toolName === 'orchestrator_report' && this.store.getRun(b.runId)?.source === 'superagent';
    // Old versions permitted native-worker archival finals. Keep that history,
    // but never interpret it as Superagent completion or a lock on repair/check tools.
    if (!nativeReport && !this.isNativeTicketRoot(sessionId) && final?.runId === b.runId && final.attemptId === (b.attemptId ?? 'root') && !toolName.startsWith('collab_')) {
      return 'Final result already submitted; finish the turn.';
    }
    // The recording rule belongs to the runs this plugin manages. An ordinary conversation it only observes keeps
    // the Harness's own subagent tools, otherwise native orchestration cannot run at all in a profile that mounts
    // this plugin — a plain session had every subagent call answered with "use collab_delegate".
    if (['subagent', 'send_message'].includes(toolName) && this.isManagedRun(b)) return 'Use collab_delegate/collab_send so results are recorded and compacted.';
    const writes = /^(bash|pwsh|write|edit|apply_patch|str_replace|shell|exec)/.test(toolName);
    if (!writes) return;
    if (b.parentId && !WRITERS.has(b.role)) return 'This research/review role only reads evidence; delegate execution to an implementer or tester.';
    const writer = this.store.getWorkItems(b.runId).find(t => ACTIVE.has(t.state) && WRITERS.has(t.role));
    if (!this.parallelWriters && writer && writer.childId !== sessionId) return 'A managed writer owns this workspace; wait for it to settle.';
  }
  observeCoordinatorTurn(sessionId, event) {
    if (!['turn/start','turn/end','step/start','step/end'].includes(event.type) || !Number.isSafeInteger(event.data?.turn) || event.data.turn < 0 ||
        !Number.isSafeInteger(event.seq) || event.seq < 0) return;
    const b = this.binding(sessionId);
    if (!b || b.parentId || b.runId !== `super-master-${sessionId}` || this.bridge?.snapshot().masterSessionId !== sessionId) return;
    const run = this.store.getRun(b.runId);
    if (!isSharedCoordinatorRun(run) || run.rootSessionId !== sessionId) return;
    const previous = this.coordinatorBoundaries.get(sessionId);
    if (previous && event.seq <= previous.seq) return;
    const turn = event.data.turn;
    if (event.type === 'turn/start') {
      this.store.recordCoordinatorTurn(b.runId, turn, event.seq);
      this.coordinatorBoundaries.set(sessionId, { seq:event.seq, lastTurn:turn, openTurnStartSeq:event.seq, lastStepBoundary:null });
    } else if (event.type === 'turn/end' || !previous || previous.lastTurn !== turn || previous.openTurnStartSeq == null) {
      this.coordinatorBoundaries.set(sessionId, { seq:event.seq, lastTurn:turn, openTurnStartSeq:null, lastStepBoundary:null });
    } else {
      this.coordinatorBoundaries.set(sessionId, { ...previous, seq:event.seq,
        ...(event.type === 'step/start' ? { lastStepStartSeq:event.seq } : {}),
        lastStepBoundary:{kind:event.type === 'step/start' ? 'start' : 'end',seq:event.seq} });
    }
  }
  /** @param {string} sessionId @param {string} callId @param {number} estimate
   * @param {import('./types.js').TokenAdmission} [tokenAdmission]
   * @param {{provider?:string,model?:string,estimatedInputTokens?:number,maxOutputTokens?:number}} [priceContext] */
  reserveCall(sessionId, callId, estimate, priceContext = {}, tokenAdmission = { scope: 'run' }) {
    const b = this.bindings.get(sessionId); if (!b) return null;
    if (this.moneyHolds.has(b.runId)) fail('RUN_PAUSED', 'Money budget paused requests; an operator must review and resume before another model request.');
    if (!Number.isSafeInteger(estimate) || estimate < 0) fail('INVALID_ARGUMENT', 'Token reservation must be a nonnegative safe integer');
    if (typeof callId !== 'string' || !callId) fail('INVALID_ARGUMENT', 'callId required');
    const anchor = tokenAdmission.scope === 'coordinator_turn' && !b.parentId && b.runId === `super-master-${sessionId}` &&
      this.store.coordinatorTurnStart(b.runId, tokenAdmission.turn, tokenAdmission.startSeq);
    const sameTurn = previous => anchor && previous?.scope === 'coordinator_turn' &&
      previous.turn === anchor.payload.turn && previous.startSeq === anchor.payload.startSeq;
    const old = this.reservations.get(callId);
    if (old) {
      if (old.runId !== b.runId || (old.estimate ?? old.tokens) !== estimate ||
          (anchor ? !sameTurn(old.tokenAdmission) : old.tokenAdmission?.scope === 'coordinator_turn')) {
        fail('RESERVATION_CONFLICT', 'callId already reserved with different data');
      }
      return b;
    }
    // The budget guards work the plugin schedules, not an ordinary conversation it merely observes.
    // A plain session is bound to `run-<sessionId>` with no parent and no ticket, and keeps running past the cap.
    // A local workspace persists its own limits but shares source=dsh with ordinary chat.
    const scheduled = this.runLimits.has(b.runId) || Boolean(b.parentId) || b.runId.startsWith('super-') ||
      this.store.getRun(b.runId)?.source === 'superagent';
    const known = anchor ? this.store.tokensAfterTurnStart(b.runId, anchor) : this.store.usageSummary(b.runId).totalTokens;
    const pending = [...this.reservations.values()].filter(x => x.runId === b.runId &&
      (!anchor || x.tokenAdmission?.scope !== 'coordinator_turn' || sameTurn(x.tokenAdmission))).reduce((n,x) => n+x.tokens,0);
    if (scheduled && known + pending + estimate > (this.runLimits.get(b.runId)?.maxRunTokens??this.maxRunTokens)) {
      if (anchor) fail('TOKEN_BUDGET', 'Coordinator turn token admission budget exceeded');
      this.pause(b.runId,true,'token_budget'); fail('TOKEN_BUDGET', 'Run token admission budget exceeded');
    }
    const internallyFree = b.parentId && typeof priceContext.provider === 'string' && typeof priceContext.model === 'string' &&
      this.backend?.isFreeRoute?.(priceContext.provider, priceContext.model) === true;
    if (this.moneyBudget && !internallyFree) {
      try {
        this.moneyBudget.reserve({ runId: b.runId, branchId: b.workItemId ?? 'root', callId,
          provider: priceContext.provider ?? '', model: priceContext.model ?? '',
          estimatedInputTokens: priceContext.estimatedInputTokens ?? NaN, maxOutputTokens: priceContext.maxOutputTokens ?? NaN });
      }
      catch (error) { this.pause(b.runId,true,error.code ?? 'money_budget'); throw error; }
    }
    this.reservations.set(callId,{runId:b.runId,estimate,tokens:estimate,tokenAdmission:anchor ? tokenAdmission : {scope:'run'}}); return b;
  }
  /** @param {string} callId */
  releaseCall(callId) {
    const reservation = this.reservations.get(callId); if (!reservation) return;
    const usage = this.store.usageSummary(reservation.runId).usage.find(call => call.callId === callId);
    if (usage?.inputTokens != null && usage?.outputTokens != null) { this.reservations.delete(callId); return; }
    const known = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
    this.reservations.set(callId, { ...reservation, tokens:Math.max(0,(reservation.estimate??reservation.tokens)-known) });
  }
  /** Synchronous setup failed before the provider stream opened. The confirmed debit is zero. */
  cancelBeforeDispatch(callId, attribution) {
    const reservation = this.reservations.get(callId);
    if (!reservation) return;
    try {
      this.store.recordUsage({ ...attribution, runId: reservation.runId, callId, usageStatus:'not_dispatched',
        measurement:'host_not_dispatched', inputTokens:0, outputTokens:0, cachedInputTokens:0,
        uncachedInputTokens:0, cacheWriteTokens:0 });
    } finally {
      this.reservations.delete(callId);
    }
  }
  protocols() { return this.registry.exportVersions(); }
  attachBridge(bridge) { this.bridge = bridge; }
  async operatorControl(command) {
    if (!this.bridge) fail('UNAVAILABLE', 'Superagent bridge not connected');
    const run = this.store.getRun(command.runId); if (!run) fail('NOT_FOUND', 'Run not found');
    return this.bridge.operatorControl({ commandId: command.commandId ?? uid('command'), kind: command.action ?? command.kind, ticketId: run.ticketId, reason: command.reason }, {kind:'operator',id:'local-collab-panel'});
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true; this.pending.clear();
    for (const controller of this.csvControllers.values()) controller.abort();
    this.attachWebAdvisor(null);
    this.closePromise = (async () => {
      let timer;
      const drain = (async () => {
        await Promise.allSettled([...this.handles.values()].map(h => h.dispose()));
        while (this.starting.size) await Promise.allSettled([...this.starting]);
        while (this.settlements.size) await Promise.allSettled([...this.settlements.values()]);
        return true;
      })();
      const drained = await Promise.race([drain, new Promise(resolve => { timer=setTimeout(()=>resolve(false),this.closeTimeoutMs); })]);
      clearTimeout(timer);
      if (!drained) {
        this.lastError = 'Shutdown deadline reached; unconfirmed activations require recovery.';
        for (const run of this.store.listRuns()) for (const item of this.store.getWorkItems(run.id)) if (ACTIVE.has(item.state)) {
          this.store.saveWorkItem({ ...item,state:'unknown',recovery:'Shutdown deadline; verify DSH and external state before retry.' });
          this.store.appendEvent({runId:run.id,stepId:item.id,attemptId:item.attemptId,kind:'shutdown_unconfirmed',payload:{state:'unknown',previousState:item.state}});
        }
        for (const id of this.delivering) {
          const message=this.store.getMessage(id);
          if (message && ['queued','unknown'].includes(message.status)) this.store.markDelivery(id,'unknown',{note:'Shutdown before delivery receipt; inspect DSH inbox before retry'});
        }
      }
      this.closed = true; this.handles.clear();
      return { drained, unknown:!drained };
    })();
    return this.closePromise;
  }
}
