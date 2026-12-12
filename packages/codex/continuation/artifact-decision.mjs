import { ArtifactFileError } from '../leanlink/artifact-files.mjs';
import { ToolError } from '../leanlink/store.mjs';
import { findTool, invoke } from '../leanlink/tools.mjs';

const finalizeTool = findTool('leanlink_finalize_artifacts');
const reviewList = finalizeTool.inputSchema.properties.reviews;
const { ref, reason } = reviewList.items.properties;
const refPattern = new RegExp(ref.pattern);
const decisionStates = ['accepted', 'incomplete'];

export const artifactDecisionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: [...decisionStates] },
    reviews: { type: 'array', maxItems: reviewList.maxItems, items: {
      type: 'object',
      additionalProperties: false,
      properties: { ref: { ...ref }, reason: { ...reason } },
      required: ['ref', 'reason'],
    } },
  },
  required: ['status', 'reviews'],
};

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function validDecision(decision) {
  if (!exactFields(decision, ['status', 'reviews']) || !decisionStates.includes(decision.status) ||
      !Array.isArray(decision.reviews) || decision.reviews.length > reviewList.maxItems) return false;
  const seen = new Set();
  for (const review of decision.reviews) {
    if (!exactFields(review, ['ref', 'reason']) || typeof review.ref !== 'string' ||
        refPattern.exec(review.ref)?.[0] !== review.ref || seen.has(review.ref) || typeof review.reason !== 'string' ||
        !review.reason.isWellFormed() || !review.reason.trim() || Array.from(review.reason).length > reason.maxLength) return false;
    seen.add(review.ref);
  }
  return true;
}

/** Apply a structured decision only after the caller verifies that its Codex turn completed. */
export function completeArtifactDecision({ archive, workspace, run, inputVersion, opId, decision }) {
  if (!validDecision(decision)) return { inputVersion, status: 'invalid',
    error: { code: 'INVALID_ARTIFACT_DECISION', message: 'Expected a decision with unique result references and review reasons' } };
  if (decision.status === 'incomplete') return { inputVersion, status: 'incomplete' };

  try {
    return invoke(archive, finalizeTool, { workspace, run, inputVersion, opId,
      reviews: decision.reviews.map(({ ref, reason }) => ({ ref, reason, decision: 'accepted' })) });
  } catch (error) {
    if (error instanceof ToolError || error instanceof ArtifactFileError) {
      return { inputVersion, status: 'blocked', error: { ...error.details, code: error.code, message: error.message } };
    }
    if (error.errcode === 5) return { inputVersion, status: 'blocked',
      error: { code: 'ARCHIVE_BUSY', message: 'Retry with the same opId' } };
    throw error;
  }
}
