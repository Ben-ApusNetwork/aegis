import type { Context, Hono } from 'hono';
import { authenticateApiUser } from './auth';
import { enforceBudgetBeforeRequest, recordUsageAndRollup } from './circuit-breaker';
import { calculateCostMicros, type NormalizedUsage } from './cost';
import { logSafe, type SafeErrorCode } from './safe-logger';
import { createSseUsageTap } from './sse-tap';
import { parseOptionalInt, todayUtc, type AppVariables, type Env } from './types';

const DEFAULT_GEMINI_UPSTREAM = 'https://generativelanguage.googleapis.com';
const FAILOVER_BUFFER_LIMIT_BYTES = 262_144; // 256 KB

const EMPTY_USAGE: NormalizedUsage = {
  inputUncachedTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

function getGeminiSlots(env: Env): Array<{ slot: string; key: string }> {
  const slots: Array<{ slot: string; key: string }> = [];
  if (env.GEMINI_API_KEY_1) slots.push({ slot: 'gemini_1', key: env.GEMINI_API_KEY_1 });
  if (env.GEMINI_API_KEY_2) slots.push({ slot: 'gemini_2', key: env.GEMINI_API_KEY_2 });
  return slots;
}

function getGeminiUpstreamBase(env: Env): string {
  const raw = (env.GEMINI_UPSTREAM_BASE_URL ?? '').trim();
  return (raw || DEFAULT_GEMINI_UPSTREAM).replace(/\/+$/, '');
}

function stripGeminiQuery(rawUrl: string): string {
  try {
    const incoming = new URL(rawUrl);
    const out = new URLSearchParams();
    // Preserve only safe streaming parameter; never forward client ?key=.
    const alt = incoming.searchParams.get('alt');
    if (alt === 'sse') out.set('alt', 'sse');
    const qs = out.toString();
    return qs ? `?${qs}` : '';
  } catch {
    return '';
  }
}

function parseGeminiModelAndAction(safePath: string): { model: string; action: string } {
  const marker = '/gemini/v1beta/models/';
  const rest = safePath.startsWith(marker) ? safePath.slice(marker.length) : '';
  const colonIdx = rest.indexOf(':');
  if (colonIdx === -1) {
    return { model: (rest || 'unknown').slice(0, 80), action: '' };
  }
  return {
    model: (rest.slice(0, colonIdx) || 'unknown').slice(0, 80),
    action: rest.slice(colonIdx + 1),
  };
}

function extractGeminiJsonUsage(rawBytes: ArrayBuffer): {
  usage: NormalizedUsage;
  model?: string;
} {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as Record<string, unknown>;
    const model = typeof parsed.modelVersion === 'string' ? parsed.modelVersion : undefined;
    const u = parsed.usageMetadata as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') {
      return { usage: EMPTY_USAGE, model };
    }
    const nonNeg = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
    const promptTotal = nonNeg(u.promptTokenCount);
    const cached = nonNeg(u.cachedContentTokenCount);
    const candidates = nonNeg(u.candidatesTokenCount);
    const thoughts = nonNeg(u.thoughtsTokenCount);
    return {
      model,
      usage: {
        inputUncachedTokens: Math.max(0, promptTotal - cached),
        cacheReadTokens: cached,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        // Gemini candidatesTokenCount excludes thoughtsTokenCount.
        outputTokens: candidates,
        reasoningTokens: thoughts,
      },
    };
  } catch {
    return { usage: EMPTY_USAGE };
  }
}

function buildGeminiHeaders(apiKey: string, incoming: Headers): Headers {
  const headers = new Headers();
  headers.set('content-type', incoming.get('content-type') || 'application/json');
  const accept = incoming.get('accept');
  if (accept) headers.set('accept', accept);
  headers.set('x-goog-api-key', apiKey);
  return headers;
}

export function registerGeminiRoutes(app: Hono<{ Bindings: Env; Variables: AppVariables }>): void {
  const handleGetModels = async (c: Context<{ Bindings: Env; Variables: AppVariables }>) => {
    const requestId = c.get('requestId');
    const auth = await authenticateApiUser(c);
    if (!auth.ok) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.unauthorized',
        requestId,
        route: c.get('safePath'),
        provider: 'gemini',
        statusCode: auth.status,
        errorCode: auth.code,
      });
      return c.json({ error: { code: auth.code, request_id: requestId } }, auth.status);
    }

    const budget = await enforceBudgetBeforeRequest(
      c.env.DB,
      auth.user.id,
      Date.now(),
      todayUtc(),
      {
        dailyLimitMicros: parseOptionalInt(c.env.DEFAULT_DAILY_LIMIT_MICROS),
        velocity5mLimitMicros: parseOptionalInt(c.env.DEFAULT_VELOCITY_5M_MICROS),
      },
    );
    if (!budget.ok) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event:
          budget.code === 'velocity_limit_exceeded' ? 'budget.velocity_tripped' : 'budget.blocked',
        requestId,
        route: c.get('safePath'),
        userId: auth.user.id,
        provider: 'gemini',
        statusCode: budget.status,
        errorCode: budget.code,
      });
      return c.json({ error: { code: budget.code, request_id: requestId } }, budget.status);
    }

    const slots = getGeminiSlots(c.env);
    if (slots.length === 0) {
      return c.json({ error: { code: 'upstream_not_configured', request_id: requestId } }, 503);
    }

    const subPath = c.get('safePath').slice('/gemini'.length);
    const upstreamUrl = getGeminiUpstreamBase(c.env) + subPath;
    try {
      const res = await fetch(upstreamUrl, {
        method: 'GET',
        headers: { 'x-goog-api-key': slots[0].key },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return c.json(
          { error: { code: 'upstream_error', upstream_status: res.status, request_id: requestId } },
          res.status as 400 | 404 | 429 | 500 | 502 | 503,
        );
      }
      const bytes = await res.arrayBuffer();
      return new Response(bytes, {
        status: res.status,
        headers: {
          'content-type': res.headers.get('content-type') || 'application/json',
          'x-request-id': requestId,
        },
      });
    } catch {
      return c.json({ error: { code: 'upstream_error', request_id: requestId } }, 502);
    }
  };

  app.get('/gemini/v1beta/models', handleGetModels);
  app.get('/gemini/v1beta/models/:model', handleGetModels);

  app.post('/gemini/v1beta/models/*', async (c) => {
    const requestId = c.get('requestId');
    const auth = await authenticateApiUser(c);
    if (!auth.ok) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.unauthorized',
        requestId,
        route: c.get('safePath'),
        provider: 'gemini',
        statusCode: auth.status,
        errorCode: auth.code,
      });
      return c.json({ error: { code: auth.code, request_id: requestId } }, auth.status);
    }

    const startedAt = Date.now();
    const usageDate = todayUtc();
    const { model: modelFromPath, action } = parseGeminiModelAndAction(c.get('safePath'));
    let isStream = action === 'streamGenerateContent';
    if (!isStream) {
      try {
        isStream = new URL(c.req.url).searchParams.get('alt') === 'sse';
      } catch {
        isStream = false;
      }
    }
    const clientTool = (c.req.header('x-aegis-client') ?? 'gemini-direct').slice(0, 32);

    const budget = await enforceBudgetBeforeRequest(c.env.DB, auth.user.id, startedAt, usageDate, {
      dailyLimitMicros: parseOptionalInt(c.env.DEFAULT_DAILY_LIMIT_MICROS),
      velocity5mLimitMicros: parseOptionalInt(c.env.DEFAULT_VELOCITY_5M_MICROS),
    });
    if (!budget.ok) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event:
          budget.code === 'velocity_limit_exceeded' ? 'budget.velocity_tripped' : 'budget.blocked',
        requestId,
        route: c.get('safePath'),
        userId: auth.user.id,
        provider: 'gemini',
        model: modelFromPath,
        statusCode: budget.status,
        errorCode: budget.code,
      });
      return c.json({ error: { code: budget.code, request_id: requestId } }, budget.status);
    }

    const slots = getGeminiSlots(c.env);
    if (slots.length === 0) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'proxy.error',
        requestId,
        route: c.get('safePath'),
        userId: auth.user.id,
        provider: 'gemini',
        model: modelFromPath,
        statusCode: 503,
        errorCode: 'upstream_not_configured',
      });
      return c.json({ error: { code: 'upstream_not_configured', request_id: requestId } }, 503);
    }

    const subPath = c.get('safePath').slice('/gemini'.length);
    const upstreamUrl = getGeminiUpstreamBase(c.env) + subPath + stripGeminiQuery(c.req.url);
    const timeoutMs = parseOptionalInt(c.env.AEGIS_M0_UPSTREAM_TIMEOUT_MS) ?? 60_000;

    // Buffer small payloads only when a backup Gemini key slot exists for 429 failover.
    // Otherwise pipe req.body zero-copy to stay well under Workers Free 10ms CPU cap.
    const contentLen = Number(c.req.header('content-length') ?? '0');
    const canRetry =
      slots.length > 1 && Number.isFinite(contentLen) && contentLen > 0 && contentLen <= FAILOVER_BUFFER_LIMIT_BYTES;
    const bufferedBody = canRetry ? await c.req.arrayBuffer() : null;

    let chosenSlot = slots[0].slot;
    let retryCount = 0;
    let upstreamRes: Response | undefined;
    let lastErrorCode: SafeErrorCode | undefined;

    for (let i = 0; i < slots.length; i++) {
      const candidate = slots[i];
      chosenSlot = candidate.slot;
      try {
        const res = await fetch(upstreamUrl, {
          method: 'POST',
          headers: buildGeminiHeaders(candidate.key, c.req.raw.headers),
          body: bufferedBody !== null ? bufferedBody : c.req.raw.body,
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 429 && i < slots.length - 1 && bufferedBody !== null) {
          await res.body?.cancel();
          retryCount += 1;
          logSafe({
            ts: new Date().toISOString(),
            level: 'warn',
            event: 'proxy.retry',
            requestId,
            route: c.get('safePath'),
            userId: auth.user.id,
            provider: 'gemini',
            model: modelFromPath,
            keySlot: candidate.slot,
            statusCode: 429,
            errorCode: 'upstream_rate_limit',
            retryCount,
          });
          continue;
        }

        upstreamRes = res;
        break;
      } catch (err) {
        const isTimeout =
          err instanceof DOMException
            ? err.name === 'TimeoutError' || err.name === 'AbortError'
            : typeof err === 'object' &&
              err !== null &&
              'name' in err &&
              (err.name === 'TimeoutError' || err.name === 'AbortError');
        lastErrorCode = isTimeout ? 'upstream_timeout' : 'upstream_error';
        break;
      }
    }

    if (!upstreamRes) {
      const statusCode = lastErrorCode === 'upstream_timeout' ? 504 : 502;
      const errCode: SafeErrorCode = lastErrorCode ?? 'upstream_error';
      const latencyMs = Date.now() - startedAt;
      c.executionCtx.waitUntil(
        recordUsageAndRollup(c.env.DB, {
          requestId,
          occurredAt: startedAt,
          usageDate,
          userId: auth.user.id,
          provider: 'gemini',
          model: modelFromPath,
          keySlot: chosenSlot,
          clientTool,
          stream: isStream,
          statusCode,
          errorCode: errCode,
          retryCount,
          latencyMs,
          usage: EMPTY_USAGE,
          costMicros: 0,
          cacheSavedMicros: 0,
          unpricedModel: false,
        }),
      );
      logSafe({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'proxy.error',
        requestId,
        route: c.get('safePath'),
        userId: auth.user.id,
        provider: 'gemini',
        model: modelFromPath,
        keySlot: chosenSlot,
        statusCode,
        errorCode: errCode,
        retryCount,
        latencyMs,
      });
      return c.json({ error: { code: errCode, request_id: requestId } }, statusCode);
    }

    if (!upstreamRes.ok) {
      await upstreamRes.body?.cancel();
      const latencyMs = Date.now() - startedAt;
      const errCode: SafeErrorCode =
        upstreamRes.status === 429 ? 'upstream_rate_limit' : 'upstream_error';
      c.executionCtx.waitUntil(
        recordUsageAndRollup(c.env.DB, {
          requestId,
          occurredAt: startedAt,
          usageDate,
          userId: auth.user.id,
          provider: 'gemini',
          model: modelFromPath,
          keySlot: chosenSlot,
          clientTool,
          stream: isStream,
          statusCode: upstreamRes.status,
          errorCode: errCode,
          retryCount,
          latencyMs,
          usage: EMPTY_USAGE,
          costMicros: 0,
          cacheSavedMicros: 0,
          unpricedModel: false,
        }),
      );
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'proxy.error',
        requestId,
        route: c.get('safePath'),
        userId: auth.user.id,
        provider: 'gemini',
        model: modelFromPath,
        keySlot: chosenSlot,
        statusCode: upstreamRes.status,
        errorCode: errCode,
        retryCount,
        latencyMs,
      });
      return c.json(
        { error: { code: errCode, upstream_status: upstreamRes.status, request_id: requestId } },
        upstreamRes.status as 400 | 404 | 429 | 500 | 502 | 503,
      );
    }

    if (isStream && upstreamRes.body) {
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const tap = createSseUsageTap(
        'gemini',
        startedAt,
        upstreamRes.body,
        ({ usage, model, ttftMs, aborted }) => {
          const finalModel = model || modelFromPath;
          const priced = calculateCostMicros('gemini', finalModel, usage);
          const latencyMs = Date.now() - startedAt;
          const errCode: SafeErrorCode | undefined = aborted ? 'client_abort' : undefined;

          recordUsageAndRollup(c.env.DB, {
            requestId,
            occurredAt: startedAt,
            usageDate,
            userId: auth.user.id,
            provider: 'gemini',
            model: finalModel,
            keySlot: chosenSlot,
            clientTool,
            stream: true,
            statusCode: aborted ? 499 : upstreamRes.status,
            errorCode: errCode,
            retryCount,
            latencyMs,
            ttftMs,
            usage,
            costMicros: priced.costMicros,
            cacheSavedMicros: priced.cacheSavedMicros,
            unpricedModel: priced.unpricedModel,
          })
            .catch(() => {})
            .finally(() => {
              logSafe({
                ts: new Date().toISOString(),
                level: aborted ? 'warn' : 'info',
                event: aborted ? 'proxy.client_abort' : 'proxy.completed',
                requestId,
                route: c.get('safePath'),
                userId: auth.user.id,
                provider: 'gemini',
                model: finalModel,
                keySlot: chosenSlot,
                statusCode: aborted ? 499 : upstreamRes.status,
                errorCode: errCode,
                retryCount,
                latencyMs,
                ttftMs,
                inputTokens: usage.inputUncachedTokens,
                outputTokens: usage.outputTokens,
                cacheReadTokens: usage.cacheReadTokens,
                cacheWriteTokens: 0,
                reasoningTokens: usage.reasoningTokens,
                costMicros: priced.costMicros,
                unpricedModel: priced.unpricedModel,
              });
              resolveDone();
            });
        },
      );

      c.executionCtx.waitUntil(donePromise);
      const outHeaders = new Headers();
      outHeaders.set(
        'content-type',
        upstreamRes.headers.get('content-type') || 'text/event-stream; charset=utf-8',
      );
      outHeaders.set('cache-control', 'no-cache');
      outHeaders.set('x-request-id', requestId);
      return new Response(tap.stream, { status: upstreamRes.status, headers: outHeaders });
    }

    const rawBytes = await upstreamRes.arrayBuffer();
    const latencyMs = Date.now() - startedAt;
    const { usage, model } = extractGeminiJsonUsage(rawBytes);
    const finalModel = model || modelFromPath;
    const priced = calculateCostMicros('gemini', finalModel, usage);

    c.executionCtx.waitUntil(
      recordUsageAndRollup(c.env.DB, {
        requestId,
        occurredAt: startedAt,
        usageDate,
        userId: auth.user.id,
        provider: 'gemini',
        model: finalModel,
        keySlot: chosenSlot,
        clientTool,
        stream: false,
        statusCode: upstreamRes.status,
        retryCount,
        latencyMs,
        usage,
        costMicros: priced.costMicros,
        cacheSavedMicros: priced.cacheSavedMicros,
        unpricedModel: priced.unpricedModel,
      }),
    );

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'proxy.completed',
      requestId,
      route: c.get('safePath'),
      userId: auth.user.id,
      provider: 'gemini',
      model: finalModel,
      keySlot: chosenSlot,
      statusCode: upstreamRes.status,
      retryCount,
      latencyMs,
      inputTokens: usage.inputUncachedTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens: usage.reasoningTokens,
      costMicros: priced.costMicros,
      unpricedModel: priced.unpricedModel,
    });

    return new Response(rawBytes, {
      status: upstreamRes.status,
      headers: {
        'content-type': upstreamRes.headers.get('content-type') || 'application/json',
        'x-request-id': requestId,
      },
    });
  });
}
