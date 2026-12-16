import { TOOL_DESCRIPTIONS } from "./text-assets.js";
import { historyScope } from "./superagent-history.js";
import { Service } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { z } from "zod";
import { getEncoding } from "js-tiktoken";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CollaborationStore } from "./store.js";
import { ARTIFACT_DELEGATION_LIMITS, CollaborationManager, SECTION_DELEGATION_LIMITS } from "./manager.js";
import { publishSchema } from "./publish-schema.js";
import { createDshBackend, normalizeDshUsage } from "./dsh-adapter.js";
import { registerHttp } from "./http.js";
import { StreamUsageLifecycle } from "./stream-lifecycle.js";
import { cacheRequestSettings, observeCacheReadDrop } from "./cache-read-audit.js";
import { requestAccountingContext, requestTokenAdmission, withSharedCoordinatorAccounting } from "./accounting.js";
import { captureUsagePricing, usagePriceCatalog } from "./cost.js";
import { ReviewPriceCatalog } from "./review/pricing.js";
import { loadRegistry } from "./load-registry.js";
import { projectBridgeReport } from "./bridge-projection.js";
import { computationSchema } from "./computation-schema.js";
import { loadEncodingEvidence } from "./load-encoding-policy.js";
import { TASK_TYPES } from "./encoding-policy.js";
import { ToolEventIndex } from "./tool-event-index.js";
import { LocalWorkspace } from "./local-workspace.js";
import { ReviewWorkspace } from "./review-workspace.js";
import { connectSuperagent } from "./superagent-integration.js";
import { InputDelivery } from "./input-delivery.js";
import { concludeSubmitted } from "./turn-completion.js";
import { readTaskEvidence } from "./evidence-page.js";
import { statusView } from "./status-view.js";
import { projectEvidenceRead } from "./evidence-reuse.js";
import { issuedObservationRun, readToolObservation } from "./tool-observation.js";
import { syncHostQuestions, installBlockingAttention } from './hud-host.js';
import { createTaskReuseCsvExecutor } from './task-reuse-csv.js';
import { csvWorkflowSchema, csvWorkflowToolDefinition, csvChildWorkflowSchema, csvChildWorkflowToolDefinition, createCsvWorkflowHandler } from './csv-workflow-tool.js';

export const name = "dsh-collab";
export const inject = [
  "agents",
  "tools",
  "systemPrompt",
  "llm",
  "sessionPersistence",
  "subagents",
  "webServer",
  "connection",
  "sessionProjections",
  "userQuestions",
];
export const Config = Schema.object({
  stateDir: Schema.string().default("./.dsh-collab"),
  maxActiveChildren: Schema.natural().min(1).max(8).default(2),
  maxRunTokens: Schema.natural().min(1000).default(200000),
  maxOutputTokens: Schema.natural().min(128).default(16384),
  localTaskMaxOutputTokens: Schema.natural().min(128).default(4096),
  localTaskMaxRunTokens: Schema.natural().default(0),
  childPreset: Schema.string().default("standard"),
  childReasoningEffort: Schema.string().default(""),
  bridgeProjection: Schema.boolean().default(true),
  explicitEvidenceRefs: Schema.boolean().default(false),
  groupSectionResults: Schema.boolean().default(false),
  groupChildResults: Schema.boolean().default(false),
  allowPaidManagedChildren: Schema.boolean().default(false),
  /** Let implementer/tester children run together; only safe when each owns different files. */
  parallelWriters: Schema.boolean().default(false),
  localChildModel: Schema.union([
    Schema.object({
      baseURL: Schema.string().required(),
      model: Schema.string().required(),
      apiKey: Schema.string(),
    }),
    Schema.const(null),
  ]).default(null),
  protocolFile: Schema.string().default(""),
  encodingEvidenceFile: Schema.string().default(""),
  moneyPolicyFile: Schema.string().default(""),
  usagePriceFile: Schema.string().default(""),
  csvWorkspace: Schema.string().default(""),
  csvEngine: Schema.string().default(""),
  csvPython: Schema.string().default("python"),
  csvDefaultEnabled: Schema.boolean().default(false),
  webCollaboration: Schema.boolean().default(false),
  minEvidenceSamples: Schema.natural().min(5).default(5),
  reviewProvider: Schema.string().default(""),
  reviewModel: Schema.string().default(""),
  reviewReasoningEffort: Schema.string().default(""),
  reviewMaxRunTokens: Schema.natural().default(0),
  reviewMaxOutputTokens: Schema.natural().min(64).max(32768).default(16384),
  reviewPreviewTtlMs: Schema.natural().min(1000).default(600000),
  reviewPressureCooldownMs: Schema.natural().min(1).default(60000),
  reviewPressureMaxWaitMs: Schema.natural().default(30000),
  reviewMaxConcurrentCalls: Schema.natural().min(1).max(8).default(2),
});

class CollabService extends Service {
  constructor(ctx, manager) {
    super(ctx, "collab");
    this.manager = manager;
  }
}
const objectOutput = {
  schema: { type: "object", additionalProperties: true },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
};
const jsonValue = z.json();
const reviewBranchText = z.string().max(24000);
const reviewTaskSchema = z.object({
  summary: z.string().trim().min(1).max(16000).describe("The goal / question shared by both branches."),
  shared: z.string().max(16000).optional().describe("Rules or context both branches must follow."),
  left: reviewBranchText.optional().describe("Left (L) branch or the only source for solo review."),
  right: reviewBranchText.optional().describe("Right (R) branch. Supply together with left for pair review."),
  structured: z.boolean().default(false).describe("Require each reader to return {answer, check, exceptions} JSON."),
  incremental: z.boolean().default(false).describe("After an accepted revision, omit unchanged approved branch sources from the main review when that reduces bytes."),
  directKeys: z.array(z.enum(["L", "R"])).min(1).max(2).optional().describe("Pair + structured only: copy these approved reader fields verbatim into the final JSON object."),
  reuse: z.boolean().default(true).describe("Reuse verified accepted branches when their exact source and reader settings match."),
  serial: z.boolean().default(false).describe("Run reader calls one at a time and stop on the first failure."),
}).strict();
const reviewPreviewSchema = z.object({
  workspace: z.string().min(1).max(80),
  run: z.string().min(1).max(80),
  task: reviewTaskSchema,
  mode: z.enum(["auto", "solo", "pair"]).default("auto"),
}).strict();
const reviewResumeSchema = z.object({
  workspace: z.string().min(1).max(80),
  run: z.string().min(1).max(80),
  task: reviewTaskSchema.optional(),
  mode: z.enum(["auto", "solo", "pair"]).optional(),
  ticket: z.string().min(1).max(120).optional(),
}).strict();
const reviewConfirmSchema = z.object({
  ticket: z.string().min(1).max(120),
  mode: z.enum(["solo", "pair"]).optional(),
  maxTurns: z.number().int().min(0).max(3).optional(),
  acceptUnknown: z.boolean().optional().describe("Set true only after reviewing unknown prior usage, to authorize retrying a step whose earlier call started without a recorded completion."),
}).strict();

export async function apply(ctx, rawConfig = {}) {
  const config = {
    stateDir: "./.dsh-collab",
    maxActiveChildren: 2,
    maxRunTokens: 200000,
    maxOutputTokens: 16384,
    childPreset: "standard",
    childReasoningEffort: "",
    bridgeProjection: true,
    allowPaidManagedChildren: false,
    encodingEvidenceFile: "",
    minEvidenceSamples: 5,
    reviewProvider: "",
    reviewModel: "",
    reviewReasoningEffort: "",
    reviewMaxRunTokens: 0,
    reviewMaxOutputTokens: 16384,
    reviewPreviewTtlMs: 600000,
    reviewPressureCooldownMs: 60000,
    reviewPressureMaxWaitMs: 30000,
    reviewMaxConcurrentCalls: 2,
    ...rawConfig,
  };
  const store = new CollaborationStore({ stateDir: resolve(config.stateDir) });
  const encoding = getEncoding("o200k_base");
  const countTokens = (text) => encoding.encode(text).length;
  let registry, qualityEvidence, moneyPolicy, usagePrices;
  try {
    registry = loadRegistry(
      store,
      config.protocolFile ? resolve(config.protocolFile) : null,
    );
    qualityEvidence = loadEncodingEvidence(
      config.encodingEvidenceFile ? resolve(config.encodingEvidenceFile) : null,
    );
    moneyPolicy = config.moneyPolicyFile ? JSON.parse(readFileSync(resolve(config.moneyPolicyFile), 'utf8')) : null;
    const usagePriceFile = config.usagePriceFile || process.env.DSH_LLSA_USAGE_PRICES;
    // Explicit operator prices win; otherwise the known DeepSeek peak/off-peak
    // schedule from the local usage plugin fills review and request pricing.
    usagePrices = new ReviewPriceCatalog({
      configured: usagePriceFile ? usagePriceCatalog(JSON.parse(readFileSync(resolve(usagePriceFile), 'utf8'))) : undefined,
    });
  } catch (error) {
    store.close();
    throw error;
  }
  let manager;
  const csvWorkspace = config.csvWorkspace ? resolve(config.csvWorkspace) : null;
  const csvExecutor = csvWorkspace && config.csvEngine ? createTaskReuseCsvExecutor({
    enginePath: resolve(config.csvEngine), python: config.csvPython ?? "python", scratchDir: resolve(config.stateDir, "csv-work"),
  }) : undefined;
  try { manager = new CollaborationManager({
    store,
    registry,
    countTokens,
    counterName: "o200k_base estimate; not DeepSeek billing",
    maxActiveChildren: config.maxActiveChildren,
    maxRunTokens: config.maxRunTokens,
    maxOutputTokens: config.maxOutputTokens,
    qualityEvidence,
    minEvidenceSamples: config.minEvidenceSamples,
    explicitEvidenceRefs: config.explicitEvidenceRefs ?? false,
    groupSectionResults: config.groupSectionResults ?? false,
    groupChildResults: config.groupChildResults ?? false,
    allowPaidManagedChildren: config.allowPaidManagedChildren === true,
    parallelWriters: config.parallelWriters === true,
    moneyPolicy,
    csvExecutor,
    csvDefaultEnabled: config.csvDefaultEnabled,
    webCollaboration: config.webCollaboration,
  }); } catch (error) { store.close(); throw error; }
  let backend;
  try { backend = createDshBackend(ctx, manager, config); }
  catch (error) { store.close(); throw error; }
  manager.backend = backend;
  const localWorkspace = new LocalWorkspace({ manager, ctx,
    maxRunTokens: config.localTaskMaxRunTokens ?? 0,
    maxOutputTokens: Math.min(config.localTaskMaxOutputTokens ?? 4096, config.maxOutputTokens ?? 4096) });
  manager.localWorkspace = localWorkspace;
  let reviewHostModel;
  try {
    const defaultModel = ctx.get?.("agentDefaultModel") ?? ctx.agentDefaultModel;
    reviewHostModel = defaultModel?.currentSelection?.();
  } catch { reviewHostModel = undefined; }
  const reviewWorkspace = new ReviewWorkspace({ store, llm: ctx.llm, countTokens, priceCatalog: usagePrices,
    manager, defaults: reviewHostModel,
    config: {
      provider: config.reviewProvider, model: config.reviewModel,
      reasoningEffort: config.reviewReasoningEffort, maxOutputTokens: config.reviewMaxOutputTokens,
      maxRunTokens: config.reviewMaxRunTokens,
      previewTtlMs: config.reviewPreviewTtlMs, pressureCooldownMs: config.reviewPressureCooldownMs,
      pressureMaxWaitMs: config.reviewPressureMaxWaitMs, defaultConcurrency: config.reviewMaxConcurrentCalls,
    } });
  manager.reviewWorkspace = reviewWorkspace;
  new CollabService(ctx, manager);
  const registrations = new Map();
  let closed = false,
    storeClosed = false,
    superagentIntegration;
  const toolIndex = new ToolEventIndex();
  const advisoryCalls = new WeakMap();
  const markAdvisoryCall = (session, callId) => {
    if (!callId) return;
    let calls = advisoryCalls.get(session);
    if (!calls) advisoryCalls.set(session, calls = new Set());
    calls.add(callId);
  };
  const streams = new StreamUsageLifecycle({
    recordUsage: (row) => {
      const receipt = store.recordUsage(row);
      try { observeCacheReadDrop(store, receipt); }
      catch (error) { manager.lastError = String(error); }
    },
    releaseCall: (id) => manager.releaseCall(id),
    normalizeUsage: normalizeDshUsage,
  });

  const ensureRun = (agent) => {
    const threadTitle=ctx.sessionProjections.snapshot(agent.session,['title']).values.title;
    const child = manager.binding(agent.id);
    if (child?.parentId) return child;
    const bridge = manager.bridge;
    if (bridge) {
      const snapshot = bridge.snapshot();
      if (snapshot.masterSessionId === agent.id) {
        if (superagentIntegration?.bindCoordinator)
          return superagentIntegration.bindCoordinator(agent.id) ?? manager.bindRoot(agent.id, { threadTitle });
        return manager.bindRoot(agent.id, {
          runId: `super-master-${agent.id}`,
          title: "Superagent orchestrator",
        });
      }
      const row = snapshot.tickets.find((x) => x.workerSessionId === agent.id);
      if (row?.assignmentId)
        return manager.bindRoot(agent.id, {
          runId: `super-${row.ticket.id}-${row.assignmentId}`,
          ticketId: row.ticket.id,
          assignmentId: row.assignmentId,
          title: row.ticket.title,
          assignmentTitle: row.ticket.execution?.name || row.ticket.title,
          threadTitle,
          ...bridge.displayTitles?.(row.ticket.id),
        });
    }
    return manager.bindRoot(agent.id,{threadTitle});
  };
  const runCsvWorkflow = csvExecutor && createCsvWorkflowHandler({ manager, csvWorkspace });
  const install = (agent) => {
    if (registrations.has(agent) || closed) return;
    const disposers = [];
    if (manager.isArtifactChild(agent.id) && typeof agent.ctx.tools.restrict === 'function') {
      // These workers stage text through their scoped Collab tool, never through inherited workspace tools.
      disposers.push(agent.ctx.tools.restrict({ allow: [] }));
    }

    const register = (toolName, description, schema, execute) =>
      disposers.push(
        agent.ctx.tools.register(
          {
            name: toolName,
            description,
            parameters: z.toJSONSchema(schema),
            output: objectOutput,
            execute: async (args, exec) => {
              if (closed) throw new Error("Collaboration plugin is closing");
              if (exec.agent && exec.agent !== agent)
                throw new Error("Agent binding mismatch");
              ensureRun(agent);
              return execute(schema.parse(args), exec);
            },
          },
          {
            when: () => !closed && manager.isToolAvailable(agent.id, toolName),
          },
        ),
      );
    register(
      "collab_status",
      TOOL_DESCRIPTIONS.collab_status,
      z.object({
        ticketId: z.string().min(1).max(100).optional()
          .describe("Request the status of this specific authorized native ticket."),
        ifRevision: z.string().regex(/^[a-f0-9]{24}$/u).optional()
          .describe("Use a revision returned for the same scope only if you have the prior status. A matching revision can return unchanged. Omit this to read usage and full status."),
      }).strict(),
      (args) => statusView(manager, agent.id, ensureRun(agent).runId, args),
    );
    register(
      "collab_delegate",
      TOOL_DESCRIPTIONS.collab_delegate,
      z
        .object({
          objective: z.string().min(1).max(20000),
          taskType: z
            .enum(TASK_TYPES)
            .optional()
            .describe(
              "Encoding task class only; never evidence of correctness.",
            ),
          role: z
            .enum(["researcher", "reviewer", "implementer", "tester"])
            .default("researcher"),
          dependsOn: z.array(z.string()).default([]).describe('These work items must be parent-accepted before this child starts. A reviewer needed to decide acceptance must instead read result inputRefs without that acceptance dependency.'),
          acceptance: z.array(z.string()).default([]),
          inputRefs: z.array(z.string()).default([]),
          evidenceScope: z.enum(['run', 'assigned']).optional()
            .describe('Omit this (and inputRefs) when the objective already contains the material inline. assigned is only for branches that cite explicit artifact refs in inputRefs; use run for normal independent branches.'),
          workItemId: z.string().optional(),
          retryOf: z.string().optional(),
          computation: computationSchema.optional(),
          completionMode: z.enum(["host", "model-copy"]).optional(),
        })
        .strict(),
      (args) => manager.delegate(agent, args),
    );
    const sectionLimits = SECTION_DELEGATION_LIMITS;
    const artifactLimits = ARTIFACT_DELEGATION_LIMITS;
    register(
      "collab_delegate_sections",
      "Batch independent Markdown sections or declared text output files. For input sections supply sections and one shared objective; a lookup can compute exact structured rows without a model. For output files supply outputs with one predeclared path and focused objective per child. Use the current input handle and only relevant evidence references. Paid children require explicit host opt-in. Receive one result batch and use collab_accept_sections to approve its submitted results. Optional review binds each submitted result to an independent host-run LeanLink review against its assigned source: preview picks the route for free, confirm runs it before delivery, and only reviewed (deliverable) results can be accepted. Reviewing retries reuse accepted branches whose exact source/candidate did not change.",
      z.object({
        input: z.string().regex(/^input:[a-f0-9]{16,64}$/u).describe("Current complete input handle from the worker context."),
        sections: z.array(z.string().min(1).max(sectionLimits.selector)).min(1).max(sectionLimits.sections)
          .optional().describe("For input-section work only: section IDs such as s1 and s2, or unique exact titles."),
        objective: z.string().min(1).max(sectionLimits.objective)
          .optional().describe(`For input-section work only: one shared task for every section, up to ${sectionLimits.objective} characters.`),
        outputs: z.array(z.object({
          path: z.string().min(1).max(artifactLimits.path),
          objective: z.string().trim().min(1).max(sectionLimits.objective),
          inputRefs: z.array(z.string().min(1).max(72)).max(artifactLimits.inputRefs).default([]),
          retryOf: z.string().min(1).max(100).optional(),
        }).strict()).min(1).max(artifactLimits.outputs).optional()
          .describe("For declared text output work only. Each path has one owner. Approving a staged draft applies it to its declared workspace file. Retry an isolated failed or rejected file using retryOf inside that output."),
        rules: z.array(z.string().min(1).max(sectionLimits.rule)).max(sectionLimits.rules).default([])
          .describe(`Up to ${sectionLimits.rules} shared requirements, each at most ${sectionLimits.rule} characters. Include exact match conditions or output fields once.`),
        lookup: z.object({
          filters: z.array(z.object({
            field: z.string().min(1).max(96),
            equals: z.string().max(256),
          }).strict()).min(1).max(12).describe("Exact cell equality conditions, applied together."),
          fields: z.array(z.object({
            field: z.string().min(1).max(96),
            as: z.string().min(1).max(96).optional(),
            type: z.enum(["text", "integer"]),
          }).strict()).min(1).max(24).describe("Result columns; use text for identifiers with leading zeros."),
          sectionField: z.string().min(1).max(96).optional().describe("Result key for the exact section title when requested."),
        }).strict().optional().describe("Select exactly one matching row in every section from tables sharing a header. Provide only when the user's rule fits this operation."),
        retries: z.array(z.object({
          section: z.string().min(1).max(sectionLimits.selector),
          workItemId: z.string().min(1).max(100),
        }).strict()).max(sectionLimits.sections).optional()
          .describe("For failed or outdated section work, pair each affected current section with its old work item ID."),
        review: z.object({
          mode: z.enum(["auto", "solo", "pair"]).default("auto").describe("auto compares costs when accepted branches are reusable; cold start stays solo."),
          structured: z.boolean().default(false).describe("Require readers to return {answer, check, exceptions} JSON."),
          incremental: z.boolean().default(false).describe("Omit unchanged approved branches from the main review after a revision."),
          directKeys: z.array(z.enum(["L", "R"])).min(1).max(2).optional().describe("Pair + structured only: copy approved reader fields verbatim into the final JSON."),
          reuse: z.boolean().default(true).describe("Reuse verified accepted reader branches with identical source and settings."),
          acceptUnknown: z.boolean().default(false).describe("Retry a review whose earlier call may have been billed without a recorded completion. Use only after confirming that risk."),
        }).strict().optional().describe("Opt in to a host-managed independent review of every submitted item in this batch. Omit on a retry to inherit the previous item's review binding."),
      }).strict().refine(args => args.outputs
        ? args.sections === undefined && args.objective === undefined && args.lookup === undefined && args.retries === undefined
        : args.sections !== undefined && args.objective !== undefined,
      { message: "Choose outputs or the sections + objective form. lookup and retries apply only to input sections." }),
      async (args, execution) => {
        const options = { signal: execution.signal };
        const result = args.outputs ? await manager.delegateArtifacts(agent, args, options)
          : await manager.delegateSections(agent, args, options);
        if (result.waiting === true) execution.concludeTurn?.();
        return result;
      },
    );
    const childCsv = Boolean(manager.binding(agent.id)?.parentId);
    if (csvExecutor) register(
      "collab_csv_workflow",
      childCsv ? csvChildWorkflowToolDefinition.description : csvWorkflowToolDefinition.description,
      childCsv ? csvChildWorkflowSchema : csvWorkflowSchema,
      (args, execution) => runCsvWorkflow(agent, args, execution),
    );
    register(
      "collab_delegate_task",
      "Delegate execution or independent verification of the current versioned task once. Choose reviewer for checking, implementer for changes, researcher for analysis. The host delivers the result automatically. Inspect and assess it, then report your verified result. Use retryOf only after failure or updated inputs, and collab_delegate only for a genuinely distinct subtask.",
      z.object({
        role: z.enum(["researcher", "reviewer", "implementer", "tester"]).default("researcher"),
        retryOf: z.string().optional(),
      }).strict(),
      (args) => manager.delegate(agent, { ...args, wholeTask: true }),
    );
    register(
      "collab_compute",
      TOOL_DESCRIPTIONS.collab_compute,
      z.object({}).strict(),
      () => manager.compute(agent.id, {}),
    );
    register(
      "collab_complete_computation",
      TOOL_DESCRIPTIONS.collab_complete_computation,
      z.object({ stepId: z.string().min(1).optional(), checkpointStepId: z.string().min(1).optional() }).strict(),
      (args, execution) => concludeSubmitted(manager.completeComputation(agent.id, args), true, execution, !!manager.binding(agent.id)?.parentId),
    );
    register(
      "collab_publish",
      TOOL_DESCRIPTIONS.collab_publish +
        (config.explicitEvidenceRefs
          ? " parents contains existing eventId values only, never stepId, workItemId or artifact refs; omit if no causal event is needed."
          : ""),
      publishSchema,
      (args, execution) => {
        execution.signal?.throwIfAborted();
        const child = !!manager.binding(agent.id)?.parentId;
        const terminal = child || (args.final && localWorkspace.readyToFinish(agent.id));
        const result = manager.publish(agent.id, args, execution.callId);
        if (child && result.validation === 'artifact_checks_failed' && result.retry === false) execution.concludeTurn?.();
        return concludeSubmitted(result, args.final, execution, terminal);
      },
    );
    register(
      "collab_send",
      TOOL_DESCRIPTIONS.collab_send,
      z
        .object({
          targetId: z.string(),
          result: jsonValue,
          stepId: z.string().optional(),
          taskType: z.enum(TASK_TYPES).default("generic"),
        })
        .strict(),
      (args) => manager.send(agent.id, args),
    );
    register(
      "collab_history",
      TOOL_DESCRIPTIONS.collab_history +
        (config.explicitEvidenceRefs
          ? " For a delivered child result use its stepId, attemptId and eventId. workItemId is not a stepId. Read history for missing detail or an explicit historical verification request. When the user requires a history-tool check, inspect the returned saved record before acceptance even if the delivered result is available."
          : ""),
      z
        .object({
          stepId: z.string().optional(),
          ticketId: z.string().optional(),
          assignmentId: z.string().optional(),
          attemptId: z.string().optional(),
          eventId: z.string().optional(),
          asOfSeq: z.number().int().nonnegative().optional(),
        })
        .strict()
        .refine(
          (x) => !!x.stepId || !!x.eventId,
          "stepId or eventId is required",
        ),
      (args) => {
        ensureRun(agent);
        const { runId, stepId } = historyScope(manager, agent.id, args);
        const { ticketId, assignmentId, stepId: unused, ...opts } = args;
        return manager.inspect(runId, stepId, opts, agent.id);
      },
    );
    register(
      "collab_read_evidence",
      TOOL_DESCRIPTIONS.collab_read_evidence,
      z
        .object({
          ref: z.string(),
          ticketId: z.string().optional(),
          assignmentId: z.string().optional(),
          start: z.number().int().nonnegative().default(0),
          bytes: z.number().int().min(1).max(64000).default(8000),
          contains: z.string().trim().min(1).max(160).optional(),
          mode: z.enum(['auto', 'page']).default('auto'),
          ifNoneMatch: z.string().regex(/^ev1:[a-f0-9]{64}$/).optional(),
          jsonPointer: z.string().max(512).optional().describe('For obs: only. Select a JSON string field before paging or matching lines.'),
          historical: z.literal(true).optional().describe('For a coordinator historical source hint only: read archived document text with its original ticketId and assignmentId. It is not current verification.'),
        })
        .strict(),
      (args, exec) => {
        const observation = args.ref.startsWith("obs:");
        const implicitRun = observation && !args.historical && args.ticketId === undefined && args.assignmentId === undefined
          ? issuedObservationRun(manager, args.ref) : undefined;
        const runId = implicitRun ?? historyScope(manager, agent.id, args).runId;
        if (observation) {
          const result = readToolObservation(manager, runId, agent.id, args);
          return projectEvidenceRead(result, { runId, args, countTokens });
        }
        if (args.jsonPointer !== undefined) throw new Error("jsonPointer requires an obs: reference.");
        if (args.historical !== undefined) throw new Error("historical requires an obs: reference.");
        if (manager.isWebAdviceArtifact(runId, args.ref)) markAdvisoryCall(agent.session, exec.callId);
        let result;
        if (args.contains) {
          const meta = manager.readArtifact(runId, args.ref, { start: 0, end: 0 }, agent.id);
          result = readTaskEvidence(manager, runId, { label: args.ref, bytes: meta.totalBytes }, args, agent.id);
        } else result = readTaskEvidence(manager, runId, null, args, agent.id);
        return projectEvidenceRead(result, { runId, args, countTokens });
      },
    );
    if (config.webCollaboration) register(
      "collab_consult_web",
      "Ask one narrow question about a rule or uncertainty after selecting relevant source facts. Include only the minimum information authorized for the web advisor. Treat markdownPreview as unverified advice and verify against the original evidence before publishing. If needed, use collab_read_evidence with artifactRef and nextStart for the remainder.",
      z.object({ question: z.string().trim().min(1).max(1024) }).strict(),
      ({ question }, exec) => {
        markAdvisoryCall(agent.session, exec.callId);
        return manager.consultWeb(agent.id, question, {
          signal: exec.signal,
          assertSession: () => superagentIntegration?.assertSession(agent.id),
        });
      },
    );
    register(
      "collab_accept",
      TOOL_DESCRIPTIONS.collab_accept +
        (config.explicitEvidenceRefs
          ? " evidenceRefs accepts artifact sha256 refs from the delivered evidenceRefs field; workItemId and eventId are not artifact refs. An empty array is allowed."
          : ""),
      z
        .object({
          workItemId: z.string(),
          accepted: z.boolean().describe('True only if the submitted result passes your checks. False if you found an error, even if the work finished.'),
          reason: z.string().min(1).describe('State the checks performed or the specific error requiring correction.'),
          evidenceRefs: z.array(z.string()).default([]),
          discard: z.boolean().default(false).describe('With accepted=false, set only to close an unused supplemental review after accepting the whole-task result. Do not use a discarded result as evidence.'),
        })
        .strict(),
      (args) => manager.accept(agent.id, args),
    );
    register(
      "collab_accept_sections",
      "Review submitted results from a delivered batch using its batchId and short selectors (s1, s2) or workItemId and eventId. Give each decision a reason. Artifact approval applies the exact staged bytes. To keep a revised output already saved in the workspace, read it first and include its workspaceSha256 with accepted=true and the reason for keeping that revision. A rejected declared output, or one whose child failed without submitting, can be closed out the same way only after you write the file yourself; the earlier decision stays recorded and an unchanged file is refused. Reject an unusable result before retrying its path.",
      z.object({
        batchId: z.string().min(1).max(100),
        reviews: z.array(z.object({
          section: z.string().max(sectionLimits.selector).regex(/^s[1-9]\d*$/u).optional(),
          workItemId: z.string().min(1).max(100).optional(),
          eventId: z.string().min(1).max(100).optional(),
          accepted: z.boolean(),
          reason: z.string().trim().min(1).max(400),
          workspaceSha256: z.string().length(64).regex(/^[a-f0-9]{64}$/u).optional(),
        }).strict()).min(1).max(SECTION_DELEGATION_LIMITS.sections),
      }).strict(),
      (args) => manager.acceptSections(agent.id, args),
    );
    register(
      "collab_project_log",
      TOOL_DESCRIPTIONS.collab_project_log,
      z
        .object({
          stepId: z.string(),
          text: z.string().max(1000000),
          maxEntries: z.number().int().min(2).max(500).default(80),
        })
        .strict(),
      (args) => manager.prepareLog(agent.id, args),
    );
    register(
      "collab_review_preview",
      "Preview a LeanLink-style independent text review before spending model calls. Returns the recommended solo or pair route, per-route token and cost estimates, reusable accepted branches and a ticket. Preview never calls a model. Confirm the returned ticket with collab_review_confirm and maxTurns equal to plannedTurns; identical reviewed inputs return a cached receipt directly.",
      reviewPreviewSchema,
      (args) => reviewWorkspace.preview(args),
    );
    register(
      "collab_review_confirm",
      "Consume a collab_review_preview or collab_review_resume_preview ticket and execute exactly the previewed plan through the host's DSH LLM runtime. maxTurns, when given, must equal the previewed plannedTurns. Returns a durable receipt; only deliverable=true permits using the final answer.",
      reviewConfirmSchema,
      (args, execution) => reviewWorkspace.confirm({ ...args, signal: execution?.signal }),
    );
    register(
      "collab_review_resume_preview",
      "Preview recovery of an incomplete review without repeating calls that already completed. Supply the same workspace/run and task, or omit task to resume the latest preview. Returns a ticket showing only the missing readers or main review, with fresh token/cost estimates.",
      reviewResumeSchema,
      (args) => reviewWorkspace.resumePreview(args),
    );
    register(
      "collab_review_status",
      "Show durable LeanLink review receipts and preview ticket state for one workspace/run.",
      z.object({ workspace: z.string().min(1).max(80), run: z.string().min(1).max(80) }).strict(),
      (args) => reviewWorkspace.status(args),
    );
    disposers.push(
      agent.ctx.systemPrompt.section({
        name: "dsh-collab",
        order: 9998,
        interpolate: false,
        text: () => {
          if (manager.binding(agent.id)?.parentId) return '';
          const instructions = [];
          if (manager.isToolAvailable(agent.id, 'collab_delegate_task')) {
            instructions.push('Use collab_delegate_task once when a complete native task needs independent verification.');
          }
          if (manager.isToolAvailable(agent.id, 'collab_delegate')) {
            instructions.push('For independent branches, use only the needed source refs with evidenceScope=assigned. Wait for delivery and assess results before delegating again.');
          }
          if (manager.isToolAvailable(agent.id, 'collab_review_preview')) {
            instructions.push('For an independent text review, call collab_review_preview first; it estimates cost without calling a model and returns a ticket for collab_review_confirm.');
          }
          if (manager.isToolAvailable(agent.id, 'collab_publish')) instructions.push(manager.compactGuidance(agent.id));
          return instructions.join(' ');
        },
      }),
    );
    disposers.push(
      agent.ctx.tools.guard((execution) =>
        manager.canUseTool(agent.id, execution.name),
      ),
    );
    disposers.push(
      agent.ctx.tools.guard(() => {
        try {
          superagentIntegration?.assertSession(agent.id);
        } catch (error) {
          return error.message;
        }
      }),
    );
    registrations.set(agent, disposers);
  };
  ctx.on("agent/created", ({ agent }) => {
    ensureRun(agent);
    install(agent);
    localWorkspace.configureAgent(agent);
  });
  ctx.on("agent/disposed", ({ agent }) => {
    const binding=manager.binding(agent.id);
    if(binding) {
      const state=manager.hud.load(binding.runId).agents[agent.id];
      if(state?.turn != null || state?.attention.length) manager.hud.accept(binding.runId,{kind:'agent.cancel',agentId:agent.id,at:new Date().toISOString(),reason:'disposed'});
    }
    registrations.delete(agent);
  });
  ctx.on("agent/error", ({ agent, error }) => {
    localWorkspace.onAgentError(agent, error);
  });
  const inputDelivery = new InputDelivery(ctx.sessionPersistence);
  ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
    if (manager.bridge) ensureRun(agent);
    superagentIntegration?.assertSession?.(agent.id);
    const decision = await next();
    superagentIntegration?.assertSession?.(agent.id);
    const admitted = await inputDelivery.admit(agent, decision, manager.binding(agent.id), manager.nativeInputs);
    return localWorkspace.admitReplies(agent, admitted, signal);
  });
  ctx.on("agent/request", async ({ agent, signal }, next) => {
    if (manager.bridge) ensureRun(agent);
    await superagentIntegration?.beforeRequest?.(agent.id, signal);
    return next();
  });
  // AgentRegistry is iterable via list() in the pinned runtime.
  for (const agent of ctx.agents.list?.() ?? []) { ensureRun(agent); install(agent); }
  installBlockingAttention(ctx,manager,()=>storeClosed);

  ctx.on("session/event", (session, event) => {
    if (storeClosed) return;
    inputDelivery.observe(session, event);
    backend.observeMessage(session, event);
    const binding = manager.binding(session.id);
    manager.observeCoordinatorTurn(session.id, event);
    const inputVersion = event.type === "tool/call" && binding && !binding.parentId && manager.nativeInputs.current(binding.runId)?.version;
    toolIndex.observe(session, event, inputVersion && inputDelivery.hasCurrent(session, binding.runId, inputVersion)
      ? { runId: binding.runId, inputVersion } : undefined);
    if (!binding) return;
    manager.hud.observe(binding,event);
    syncHostQuestions(ctx,manager.hud,binding,session,Number.isFinite(event.time)?new Date(event.time).toISOString():undefined,event);
    if (event.type === "tool/result") {
      const result = event.data?.message ?? event.data;
      const identity = toolIndex.resolve(session, event);
      if (identity.name === "collab_consult_web" ||
          advisoryCalls.get(session)?.has(result?.toolCallId ?? identity.callId)) return;
      manager.recordToolResult(
        session.id,
        identity.name,
        result,
        identity.callId ?? `unresolved-event-${event.seq}`,
        identity,
      );
    }
  });
  ctx.on("llm/stream", (options, next) => {
    const child = options.sessionId && manager.binding(options.sessionId);
    if (child?.parentId) {
      const item = store.getWorkItems(child.runId).find(work =>
        work.id === child.workItemId && work.attemptId === child.attemptId);
      const hostOnly = item?.executionKind === "host-section-lookup" || Boolean(item?.csvWorkflow);
      const requiresLocal = item?.executionKind === "free-local-model" || config.allowPaidManagedChildren !== true;
      if (!item || hostOnly || (requiresLocal && !backend.isFreeRoute(options.provider, options.model))) {
        throw Object.assign(new Error("This managed work item cannot use the selected model. Use its configured local execution path or an explicitly approved paid plan."), {
          code: "PAID_CHILD_MODEL_DISABLED",
        });
      }
    }
    localWorkspace.admit(options);
    return (async function* () {
      if (closed) {
        yield* next();
        return;
      }
      const agent = options.sessionId
        ? ctx.agents.get(options.sessionId)
        : null;
      const binding = agent
        ? ensureRun(agent)
        : manager.binding(options.sessionId);
      if (!binding) {
        yield* next();
        return;
      }
      const callId = `call-${randomUUID()}`;
      const run = store.getRun(binding.runId);
      const masterId = manager.bridge?.snapshot().masterSessionId;
      const accountingContext = requestAccountingContext(options, binding, run, config.maxOutputTokens, masterId);
      const tokenAdmission = requestTokenAdmission(options, agent?.session, binding, run, masterId,
        session => manager.coordinatorBoundaries.get(session.id) ?? ctx.agents.turnBoundaryOf?.(session), store);
      const attribution = {
        ...accountingContext,
        tokenAdmission,
        agentId: options.sessionId, attemptId: binding.attemptId ?? "root",
        workItemId: binding.workItemId ?? "root", parentAgentId: binding.parentId ?? null,
        role: binding.role ?? "unknown", provider: options.provider, model: options.model,
        purpose: options.purpose ?? "agent",
      };
      // Capture only host-visible public input, excluding hidden/private reasoning blocks.
      const manifest = JSON.parse(
        JSON.stringify({
          provider: options.provider,
          model: options.model,
          system: options.system ?? null,
          messages: options.messages.map((m) => ({
            ...m,
            content: Array.isArray(m.content)
              ? m.content.filter((b) => b.type !== "reasoning")
              : m.content,
          })),
          tools: options.tools ?? [],
          purpose: options.purpose ?? "agent",
          requestLimits: accountingContext.requestLimits,
          cacheSettings: cacheRequestSettings(options),
        }),
      );
      // Accounting metadata is not sent to the model and must not inflate its input estimate.
      const { requestLimits: _limits, cacheSettings: _settings, ...estimatedManifest } = manifest;
      const estimatedInputTokens = countTokens(JSON.stringify(estimatedManifest));
      const reservationMaxOutputTokens = accountingContext.requestLimits.reservationMaxOutputTokens;
      const estimate = estimatedInputTokens + reservationMaxOutputTokens;
      const calls = agent && advisoryCalls.get(agent.session);
      let redactedAdvisory = false;
      if (calls?.size) for (const message of manifest.messages) {
        if (message.role === "tool" && calls.has(message.toolCallId)) {
          message.content = [{ type: "text", text: "Web advice is stored with its consultation record." }];
          redactedAdvisory = true;
        }
        if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content) {
          if (block.type === "tool-call" && calls.has(block.id)) {
            block.arguments = "{}";
            redactedAdvisory = true;
          }
        }
      }
      const artifact = store.putArtifact(JSON.stringify(manifest), {
        mediaType: "application/json",
      });
      manager.reserveCall(options.sessionId, callId, estimate, {
        provider: options.provider, model: options.model,
        estimatedInputTokens,
        maxOutputTokens: reservationMaxOutputTokens,
      }, tokenAdmission);
      let stream;
      try {
        store.recordRequest({
          ...attribution,
          callId,
          runId: binding.runId,
          agentId: options.sessionId,
          attemptId: binding.attemptId ?? "root",
          artifactRef: artifact.id,
          estimate,
          counter: manager.counterName,
          usagePricing: captureUsagePricing(usagePrices, options.provider, options.model,
            backend.isFreeRoute(options.provider, options.model)),
          observableScope: redactedAdvisory ? "host-visible-request-minus-reasoning-and-web-advice" : "host-visible-request-minus-reasoning",
        });
        store.appendEvent({
          runId: binding.runId,
          stepId: binding.workItemId ?? "model-calls",
          attemptId: binding.attemptId ?? "root",
          kind: "model_request",
          payload: {
            callId,
            actorId: options.sessionId,
            artifactRef: artifact.id,
          },
        });
        for (const m of options.messages)
          if (m.id?.startsWith("dsh-collab:")) {
            const id = m.id.slice("dsh-collab:".length);
            const message = store.getMessage(id);
            if (message && message.status !== "included_in_request")
              store.markDelivery(id, "included_in_request", { callId });
          }
        stream = streams.begin({
          ...attribution,
          callId,
          runId: binding.runId,
          agentId: options.sessionId,
          attemptId: binding.attemptId ?? "root",
          provider: options.provider,
          model: options.model,
          purpose: options.purpose ?? "agent",
          measurement:
            options.provider === "collab-test"
              ? "synthetic_fixture"
              : "provider_reported",
        });
        if (!stream) throw new Error("Collaboration plugin is draining");
      } catch (error) {
        // next() has not run. Keep retries and monetary reconciliation tied to this call only.
        try { manager.cancelBeforeDispatch(callId, attribution); }
        catch (auditError) { manager.lastError = String(auditError); }
        throw error;
      }
      try {
        for await (const chunk of next()) {
          stream.observe(chunk);
          yield chunk;
        }
      } finally {
        stream.finish();
      }
    })();
  });

  const webScope = config.webCollaboration ? ctx.inject(["webChildConsultations"], (scope) => {
    manager.attachWebAdvisor(scope.webChildConsultations);
    scope.effect(() => () => manager.attachWebAdvisor(null));
  }) : null;
  const bridgeScope = ctx.inject(["orchestratorCollabBridge"], (scope) => {
    const bridge = scope.orchestratorCollabBridge;
    manager.attachBridge(bridge);
    const cleanups = [];
    const integration = connectSuperagent(manager, bridge);
    superagentIntegration = integration;
    cleanups.push(() => {
      integration.dispose();
      if (superagentIntegration === integration)
        superagentIntegration = undefined;
    });
    if (config.bridgeProjection)
      cleanups.push(
        bridge.registerProjection((input) =>
          projectBridgeReport(input, manager),
        ),
      );
    const sync = () => {
      if (closed) return;
      try {
        integration.sync();
        const afterSeq = Number(store.sourceCursor("superagent-reports") ?? 0);
        const batch = bridge.readEvents({ afterSeq, limit: 200 });
        for (const event of batch.events) {
          const runId = `super-${event.ticketId}-${event.assignmentId ?? "unassigned"}`;
          if (!store.getRun(runId))
            store.createRun({
              id: runId,
              source: "superagent",
              ticketId: event.ticketId,
              assignmentId: event.assignmentId ?? "unassigned",
              title: "Superagent报告",
              rootSessionId: event.sessionId,
            });
          store.importSourceEvent({
            source: "superagent-reports",
            sourceEventId: event.id,
            cursor: String(event.seq),
            event: {
              id: `source-${event.id}`,
              runId,
              stepId: event.id,
              attemptId: event.assignmentId ?? "unassigned",
              kind: "superagent_report",
              payload: event,
            },
          });
          bridge.acknowledge("dsh-collab", event.seq);
        }
      } catch (error) {
        manager.lastError = `Bridge sync: ${error.message}`;
      }
    };
    sync();
    const timer = setInterval(sync, 1000);
    timer.unref();
    scope.effect(() => () => {
      clearInterval(timer);
      for (const cleanup of cleanups) cleanup();
      manager.attachBridge(null);
    });
  });
  const disposeHttp = registerHttp(ctx, withSharedCoordinatorAccounting(manager, store));
  ctx.effect(() => async () => {
    closed = true;
    disposeHttp();
    reviewWorkspace.close();
    await localWorkspace.close();
    await webScope?.dispose();
    await bridgeScope.dispose();
    for (const list of registrations.values())
      for (const dispose of list.reverse()) dispose();
    registrations.clear();
    try {
      await manager.close();
    } finally {
      try {
        await streams.close({ timeoutMs: 5000 });
      } finally {
        storeClosed = true;
        store.close();
      }
    }
  });
  ctx.logger.info(
    "dsh-collab ready: /collab (compact communication, immutable history)",
  );
}
