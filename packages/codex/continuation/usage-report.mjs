/** Offline attribution of coordinator request receipts. Amounts are estimates, not bills. */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const integer = value => Number.isSafeInteger(value) && value >= 0;

function normalizeUsage(usage) {
  if (usage == null) return null;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Invalid usage receipt');
  const input = usage.input_tokens;
  const cached = usage.cached_input_tokens;
  const output = usage.output_tokens;
  if (![input, cached, output].every(integer) || cached > input)
    throw new Error('Invalid input, cached input, or output tokens');
  const cacheWrite = usage.cache_write_input_tokens;
  if (cacheWrite != null && (!integer(cacheWrite) || cacheWrite > input - cached))
    throw new Error('Invalid cache-write tokens');
  return { input, cached, uncached: input - cached, output, cacheWrite: cacheWrite ?? null };
}

function validatePrices(prices) {
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) throw new Error('Price catalog must be an object');
  for (const [model, price] of Object.entries(prices)) {
    const longFields = ['longInputThreshold', 'longInputMultiplier', 'longOutputMultiplier'];
    const hasLongRates = longFields.some(field => price?.[field] !== undefined);
    if (!model || !price || typeof price !== 'object' || !/^[A-Z]{3}$/u.test(price.currency) ||
        typeof price.source !== 'string' || !price.source.trim() ||
        !['input', 'cachedInput', 'output'].every(key => Number.isFinite(price[key]) && price[key] >= 0) ||
        (price.cacheWrite !== undefined && (!Number.isFinite(price.cacheWrite) || price.cacheWrite < 0)) ||
        (hasLongRates && (!integer(price.longInputThreshold) ||
          !['longInputMultiplier', 'longOutputMultiplier'].every(key => Number.isFinite(price[key]) && price[key] >= 0)))) {
      throw new Error(`Invalid price snapshot for ${model}`);
    }
  }
}

/** Prices per million tokens, keyed by the model ID in the receipt. */
export function summarizeUsage(receipts, prices = {}) {
  if (!Array.isArray(receipts)) throw new Error('Receipts must be an array');
  validatePrices(prices);
  const seen = new Set();
  const rows = receipts.map(receipt => {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Invalid request receipt');
    if (receipt.replayed) throw new Error('Replay receipts must not be included in the request ledger');
    const started = receipt.turn_started === true;
    if (started && receipt.id) {
      if (seen.has(receipt.id)) throw new Error(`Duplicate started request: ${receipt.id}`);
      seen.add(receipt.id);
    }
    const usage = normalizeUsage(receipt.usage);
    const couldHaveRun = started || receipt.status === 'pending' || receipt.completion_source === 'durable_history';
    const price = Object.hasOwn(prices, receipt.model) ? prices[receipt.model] : undefined;
    let status = 'not_started';
    let components = null;
    let amount = null;
    let knownAmount = null;
    let longContext = null;
    if (usage) {
      if (!price) status = 'unpriced';
      else {
        const cacheWrite = usage.cacheWrite;
        const isWriteKnown = cacheWrite !== null && (cacheWrite === 0 || price.cacheWrite !== undefined);
        const regularInput = cacheWrite === null ? null : usage.uncached - cacheWrite;
        longContext = price.longInputThreshold !== undefined && usage.input > price.longInputThreshold;
        const inputMultiplier = longContext ? price.longInputMultiplier : 1;
        const outputMultiplier = longContext ? price.longOutputMultiplier : 1;
        components = {
          cachedInput: usage.cached * price.cachedInput * inputMultiplier / 1e6,
          uncachedInput: regularInput === null ? null : regularInput * price.input * inputMultiplier / 1e6,
          cacheWrite: cacheWrite === null || (cacheWrite > 0 && price.cacheWrite === undefined)
            ? null : cacheWrite * (price.cacheWrite ?? 0) * inputMultiplier / 1e6,
          output: usage.output * price.output * outputMultiplier / 1e6,
        };
        knownAmount = Object.values(components).reduce((sum, value) => sum + (value ?? 0), 0);
        status = isWriteKnown ? 'estimated' : 'partial';
        amount = isWriteKnown ? knownAmount : null;
      }
    } else if (couldHaveRun) status = 'partial';
    return {
      id: receipt.id ?? null, model: receipt.model ?? null, effort: receipt.effort ?? null,
      status: receipt.status ?? null, turnStarted: started, mode: receipt.mode ?? null,
      threadId: receipt.threadId ?? null, turnId: receipt.turnId ?? null,
      previous: receipt.previous ?? null, elapsedMs: receipt.elapsed_ms ?? null,
      usageSource: receipt.usage_source ?? null, usage, estimate: {
        status, amount, knownAmount, currency: price?.currency ?? null, source: price?.source ?? null, longContext, components,
      },
    };
  });
  const totals = {};
  for (const row of rows) {
    const key = row.model ?? '(unknown model)';
    const total = totals[key] ??= { calls: 0, estimated: 0, partial: 0, unpriced: 0, notStarted: 0,
      input: 0, cached: 0, uncached: 0, output: 0, amount: null, knownAmount: 0, currency: row.estimate.currency };
    if (row.estimate.status !== 'not_started') total.calls++;
    total[row.estimate.status === 'not_started' ? 'notStarted' : row.estimate.status]++;
    if (row.usage) for (const field of ['input', 'cached', 'uncached', 'output']) total[field] += row.usage[field];
    total.knownAmount += row.estimate.knownAmount ?? 0;
  }
  for (const total of Object.values(totals)) {
    if (!total.partial && !total.unpriced && total.estimated) total.amount = total.knownAmount;
  }
  return { measurement: 'usage_based_estimate_not_bill', rows, totals };
}

async function main() {
  const [ledger, priceFile] = process.argv.slice(2);
  if (!ledger || !priceFile || process.argv.length !== 4)
    throw new Error('Usage: node usage-report.mjs requests.jsonl prices.json');
  const lines = (await readFile(ledger, 'utf8')).split(/\r?\n/u).filter(line => line.trim());
  const receipts = lines.map((line, index) => {
    try { return JSON.parse(line); } catch { throw new Error(`Invalid JSON on ledger line ${index + 1}`); }
  });
  const prices = JSON.parse(await readFile(priceFile, 'utf8'));
  console.log(JSON.stringify(summarizeUsage(receipts, prices), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
