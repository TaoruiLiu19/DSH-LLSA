// Binds the LeanLink text review workspace to DSH work items and local tasks.
//
// A bound work item is reviewed after its child submits and before the result
// is delivered/acceptable: the host builds the review task from the assigned
// source (left branch) and the submitted result (right branch), previews the
// route without a model call, confirms the recommended plan, and stores the
// receipt next to the work item. Review settings survive retries so unchanged
// source/candidate branches can be reused after requirements change.
import { createHash } from 'node:crypto';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const REVIEW_KEYS = Object.freeze(['mode', 'structured', 'incremental', 'directKeys', 'reuse', 'acceptUnknown']);
export const WORK_REVIEW_LIMITS = Object.freeze({ branchBytes: 24000, summaryBytes: 16000 });

export function normalizeWorkReview(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_ARGUMENT', 'review must be an object');
  if (Object.keys(raw).some((key) => !REVIEW_KEYS.includes(key))) fail('INVALID_ARGUMENT', 'review has unknown fields');
  const mode = raw.mode ?? 'auto';
  if (!['auto', 'solo', 'pair'].includes(mode)) fail('INVALID_ARGUMENT', 'review.mode must be auto, solo or pair');
  const structured = raw.structured ?? false;
  const incremental = raw.incremental ?? false;
  const reuse = raw.reuse ?? true;
  const acceptUnknown = raw.acceptUnknown ?? false;
  for (const [key, value] of Object.entries({ structured, incremental, reuse, acceptUnknown })) {
    if (typeof value !== 'boolean') fail('INVALID_ARGUMENT', `review.${key} must be boolean`);
  }
  if (mode === 'solo' && (incremental || raw.directKeys !== undefined)) {
    fail('INVALID_ARGUMENT', 'review.incremental and review.directKeys require a pair review');
  }
  let directKeys;
  if (raw.directKeys !== undefined) {
    if (!structured) fail('INVALID_ARGUMENT', 'review.directKeys requires review.structured=true');
    if (!Array.isArray(raw.directKeys) || !raw.directKeys.length || raw.directKeys.length > 2 ||
        raw.directKeys.some((key) => key !== 'L' && key !== 'R') || new Set(raw.directKeys).size !== raw.directKeys.length) {
      fail('INVALID_ARGUMENT', 'review.directKeys must be a nonempty unique subset of ["L","R"]');
    }
    directKeys = Object.freeze(['L', 'R'].filter((key) => raw.directKeys.includes(key)));
  }
  return Object.freeze({ mode, structured, incremental, ...(directKeys ? { directKeys } : {}), reuse, acceptUnknown });
}

/** Stable review workspace/run identifiers for one logical work slot. */
export function workReviewScope(runId, slot) {
  if (typeof runId !== 'string' || !runId || typeof slot !== 'string' || !slot) fail('INVALID_ARGUMENT', 'review scope requires a run and slot');
  return { workspace: 'work-' + sha256(runId).slice(0, 40), run: 'slot-' + sha256(runId + '\u0000' + slot).slice(0, 40) };
}

/** The logical slot survives retries and later input versions of the same work item. */
export function workReviewSlot(item) {
  if (item?.sectionDispatch) return `section:${item.sectionDispatch.selector}:${item.sectionDispatch.title ?? ''}`;
  if (item?.artifactDispatch?.path) return `artifact:${item.artifactDispatch.path}`;
  return `item:${item?.id ?? 'unknown'}`;
}

/** Attach scope identifiers to a normalized config for one work item. */
export function bindWorkReview(config, item) {
  if (!config) return undefined;
  const normalized = config.workspace && config.run ? config : normalizeWorkReview(config);
  const scope = normalized.workspace && normalized.run ? { workspace: normalized.workspace, run: normalized.run } : workReviewScope(item.runId, workReviewSlot(item));
  return Object.freeze({ ...normalized, ...scope });
}

export function workReviewConfigOf(binding) {
  if (!binding) return undefined;
  const { workspace, run, ...config } = binding;
  return normalizeWorkReview(config);
}

/** Whether two bindings describe the same review configuration and scope. */
export function sameWorkReview(a, b) {
  const signature = (binding) => binding
    ? JSON.stringify([binding.mode, binding.structured, binding.incremental, binding.directKeys ?? null,
      binding.reuse, binding.acceptUnknown, binding.workspace, binding.run])
    : '';
  return signature(a) === signature(b);
}

function clipUtf8(text, maxBytes) {
  const value = typeof text === 'string' ? text : '';
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let bytes = 0, out = '';
  for (const ch of value) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/** The text a reviewer should see as the candidate result. */
export function workReviewResultText(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    if (typeof result.content === 'string') return result.content;
    if (typeof result.summary === 'string' && Object.keys(result).length === 1) return result.summary;
    return JSON.stringify(result);
  }
  return String(result ?? '');
}

/** The assigned source text for a work item (section body, or its input refs). */
export function workReviewSourceText(store, item) {
  if (item.sectionDispatch?.artifactRef) {
    return store.readArtifact(item.sectionDispatch.artifactRef).toString('utf8');
  }
  const texts = [];
  for (const ref of item.inputRefs ?? []) {
    try {
      const meta = store.getArtifact(ref);
      if (!/^(text\/|application\/json\b)/u.test(meta.mediaType ?? '')) continue;
      texts.push(store.readArtifact(ref).toString('utf8'));
    } catch { /* unavailable source stays visible through the fallback below */ }
  }
  const body = texts.join('\n\n').trim();
  if (body) return body;
  return [item.objective ?? '', ...(item.acceptance ?? []).map((rule) => `Rule: ${rule}`)].join('\n').trim();
}

export function buildWorkReviewTask({ item, sourceText, resultText, config }) {
  const goal = String(item?.objective ?? '').trim();
  if (!goal) fail('INVALID_ARGUMENT', 'A review-bound work item needs an objective');
  const rules = Array.isArray(item?.acceptance) ? item.acceptance : [];
  const summary = clipUtf8([
    'Independently verify the submitted result for this work item against its assigned source and requirements.',
    `Work item goal: ${goal}`,
    ...(rules.length ? ['Acceptance requirements:', ...rules.map((rule) => `- ${rule}`)] : []),
  ].join('\n'), WORK_REVIEW_LIMITS.summaryBytes);
  const left = clipUtf8(sourceText, WORK_REVIEW_LIMITS.branchBytes);
  const right = clipUtf8(resultText, WORK_REVIEW_LIMITS.branchBytes);
  if (!/\S/u.test(left) || !/\S/u.test(right)) fail('INVALID_ARGUMENT', 'A review-bound work item needs both source and result text');
  return {
    summary,
    left,
    right,
    structured: config.structured === true,
    incremental: config.incremental === true,
    ...(config.directKeys ? { directKeys: [...config.directKeys] } : {}),
    reuse: config.reuse !== false,
    serial: false,
  };
}

/**
 * Preview (no model call) and confirm the host-selected route for one item.
 * Returns the preview and receipt; throws ReviewError on provider/review errors.
 */
export async function executeWorkReview(manager, { item, binding, sourceText, resultText, signal = undefined }) {
  const workspace = manager.reviewWorkspace;
  if (!workspace) fail('REVIEW_UNAVAILABLE', 'The review workspace is not connected');
  const task = buildWorkReviewTask({ item, sourceText, resultText, config: binding });
  const preview = await workspace.preview({ workspace: binding.workspace, run: binding.run, task, mode: binding.mode });
  if (preview.cached && preview.receipt) return { preview, receipt: preview.receipt, mode: preview.mode };
  const mode = preview.recommendedMode;
  const choice = preview.choices?.[mode];
  if (!choice) fail('INVALID_REVIEW_PLAN', `The preview has no plan for ${mode}`);
  const confirmed = await workspace.confirm({
    ticket: preview.ticket, mode, maxTurns: choice.plannedTurns,
    ...(binding.acceptUnknown ? { acceptUnknown: true } : {}),
    ...(signal ? { signal } : {}),
  });
  return { preview, receipt: confirmed.receipt, mode };
}

export function reviewErrorShape(error) {
  return { code: String(error?.code ?? 'REVIEW_FAILED'), message: String(error?.message ?? error).slice(0, 500),
    ...(Number.isInteger(error?.status) ? { status: error.status } : {}) };
}

/** Compact, model-facing view of a bound work item's review outcome. */
export function reviewSummary(item) {
  const binding = item.reviewBinding;
  if (!binding) return undefined;
  const base = { state: item.reviewState ?? 'pending', mode: binding.mode,
    workspace: binding.workspace, run: binding.run };
  if (item.reviewReceiptId) {
    const summary = { ...base, receiptId: item.reviewReceiptId, deliverable: item.reviewDeliverable === true };
    if (item.reviewDeliverable === true && typeof item.reviewFinal === 'string') {
      // Keep model-facing status compact; the durable receipt always has the
      // complete final for collab_review_status / web callers.
      if (item.reviewFinal.length <= 4000) summary.final = item.reviewFinal;
      else { summary.finalOmitted = true; summary.finalChars = item.reviewFinal.length;
        summary.nextAction = 'Read the complete reviewed final from the review receipt with collab_review_status({workspace, run}).'; }
    }
    return summary;
  }
  if (item.reviewState === 'failed' && item.reviewError) return { ...base, error: item.reviewError };
  return base;
}
