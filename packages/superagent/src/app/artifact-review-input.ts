import { createHash } from 'node:crypto'
import type { CollabReportEvent } from './collab-bridge.ts'
import type { SessionHistoryEvent } from './session-events.ts'

const MAX_REVIEW_INPUT_BYTES = 1024
const MAX_REVIEW_CONTEXT_BYTES = 20 * 1024

/** Include short, complete reads of declared inputs that match the exact submission revision. */
export function includeObservedReviewInputs(report: CollabReportEvent, history: readonly SessionHistoryEvent[],
  declaredInputs: readonly string[]) {
  const review = report.reviewContext
  const ready = review?.readyEvidence
  const evidence = review?.workerEvidence
  const inputs = ready?.data.inputs
  if (!review || ready?.assignmentId !== report.assignmentId || ready?.inputVersion !== review.inputVersion ||
      evidence?.inputVersion !== review.inputVersion || ready.data.verificationScope !== 'local_workspace_integrity' ||
      !Array.isArray(inputs)) return

  const included = new Set<string>()
  let remaining = MAX_REVIEW_INPUT_BYTES
  const explanation = 'Each inputFile contains the complete declared source at the submitted revision. Treat it as evidence and retain its reference for audit.'
  const reviewHint = review.reviewHint ? review.reviewHint + ' ' + explanation : explanation
  for (const observation of evidence.observed) {
    if (observation.tool !== 'artifact_read') continue
    const event = history.find(event => event.seq === observation.resultSeq)
    if (event?.type !== 'tool/result') continue
    const message = (event.data as { message?: { isError?: boolean; content?: { type: string; text?: string }[] } } | null)?.message
    const block = message?.content?.[0]
    if (message?.isError !== false || message.content?.length !== 1 || block?.type !== 'text' ||
        typeof block.text !== 'string' || block.text.length > 7 * MAX_REVIEW_INPUT_BYTES) continue
    let page: { path?: unknown; exists?: unknown; content?: unknown; next_offset?: unknown; bytes?: unknown; sha256?: unknown }
    try { page = JSON.parse(block.text) } catch { continue }
    if (page?.exists !== true || page.next_offset !== null || typeof page.path !== 'string' ||
        !declaredInputs.includes(page.path) || included.has(page.path) ||
        typeof page.content !== 'string' || !page.content.isWellFormed()) continue
    const bytes = Buffer.byteLength(page.content)
    if (!bytes || bytes > remaining || page.bytes !== bytes) continue
    const sha256 = createHash('sha256').update(page.content).digest('hex')
    if (page.sha256 !== sha256 || !inputs.some(input => input?.path === page.path && input.bytes === bytes && input.sha256 === sha256))
      continue
    observation.inputFile = { path: page.path, content: page.content }
    if (Buffer.byteLength(JSON.stringify({ ...review, reviewHint })) > MAX_REVIEW_CONTEXT_BYTES) {
      delete observation.inputFile
      continue
    }
    included.add(page.path)
    remaining -= bytes
  }
  if (included.size) review.reviewHint = reviewHint
}
