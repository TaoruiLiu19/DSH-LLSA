// Shared transport-pressure gate for LeanLink review calls. Explicit overload
// or rate-limit signals reduce review concurrency to one for a bounded period.
// Quota exhaustion, authentication failures and ordinary task rejections do
// not trigger this gate.

function statusOf(error) {
  if (typeof error === 'number') return error;
  if (!error || typeof error !== 'object') return undefined;
  for (const candidate of [error.status, error.statusCode, error.httpStatus, error.failure?.status, error.cause?.status]) {
    const value = Number(candidate);
    if (Number.isInteger(value)) return value;
  }
  return undefined;
}

export function overloadStatus(error) {
  const status = statusOf(error);
  if ([429, 503, 529].includes(status)) return status;
  const code = String(error?.code ?? error?.failure?.code ?? error?.cause?.code ?? '');
  if (/^(RATE_LIMIT|RATE_LIMITED|OVERLOADED|OVERLOADED_ERROR|TOO_MANY_REQUESTS|SERVER_BUSY)$/i.test(code)) return 503;
  const message = String(error?.message ?? error?.failure?.message ?? '');
  const explicit = /\b(429|503|529)\b/.exec(message);
  if (explicit) return Number(explicit[1]);
  if (/rate[-_ ]?limit|too many requests|server (?:is )?overloaded|overloaded/i.test(message)) return 503;
  return undefined;
}

function abortError(signal) {
  const error = new Error('The review call was aborted');
  error.name = 'AbortError';
  error.code = 'ABORTED';
  error.status = 499;
  if (signal?.reason !== undefined) error.cause = signal.reason;
  return error;
}

export class ReviewPressure {
  constructor({ now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    cooldownMs = 60000, defaultLimit = 2, maxWaitMs = 30000 } = {}) {
    if (!Number.isSafeInteger(defaultLimit) || defaultLimit < 1 || defaultLimit > 8) throw new Error('Invalid review concurrency');
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1) throw new Error('Invalid review cooldown');
    if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0) throw new Error('Invalid review pressure wait');
    this.now = now;
    this.sleep = sleep;
    this.cooldownMs = cooldownMs;
    this.defaultLimit = defaultLimit;
    this.maxWaitMs = maxWaitMs;
    this.active = 0;
    this.queue = [];
    this.pressureUntil = 0;
    this.consecutive = 0;
    this.lastStatus = null;
  }

  #expire() {
    if (this.pressureUntil && this.now() >= this.pressureUntil) {
      this.pressureUntil = 0;
      this.consecutive = 0;
      this.lastStatus = null;
    }
  }

  snapshot() {
    this.#expire();
    const retryAfterMs = Math.max(0, this.pressureUntil - this.now());
    return {
      state: retryAfterMs > 0 ? 'pressure' : 'normal',
      limit: retryAfterMs > 0 ? 1 : this.defaultLimit,
      concurrency: this.active,
      retryAfterMs,
      cooldownMs: this.cooldownMs,
      consecutive: this.consecutive,
      lastStatus: this.lastStatus,
    };
  }

  limit() { return this.snapshot().limit; }

  noteFailure(error) {
    const status = overloadStatus(error);
    if (status === undefined) return false;
    this.pressureUntil = Math.max(this.pressureUntil, this.now() + this.cooldownMs);
    this.consecutive++;
    this.lastStatus = status;
    return true;
  }

  noteSuccess() {
    // A successful call does not shorten a pressure window. The explicit
    // cooldown remains the bounded, auditable signal.
    this.lastStatus = this.lastStatus;
  }

  #pump() {
    while (this.queue.length && this.active < this.limit()) {
      const resolve = this.queue.shift();
      this.active++;
      resolve();
    }
  }

  acquire() {
    if (this.active < this.limit()) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    this.#pump();
  }

  async run(fn) {
    await this.acquire();
    try { return await fn(); } finally { this.release(); }
  }

  async waitForCooldown(signal) {
    const started = this.now();
    for (;;) {
      signal?.throwIfAborted?.();
      const { retryAfterMs } = this.snapshot();
      if (retryAfterMs <= 0) return 0;
      if (this.now() - started + retryAfterMs > this.maxWaitMs) {
        const error = new Error('Review admission is cooling down after transport pressure; retry after the preview cooldown.');
        error.code = 'REVIEW_BUSY';
        error.status = 409;
        error.retryAfterMs = retryAfterMs;
        throw error;
      }
      if (signal) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { cleanup(); resolve(); }, retryAfterMs);
          const onAbort = () => { cleanup(); clearTimeout(timer); reject(abortError(signal)); };
          const cleanup = () => signal.removeEventListener('abort', onAbort);
          signal.addEventListener('abort', onAbort, { once: true });
        });
      } else await this.sleep(retryAfterMs);
    }
  }
}
