import { freezeMessage } from '@deepseek-ai/dsh-llm';
import { LocalChildModel, LOCAL_CHILD_PROVIDER } from './local-child-model.js';

export function createDshBackend(ctx, manager, { childPreset = 'standard', localChildModel, childReasoningEffort = undefined } = {}) {
  const history = new WeakMap();
  const localRoute = localChildModel && Object.freeze({ provider: LOCAL_CHILD_PROVIDER, model: localChildModel.model });
  const childEffort = typeof childReasoningEffort === 'string' && childReasoningEffort.trim() ? childReasoningEffort.trim() : undefined;
  if (localRoute) ctx.llm.registerAdapter([localRoute.provider], new LocalChildModel(localChildModel));
  async function seen(agent) {
    if (history.has(agent.session)) return history.get(agent.session);
    await ctx.sessionPersistence.flush();
    const ids = new Set();
    const handle = await ctx.sessionPersistence.open(agent.id, 'read');
    try {
      for (let offset = 0;;) {
        const { events } = await handle.read(offset, 512);
        if (!events.length) break;
        for (const e of events) if (e.type === 'user/message') ids.add(e.data.id);
        offset += events.length;
      }
    } finally { await handle[Symbol.asyncDispose](); }
    history.set(agent.session, ids); return ids;
  }
  return {
    getAgent: id => ctx.agents.get(id),
    canStartFree: () => Boolean(localRoute),
    isFreeRoute: (provider, model) => Boolean(localRoute && provider === localRoute.provider && model === localRoute.model),
    isLiveFreeRoute: (id, provider, model) => {
      if (!localRoute) return false;
      try {
        const agent = ctx.agents.get(id);
        // Initial options cannot authorize an automatic request after a model switch.
        if (typeof agent?.model?.current !== 'function') return false;
        const selection = agent.model.current();
        if (!selection || typeof selection.then === 'function' ||
            selection.provider !== localRoute.provider || selection.model !== localRoute.model) return false;
        // The bridge supplies actual request options for its dispatch-time check.
        return provider === undefined && model === undefined ||
          provider === localRoute.provider && model === localRoute.model;
      } catch { return false; }
    },
    modelProfile: id => {
      try {
        const agent = ctx.agents.get(id);
        // New Harness persists live model switches outside initial agent.options.
        // A present but unresolved/broken model API must never reuse stale evidence.
        const selection = typeof agent?.model?.current === 'function'
          ? agent.model.current() : agent?.model?.current === undefined ? agent?.options : null;
        return typeof selection?.provider === 'string' && selection.provider.trim()
          && typeof selection?.model === 'string' && selection.model.trim()
          ? `${selection.provider}/${selection.model}` : 'unverified';
      } catch { return 'unverified'; }
    },
    async start({ parent, childId, prompt, label, maxOutputTokens, paid, signal = new AbortController().signal }) {
      signal.throwIfAborted();
      if (paid !== true && !localRoute) {
        throw Object.assign(new Error('No loopback model is configured for free child execution.'), { code: 'FREE_CHILD_MODEL_REQUIRED' });
      }
      const subagents = parent.ctx.get('subagents') ?? ctx.subagents;
      const cwd = parent.session?.header?.cwd;
      const limit = Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? { maxTokens: maxOutputTokens } : undefined;
      // A paid child inherits the live model route and always receives the
      // host's output cap. The optional childReasoningEffort only changes the
      // reasoning tier of the same paid model; it never switches provider/model.
      const agentOptions = paid === true
        ? (childEffort ? { ...(limit ?? {}), reasoningEffort: childEffort } : limit)
        : { ...localRoute, ...limit, reasoningEffort: 'off', temperature: 0 };
      const activation = { provider: 'spawn', label, delivery: 'caller', signal, childId };
      const request = {
        parent, agentPreset: childPreset,
        ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
        prompt: [{ type: 'text', text: prompt }],
        ...(agentOptions ? { agentOptions } : {}),
      };
      // The child-scoped service wraps request fields. The tree-scoped service takes them flat.
      const legacy = typeof subagents.waitForChildren === 'function' && typeof subagents.waitForTreeWork !== 'function';
      return subagents.startActivation(legacy ? { ...activation, request } : { ...activation, ...request });
    },
    async deliver({ recipientId, senderId, runId, messageId, text }) {
      manager.authorize(recipientId, runId);
      const agent = ctx.agents.get(recipientId);
      if (!agent) throw new Error('Target is not resident; restore its managed context before delivery');
      const ids = await seen(agent);
      if (ctx.agents.get(recipientId) !== agent) throw new Error('Target activation changed');
      manager.authorize(recipientId, runId);
      const id = `dsh-collab:${messageId}`;
      const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(m => m.id === id);
      if (!ids.has(id) && !pending) {
        // Trusted host relay: does not impersonate a human or a native peer message.
        const message = freezeMessage({ id, role: 'user', content: [{ type: 'text', text }],
          source: { kind: 'dsh-collab', form: 'relay', runId, senderId, logicalMessageId: messageId } });
        agent.steer(message);
      }
      await ctx.sessionPersistence.flush();
      return { inboxId: id, duplicate: ids.has(id) || pending, source: 'dsh-collab' };
    },
    observeMessage(session, event) {
      if (event.type === 'user/message') history.get(session)?.add(event.data.id);
    },
  };
}

/** DSH TokenUsage inputTokens is UNCACHED, not aggregate prompt input. */
export function normalizeDshUsage(usage) {
  const count = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) ? value : null;
  const uncached = count(usage?.inputTokens), read = count(usage?.cacheReadTokens), write = count(usage?.cacheWriteTokens);
  const total = [uncached, read, write].every(value => value !== null) ? uncached + read + write : null;
  return { inputTokens: count(total), outputTokens: count(usage?.outputTokens),
    cachedInputTokens: read, cacheWriteTokens: write, uncachedInputTokens: uncached,
    reasoningTokens: count(usage?.reasoningTokens), ...(usage ? { rawUsage: usage } : {}) };
}
