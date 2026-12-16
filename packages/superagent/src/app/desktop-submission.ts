/** The Harness owns both identities. Never derive a submission scope from tool arguments. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { isAbsolute, resolve } from 'node:path'
import { key } from '../core/index.ts'
import { LocalTaskSchema, type LocalTaskInput } from './local-tasks.ts'

export function desktopSession(ctx: Context, execution?: ToolRunContext): string | undefined {
  const agent = execution?.agent
  if (execution?.signal?.aborted === false && agent && typeof agent.id === 'string' && agent.id.trim() &&
      agent.session?.id === agent.id && ctx.agents.get(agent.id) === agent) return agent.id
}

function openTurn(ctx: Context, agent: NonNullable<ToolRunContext['agent']>) {
  // lastTurn survives turn/end. A closed turn must never lend its identity to a later submission.
  try {
    const boundary = ctx.agents.turnBoundaryOf?.(agent.session)
    if (!boundary) return
    const { openTurnStartSeq, lastTurn } = boundary
    if (openTurnStartSeq !== null && Number.isSafeInteger(openTurnStartSeq) && openTurnStartSeq >= 0 &&
        Number.isSafeInteger(lastTurn) && lastTurn > 0) return [openTurnStartSeq, lastTurn]
  } catch {
    // Some Harness versions cannot project a boundary for every session. Keep call-level retries safe.
  }
}

export function desktopSubmission(ctx: Context, input: Omit<LocalTaskInput, 'requestId'>, execution?: ToolRunContext) {
  const sessionId = desktopSession(ctx, execution)
  if (!sessionId || !execution?.agent) throw new Error('Submitting a desktop work order requires a current Harness session')
  const turn = openTurn(ctx, execution.agent)
  if (!turn) {
    const { rootCallId, callId } = execution
    if (typeof rootCallId !== 'string' || !rootCallId.trim() || typeof callId !== 'string' || !callId.trim())
      throw new Error('A desktop work order requires a Harness turn or tool call identity')
    // Preserve the id used by earlier releases. localTaskSubmission rejects conflicting content on this call.
    const requestId = `desktop-${key(JSON.stringify([sessionId, rootCallId, callId]))}`
    return { sessionId, task: { ...input, requestId } }
  }
  // The same schema supplies defaults, trims text and fixes field order for nested artifact checks.
  // The placeholder overrides any caller-supplied id and never reaches storage.
  const { requestId: _, ...task } = LocalTaskSchema.parse({ ...input, requestId: 'desktop-validate' })
  if (task.directory && isAbsolute(task.directory)) task.directory = resolve(task.directory)
  task.workspaceFiles?.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const requestId = `desktop-turn-${key(JSON.stringify([sessionId, turn, task]))}`
  return { sessionId, task: { ...task, requestId } }
}
