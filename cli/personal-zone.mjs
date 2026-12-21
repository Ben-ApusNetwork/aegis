// Physically isolated local BYOK request handler for /zone/personal/:provider/*.
// Hard invariant: this module accepts NO cloud gatewayUrl, NO work session, and
// NO work token refresh callback. Zero bytes can ever reach the team gateway.

import { Readable } from 'node:stream';
import { logSafe, stripSensitiveQuery } from './safe-log.mjs';

const STRIPPED_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'expect',
]);

function getPersonalUpstreamBase(provider, env) {
  if (provider === 'gemini') {
    return (env.AEGIS_PERSONAL_GEMINI_UPSTREAM || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  }
  if (provider === 'openai') {
    return (env.AEGIS_PERSONAL_OPENAI_UPSTREAM || 'https://api.openai.com').replace(/\/+$/, '');
  }
  return (env.AEGIS_PERSONAL_ANTHROPIC_UPSTREAM || 'https://api.anthropic.com').replace(/\/+$/, '');
}

function writeJson(res, statusCode, body, requestId) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': String(buf.byteLength),
    'x-request-id': requestId,
  });
  res.end(buf);
}

export async function handlePersonalZoneRequest(
  req,
  res,
  { provider, subPath, rawSearch, requestId, keychain, env },
) {
  const startedAt = Date.now();
  const route = `/zone/personal/${provider}${subPath}`;

  let personalKey = null;
  try {
    personalKey = keychain.getByokKey(provider);
  } catch {
    logSafe({
      level: 'error',
      event: 'personal.keychain_error',
      requestId,
      zone: 'personal',
      provider,
      route,
      statusCode: 500,
      errorCode: 'keychain_error',
    });
    writeJson(res, 500, { error: { code: 'keychain_error', request_id: requestId } }, requestId);
    return;
  }

  if (!personalKey) {
    logSafe({
      level: 'warn',
      event: 'personal.byok_missing',
      requestId,
      zone: 'personal',
      provider,
      route,
      statusCode: 503,
      errorCode: 'personal_byok_not_configured',
    });
    writeJson(
      res,
      503,
      { error: { code: 'personal_byok_not_configured', provider, request_id: requestId } },
      requestId,
    );
    return;
  }

  const outHeaders = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (v === undefined || STRIPPED_HEADERS.has(lk) || lk.startsWith('x-aegis-')) continue;
    outHeaders.set(lk, Array.isArray(v) ? v.join(', ') : v);
  }

  if (provider === 'gemini') {
    outHeaders.set('x-goog-api-key', personalKey);
  } else if (provider === 'openai') {
    outHeaders.set('authorization', `Bearer ${personalKey}`);
  } else {
    outHeaders.set('x-api-key', personalKey);
    if (!outHeaders.has('anthropic-version')) {
      outHeaders.set('anthropic-version', '2023-06-01');
    }
  }

  const safeQuery = stripSensitiveQuery(rawSearch);
  const upstreamUrl = `${getPersonalUpstreamBase(provider, env)}${subPath}${safeQuery}`;
  const method = (req.method || 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  try {
    const upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: outHeaders,
      body: hasBody ? Readable.toWeb(req) : undefined,
      ...(hasBody ? { duplex: 'half' } : {}),
      signal: controller.signal,
    });

    const respHeaders = {
      'content-type': upstreamRes.headers.get('content-type') || 'application/octet-stream',
      'x-request-id': requestId,
    };
    const cacheControl = upstreamRes.headers.get('cache-control');
    if (cacheControl) respHeaders['cache-control'] = cacheControl;

    res.writeHead(upstreamRes.status, respHeaders);
    res.flushHeaders?.();

    if (upstreamRes.body) {
      await new Promise((resolve) => {
        const nodeStream = Readable.fromWeb(upstreamRes.body);
        nodeStream.on('error', () => {
          if (!res.writableEnded) res.end();
          resolve();
        });
        res.on('finish', resolve);
        res.on('close', resolve);
        nodeStream.pipe(res);
      });
    } else {
      res.end();
    }

    logSafe({
      level: 'info',
      event: 'personal.completed',
      requestId,
      zone: 'personal',
      provider,
      route,
      statusCode: upstreamRes.status,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const isAbort = err && typeof err === 'object' && err.name === 'AbortError';
    if (!res.headersSent) {
      writeJson(
        res,
        isAbort ? 499 : 502,
        { error: { code: isAbort ? 'client_abort' : 'upstream_error', request_id: requestId } },
        requestId,
      );
    } else if (!res.writableEnded) {
      res.end();
    }
    logSafe({
      level: isAbort ? 'warn' : 'error',
      event: 'personal.error',
      requestId,
      zone: 'personal',
      provider,
      route,
      statusCode: isAbort ? 499 : 502,
      errorCode: isAbort ? 'client_abort' : 'upstream_error',
      latencyMs: Date.now() - startedAt,
    });
  } finally {
    res.off('close', onClose);
  }
}
