import catalogData from './pricing-catalog.json' with { type: 'json' };
import type { Provider } from './safe-logger';

export interface PriceRule {
  inputMicrosPer1m: number;
  outputMicrosPer1m: number;
  cacheReadMicrosPer1m: number;
  cacheWrite5mMicrosPer1m: number;
  cacheWrite1hMicrosPer1m: number;
  longContextThresholdTokens?: number;
  longContextInputBps?: number;
  longContextOutputBps?: number;
}

/**
 * Normalized token counts with zero double-counting:
 * - inputUncachedTokens: prompt tokens NOT served from cache or cache write
 * - cacheReadTokens: prompt tokens served from cache
 * - cacheWrite5mTokens / cacheWrite1hTokens: prompt tokens written to cache
 * - outputTokens: non-reasoning output tokens
 * - reasoningTokens: reasoning/thinking tokens billed at output rate
 */
export interface NormalizedUsage {
  inputUncachedTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export const FALLBACK_UNPRICED_RULE: PriceRule = {
  inputMicrosPer1m: 15_000_000,
  outputMicrosPer1m: 75_000_000,
  cacheReadMicrosPer1m: 1_500_000,
  cacheWrite5mMicrosPer1m: 18_750_000,
  cacheWrite1hMicrosPer1m: 30_000_000,
};

type CatalogShape = {
  generatedAt: string;
  sources: string[];
  providers: Record<Provider, Record<string, PriceRule>>;
};

const catalog = catalogData as CatalogShape;

export function resolvePriceRule(
  provider: Provider,
  model: string,
): { rule: PriceRule; unpricedModel: boolean; matchedPattern: string } {
  const table = catalog.providers[provider] ?? {};
  const normalized = model.trim().toLowerCase();

  if (table[normalized]) {
    return { rule: table[normalized], unpricedModel: false, matchedPattern: normalized };
  }

  let bestPrefix = '';
  for (const key of Object.keys(table)) {
    const k = key.toLowerCase();
    if (
      (normalized.startsWith(`${k}-`) || normalized.startsWith(`${k}@`)) &&
      k.length > bestPrefix.length
    ) {
      bestPrefix = key;
    }
  }

  if (bestPrefix) {
    return { rule: table[bestPrefix], unpricedModel: false, matchedPattern: bestPrefix };
  }

  return {
    rule: FALLBACK_UNPRICED_RULE,
    unpricedModel: true,
    matchedPattern: '__fallback_unpriced__',
  };
}

const divRound = (num: bigint, den: bigint): bigint => (num + den / 2n) / den;

export function calculateCostMicros(
  provider: Provider,
  model: string,
  usage: NormalizedUsage,
): {
  costMicros: number;
  cacheSavedMicros: number;
  unpricedModel: boolean;
  matchedPattern: string;
} {
  const { rule, unpricedModel, matchedPattern } = resolvePriceRule(provider, model);

  const safe = (n: number) => BigInt(Math.max(0, Math.trunc(Number.isFinite(n) ? n : 0)));
  const inUncached = safe(usage.inputUncachedTokens);
  const cacheRead = safe(usage.cacheReadTokens);
  const cacheWrite5m = safe(usage.cacheWrite5mTokens);
  const cacheWrite1h = safe(usage.cacheWrite1hTokens);
  const outTokens = safe(usage.outputTokens);
  const reasonTokens = safe(usage.reasoningTokens);

  const totalPrompt = inUncached + cacheRead + cacheWrite5m + cacheWrite1h;
  const isLongContext =
    rule.longContextThresholdTokens !== undefined &&
    totalPrompt > BigInt(rule.longContextThresholdTokens);

  const baseInRate = BigInt(rule.inputMicrosPer1m);
  const baseOutRate = BigInt(rule.outputMicrosPer1m);
  const inRate =
    isLongContext && rule.longContextInputBps
      ? divRound(baseInRate * BigInt(rule.longContextInputBps), 10_000n)
      : baseInRate;
  const outRate =
    isLongContext && rule.longContextOutputBps
      ? divRound(baseOutRate * BigInt(rule.longContextOutputBps), 10_000n)
      : baseOutRate;

  const cacheReadRate =
    isLongContext && rule.longContextInputBps
      ? divRound(BigInt(rule.cacheReadMicrosPer1m) * BigInt(rule.longContextInputBps), 10_000n)
      : BigInt(rule.cacheReadMicrosPer1m);
  const cacheWrite5mRate =
    rule.cacheWrite5mMicrosPer1m > 0
      ? isLongContext && rule.longContextInputBps
        ? divRound(BigInt(rule.cacheWrite5mMicrosPer1m) * BigInt(rule.longContextInputBps), 10_000n)
        : BigInt(rule.cacheWrite5mMicrosPer1m)
      : inRate;
  const cacheWrite1hRate =
    rule.cacheWrite1hMicrosPer1m > 0
      ? isLongContext && rule.longContextInputBps
        ? divRound(BigInt(rule.cacheWrite1hMicrosPer1m) * BigInt(rule.longContextInputBps), 10_000n)
        : BigInt(rule.cacheWrite1hMicrosPer1m)
      : inRate;

  const cost =
    divRound(inUncached * inRate, 1_000_000n) +
    divRound(cacheRead * cacheReadRate, 1_000_000n) +
    divRound(cacheWrite5m * cacheWrite5mRate, 1_000_000n) +
    divRound(cacheWrite1h * cacheWrite1hRate, 1_000_000n) +
    divRound((outTokens + reasonTokens) * outRate, 1_000_000n);

  const uncachedBaseline = divRound(cacheRead * inRate, 1_000_000n);
  const actualCacheRead = divRound(cacheRead * cacheReadRate, 1_000_000n);
  const saved = uncachedBaseline > actualCacheRead ? uncachedBaseline - actualCacheRead : 0n;

  return {
    costMicros: Number(cost),
    cacheSavedMicros: Number(saved),
    unpricedModel,
    matchedPattern,
  };
}
