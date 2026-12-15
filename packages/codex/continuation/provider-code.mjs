// Shared by the transport and the receipt writer. Do not infer service
// failures from the server message, the user's brief or application output.
const codes = new Set([
  'serverOverloaded', 'rateLimitExceeded', 'usageLimitExceeded',
  'responseStreamDisconnected', 'responseStreamConnectionFailed',
  'responseTooManyFailedAttempts', 'httpConnectionFailed',
  'internalServerError', 'contextWindowExceeded',
]);

export function isProviderCode(value) {
  return codes.has(value);
}

export function isProviderHttpStatus(value) {
  return Number.isInteger(value) && value >= 400 && value <= 599;
}

// Accept a single structured service code. Free-form messages, URLs and
// provider-specific detail objects never go into the archive or admission policy.
export function providerDetails(info) {
  if (isProviderCode(info)) return { providerCode: info };
  if (!info || typeof info !== 'object' || Array.isArray(info)) return;
  const keys = Object.keys(info);
  if (keys.length !== 1 || !isProviderCode(keys[0])) return;
  const providerCode = keys[0], details = info[providerCode];
  if (!details || typeof details !== 'object' || Array.isArray(details)) return;
  const status = details.httpStatusCode;
  return isProviderHttpStatus(status) ? { providerCode, httpStatus: status } : { providerCode };
}

export function issueKind(details) {
  const {providerCode, httpStatus, rpcCode, code} = details ?? {};
  if (code === 'CODEX_RPC_TIMEOUT' || httpStatus === 408 || httpStatus === 504) return 'timeout';
  if (httpStatus === 401 || httpStatus === 403) return 'auth';
  if (providerCode === 'usageLimitExceeded') return 'quota';
  if (providerCode === 'serverOverloaded' || providerCode === 'rateLimitExceeded' ||
      httpStatus === 429 || httpStatus === 503) return 'overload';
  if (['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected',
    'responseTooManyFailedAttempts'].includes(providerCode) ||
    ['EPIPE','ECONNREFUSED','ECONNRESET','ENOTFOUND','ETIMEDOUT','CODEX_EOF'].includes(code)) return 'connect';
  if ([-32700, -32600, -32601, -32602].includes(rpcCode)) return 'protocol';
  return 'rpc';
}

// Any trace of turn/start, admission, output or metering overrides a
// contradictory "not started" flag. Thread creation alone is preflight.
export function unsubmitted(error) {
  const t=error?.telemetry;
  return error?.started === false && (error.accepted === false || error.accepted === undefined) &&
    error.turnId == null && error.usage == null && error.timing?.acceptedMs == null &&
    !['progress','answer','terminal','usage'].some(key=>error.observed?.[key]===true) &&
    !['setupMs','admissionMs','firstEventMs','lastEventMs','firstOutputMs','terminalMs','meterMs'].some(k=>t?.[k]!=null) &&
    !['notices','errors','retries'].some(k=>t?.[k]>0) && !t?.retryOffsetsMs?.length && (t?.meter==null || t.meter==='missing');
}

const kinds = new Set(['ok','unavailable','identity','auth','protocol','connect','timeout','overload','quota','rpc','cancelled']);
const uint = n => Number.isSafeInteger(n) && n >= 0;
export const isRpcCode = n => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647;

// Also used at the boundary for injected host adapters. Allow a fixed set of
// small numeric/enumerated facts only, never arbitrary transport attributes.
export function sanitizeTelemetry(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const safe = {};
  for (const key of ['initMs','setupMs','admissionMs','elapsedMs','notices','errors','retries',
      'firstEventMs','lastEventMs','firstOutputMs','terminalMs','meterMs','reserveMs','remainingMs','retryGraceMs']) {
    if (uint(data[key])) safe[key] = data[key];
  }
  if (['missing','invalid','valid'].includes(data.meter)) safe.meter = data.meter;
  if (Array.isArray(data.retryOffsetsMs) && safe.retries) {
    const offsets=data.retryOffsetsMs.slice(0,Math.min(8,safe.retries));
    if (offsets.length && offsets.every((ms,i)=>uint(ms) && (!i || offsets[i-1]<=ms) &&
        (safe.elapsedMs===undefined || ms<=safe.elapsedMs))) safe.retryOffsetsMs=offsets;
  }
  if (kinds.has(data.lastError)) safe.lastError = data.lastError;
  if (isProviderHttpStatus(data.httpStatus)) safe.httpStatus = data.httpStatus;
  if (isRpcCode(data.rpcCode)) safe.rpcCode = data.rpcCode;
  if (Array.isArray(data.account)) {
    const rows = [];
    for (const row of data.account.slice(0, 3)) {
      if (!uint(row?.ms) || !kinds.has(row.kind)) continue;
      rows.push({ms:row.ms,kind:row.kind,...(isRpcCode(row.code)?{code:row.code}:{}),
        ...(isProviderHttpStatus(row.httpStatus)?{httpStatus:row.httpStatus}:{})});
    }
    if (rows.length) safe.account = rows;
  }
  if (Object.keys(safe).length) return safe;
}
