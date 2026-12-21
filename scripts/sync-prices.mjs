// Cross-checks open-source pricing catalogs (models.dev + LiteLLM),
// warns on >5% divergence, applies local pricing-overrides.json on top,
// and writes src/pricing-catalog.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const overridesPath = path.join(root, 'src/pricing-overrides.json');
const catalogPath = path.join(root, 'src/pricing-catalog.json');

const MODELS_DEV_URL = 'https://models.dev/api.json';
const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const toMicros = (usdPer1m) => Math.round(Number(usdPer1m) * 1_000_000);
const isPositiveNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function fetchJson(url, timeoutMs = 10_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function pctDiff(a, b) {
  if (a === 0 && b === 0) return 0;
  const denom = Math.max(a, b, 1);
  return Math.abs(a - b) / denom;
}

function extractModelsDev(raw) {
  const out = { openai: {}, anthropic: {}, gemini: {} };
  const map = { openai: 'openai', anthropic: 'anthropic', google: 'gemini' };
  for (const [srcProv, dstProv] of Object.entries(map)) {
    const models = raw?.[srcProv]?.models;
    if (!models || typeof models !== 'object') continue;
    for (const [id, info] of Object.entries(models)) {
      const cost = info?.cost;
      if (!cost || !isPositiveNum(cost.input) || !isPositiveNum(cost.output)) continue;
      out[dstProv][id.toLowerCase()] = {
        inputMicrosPer1m: toMicros(cost.input),
        outputMicrosPer1m: toMicros(cost.output),
        cacheReadMicrosPer1m: isPositiveNum(cost.cache_read) ? toMicros(cost.cache_read) : 0,
        cacheWrite5mMicrosPer1m: isPositiveNum(cost.cache_write) ? toMicros(cost.cache_write) : 0,
        cacheWrite1hMicrosPer1m: 0,
      };
    }
  }
  return out;
}

function extractLiteLlm(raw) {
  const out = { openai: {}, anthropic: {}, gemini: {} };
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, info] of Object.entries(raw)) {
    if (!info || typeof info !== 'object') continue;
    const prov = info.litellm_provider;
    let dst = null;
    if (prov === 'openai') dst = 'openai';
    else if (prov === 'anthropic') dst = 'anthropic';
    else if (prov === 'gemini') dst = 'gemini';
    if (!dst) continue;
    if (id.includes('/')) continue; // skip provider-prefixed aliases
    if (!isPositiveNum(info.input_cost_per_token) || !isPositiveNum(info.output_cost_per_token)) {
      continue;
    }
    const cleanId = id.toLowerCase();
    out[dst][cleanId] = {
      inputMicrosPer1m: Math.round(info.input_cost_per_token * 1_000_000 * 1_000_000),
      outputMicrosPer1m: Math.round(info.output_cost_per_token * 1_000_000 * 1_000_000),
      cacheReadMicrosPer1m: isPositiveNum(info.cache_read_input_token_cost)
        ? Math.round(info.cache_read_input_token_cost * 1_000_000 * 1_000_000)
        : 0,
      cacheWrite5mMicrosPer1m: isPositiveNum(info.cache_creation_input_token_cost)
        ? Math.round(info.cache_creation_input_token_cost * 1_000_000 * 1_000_000)
        : 0,
      cacheWrite1hMicrosPer1m: isPositiveNum(info.cache_creation_input_token_cost_above_1hr)
        ? Math.round(info.cache_creation_input_token_cost_above_1hr * 1_000_000 * 1_000_000)
        : 0,
    };
  }
  return out;
}

const overrides = readJson(overridesPath);
if (process.argv.includes('--offline-check')) {
  const existing = readJson(catalogPath);
  for (const prov of ['openai', 'anthropic', 'gemini']) {
    const count = Object.keys(existing.providers?.[prov] ?? {}).length;
    if (count === 0) throw new Error(`Catalog missing models for provider: ${prov}`);
  }
  console.log('Offline pricing catalog check OK:', {
    openai: Object.keys(existing.providers.openai).length,
    anthropic: Object.keys(existing.providers.anthropic).length,
    gemini: Object.keys(existing.providers.gemini).length,
  });
  process.exit(0);
}

const sources = [];
let md = { openai: {}, anthropic: {}, gemini: {} };
let ll = { openai: {}, anthropic: {}, gemini: {} };

const [mdRes, llRes] = await Promise.allSettled([fetchJson(MODELS_DEV_URL), fetchJson(LITELLM_URL)]);
if (mdRes.status === 'fulfilled') {
  md = extractModelsDev(mdRes.value);
  sources.push('models.dev');
} else {
  console.warn(`WARN: models.dev fetch failed: ${mdRes.reason?.message ?? 'unknown'}`);
}
if (llRes.status === 'fulfilled') {
  ll = extractLiteLlm(llRes.value);
  sources.push('litellm');
} else {
  console.warn(`WARN: litellm fetch failed: ${llRes.reason?.message ?? 'unknown'}`);
}

const merged = { openai: {}, anthropic: {}, gemini: {} };
let warnings = 0;

for (const prov of ['openai', 'anthropic', 'gemini']) {
  const keys = new Set([
    ...Object.keys(ll[prov]),
    ...Object.keys(md[prov]),
    ...Object.keys(overrides[prov] ?? {}),
  ]);

  for (const model of [...keys].sort()) {
    const a = md[prov][model];
    const b = ll[prov][model];
    const ov = overrides[prov]?.[model];

    if (a && b) {
      const inDiff = pctDiff(a.inputMicrosPer1m, b.inputMicrosPer1m);
      const outDiff = pctDiff(a.outputMicrosPer1m, b.outputMicrosPer1m);
      if (inDiff > 0.05 || outDiff > 0.05) {
        warnings += 1;
        console.warn(
          `WARN [divergence] ${prov}/${model}: models.dev=(${a.inputMicrosPer1m}/${a.outputMicrosPer1m}) vs litellm=(${b.inputMicrosPer1m}/${b.outputMicrosPer1m})`,
        );
      }
    }

    // Prefer models.dev (USD/1M) as cleaner base, fill missing fields from LiteLLM,
    // and always apply curated local overrides on top.
    const base = a ?? b;
    if (!base && !ov) continue;

    merged[prov][model] = {
      inputMicrosPer1m: ov?.inputMicrosPer1m ?? base.inputMicrosPer1m,
      outputMicrosPer1m: ov?.outputMicrosPer1m ?? base.outputMicrosPer1m,
      cacheReadMicrosPer1m: ov?.cacheReadMicrosPer1m ?? base.cacheReadMicrosPer1m ?? 0,
      cacheWrite5mMicrosPer1m:
        ov?.cacheWrite5mMicrosPer1m ??
        b?.cacheWrite5mMicrosPer1m ??
        base.cacheWrite5mMicrosPer1m ??
        0,
      cacheWrite1hMicrosPer1m:
        ov?.cacheWrite1hMicrosPer1m ??
        b?.cacheWrite1hMicrosPer1m ??
        base.cacheWrite1hMicrosPer1m ??
        0,
      ...(ov?.longContextThresholdTokens !== undefined
        ? {
            longContextThresholdTokens: ov.longContextThresholdTokens,
            longContextInputBps: ov.longContextInputBps,
            longContextOutputBps: ov.longContextOutputBps,
          }
        : {}),
    };
  }
}

sources.push('local-overrides');
const out = {
  generatedAt: new Date().toISOString(),
  sources,
  providers: merged,
};

fs.writeFileSync(catalogPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log(
  `Synced ${catalogPath} from [${sources.join(', ')}]: openai=${Object.keys(merged.openai).length}, anthropic=${Object.keys(merged.anthropic).length}, gemini=${Object.keys(merged.gemini).length}, warnings=${warnings}`,
);
