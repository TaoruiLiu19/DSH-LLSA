/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import { assertHarnessCompatibility } from './runtime-compatibility.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'connection', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const compatibility = assertHarnessCompatibility()
  if (!compatibility.tested) {
    // Supported line, untested prerelease: load, but say so once instead of failing the whole profile.
    ctx.logger.warn(
      'dsh-superagent is tested with DeepSeek Harness %s; running on %s. Report unexpected behaviour against this pair.',
      '0.2.2-rc.1',
      compatibility.version,
    )
  }
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const runtime = new Runtime(ctx, machine, restart)
  ctx.effect(() => async () => { await runtime.stop() })
  await runtime.ready
  if (machine.localOnly) {
    // A mode preset can start a local ticket without the browser panel or the renderer's auth header.
    // The tool is host-global; only the LLSA ticket preset's persona asks the model to use it.
    const tools = (ctx as unknown as { tools?: { register?: (definition: unknown) => unknown } }).tools
    tools?.register?.({
      name: 'llsa_start_ticket',
      description: 'Submit the user task as a local DSH-LLSA Superagent ticket. Use it only when the user wants a multi-agent work order; read its progress with llsa_ticket_status. Returns the triggerId and, once the ticket exists, its ticketId.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The complete task, expected output and acceptance rules.' },
          outputFormat: { type: 'string', enum: ['text', 'json'], description: 'Delivery format; defaults to text.' },
          directory: { type: 'string', description: 'Absolute directory the worker should write its files into, normally the current working directory of this conversation. Omit to use the executor workspace.' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args: { prompt: string; outputFormat?: 'text' | 'json'; directory?: string }) => {
        const submitted = runtime.submitLocal({
          requestId: randomUUID(),
          prompt: args.prompt,
          outputFormat: args.outputFormat ?? 'text',
          directRoute: true,
          ...(args.directory ? { directory: args.directory } : {}),
        })
        // The coordinator has no other way to name this ticket: collab_status reports its own session's run.
        const ticket = await runtime.ticketForTrigger(submitted.triggerId)
        return ticket ? { ...submitted, ticketId: ticket.id } : submitted
      },
    })
    tools?.register?.({
      name: 'llsa_ticket_status',
      description: 'Read one local DSH-LLSA work order by ticketId or triggerId: whether it ended, the worker report summary, the delivered files and what it consumed. Pass waitMs to hold the read until the ticket ends, so the result is reported in this turn instead of "submitted, still running".',
      parameters: {
        type: 'object',
        properties: {
          ticketId: { type: 'string', description: 'Ticket id returned by llsa_start_ticket.' },
          triggerId: { type: 'string', description: 'Trigger id returned by llsa_start_ticket, when the ticket id is unknown.' },
          waitMs: { type: 'integer', minimum: 0, maximum: 120000, description: 'Wait up to this long for the ticket to end before answering; at most 120000. Repeat the call while it is still running.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args: { ticketId?: string; triggerId?: string; waitMs?: number }) => runtime.localTicketView(args) ?? { found: false },
    })
  }
  ctx.logger.info(runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
export type { CollabBridge, CollabReportEvent, CollabProjectionInput, CollabProjector, CollabCommand, CollabOperator, CollabLifecycle } from './app/collab-bridge.ts'
export type { ReadyReviewEvidenceScope, ReadyReviewEvidenceProjector, VerifiedReadyArtifact } from './app/collab-bridge.ts'
export { readSessionEvents } from './app/session-events.ts'
