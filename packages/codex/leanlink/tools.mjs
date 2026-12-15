import { hasVisibleText, ID_PATTERN, MAX_PAGE_BYTES, MAX_TEXT_BYTES, REF_PATTERN, ToolError } from './store.mjs';
import { MAX_ARTIFACT_REPAIRS, MAX_CRITERION_DESCRIPTION, MAX_REPAIR_CRITERIA } from './artifact-files.mjs';
import { ARTIFACT_PATCH_MAX_EDITS, ARTIFACT_PATCH_MAX_FIELD_BYTES } from './artifact-patch.mjs';
import { MAX_ARTIFACT_RANGE_BYTES } from './artifact-evidence.mjs';
import { MAX_REVIEW_VALUES } from './review-vector.mjs';

const id = { type: 'string', pattern: ID_PATTERN };
const ref = { type: 'string', pattern: REF_PATTERN };
const text = { type: 'string', maxLength: MAX_TEXT_BYTES };
const version = minimum => ({ type: 'integer', minimum, maximum: Number.MAX_SAFE_INTEGER });
const choices = (...values) => ({ type: 'string', enum: values });
const boundedText = (maxLength, minLength = 1) => ({ type: 'string', minLength, maxLength });
const count = maximum => ({ type: 'integer', minimum: 1, maximum });
const arrayOf = (items, maxItems, minItems = 1) => ({ type: 'array', items, minItems, maxItems });
const objectOf = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
const heading = boundedText(120);
const checks = objectOf({
  headings: arrayOf(heading, 24),
  markdownLists: arrayOf(objectOf({ heading, count: count(100), maxDefinitionCharacters: count(10_000) }, ['heading', 'count']), 12),
  uniqueHttpsLinks: objectOf({ heading, count: count(100) }, ['heading', 'count']),
  relativeLinks: arrayOf(boundedText(240), 24),
  jsonRequiredKeys: arrayOf(boundedText(120), 32),
}, []);
const repair = objectOf({
  limit: { type: 'integer', minimum: 0, maximum: MAX_ARTIFACT_REPAIRS },
  criteria: arrayOf(objectOf({
    id, description: boundedText(MAX_CRITERION_DESCRIPTION), requiresEvidence: { type: 'boolean' },
  }, ['id', 'description']), MAX_REPAIR_CRITERIA, 0),
}, ['limit', 'criteria']);
const declaredOutput = objectOf({ step: id, path: boundedText(240), checks, repair }, ['step', 'path']);
const decision = choices('accepted', 'rejected');
const reason = boundedText(320);
const sha256 = {type: 'string', pattern: '^[0-9a-f]{64}$'};

function tool(name, description, properties, optional = [], readOnlyHint = false) {
  const fields = { workspace: id, run: id, ...properties };
  return { name: `leanlink_${name}`, description,
    inputSchema: { type: 'object', additionalProperties: false, properties: fields,
      required: Object.keys(fields).filter(field => !optional.includes(field)) },
    annotations: { readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
}

export const tools = [
  tool('submit', 'Start with text and expectedVersion=0. Revise at the current expectedVersion with either text or 1-12 patches. Each before must match once in the original input without overlap. Steps carry over unless replaced or cleared with []. Reuse opId only for retries.',
    {opId: id, expectedVersion: version(0), text, steps: arrayOf(id, 12, 0),
      patches: arrayOf(objectOf({before: boundedText(MAX_TEXT_BYTES), after: text}, ['before', 'after']), 12)},
    ['text', 'steps', 'patches']),
  tool('checkpoint', 'Save an exact step checkpoint or a result for review. Use its short reference to hand it off.',
    {opId: id, inputVersion: version(1), step: id, text,
      kind: {...choices('checkpoint', 'result'), default: 'checkpoint'}, summary: {type: 'string', maxLength: 160}}, ['kind', 'summary']),
  tool('review', 'Accept or reject an immutable result for the current input version. Read the result first if needed.',
    {opId: id, ref, decision, reason}),
  tool('lookup', 'Omit run to list recent runs in one workspace. With run, get refs and decisions. Keep throughSeq fixed when paging.',
    {step: id, afterSeq: {...version(0), default: 0}, throughSeq: version(0),
      limit: {type: 'integer', minimum: 1, maximum: 50, default: 12}}, ['run', 'step', 'afterSeq', 'throughSeq', 'limit'], true),
  tool('read', 'Read exact saved text by reference. Use nextStart for consecutive UTF-8 byte ranges. A staged artifact page may include readToken; retain it with its reference and byte range for review_bundle.',
    {ref, start: {...version(0), default: 0}, bytes: {type: 'integer', minimum: 1, maximum: MAX_PAGE_BYTES, default: 4096}}, ['start', 'bytes'], true),
  tool('review_results', 'Verify first. Batch decisions with a brief concrete reason per step. Use ref + expectedSeq=throughSeq, or inline text. For newRun include exact input, steps and inputVersion=1.',
    {opId: id, inputVersion: version(1), expectedSeq: version(0),
      newRun: objectOf({ text, steps: arrayOf(id, 12) }, ['text', 'steps']),
      results: arrayOf(objectOf({step: id, text, ref, decision, reason},
      ['step', 'decision', 'reason']), 12)}, ['expectedSeq', 'newRun']),
];

// Paid Codex inference is kept separate from synchronous, local archive tools.
const branch = objectOf({ step: id, brief: boundedText(32768), from: boundedText(240), until: boundedText(240), count: count(MAX_REVIEW_VALUES),
  model: id, effort: choices('low', 'medium', 'high', 'xhigh', 'ultra') }, ['step', 'brief']);
export const consultTool = tool('consult',
  'Explicit pair: branches + text OR inputVersion, up to 2 paid readers. [from,until), count for integer vectors. compact=true for chat. Recover by inputVersion + resume=preview + maxNew=0. After explicit authorization only: resume=confirm + ticket + exact maxNew (1 missing, 2 restart). Verify pending refs.',
  { text, inputVersion: version(1), branches: arrayOf(branch, 2, 2), reuse:{type:'boolean'}, maxNew:{type:'integer',minimum:0,maximum:2},
    compact:{type:'boolean'}, serial:{type:'boolean'},resume:choices('preview','confirm'),ticket:sha256 },
  ['text','inputVersion','branches','reuse','maxNew','compact','serial','resume','ticket']);
consultTool.annotations.openWorldHint = true;
export function consultationArgs(args) {
  const normalized=normalizeObject(args, consultTool.inputSchema);
  if(!normalized.resume&&!normalized.branches)throw invalid('Supply two branches');
  return normalized;
}

// One per-connection authorization gate for a managed text pair. The host
// chooses the reviewed task, current refs and budget before asking the user.
const pairInput = objectOf({
  summary: boundedText(24000), left: boundedText(24000), right: boundedText(24000), shared: boundedText(24000),
  incremental: {type:'boolean'}, requireSource: choices('L','R'), format: choices('auto','text','structured'),
  directKeys: arrayOf(choices('L','R'),2), serial: {type:'boolean'},
}, ['summary','left','right']);
export const managedTool = tool('managed_pair',
  'Explicit LLSA two readers + final review, gpt-6.2-sol medium. preview with input, or recover with run. Zero-turn results replay immediately. confirm only with returned ticket and exact maxTurns, native approval required. Use final only if deliverable. Never also consult.',
  { action: choices('preview','recover','confirm'), input: pairInput, ticket: sha256, maxTurns: count(3) },
  ['run','input','ticket','maxTurns']);
managedTool.annotations.openWorldHint = true;
managedTool.annotations.idempotentHint = false;
export function managedArgs(args) {
  const value = normalizeObject(args, managedTool.inputSchema);
  const fields = {preview:['input'], recover:['run'], confirm:['ticket','maxTurns']}[value.action];
  if (fields.length + 2 !== Object.keys(value).length || fields.some(k => !Object.hasOwn(value, k)))
    throw invalid('Supply only workspace, action and '+fields.join(', '));
  return value;
}

const artifactTools = [
  tool('begin_artifact_run', 'Save exact task input and freeze declared output paths and structural checks atomically before delegation. Use expectedVersion=0 for a new run.',
    {opId: id, expectedVersion: version(0), text, outputs: arrayOf(declaredOutput, 12)}),
  tool('plan_artifacts', 'Freeze the declared output paths and structural checks for the current input version. Call before assigning branches.',
    {opId: id, inputVersion: version(1), outputs: arrayOf(declaredOutput, 12)}),
  tool('stage_artifact', 'Stage exact UTF-8 for one output and return ref and issues. Supply current baseRef for replacements, required after approval. Review before delivery.',
    {opId: id, inputVersion: version(1), step: id, text, summary: boundedText(160, 0), baseRef: ref}, ['summary', 'baseRef']),
  tool('artifact_status', 'List compact current result references, check issues and review states without file bodies. Use leanlink_read on a reference to inspect evidence.',
    {inputVersion: version(1)}, [], true),
  tool('review_bundle', 'Omit selections to review entire staged files in pages. Read all gaps shown by unread before approval. [] gives status only. For focused review select step or ref and sections or range. Reuse priorRef and priorReadToken for ranges.',
    {inputVersion: version(1), selections: arrayOf(objectOf({ref, step: id, priorRef: ref, priorReadToken: {type: 'string', pattern: '^lr1:[A-Za-z0-9_-]{22}$'}, sections: arrayOf(heading, 4),
      range: objectOf({start: version(0), bytes: count(MAX_ARTIFACT_RANGE_BYTES)}, ['bytes'])}, []), 12, 0),
      maxBytes: {...count(24_576), default: 12_288}}, ['selections', 'maxBytes'], true),
  tool('patch_artifact', 'Apply exact scoped replacements to the latest snapshot and store a new result for approval. Each before value must occur once. Returns its reference and validation issues.',
    {opId: id, inputVersion: version(1), baseRef: ref, sha256, edits: arrayOf(objectOf({
      before: boundedText(ARTIFACT_PATCH_MAX_FIELD_BYTES), after: boundedText(ARTIFACT_PATCH_MAX_FIELD_BYTES, 0),
    }, ['before', 'after']), ARTIFACT_PATCH_MAX_EDITS), summary: boundedText(160, 0)}, ['summary']),
  tool('review_artifacts', 'Record decisions for current staged results. For a rejection under a repair policy, supply a declared criterion ID or a current host issue code.',
    {opId: id, inputVersion: version(1), reviews: arrayOf(objectOf({ref, decision, reason, criterion: id}, ['ref', 'decision', 'reason']), 12)}),
  tool('deliver_artifacts', 'Publish all approved outputs for the current input version to the configured workspace and return host receipts. Report delivery only after status is delivered.',
    {opId: id, inputVersion: version(1)}),
  tool('finalize_artifacts', 'Record explicit approvals for every remaining live artifact and publish the verified bytes in one call. Use only after checking semantic requirements. Repeat the same opId and arguments after a partial delivery.',
    {opId: id, inputVersion: version(1), reviews: arrayOf(objectOf({ref, decision: choices('accepted'), reason}, ['ref', 'decision', 'reason']), 12, 0)}),
];
const artifactOperations = new Map([
  ['leanlink_begin_artifact_run', 'beginArtifactRun'],
  ['leanlink_plan_artifacts', 'planArtifacts'], ['leanlink_stage_artifact', 'stageArtifact'],
  ['leanlink_artifact_status', 'artifactStatus'], ['leanlink_review_artifacts', 'reviewArtifacts'],
  ['leanlink_review_bundle', 'reviewBundle'], ['leanlink_patch_artifact', 'patchArtifact'],
  ['leanlink_deliver_artifacts', 'deliverArtifacts'],
  ['leanlink_finalize_artifacts', 'finalizeArtifacts'],
]);
const availableWithArtifacts = [...tools, ...artifactTools];
const routes = new Map(availableWithArtifacts.map(definition => [definition.name, definition]));
const invalid = message => new ToolError('INVALID_ARGUMENT', message);
function toolForArchive(archive, definition) {
  if (definition.name !== 'leanlink_stage_artifact' || !archive.artifactsEnabled || archive.workspacePin === undefined) return definition;
  return { ...definition, inputSchema: { ...definition.inputSchema,
    required: definition.inputSchema.required.filter(field => field !== 'workspace') } };
}
export function listTools(archive) { return (archive.artifactsEnabled ? availableWithArtifacts : tools).map(definition => toolForArchive(archive, definition)); }
export function findTool(name) { return routes.get(name); }

function validValue(value, schema) {
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (typeof value !== 'string' || !value.isWellFormed()) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
  if (schema.maxLength !== undefined && Array.from(value).length > schema.maxLength) return false;
  return schema.minLength === undefined || value.length >= schema.minLength;
}

function normalizeObject(args, schema) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw invalid('Tool arguments must be an object');
  const { properties, required } = schema;
  if (Object.keys(args).some(name => !Object.hasOwn(properties, name))) throw invalid('Unexpected tool argument');
  const normalized = {};
  for (const [name, schema] of Object.entries(properties)) {
    if (!Object.hasOwn(args, name)) {
      if (required.includes(name)) throw invalid(`Missing argument: ${name}`);
      if (Object.hasOwn(schema, 'default')) normalized[name] = schema.default;
      continue;
    }
    normalized[name] = normalizeValue(args[name], schema, name);
  }
  return normalized;
}

function normalizeValue(value, schema, label) {
  if (schema.type === 'object') return normalizeObject(value, schema);
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) {
      throw invalid(`Invalid array: ${label}`);
    }
    return value.map(item => normalizeValue(item, schema.items, label));
  }
  if (!validValue(value, schema) || (label === 'reason' && !hasVisibleText(value))) throw invalid(`Invalid argument: ${label}`);
  return value;
}

export function invoke(archive, definition, args, reviewHooks) {
  const scoped = toolForArchive(archive, definition);
  const input = scoped !== definition && args !== null && typeof args === 'object' && !Array.isArray(args) &&
    !Object.hasOwn(args, 'workspace') ? { ...args, workspace: archive.workspacePin } : args;
  const normalized = normalizeObject(input, scoped.inputSchema);
  if (normalized.text !== undefined && Buffer.byteLength(normalized.text) > MAX_TEXT_BYTES) {
    throw invalid(`Text exceeds ${MAX_TEXT_BYTES} UTF-8 bytes`);
  }
  const artifactOperation = artifactOperations.get(definition.name);
  if (artifactOperation !== undefined) {
    if (!archive.artifactsEnabled) throw new ToolError('ARTIFACT_SCOPE_REQUIRED', 'Configure a pinned artifact workspace before using file tools');
    return archive.artifacts[artifactOperation](normalized);
  }
  if (definition.name === 'leanlink_review_results') return archive.reviewResults(normalized,reviewHooks);
  return archive[definition.name.slice('leanlink_'.length)](normalized);
}
