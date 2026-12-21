import { Hono } from 'hono';
import { registerAuthRoutes } from './auth';
import {
  enforceBudgetBeforeRequest,
  recordUsageAndRollup,
  setMemberFreezeState,
} from './circuit-breaker';
import { calculateCostMicros, type NormalizedUsage } from './cost';
import { registerDashboardRoutes } from './dashboard';
import { registerGeminiRoutes } from './gemini-proxy';
import { logSafe, sanitizeUrlPathname, type Provider, type SafeErrorCode } from './safe-logger';
import { createSseUsageTap } from './sse-tap';
import { parseOptionalInt, todayUtc, type AppVariables, type Env } from './types';

export type { Env };

const EMPTY_USAGE: NormalizedUsage = {
  inputUncachedTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function isProvider(raw: string): raw is Provider {
  return raw === 'openai' || raw === 'anthropic' || raw === 'gemini';
}

function getKeySlots(env: Env, provider: Provider): Array<{ slot: string; key: string }> {
  const slots: Array<{ slot: string; key: string }> = [];
  if (provider === 'openai') {
    if (env.OPENAI_API_KEY_1) slots.push({ slot: 'openai_1', key: env.OPENAI_API_KEY_1 });
    if (env.OPENAI_API_KEY_2) slots.push({ slot: 'openai_2', key: env.OPENAI_API_KEY_2 });
  } else if (provider === 'anthropic') {
    if (env.ANTHROPIC_API_KEY_1) slots.push({ slot: 'anthropic_1', key: env.ANTHROPIC_API_KEY_1 });
    if (env.ANTHROPIC_API_KEY_2) slots.push({ slot: 'anthropic_2', key: env.ANTHROPIC_API_KEY_2 });
  } else {
    if (env.GEMINI_API_KEY_1) slots.push({ slot: 'gemini_1', key: env.GEMINI_API_KEY_1 });
    if (env.GEMINI_API_KEY_2) slots.push({ slot: 'gemini_2', key: env.GEMINI_API_KEY_2 });
  }
  return slots;
}

function buildUpstreamHeaders(
  provider: Provider,
  apiKey: string,
  incoming: Headers,
): Headers {
  const headers = new Headers();
  headers.set('content-type', incoming.get('content-type') || 'application/json');
  const accept = incoming.get('accept');
  if (accept) headers.set('accept', accept);

  if (provider === 'openai') {
    headers.set('authorization', `Bearer ${apiKey}`);
    const beta = incoming.get('openai-beta');
    if (beta) headers.set('openai-beta', beta);
  } else if (provider === 'anthropic') {
    headers.set('x-api-key', apiKey);
    headers.set('anthropic-version', incoming.get('anthropic-version') || '2023-06-01');
    const beta = incoming.get('anthropic-beta');
    if (beta) headers.set('anthropic-beta', beta);
  } else {
    headers.set('x-goog-api-key', apiKey);
  }

  return headers;
}

function stripUpstreamQuery(rawUrl: string): string {
  try {
    const incoming = new URL(rawUrl);
    const out = new URLSearchParams();
    // Preserve only safe streaming flag; strip ?key=, ?api_key=, ?token=, etc.
    const alt = incoming.searchParams.get('alt');
    if (alt === 'sse') out.set('alt', 'sse');
    const qs = out.toString();
    return qs ? `?${qs}` : '';
  } catch {
    return '';
  }
}

export const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// Outermost zero-secret middleware: assign request ID and strip query strings before routing.
app.use('*', async (c, next) => {
  const requestId = crypto.randomUUID();
  const { pathname } = sanitizeUrlPathname(c.req.url);
  c.set('requestId', requestId);
  c.set('safePath', pathname);
  c.header('x-request-id', requestId);
  await next();
});

// Never serialize err.message or err.stack: raw errors can contain URLs or request payloads.
app.onError((_err, c) => {
  const requestId = c.get('requestId') || crypto.randomUUID();
  logSafe({
    ts: new Date().toISOString(),
    level: 'error',
    event: 'server.error',
    requestId,
    route: c.get('safePath'),
    statusCode: 500,
    errorCode: 'internal_error',
  });
  return c.json({ error: { code: 'internal_error', request_id: requestId } }, 500);
});

app.get('/health', (c) => {
  const requestId = c.get('requestId');
  const probeEnabled = c.env.AEGIS_ENABLE_M0_PROBE === '1';
  logSafe({
    ts: new Date().toISOString(),
    level: 'info',
    event: 'health.ok',
    requestId,
    route: c.get('safePath'),
    statusCode: 200,
  });
  return c.json({
    ok: true,
    product: 'aegis',
    stage: 'm3',
    mode: probeEnabled ? 'm0-probe' : 'fail-closed',
    protocols: { gemini: true, openai: false, anthropic: false },
  });
});

// M1 routes: Corporate Google Workspace OIDC, Read-Only Dashboard, and Gemini native proxy.
registerAuthRoutes(app);
registerDashboardRoutes(app);
registerGeminiRoutes(app);

// Local black-box verifier probe routes. Strictly disabled unless AEGIS_ENABLE_M0_PROBE === '1'.
app.use('/internal/m0-probe/*', async (c, next) => {
  const requestId = c.get('requestId');
  if (c.env.AEGIS_ENABLE_M0_PROBE !== '1') {
    logSafe({
      ts: new Date().toISOString(),
      level: 'warn',
      event: 'auth.locked_m0',
      requestId,
      route: c.get('safePath'),
      statusCode: 404,
      errorCode: 'not_found',
    });
    return c.json({ error: { code: 'not_found', request_id: requestId } }, 404);
  }
  const expected = c.env.AEGIS_M0_PROBE_TOKEN ?? '';
  const provided = c.req.header('x-aegis-probe-token') ?? '';
  if (!expected || !provided || !timingSafeEqualStr(provided, expected)) {
    logSafe({
      ts: new Date().toISOString(),
      level: 'warn',
      event: 'auth.unauthorized',
      requestId,
      route: c.get('safePath'),
      statusCode: 401,
      errorCode: 'unauthorized',
    });
    return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 401);
  }
  await next();
});

app.post('/internal/m0-probe/admin/freeze', async (c) => {
  const requestId = c.get('requestId');
  let body: { targetUserId?: string; freeze?: boolean; actorUserId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
  }
  if (!body.targetUserId || typeof body.freeze !== 'boolean') {
    return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
  }
  const result = await setMemberFreezeState(
    c.env.DB,
    body.actorUserId ?? null,
    body.targetUserId,
    body.freeze,
    Date.now(),
  );
  if (!result.found) {
    return c.json({ error: { code: 'not_found', request_id: requestId } }, 404);
  }
  logSafe({
    ts: new Date().toISOString(),
    level: 'info',
    event: 'admin.freeze_updated',
    requestId,
    route: c.get('safePath'),
    userId: body.targetUserId,
    statusCode: 200,
  });
  return c.json({ ok: true, status: result.status });
});

app.post('/internal/m0-probe/proxy/:provider/*', async (c) => {
  const requestId = c.get('requestId');
  const providerRaw = c.req.param('provider');
  if (!isProvider(providerRaw)) {
    return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
  }
  const provider: Provider = providerRaw;
  const userId = c.req.header('x-aegis-test-user') ?? '';
  const modelHeader = (c.req.header('x-aegis-model') ?? 'unknown').slice(0, 80);
  const clientTool = (c.req.header('x-aegis-client') ?? 'probe').slice(0, 32);
  const isStream = c.req.header('x-aegis-stream') !== '0';

  if (!userId || !c.env.AEGIS_M0_UPSTREAM_URL) {
    return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
  }

  const startedAt = Date.now();
  const usageDate = todayUtc();

  const budget = await enforceBudgetBeforeRequest(c.env.DB, userId, startedAt, usageDate, {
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
      userId,
      provider,
      model: modelHeader,
      statusCode: budget.status,
      errorCode: budget.code,
    });
    return c.json({ error: { code: budget.code, request_id: requestId } }, budget.status);
  }

  const slots = getKeySlots(c.env, provider);
  if (slots.length === 0) {
    return c.json({ error: { code: 'internal_error', request_id: requestId } }, 500);
  }

  const prefix = `/internal/m0-probe/proxy/${provider}`;
  const subPath = c.get('safePath').slice(prefix.length) || '/';
  const upstreamUrl =
    c.env.AEGIS_M0_UPSTREAM_URL.replace(/\/+$/, '') + subPath + stripUpstreamQuery(c.req.url);
  const timeoutMs = parseOptionalInt(c.env.AEGIS_M0_UPSTREAM_TIMEOUT_MS) ?? 10_000;

  // For zero-copy large payloads (single slot or explicit no-retry), pipe req.body directly.
  const canRetry = slots.length > 1 && c.req.header('x-aegis-no-retry') !== '1';
  const bodyForRetry = canRetry ? await c.req.arrayBuffer() : null;

  let chosenSlot = slots[0].slot;
  let retryCount = 0;
  let upstreamRes: Response | undefined;
  let lastErrorCode: SafeErrorCode | undefined;

  for (let i = 0; i < slots.length; i++) {
    const candidate = slots[i];
    chosenSlot = candidate.slot;
    const reqBody = bodyForRetry !== null ? bodyForRetry : c.req.raw.body;

    try {
      const res = await fetch(upstreamUrl, {
        method: 'POST',
        headers: buildUpstreamHeaders(provider, candidate.key, c.req.raw.headers),
        body: reqBody,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429 && i < slots.length - 1 && bodyForRetry !== null) {
        // Discard error body without reading/logging content.
        await res.body?.cancel();
        retryCount += 1;
        logSafe({
          ts: new Date().toISOString(),
          level: 'warn',
          event: 'proxy.retry',
          requestId,
          route: c.get('safePath'),
          userId,
          provider,
          model: modelHeader,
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
    const latencyMs = Date.now() - startedAt;
    const errCode: SafeErrorCode = lastErrorCode ?? 'upstream_error';
    c.executionCtx.waitUntil(
      recordUsageAndRollup(c.env.DB, {
        requestId,
        occurredAt: startedAt,
        usageDate,
        userId,
        provider,
        model: modelHeader,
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
      userId,
      provider,
      model: modelHeader,
      keySlot: chosenSlot,
      statusCode,
      errorCode: errCode,
      retryCount,
      latencyMs,
    });
    return c.json({ error: { code: errCode, request_id: requestId } }, statusCode);
  }

  if (!upstreamRes.ok) {
    // Discard upstream error body completely — never echo or log potentially toxic reflections.
    await upstreamRes.body?.cancel();
    const latencyMs = Date.now() - startedAt;
    const errCode: SafeErrorCode =
      upstreamRes.status === 429 ? 'upstream_rate_limit' : 'upstream_error';
    c.executionCtx.waitUntil(
      recordUsageAndRollup(c.env.DB, {
        requestId,
        occurredAt: startedAt,
        usageDate,
        userId,
        provider,
        model: modelHeader,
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
      userId,
      provider,
      model: modelHeader,
      keySlot: chosenSlot,
      statusCode: upstreamRes.status,
      errorCode: errCode,
      retryCount,
      latencyMs,
    });
    return c.json(
      { error: { code: errCode, upstream_status: upstreamRes.status, request_id: requestId } },
      upstreamRes.status as 400 | 429 | 500 | 502 | 503,
    );
  }

  if (isStream && upstreamRes.body) {
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const tap = createSseUsageTap(
      provider,
      startedAt,
      upstreamRes.body,
      ({ usage, model, ttftMs, aborted }) => {
      const finalModel = model || modelHeader;
      const priced = calculateCostMicros(provider, finalModel, usage);
      const latencyMs = Date.now() - startedAt;
      const errCode: SafeErrorCode | undefined = aborted ? 'client_abort' : undefined;

      recordUsageAndRollup(c.env.DB, {
        requestId,
        occurredAt: startedAt,
        usageDate,
        userId,
        provider,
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
            userId,
            provider,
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
            cacheWriteTokens: usage.cacheWrite5mTokens + usage.cacheWrite1hTokens,
            reasoningTokens: usage.reasoningTokens,
            costMicros: priced.costMicros,
            unpricedModel: priced.unpricedModel,
          });
          resolveDone();
        });
    });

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

  // Non-streaming JSON success path.
  const rawBytes = await upstreamRes.arrayBuffer();
  const latencyMs = Date.now() - startedAt;
  let usage: NormalizedUsage = EMPTY_USAGE;
  let finalModel = modelHeader;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as Record<string, unknown>;
    if (typeof parsed.model === 'string') finalModel = parsed.model;
    if (provider === 'anthropic' && parsed.usage && typeof parsed.usage === 'object') {
      const u = parsed.usage as Record<string, unknown>;
      usage = {
        inputUncachedTokens: Number(u.input_tokens ?? 0) || 0,
        cacheReadTokens: Number(u.cache_read_input_tokens ?? 0) || 0,
        cacheWrite5mTokens: Number(u.cache_creation_input_tokens ?? 0) || 0,
        cacheWrite1hTokens: 0,
        outputTokens: Number(u.output_tokens ?? 0) || 0,
        reasoningTokens: 0,
      };
    }
  } catch {
    // Keep EMPTY_USAGE if non-JSON.
  }
  const priced = calculateCostMicros(provider, finalModel, usage);
  c.executionCtx.waitUntil(
    recordUsageAndRollup(c.env.DB, {
      requestId,
      occurredAt: startedAt,
      usageDate,
      userId,
      provider,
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
    userId,
    provider,
    model: finalModel,
    keySlot: chosenSlot,
    statusCode: upstreamRes.status,
    retryCount,
    latencyMs,
    inputTokens: usage.inputUncachedTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWrite5mTokens + usage.cacheWrite1hTokens,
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

// Protocols not yet enabled on the cloud gateway fail closed. The `locked_m0` code is kept
// for compatibility (CLI doctor, Skills and the verifier match on it).
const lockM0 = (c: {
  get: (key: 'requestId' | 'safePath') => string;
  json: (body: unknown, status: 401) => Response;
}) => {
  const requestId = c.get('requestId');
  logSafe({
    ts: new Date().toISOString(),
    level: 'warn',
    event: 'auth.locked_m0',
    requestId,
    route: c.get('safePath'),
    statusCode: 401,
    errorCode: 'locked_m0',
  });
  return c.json(
    {
      error: {
        code: 'locked_m0',
        message: 'This protocol is not enabled on the Aegis cloud gateway yet. Only Gemini is available.',
        request_id: requestId,
      },
    },
    401,
  );
};

app.all('/openai/*', lockM0);
app.all('/anthropic/*', lockM0);
app.all('/zone/*', lockM0);

app.notFound((c) => {
  const requestId = c.get('requestId');
  logSafe({
    ts: new Date().toISOString(),
    level: 'warn',
    event: 'route.not_found',
    requestId,
    route: c.get('safePath'),
    statusCode: 404,
    errorCode: 'not_found',
  });
  return c.json({ error: { code: 'not_found', request_id: requestId } }, 404);
});

export default app;
