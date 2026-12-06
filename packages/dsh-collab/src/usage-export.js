import { estimateCallCost } from './cost.js';

const tokenFields = ['inputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'cacheWriteTokens', 'outputTokens'];
const rateFields = ['cacheHit', 'cacheMiss', 'cacheWrite', 'output'];
const pick = (row, fields) => Object.fromEntries(fields.map(key => [key, row?.[key] ?? null]));

/** Export only receipt fields and the price frozen for each call. Current prices cannot rewrite history. */
export function exportRunUsage(store, runId) {
  const requests = store.listRequests(runId);
  const receipts = store.usageSummary(runId).usage;
  const reservedPrices = new Map(store.eventsByKind(runId, 'money_reserved').map(({ payload }) => [payload.callId, payload.price]));
  const calls = new Map(requests.map(row => [row.callId, { request: row, receipt: null }]));
  for (const receipt of receipts) calls.set(receipt.callId, { request: calls.get(receipt.callId)?.request, receipt });

  return {
    runId,
    scope: 'managed_recorded_calls_only',
    measurement: 'usage_based_estimate_not_bill',
    calls: [...calls].map(([callId, { request, receipt }]) => {
      const { provider, model } = pick({ ...request, ...receipt }, ['provider', 'model']);
      const usage = pick(receipt, tokenFields);
      const price = request?.usagePricing?.price ?? reservedPrices.get(callId);
      const pricingBasis = request?.usagePricing?.basis ?? (price ? 'money_reservation' : null);
      const priceSnapshot = price ? {
        ...pick(price, ['id', 'currency', 'provider', 'model', 'source']),
        perMillion: pick(price.perMillion, rateFields),
      } : null;
      const unpriced = reason => ({
        status: 'unpriced', reason, amount: null, knownAmount: null,
        priceId: priceSnapshot?.id ?? null, currency: priceSnapshot?.currency ?? null,
        missing: tokenFields.slice(1).filter(key => usage[key] === null),
      });
      let estimate;
      try {
        estimate = priceSnapshot
          ? estimateCallCost({ provider, model, ...usage }, priceSnapshot)
          : unpriced('missing_price_snapshot');
      } catch {
        // Keep an inconsistent historical receipt visible without fabricating a cost.
        estimate = unpriced('invalid_receipt_or_price');
      }
      return {
        callId, provider, model,
        ...pick({ ...request, ...receipt }, ['agentId', 'workItemId', 'attemptId', 'purpose', 'accountingScope']),
        usageStatus: receipt?.usageStatus ?? (receipt ? 'recorded' : 'missing'),
        usageMeasurement: receipt?.measurement ?? null,
        usageReceipt: receipt ? {
          ...usage, ...pick(receipt, ['cost', 'currency', 'providerRequestId']),
        } : null,
        priceSnapshot, pricingBasis, estimate,
      };
    }),
  };
}
