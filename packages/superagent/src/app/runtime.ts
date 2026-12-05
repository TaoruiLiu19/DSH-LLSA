/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, executionRoot, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, ticketOfSession, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { archiveWorkspace, deliveredFiles, stillWriting } from './delivered.ts'
import { ticketUsage } from './usage.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { installReviewRecovery } from './review-recovery.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { CollabBridge } from './collab-bridge.ts'
import { artifactRecovery } from './artifact-recovery.ts'
import { downloadLocalArtifact, localArtifactDownloadView } from './local-artifact-download.ts'
import { DesktopInbox, type DesktopInboxPage } from './desktop-inbox.ts'
import { installLocalSource, localAppendTrigger, localArtifactContract, localTaskSubmission, LocalTaskConflict, queueLocalWorkspaceFiles,
  stageLocalWorkspaceFiles, WEB_CONSULTATION_PROTOCOL, type LocalTaskInput } from './local-tasks.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()
const artifactWorkerMaxOutputTokens = Number(process.env.DSH_LLSA_WORKER_MAX_OUTPUT_TOKENS ?? 8192)
const localCoordinatorMaxOutputTokens = Number(process.env.DSH_LLSA_COORDINATOR_MAX_OUTPUT_TOKENS ?? 16384)

function limitOutputTokens(config: LlmCallConfig, ceiling: number): LlmCallConfig {
  const maxTokens = Math.min(config.maxTokens ?? ceiling, ceiling)
  return config.maxTokens === maxTokens ? config : { ...config, maxTokens }
}

function sameDirectory(expected: string, cwd: string): boolean {
  if (!relative(expected, cwd)) return true
  // Harness may normalize a Windows short path or directory junction before saving the session header.
  try { return !relative(realpathSync.native(expected), realpathSync.native(cwd)) }
  catch { return false }
}

/** Bound native coordinator and scoped worker output before Harness prepares and reserves the provider call. */
export function localArtifactRequestOptions(host: Pick<Runtime, 'store' | 'masterId' | 'collabBridge' | 'machine'>,
  agent: Pick<Agent, 'id' | 'session'>, config: LlmCallConfig): LlmCallConfig {
  const cwd = agent.session.header.cwd
  if (!host.machine.localOnly || agent.session.id !== agent.id || typeof cwd !== 'string') return config
  if (agent.id === host.masterId) {
    return sameDirectory(host.machine.stateDir, cwd) ? limitOutputTokens(config, localCoordinatorMaxOutputTokens) : config
  }
  const ticketId = ticketOfSession(agent.id)
  if (!ticketId) return config
  const ticket = host.store.tickets.get(ticketId)
  if (!ticket || ticket.ended || ticket.assignments.at(-1)?.state !== 'running') return config
  const scope = host.collabBridge.localArtifactWorkspace(ticketId)
  if (!scope || !sameDirectory(scope.directory, cwd)) return config
  return limitOutputTokens(config, artifactWorkerMaxOutputTokens)
}

/**
 * Whether a ready report must wait for a coordinator review instead of finishing its ticket.
 *
 * Only the deployment's explicit `requireCollaboration` gate defers. Asking the collaboration bridge as well holds
 * every ready report open whenever a lifecycle adapter is attached: the ticket then waits for an acceptance the main
 * Session may never deliver — an archived or otherwise wedged Session cannot take a turn — and stays `running` with
 * its files already written, which reads as a silent stop.
 */
export const defersReadyCompletion = (requireCollaboration: boolean | undefined): boolean => requireCollaboration === true

/** How much of a worker report a status read returns; the ticket keeps the full text. */
const SUMMARY_CHARS = 4000
/** Longest a status read waits for the ticket to end, and how often it looks. */
export const MAX_STATUS_WAIT_MS = 120_000
const STATUS_POLL_MS = 500
interface LocalDeliveryState { pending: boolean, dropped?: boolean }

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  readonly collabBridge: CollabBridge
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  private readonly desktopInbox?: DesktopInbox
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      if (machine.localOnly) this.desktopInbox = new DesktopInbox(store.db)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      if (machine.localOnly) this.disposers.push(sources.register(installLocalSource(store)))
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const readySubmissionHint = (ticketId: string) => this.collabBridge.readySubmissionHint(ticketId)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link, readySubmissionHint }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        localOnly: machine.localOnly ?? false, beforeRequest: id => this.collabBridge.prepareWorker(id),
        sentOriginalAcknowledgement: (ticketId, assignmentId) => this.collabBridge.sentOriginalAcknowledgement(ticketId, assignmentId),
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        awaitingSectionBatch: (ticket, sessionId) => this.collabBridge.isAwaitingSectionBatch(ticket, sessionId),
        ...(machine.localOnly ? {
          stageWorkspace: (trigger, ticketId, directory) => stageLocalWorkspaceFiles(store, trigger, ticketId, directory),
          readySubmissionHint,
          recordIdleStatus: (ticket, assignmentId, endSeq) => this.collabBridge.recordIdleStatus(ticket, assignmentId, endSeq),
          recoverReviewFeedback: (ticketId: string, assignmentId: string, inputId: string) =>
            this.collabBridge.recoverReviewFeedback(ticketId, assignmentId, inputId),
          discardSupersededReminder: (ticketId: string, assignmentId: string, inputId: string, reportId: string) =>
            this.collabBridge.discardSupersededReminder(ticketId, assignmentId, inputId, reportId),
          recoverDraftSubmission: (ticketId, assignmentId, draft) => this.collabBridge.recoverDraftSubmission(ticketId, assignmentId, draft),
          discardSupersededSubmission: (ticketId, assignmentId, inputId) => this.collabBridge.discardSupersededSubmission(ticketId, assignmentId, inputId),
        } : {}),
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        localOnly: machine.localOnly ?? false, settings: () => store.settings(), paused: () => this.paused(),
        threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        deferReadyCompletion: () => defersReadyCompletion(machine.requireCollaboration),
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          this.collabBridge?.recordDomain(event)
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Archive a finished ticket's shared workspace after this transaction commits: one directory serves every
          // ticket, so the next work order must not start on top of this one's drafts.
          if (event.type === 'ticket.ended') this.effects.enqueue('deliver', event.data.ticketId, { ticketId: event.data.ticketId })
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      this.collabBridge = new CollabBridge(ctx, { store, engine, sessions, masterId, requireCollaboration: machine.requireCollaboration ?? false,
        ...(machine.localOnly ? { workerHistory: (id: string) => ctx.agents.get(id as SessionId)?.session.snapshotEvents() } : {}) })
      if (machine.localOnly) this.disposers.push(
        ctx.on('agent/request', async ({ agent }, next) => {
          return localArtifactRequestOptions(this, agent, await next())
        }, { prepend: true }),
        ctx.on('agent/pre-step', async ({ agent }, next) => {
          const decision = await next()
          if (decision.kind !== 'enter' || !agent.id.startsWith('worker-')) return decision
          const guidance = this.collabBridge.checkedEditGuidance(agent.id, agent.session.snapshotEvents(), decision.messages)
          return guidance ? { ...decision, messages: [...decision.messages, guidance] } : decision
        }, { prepend: true }),
        ctx.on('llm/stream', (options, next) => {
          // The Harness has committed this step's inbox by stream dispatch, including a first reminder request.
          if (options.sessionId) this.collabBridge.assertReminderRoute(options.sessionId, options.provider, options.model)
          return next()
        }),
      )
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, collabBridge: this.collabBridge,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult {
    if(this.machine.localOnly&&trigger.source!=='local')throw new Error('Local content mode refuses external sources')
    return this.passes.receive(trigger)
  }
  submitLocal(input: unknown) { return this.submitLocalTask(input) }
  submitDesktopLocal(input: Omit<LocalTaskInput, 'requestId'>, execution?: ToolRunContext) {
    const sessionId = this.desktopSession(execution)
    if (!sessionId || !execution) throw new Error('Submitting a desktop work order requires a current Harness session')
    const requestId = `desktop-${key(JSON.stringify([sessionId, execution.rootCallId, execution.callId]))}`
    return this.submitLocalTask({ ...input, requestId }, sessionId)
  }
  private desktopSession(execution?: ToolRunContext): string | undefined {
    const agent = execution?.agent
    if (!execution?.signal.aborted && agent && agent.id === agent.session.id && this.ctx.agents.get(agent.id) === agent) return agent.id
  }
  private submitLocalTask(input: unknown, desktopSessionId?: string) {
    if (!this.machine.localOnly || !this.configured() || this.closing()) throw new Error('Local task mode unavailable')
    const { trigger, reused, workspaceFiles } = localTaskSubmission(input, this.store, this.machine.webCollaboration === true)
    const result = { triggerId: trigger.id, reused }
    if (reused) {
      if (desktopSessionId && this.desktopInbox?.owner(trigger.id) !== desktopSessionId)
        throw new LocalTaskConflict('Local requestId belongs to a different submission')
      return result
    }
    if (!workspaceFiles && !desktopSessionId) {
      this.receive(trigger)
      return result
    }
    return this.store.atomic(() => {
      const admitted = this.engine.receive(trigger) === 'stored'
      if (desktopSessionId) this.desktopInbox!.bind(trigger.id, desktopSessionId)
      if (workspaceFiles) {
        if (!admitted) throw new LocalTaskConflict('The file task was refused by source policy')
        queueLocalWorkspaceFiles(this.store, trigger.id, workspaceFiles)
      }
      if (admitted) this.store.afterCommit(() => this.passes.request())
      return result
    })
  }
  /**
   * Moves what a finished ticket left in its shared workspace into `delivered/<ticketId>`.
   *
   * Skipped when the deployment isolates tickets (each has its own directory), and when another ticket is still
   * producing files there: those belong to a work order that is not finished. A ticket that merely has not ended — it
   * waits for review, or its worker already reported ready, failed or blocked — holds nothing back, which is what kept
   * an abandoned ticket from ever letting the directory be cleared.
   */
  private deliverWorkspace(ticketId: string): void {
    const ticket = this.store.tickets.get(ticketId)
    const directory = ticket?.execution?.directory
    if (!directory) return
    // Declared artifacts must remain in their authorized workspace for current-revision verification.
    if (localArtifactContract(this.store.triggers.get(ticket.origin.triggerId))) return
    if (directory !== executionRoot(this.store.settings(), this.machine.stateDir)) return
    if (this.store.tickets.list().some(other => stillWriting(other, directory))) return
    const target = join(this.machine.stateDir, 'delivered', ticketId)
    const { files } = archiveWorkspace(directory, target, ticketId, now())
    if (files.length) this.ctx.logger.info('dsh-superagent delivered %d file(s) from %s to %s', files.length, directory, target)
  }
  localDesktopInbox(input: DesktopInboxPage, execution?: ToolRunContext) {
    const sessionId = this.desktopSession(execution)
    if (!sessionId || !this.desktopInbox || this.closing()) throw new Error('Reading a desktop inbox requires its current Harness session')
    const page = this.desktopInbox.page(sessionId, input)
    return { nextBeforeSeq: page.nextBeforeSeq, items: page.items.map(({ seq, triggerId }) => {
      const ticket = this.ticketByTrigger(triggerId)
      const title = this.store.triggers.get(triggerId)?.text.slice(0, 120) ?? null
      if (ticket && !this.desktopMayRead(ticket, sessionId))
        return { seq, triggerId, ticketId: null, title, state: 'unavailable', outcome: null }
      return { seq, triggerId, ticketId: ticket?.id ?? null, title: ticket?.title ?? title,
        state: ticket ? (ticket.ended ? 'ended' : 'running') : this.localIntakeState(triggerId), outcome: ticket?.ended?.outcome ?? null }
    }) }
  }
  private desktopMayRead(ticket: Ticket, sessionId?: string): boolean {
    const inbox = this.desktopInbox
    if (!inbox) return true
    if (!ticket.origin) return false
    const origins = new Set([ticket.origin.triggerId, ...ticket.origin.triggerIds])
    const owners = new Set(Array.from(origins, triggerId => inbox.owner(triggerId)))
    // A grouped ticket can expose every origin. A mix of owned and unbound origins has no common authorization.
    return owners.size === 1 && (owners.has(sessionId) || owners.has(undefined))
  }
  /** Status and verified delivery for one local work order, with an optional bounded wait. */
  async localTicketView(input: { ticketId?: string, triggerId?: string, waitMs?: number }, execution?: ToolRunContext) {
    const waitMs = Number.isFinite(input.waitMs) ? Math.max(0, Math.min(input.waitMs!, MAX_STATUS_WAIT_MS)) : 0
    const deadline = Date.now() + waitMs
    const signal = execution ? AbortSignal.any([this.lifetime, execution.signal]) : this.lifetime
    const sessionId = this.desktopInbox && this.desktopSession(execution)
    const owner = input.triggerId ? this.desktopInbox?.owner(input.triggerId) : undefined
    if (owner !== undefined && owner !== sessionId) return { found: false, state: 'not_found' as const }
    let ticketId = input.ticketId
    for (;;) {
      if (this.closing() || signal.aborted) return { found: false, state: 'unavailable' as const }
      const ticket = (ticketId ? this.store.tickets.get(ticketId) : undefined)
        ?? (input.triggerId ? this.ticketByTrigger(input.triggerId) : undefined)
      const remainingMs = deadline - Date.now()
      if (ticket) {
        if (!this.desktopMayRead(ticket, sessionId)) return { found: false, state: 'not_found' as const }
        ticketId = ticket.id
        const delivery = ticket.ended?.outcome === 'completed' ? this.localDeliveryState(ticket.id) : { pending: false }
        if ((ticket.ended && !delivery.pending) || remainingMs <= 0) return this.ticketView(ticket, delivery)
      } else {
        const triggerId = input.triggerId
        if (!triggerId || this.store.triggers.get(triggerId)?.source !== 'local') return { found: false, state: 'not_found' as const }
        const state = this.localIntakeState(triggerId)
        if (state !== 'queued' || remainingMs <= 0) return { found: false, state, triggerId }
      }
      try { await delay(Math.min(STATUS_POLL_MS, remainingMs), undefined, { signal }) }
      catch (error) {
        if (signal.aborted) return { found: false, state: 'unavailable' as const }
        throw error
      }
    }
  }
  private localIntakeState(triggerId: string): 'queued' | 'filtered' | 'ignored' {
    const disposition = this.store.triggers.disposition(triggerId)
    if (disposition?.filtered) return 'filtered'
    if (disposition?.decisionId && this.store.decisions.get(disposition.decisionId)?.kind === 'ignore') return 'ignored'
    return 'queued'
  }
  private ticketByTrigger(triggerId: string): Ticket | undefined {
    const row = this.store.db.prepare(`SELECT id FROM ticket WHERE EXISTS (
      SELECT 1 FROM json_each(ticket.value, '$.origin.triggerIds') WHERE value = ?
    ) ORDER BY rowid DESC LIMIT 1`).get(triggerId)
    return typeof row?.id === 'string' ? this.store.tickets.get(row.id) : undefined
  }
  private localDeliveryState(ticketId: string): LocalDeliveryState {
    // Do not open the collaboration database or touch artifact bytes while waiting for the host outbox.
    const row = this.store.db.prepare(`SELECT
      EXISTS(SELECT 1 FROM effect WHERE kind='deliver' AND key=?) AS archiving,
      (SELECT receipt.value ->> '$.status' FROM collab_bridge_events event
         JOIN collab_bridge_local_replies link ON link.report_id=event.id
         JOIN outbox receipt ON receipt.id=link.reply_id
         WHERE event.ticket_id=? AND receipt.value ->> '$.ticketId'=event.ticket_id
           AND receipt.value ->> '$.kind'='reply' AND receipt.value ->> '$.channel.source'='local'
           AND event.seq=(SELECT MAX(seq) FROM collab_bridge_events WHERE ticket_id=event.ticket_id)
         LIMIT 1) AS replyStatus`).get(ticketId, ticketId)
    return { pending: row?.archiving === 1 || row?.replyStatus === 'pending', dropped: row?.replyStatus === 'dropped' }
  }
  private ticketView(ticket: Ticket, delivery: LocalDeliveryState) {
    const assignment = ticket.assignments.at(-1)
    const report = assignment?.report
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    const contract = localArtifactContract(origin)
    const artifact = contract ? localArtifactDownloadView(this.collabBridge, ticket.id) : undefined
    const replyId = ticket.ended ? (contract ? artifact?.issuedReplyId : this.collabBridge.currentIssuedLocalReplyId(ticket)) : undefined
    const receipt = replyId ? this.store.receipts.get(replyId) : undefined
    const deliveryReceipt = receipt?.status === 'sent' && receipt.kind === 'reply' && receipt.ticketId === ticket.id &&
      origin?.channel && isDeepStrictEqual(receipt.channel, origin.channel)
      ? { replyId: receipt.id, status: receipt.status, text: receipt.text } : null
    return {
      found: true,
      ticketId: ticket.id,
      triggerId: ticket.origin.triggerId,
      state: ticket.ended ? 'ended' : 'running',
      ended: ticket.ended ?? null,
      assignment: assignment ? { state: assignment.state, reportState: report?.state ?? null,
        summary: typeof report?.summary === 'string' ? report.summary.slice(0, SUMMARY_CHARS) : null } : null,
      workspace: ticket.execution?.directory ?? null,
      artifactWorkspace: artifact?.artifactWorkspace ?? null,
      deliveryPending: delivery.pending,
      deliveryStatus: deliveryReceipt ? 'sent' : delivery.pending ? 'pending' : delivery.dropped ? 'dropped' : 'unverified',
      deliveryReceipt,
      delivered: contract ? (deliveryReceipt && artifact ? { directory: artifact.artifactWorkspace.directory,
        files: artifact.artifactWorkspace.outputs.flatMap(file => file.status === 'delivered' ? [{ path: file.path, bytes: file.bytes, sha256: file.sha256 }] : []) } : null)
        : ticket.ended ? deliveredFiles(this.machine.stateDir, ticket.id) ?? null : null,
      usage: ticketUsage(this.machine.stateDir, ticket.id) ?? null,
    }
  }
  /** Waits for the ticket a just-submitted trigger becomes. Reception stores the trigger; a later pass turns it into a ticket. */
  async ticketForTrigger(triggerId: string, execution?: ToolRunContext): Promise<Ticket | undefined> {
    const sessionId = this.desktopInbox && this.desktopSession(execution)
    const owner = this.desktopInbox?.owner(triggerId)
    if (owner !== undefined && owner !== sessionId) return undefined
    for (let attempt = 0; ; attempt++) {
      if (this.closing() || execution?.signal.aborted) return undefined
      const found = this.ticketByTrigger(triggerId)
      if (found) return this.desktopMayRead(found, sessionId) ? found : undefined
      if (attempt >= 20) return undefined
      await this.pump()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  appendLocal(ticketId: string, input: unknown) {
    if (!this.machine.localOnly || !this.configured() || this.closing()) throw new Error('Local task mode unavailable')
    const appended = this.store.atomic(() => {
      const trigger = localAppendTrigger(ticketId, input, this.store,
        (ticket, replyId) => this.collabBridge.isCurrentIssuedLocalReply(ticket, replyId))
      const prior = this.store.triggers.get(trigger.id)
      if (prior && this.store.triggers.disposition(prior.id)?.filtered ||
          !prior && this.engine.receive(trigger) !== 'stored') return
      return { triggerId: trigger.id, reused: !!prior }
    })
    if (!appended) throw new LocalTaskConflict('Local follow-up was refused by source policy')
    if (!appended.reused) this.passes.request()
    return appended
  }
  localTasks() {
    if (!this.machine.localOnly) throw new Error('Local task mode unavailable')
    const tickets = this.collabBridge.snapshot().tickets.map(row => {
      const artifact = localArtifactDownloadView(this.collabBridge, row.ticket.id)
      const issuedReplyId = artifact ? artifact.issuedReplyId : this.collabBridge.currentIssuedLocalReplyId(row.ticket)
      const projected = issuedReplyId ? { ...row, issuedReplyId } : row
      if (!artifact) return projected
      const recovery = artifactRecovery(row.ticket)
      return { ...projected, artifactWorkspace: artifact.artifactWorkspace,
        ...(recovery ? { artifactRecovery: recovery } : {}) }
    })
    return { masterSessionId: this.masterId, tickets,
      ...(this.machine.webCollaboration === true ? { webConsultationProtocol: WEB_CONSULTATION_PROTOCOL } : {}),
      replies: this.store.db.prepare('SELECT value FROM collab_local_replies ORDER BY rowid DESC LIMIT 100').all().map(row => {
        const reply=JSON.parse(String(row.value)) as {id:string};return {...reply,status:this.store.replyStatus(reply.id)??'unknown'}
      }) }
  }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    if (this.machine.localOnly) this.disposers.push(installReviewRecovery(this.ctx, {
      masterId: this.masterId, store: this.store, bridge: this.collabBridge, effects: this.effects, sessions: this.sessions,
      closing: () => this.closing(), paused: () => this.paused(),
    }))
    // One directory serves every ticket unless the deployment isolates them, so a finished ticket's files are moved
    // into `delivered/<ticketId>`: the next work order starts in an empty shared directory, and nothing is deleted.
    this.effects.handle('deliver', async ({ ticketId }) => { this.deliverWorkspace(ticketId) }, { ordered: true, quiet: true })
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      submitLocal: input => this.submitLocal(input), appendLocal: (id, input) => this.appendLocal(id, input), localTasks: () => this.localTasks(),
      downloadLocalArtifact: (id, path, allowDraft, sha256) => downloadLocalArtifact(this.collabBridge, id, path, allowDraft, sha256),
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.collabBridge.close()
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
