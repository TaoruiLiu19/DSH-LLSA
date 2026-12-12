import { homedir } from 'node:os';
import { join } from 'node:path';
import manifest from '../.codex-plugin/plugin.json' with { type: 'json' };
import { ArtifactFileError } from './artifact-files.mjs';
import { ArtifactPatchError } from './artifact-patch.mjs';
import { Archive, ToolError } from './store.mjs';
import { teamForm, teamFormSelection, teamTool, teamToolName } from './team.mjs';
import { consultTool, consultationArgs, findTool, invoke, listTools } from './tools.mjs';
import { consult } from './consult.mjs';
import { chatReceipt } from './chat-receipt.mjs';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const content = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}) });

/** Stdio transport carries one UTF-8 JSON-RPC message per newline. */
async function* frames(input) {
  let length = 0;
  let pieces = [];
  for await (const chunk of input) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.length : newline;
      length += end - offset;
      if (length <= MAX_FRAME_BYTES) pieces.push(chunk.subarray(offset, end));
      else pieces = [];
      if (newline === -1) break;
      yield length > MAX_FRAME_BYTES ? null : Buffer.concat(pieces, length);
      length = 0;
      pieces = [];
      offset = newline + 1;
    }
  }
}

const allowConsult = process.env.CODEX_LEANLINK_DISABLE_CONSULT !== '1';
const pending = new Map();
const send = reply => process.stdout.write(JSON.stringify(reply) + '\n');
function protocolHandler(archive) {
  let phase = 'initial';
  let formMode = null;
  let activeForm = null;
  let formSequence = 0;
  return message => {
    const id = message?.id;
    if (activeForm && id === activeForm.id && message?.jsonrpc === '2.0' && !Object.hasOwn(message, 'method')) {
      const { toolCall, form } = activeForm;
      activeForm = null;
      const selection = message.error ? { status: 'unavailable' } : teamFormSelection(message.result, form);
      return result(toolCall, { ...content(selection), structuredContent: selection });
    }
    const isRequest = Object.hasOwn(message ?? {}, 'id');
    const validId = Number.isSafeInteger(id) || typeof id === 'string';
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || (isRequest && !validId)) {
      return rpcError(validId ? id : null, -32600, 'Invalid request');
    }
    const { method, params } = message;
    if (!isRequest) {
      if (method === 'notifications/cancelled') pending.get(params?.requestId)?.controller.abort();
      if (method === 'notifications/initialized' && phase === 'initializing') phase = 'ready';
      if (method === 'notifications/cancelled' && activeForm && params?.requestId === activeForm.toolCall) {
        const requestId = activeForm.id;
        activeForm = null;
        return { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } };
      }
      return undefined;
    }
    if (params !== undefined && !isObject(params)) return rpcError(id, -32602, 'Params must be an object');
    if (method === 'ping') return result(id, {});
    if (method === 'initialize') {
      if (phase !== 'initial') return rpcError(id, -32600, 'Already initialized');
      if (typeof params?.protocolVersion !== 'string' || !isObject(params.capabilities) || !isObject(params.clientInfo) ||
          typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
        return rpcError(id, -32602, 'Invalid initialize parameters');
      }
      phase = 'initializing';
      const protocolVersion = PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
      const elicitation = params.capabilities.elicitation;
      if (protocolVersion !== '2024-11-05' && isObject(elicitation) &&
          (isObject(elicitation.form) || Object.keys(elicitation).length === 0)) formMode = protocolVersion === '2025-11-25' ? 'form' : 'legacy';
      return result(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'leanlink', version: manifest.version },
        instructions: 'Default solo. History: lookup. Verified inline: review_results with newRun. Explicit text pair: consult once with compact=true, then verify by ref. Native workers for tools. Never duplicate delegation.' });
    }
    if (phase !== 'ready') return rpcError(id, -32000, 'Complete initialization first');
    if (method === 'tools/list') {
      if (params?.cursor !== undefined) return rpcError(id, -32602, 'Invalid tools cursor');
      return result(id, { tools: [...listTools(archive), teamTool, ...(allowConsult ? [consultTool] : [])] });
    }
    if (method !== 'tools/call') return rpcError(id, -32601, 'Method not found');
    if (typeof params?.name !== 'string' || (params.arguments !== undefined && !isObject(params.arguments))) {
      return rpcError(id, -32602, 'Invalid tool call parameters');
    }
    if (params.name === teamToolName) {
      if (!formMode) return result(id, content({ status: 'unavailable' }));
      if (activeForm) return result(id, content({ status: 'pending' }));
      const form = teamForm(params.arguments ?? {});
      if (!form) return result(id, content({ code: 'INVALID_ARGUMENT', message: 'Invalid form defaults' }, true));
      if (formMode === 'legacy') delete form.mode;
      activeForm = { toolCall: id, id: `leanlink-form-${++formSequence}`, form };
      return { jsonrpc: '2.0', id: activeForm.id, method: 'elicitation/create', params: form };
    }
    const tool = findTool(params.name);
    try {
      if (allowConsult && params.name === consultTool.name) {
        const args = consultationArgs(params.arguments ?? {});
        if (pending.size) return result(id, content({ code: 'CONSULT_BUSY', message: 'A review is already pending on this connection' }, true));
        const controller = new AbortController();
        const work = consult(archive, args, { signal: controller.signal, parallel: !args.serial }).then(
          data => result(id, content(args.compact ? chatReceipt(data) : data)),
          error => error instanceof ToolError ? result(id, content({ code: error.code, message: error.message, ...error.details }, true))
            : rpcError(id, -32603, 'Consultation failed. Check run state before retrying.'),
        ).then(reply => { if (!controller.signal.aborted) send(reply); }).finally(() => pending.delete(id));
        pending.set(id, { controller, work });
        return;
      }
      if (!tool) return rpcError(id, -32602, 'Unknown tool');
      return result(id, content(invoke(archive, tool, params.arguments ?? {})));
    } catch (error) {
      if (error instanceof ToolError || error instanceof ArtifactFileError || error instanceof ArtifactPatchError) {
        return result(id, content({ code: error.code, message: error.message, ...error.details }, true));
      }
      if (error.errcode === 5) return result(id, content({ code: 'ARCHIVE_BUSY', message: 'Retry with the same opId' }, true));
      return rpcError(id, -32603, 'Archive operation failed');
    }
  };
}

const archive = new Archive(process.env.CODEX_LEANLINK_HOME || join(homedir(), '.leanlink-codex'),
  process.env.CODEX_LEANLINK_WORKSPACE, process.env.CODEX_LEANLINK_ARTIFACT_ROOT);
try {
  const handle = protocolHandler(archive);
  for await (const frame of frames(process.stdin)) {
    if (frame?.length === 0) continue;
    let reply;
    let message;
    try {
      if (frame === null) throw new Error('Frame too large');
      message = JSON.parse(decoder.decode(frame));
    } catch {
      reply = rpcError(null, -32700, 'Parse error');
    }
    reply ??= handle(message);
    if (reply === undefined) continue;
    await new Promise((resolve, reject) => {
      process.stdout.write(`${JSON.stringify(reply)}\n`, error => error ? reject(error) : resolve());
    });
  }
} finally {
  for (const task of pending.values()) task.controller.abort();
  await Promise.allSettled([...pending.values()].map(task => task.work));
  archive.close();
}
