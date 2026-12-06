import { z } from 'zod'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { CollabBridge } from '../collab-bridge.ts'
import { readLocalArtifact, writeLocalArtifact, type LocalArtifactReceipt } from '../local-artifacts.ts'
import { tool } from './tool.ts'

type ArtifactBridge = Pick<CollabBridge, 'localArtifactWorkspace' | 'localArtifactEvidence' | 'submitLocalArtifact' | 'pendingLocalReview'>

export function localArtifactTools(bridge: ArtifactBridge | undefined, ticketId: string) {
  const contract = bridge?.localArtifactWorkspace?.(ticketId)
  if (!bridge || !contract) return []
  const pathSchema = z.enum([...contract.files, ...contract.inputs])
  const outputPath = z.enum(contract.files)
  const workspace = (execution: ToolRunContext | undefined) => {
    const scope = execution && bridge.localArtifactWorkspace(ticketId, execution)
    if (!scope) throw new Error('Workspace tools require the current authorized worker assignment')
    return scope
  }
  const content = z.string().max(20 * 1024)
  const anchor = z.string().min(1).max(8000)
  const submission = {
    submit_for_review: z.boolean().optional(),
    summary: z.string().trim().min(1).max(2000).optional(),
  }
  const submit = (execution: ToolRunContext, summary?: string, saved?: LocalArtifactReceipt) => {
    const scope = workspace(execution)
    const evidence = bridge.localArtifactEvidence(ticketId, execution)
    if (!evidence.passed) return { ...evidence, ready_submitted: false }
    const description = summary ?? `Prepared the workspace files for review: ${scope.files.join(', ')}.`
    const { reportId } = bridge.submitLocalArtifact(execution, ticketId, description, saved)
    return { ...evidence, ready_submitted: true, report_id: reportId }
  }
  return [
    tool({ name: 'artifact_list', description: 'List the declared output and read-only input paths for this ticket workspace.',
      schema: z.object({}).strict(), execute: async (_args, _signal, execution) => {
        const { files, inputs, checks } = workspace(execution)
        const evidence = bridge.localArtifactEvidence(ticketId, execution)
        return { editable: files, inputs, files: [...evidence.files, ...evidence.inputs], ...(checks ? { checks } : {}) }
      } }),
    tool({ name: 'artifact_read', description: 'Read one bounded page of a declared workspace text file. Use next_offset for further pages.',
      schema: z.object({ path: pathSchema, offset: z.number().int().min(0).optional() }).strict(),
      execute: async ({ path, offset }, _signal, execution) => readLocalArtifact(workspace(execution).directory, path, offset) }),
    tool({ name: 'artifact_write', description: 'Update a declared output file by replacement, append, one exact splice, or ordered exact splices. Inputs are read-only. Set submit_for_review=true on the final edit to verify and submit the saved files.',
      schema: z.object({ path: outputPath, content: content.optional(), mode: z.enum(['replace', 'append', 'splice']).optional(),
        anchor: anchor.optional(), splices: z.array(z.object({ anchor, content }).strict()).min(1).max(6).optional(), ...submission }).strict(),
      execute: async ({ path, content, mode, anchor, splices, submit_for_review, summary }, _signal, execution) => {
        const { directory } = workspace(execution)
        if (bridge.pendingLocalReview(ticketId)) throw new Error('Wait for review before editing a submitted artifact')
        if (splices && (content !== undefined || mode || anchor)) throw new Error('Choose a single edit or a list of splices')
        if (!splices && content === undefined) throw new Error('An edit needs content or a list of splices')
        const edit = splices ? { splices } : { content: content!, ...(mode ? { mode } : {}), ...(anchor ? { anchor } : {}) }
        const saved = writeLocalArtifact(directory, path, edit)
        if (!submit_for_review || !execution) return { written: true, ...saved }
        try { return { written: true, ...saved, ...submit(execution, summary, saved) } }
        catch (error) {
          // The file was saved. The worker can retry the check without replaying an append or splice.
          return { written: true, ...saved, ready_submitted: false, submission_error: error instanceof Error ? error.message : String(error) }
        }
      } }),
    tool({ name: 'artifact_check', description: 'Verify declared files and run any host checks. With submit_for_review=true, hand in the verified revision to the coordinator. Summarize the behavior you checked.',
      schema: z.object(submission).strict(),
      execute: async ({ submit_for_review, summary }, _signal, execution) => {
        if (submit_for_review && execution) return submit(execution, summary)
        workspace(execution)
        return bridge.localArtifactEvidence(ticketId, execution)
      } }),
  ]
}
