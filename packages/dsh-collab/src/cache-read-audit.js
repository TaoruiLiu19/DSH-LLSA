import { createHash } from 'node:crypto';

const manifestLimit = 2 * 1024 * 1024;
/** Hash only the host's generation settings, including its optional tool-history projection. */
export function cacheRequestSettings(options) {
  const history = options.toolHistory;
  const toolHistory = history === undefined ? null
    : createHash('sha256').update(JSON.stringify(history)).digest('hex');
  const stop = options.stop === undefined ? null : createHash('sha256').update(JSON.stringify(options.stop)).digest('hex');
  return { reasoningEffort: options.reasoningEffort ?? null, temperature: options.temperature ?? null,
    stop, toolHistory };
}

function readManifest(store, request) {
  if (!request?.artifactRef || typeof request.observableScope !== 'string' ||
      !request.observableScope.startsWith('host-visible-request-minus-reasoning')) return;
  const info = store.getArtifact(request.artifactRef);
  if (info.mediaType !== 'application/json' || info.bytes > manifestLimit) return;
  const manifest = JSON.parse(store.readArtifact(request.artifactRef).toString('utf8'));
  if (Array.isArray(manifest?.messages) && Array.isArray(manifest.tools)) return manifest;
}

function compareManifests(before, current) {
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let commonMessages = 0;
  const length = Math.min(before.messages.length, current.messages.length);
  while (commonMessages < length && equal(before.messages[commonMessages], current.messages[commonMessages])) commonMessages++;
  const sameTools = equal(before.tools, current.tools);
  const sameToolDefinitions = sameTools || equal(before.tools.map(tool => JSON.stringify(tool)).sort(),
    current.tools.map(tool => JSON.stringify(tool)).sort());
  const settings = before.cacheSettings && current.cacheSettings ? {
    sameReasoningEffort: equal(before.cacheSettings.reasoningEffort, current.cacheSettings.reasoningEffort),
    sameTemperature: equal(before.cacheSettings.temperature, current.cacheSettings.temperature),
    sameStop: equal(before.cacheSettings.stop, current.cacheSettings.stop),
    sameToolHistory: equal(before.cacheSettings.toolHistory, current.cacheSettings.toolHistory),
    sameLeadingSystemMessage: equal(before.messages[0]?.role === 'system' ? before.messages[0] : null,
      current.messages[0]?.role === 'system' ? current.messages[0] : null),
  } : undefined;
  return {
    sameSystem: equal(before.system, current.system), sameTools,
    sameRequestedOutputLimit: before.requestLimits?.requestedMaxOutputTokens === current.requestLimits?.requestedMaxOutputTokens,
    previousMessages: before.messages.length, currentMessages: current.messages.length, commonMessages,
    previousMessagesArePrefix: commonMessages === before.messages.length,
    ...(settings ? { ...settings, sameToolDefinitions, toolOrderChanged: sameToolDefinitions && !sameTools } : {}),
  };
}

function reported(row) {
  return row?.measurement === 'provider_reported' && row.usageStatus === 'reported';
}

function recordDrop(store, previous, current, beforeUsage, row) {
  if (!reported(beforeUsage) || !reported(row) || !Number.isSafeInteger(beforeUsage.cachedInputTokens) ||
      !Number.isSafeInteger(row.cachedInputTokens) || row.cachedInputTokens < 0 ||
      beforeUsage.cachedInputTokens <= row.cachedInputTokens ||
      !(row.inputTokens > 0) || previous.provider !== current.provider || previous.model !== current.model ||
      beforeUsage.account !== row.account) return;
  const id = `cache-read-drop:${row.callId}`;
  if (store.getEvent(id)) return;
  let hostComparison = null;
  try {
    const before = readManifest(store, previous), after = readManifest(store, current);
    if (before && after && previous.observableScope === current.observableScope) {
      hostComparison = compareManifests(before, after);
    }
  } catch { /* A missing or invalid archived snapshot leaves the comparison unknown. */ }
  store.appendEvent({ id, runId: row.runId,
    stepId: row.workItemId ?? 'model-calls', attemptId: row.attemptId ?? 'root', kind: 'cache_read_drop',
    payload: { callId: row.callId, previousCallId: previous.callId, agentId: row.agentId,
      provider: row.provider, model: row.model, previousCachedInputTokens: beforeUsage.cachedInputTokens,
      reductionKind: row.cachedInputTokens === 0 ? 'to_zero' : 'partial',
      cacheReadTokensLost: beforeUsage.cachedInputTokens - row.cachedInputTokens,
      previousInputTokens: beforeUsage.inputTokens,
      cachedInputTokens: row.cachedInputTokens, inputTokens: row.inputTokens, hostComparison,
      usageObservationBoundary: 'normalized_host_usage',
      comparisonBoundary: current.observableScope ?? null,
      ...(current.workflow ? { workflow: current.workflow } : {}) } });
}

/** Reconcile both receipt orders while keeping adjacency in actual dispatch order. */
export function observeCacheReadDrop(store, row) {
  if (!reported(row) || row.purpose !== 'agent' || !row.agentId || !row.provider || !row.model) return;
  if (!Number.isSafeInteger(row.cachedInputTokens) || row.cachedInputTokens < 0) return;
  const previous = store.previousAgentRequest(row.runId, row.callId, row.agentId, row.attemptId);
  if (previous) recordDrop(store, previous.previous, previous.current, previous.usage, row);
  if (row.cachedInputTokens > 0) {
    const next = store.nextAgentRequest(row.runId, row.callId, row.agentId, row.attemptId);
    if (next) recordDrop(store, next.current, next.next, row, next.usage);
  }
}
