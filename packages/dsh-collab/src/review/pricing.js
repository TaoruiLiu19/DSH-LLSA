// Time-aware review pricing. The schedule mirrors the local dsh-usage-plugin
// `deepseek-v4-flash` peak/valley table (CNY per million tokens) that the
// real-cost experiment used. It is only a forecast/billing aid: receipts still
// carry provider-reported usage and are never presented as an account bill.
//
// Explicit `DSH_LLSA_USAGE_PRICES`/usagePriceFile catalogs always win. A model
// without a configured price and without a known schedule stays `unpriced`.

/** New peak/valley table became effective at 00:00 Beijing time, 2026-08-17. */
export const REVIEW_PRICES_EFFECTIVE_AT = Date.parse('2026-08-17T00:00:00+08:00');
/** Weekends became flat off-peak at 00:00 Beijing time, 2026-08-23. */
export const WEEKEND_FLAT_AT = Date.parse('2026-08-23T00:00:00+08:00');

// USD-free RMB rates from the local usage plugin (idle/off-peak and peak).
const PLUGIN_PEAK_VALLEY = Object.freeze({
  'deepseek-v4-flash': Object.freeze({
    offPeak: Object.freeze({ cacheHit: 0.05, cacheMiss: 1.5, output: 4.5 }),
    peak: Object.freeze({ cacheHit: 0.1, cacheMiss: 3.0, output: 9.0 }),
  }),
  'deepseek-v4-flash-vision-exp': Object.freeze({
    offPeak: Object.freeze({ cacheHit: 0.05, cacheMiss: 1.5, output: 4.5 }),
    peak: Object.freeze({ cacheHit: 0.1, cacheMiss: 3.0, output: 9.0 }),
  }),
  'deepseek-v4-pro': Object.freeze({
    offPeak: Object.freeze({ cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 }),
    peak: Object.freeze({ cacheHit: 0.3, cacheMiss: 9.0, output: 27.0 }),
  }),
});

/**
 * Peak windows follow the usage plugin: workdays 09:00-12:00 and 14:00-18:00
 * Beijing time. Since 2026-08-23, Saturday and Sunday are flat off-peak.
 */
export function isPeakAt(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  const weekday = d.getUTCDay();
  if (ts >= WEEKEND_FLAT_AT && (weekday === 0 || weekday === 6)) return false;
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
}

/** Which usage-plugin table key a DSH model name maps to, or null when unknown. */
export function usagePluginModelKey(model) {
  const m = String(model ?? '').toLowerCase();
  if (!m) return null;
  if (m.includes('vision')) return 'deepseek-v4-flash-vision-exp';
  if (m.includes('flash')) return 'deepseek-v4-flash';
  if (m.includes('pro')) return 'deepseek-v4-pro';
  return null;
}

/**
 * Price snapshot for a DeepSeek-official provider/model at one instant.
 * Returns undefined for other providers (including resellers the plugin prices
 * with separate tables) or models without a known schedule, so callers keep
 * an explicit `unpriced` status instead of guessing.
 */
export function usagePluginPrice(provider, model, at) {
  const normalizedProvider = String(provider ?? '').trim().toLowerCase();
  if (normalizedProvider !== 'deepseek-official' && normalizedProvider !== 'deepseek') return undefined;
  if (!Number.isFinite(at) || at < REVIEW_PRICES_EFFECTIVE_AT) return undefined;
  const key = usagePluginModelKey(model);
  const table = key ? PLUGIN_PEAK_VALLEY[key] : undefined;
  if (!table) return undefined;
  const peak = isPeakAt(at);
  const rates = peak ? table.peak : table.offPeak;
  return {
    id: `usage-plugin:${key}:${peak ? 'peak' : 'off-peak'}`,
    currency: 'CNY',
    provider,
    model,
    source: 'dsh-usage-plugin deepseek peak/valley schedule (CNY per million tokens)',
    window: peak ? 'peak' : 'off-peak',
    scheduledAt: new Date(at).toISOString(),
    perMillion: {
      cacheHit: rates.cacheHit,
      cacheMiss: rates.cacheMiss,
      // The plugin does not publish a separate cache-write rate; charging the
      // uncached input rate is conservative and stays visible in the snapshot.
      cacheWrite: rates.cacheMiss,
      output: rates.output,
    },
  };
}

/**
 * Catalog facade understood by ReviewWorkspace and captureUsagePricing:
 * `get(key, at)` returns the configured price first, then the time-based
 * DeepSeek schedule for the given instant (defaults to `now()`).
 */
export class ReviewPriceCatalog {
  constructor({ configured = undefined, now = Date.now, schedule = usagePluginPrice } = {}) {
    this.configured = configured;
    this.now = now;
    this.schedule = schedule;
  }

  get(key, at = undefined) {
    if (this.configured) {
      const price = typeof this.configured.get === 'function' ? this.configured.get(key, at) : this.configured[key];
      if (price) return price;
    }
    let parsed;
    try { parsed = JSON.parse(key); } catch { return undefined; }
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    return this.schedule(parsed[0], parsed[1], at ?? this.now());
  }
}
