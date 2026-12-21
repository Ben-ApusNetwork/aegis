// Local dual-zone daemon bound strictly to 127.0.0.1:4318.
// - /zone/work/:provider/*     -> boundary check + outbound DLP + single-flight refresh -> Aegis cloud gateway
// - /zone/personal/:provider/* -> delegates to isolated personal-zone.mjs (zero cloud dependency)

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { scanOutboundPayload } from './dlp.mjs';
import { createKeychain, PROVIDERS } from './keychain.mjs';
import { handlePersonalZoneRequest } from './personal-zone.mjs';
import { logSafe, stripSensitiveQuery } from './safe-log.mjs';

const MAX_WORK_BODY_BYTES = 4 * 1024 * 1024; // 4 MB local prompt scan limit
const REFRESH_LEAD_MS = 5 * 60 * 1000; // Refresh 5 min before expiry
const STRIPPED_WORK_HEADERS = new Set([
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

function resolveWithExistingAncestor(targetPath) {
  let abs = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(abs)) {
    const parent = path.dirname(abs);
    if (parent === abs) break;
    tail.unshift(path.basename(abs));
    abs = parent;
  }
  let realBase = abs;
  try {
    realBase = fs.realpathSync(abs);
  } catch {
    realBase = abs;
  }
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

export function isPathInsideDir(candidatePath, rootDir) {
  if (!candidatePath || !rootDir) return false;
  let normCandidate = resolveWithExistingAncestor(candidatePath);
  let normRoot = resolveWithExistingAncestor(rootDir);
  if (process.platform === 'darwin') {
    normCandidate = normCandidate.toLowerCase();
    normRoot = normRoot.toLowerCase();
  }
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + path.sep);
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

function readBufferedBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error('payload_too_large');
        err.code = 'payload_too_large';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseZoneRoute(pathname) {
  const m = pathname.match(/^\/zone\/(work|personal)\/([a-z]+)(\/.*)?$/);
  if (!m) return null;
  const zone = m[1];
  const provider = m[2];
  const subPath = m[3] || '/';
  if (!PROVIDERS.includes(provider)) return null;
  return { zone, provider, subPath };
}

export async function startDaemon({ port = 4318, env = process.env } = {}) {
  const keychain = createKeychain(env);
  const homeDir = env.HOME || os.homedir();
  const personalDir = env.AEGIS_PERSONAL_DIR || path.join(homeDir, 'Personal');

  let refreshPromise = null;

  async function doRefresh(session) {
    const gatewayUrl = String(session.gatewayUrl || '').replace(/\/+$/, '');
    if (!gatewayUrl || !session.refreshToken) {
      return { ok: false, status: 401, code: 'work_not_logged_in' };
    }
    try {
      const res = await fetch(`${gatewayUrl}/auth/cli/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (res.status === 200 && data?.ok && data.accessToken && data.refreshToken) {
        const updated = {
          gatewayUrl,
          email: data.user?.email ?? session.email,
          role: data.user?.role ?? session.role,
          refreshToken: data.refreshToken,
          accessToken: data.accessToken,
          accessExpiresAt: Number(data.expiresAt || Date.now() + 3_600_000),
        };
        keychain.setWorkSession(updated);
        logSafe({
          level: 'info',
          event: 'work.token_refreshed',
          zone: 'work',
          statusCode: 200,
        });
        return { ok: true, token: updated.accessToken, gatewayUrl };
      }
      if (res.status === 429) {
        return { ok: false, status: 429, code: data?.error?.code || 'account_frozen' };
      }
      if (res.status === 403) {
        return { ok: false, status: 403, code: data?.error?.code || 'account_revoked' };
      }
      if (res.status === 401) {
        return { ok: false, status: 401, code: 'work_session_expired' };
      }
      return { ok: false, status: 502, code: 'gateway_unreachable' };
    } catch {
      return { ok: false, status: 502, code: 'gateway_unreachable' };
    }
  }

  async function ensureFreshWorkToken(forceRefresh = false) {
    let session = null;
    try {
      session = keychain.getWorkSession();
    } catch {
      return { ok: false, status: 500, code: 'keychain_error' };
    }
    if (!session || !session.refreshToken || !session.gatewayUrl) {
      return { ok: false, status: 401, code: 'work_not_logged_in' };
    }
    if (
      !forceRefresh &&
      typeof session.accessToken === 'string' &&
      session.accessToken &&
      typeof session.accessExpiresAt === 'number' &&
      session.accessExpiresAt - Date.now() > REFRESH_LEAD_MS
    ) {
      return {
        ok: true,
        token: session.accessToken,
        gatewayUrl: String(session.gatewayUrl).replace(/\/+$/, ''),
      };
    }

    if (!refreshPromise) {
      refreshPromise = doRefresh(session).finally(() => {
        refreshPromise = null;
      });
    }
    return refreshPromise;
  }

  async function handleWorkZoneRequest(req, res, { provider, subPath, rawSearch, requestId }) {
    const startedAt = Date.now();
    const route = `/zone/work/${provider}${subPath}`;

    // 1. Workspace boundary enforcement (blocks ~/Personal from calling company gateway)
    const zoneHint = String(req.headers['x-aegis-zone'] ?? '').trim().toLowerCase();
    const cwdHeader = String(req.headers['x-aegis-cwd'] ?? '').trim();
    if (zoneHint === 'personal' || (cwdHeader && isPathInsideDir(cwdHeader, personalDir))) {
      logSafe({
        level: 'warn',
        event: 'zone.boundary_blocked',
        requestId,
        zone: 'work',
        provider,
        route,
        statusCode: 403,
        errorCode: 'zone_boundary_violation',
      });
      writeJson(
        res,
        403,
        { error: { code: 'zone_boundary_violation', request_id: requestId } },
        requestId,
      );
      return;
    }

    // 2. Outbound DLP pre-flight scan for request bodies
    const method = (req.method || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    let bodyBuf = null;
    if (hasBody) {
      try {
        bodyBuf = await readBufferedBody(req, MAX_WORK_BODY_BYTES);
      } catch (err) {
        const tooLarge = err && typeof err === 'object' && err.code === 'payload_too_large';
        writeJson(
          res,
          tooLarge ? 413 : 400,
          { error: { code: tooLarge ? 'payload_too_large' : 'bad_request', request_id: requestId } },
          requestId,
        );
        return;
      }
      const dlp = scanOutboundPayload(bodyBuf);
      if (dlp.blocked) {
        logSafe({
          level: 'warn',
          event: 'dlp.blocked',
          requestId,
          zone: 'work',
          provider,
          route,
          statusCode: 422,
          errorCode: 'dlp_blocked',
          dlpRule: dlp.rule,
        });
        writeJson(
          res,
          422,
          { error: { code: 'dlp_blocked', rule: dlp.rule, request_id: requestId } },
          requestId,
        );
        return;
      }
    }

    // 3. Ensure fresh work JWT (single-flight refresh if near expiry)
    let auth = await ensureFreshWorkToken(false);
    if (!auth.ok) {
      logSafe({
        level: 'warn',
        event: 'work.auth_failed',
        requestId,
        zone: 'work',
        provider,
        route,
        statusCode: auth.status,
        errorCode: auth.code,
      });
      writeJson(res, auth.status, { error: { code: auth.code, request_id: requestId } }, requestId);
      return;
    }

    const safeQuery = stripSensitiveQuery(rawSearch);
    const clientTool = String(req.headers['x-aegis-client'] ?? 'aegis-daemon')
      .replace(/[^\x20-\x7E]/g, '')
      .slice(0, 32) || 'aegis-daemon';

    const buildHeaders = (accessToken) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (v === undefined || STRIPPED_WORK_HEADERS.has(lk) || lk.startsWith('x-aegis-')) continue;
        h.set(lk, Array.isArray(v) ? v.join(', ') : v);
      }
      h.set('authorization', `Bearer ${accessToken}`);
      h.set('x-aegis-client', clientTool);
      return h;
    };

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    try {
      const sendToCloud = async (token, gatewayUrl) =>
        fetch(`${gatewayUrl}/${provider}${subPath}${safeQuery}`, {
          method,
          headers: buildHeaders(token),
          body: hasBody && bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
          signal: controller.signal,
        });

      let upstreamRes = await sendToCloud(auth.token, auth.gatewayUrl);

      // Auto-recover seamlessly if cloud rotated AEGIS_JWT_SIGNING_KEY or token expired mid-flight.
      if (upstreamRes.status === 401) {
        const rawErr = await upstreamRes.text();
        let errCode = '';
        try {
          errCode = JSON.parse(rawErr)?.error?.code ?? '';
        } catch {
          errCode = '';
        }
        if (errCode === 'unauthorized') {
          const refreshed = await ensureFreshWorkToken(true);
          if (refreshed.ok) {
            upstreamRes = await sendToCloud(refreshed.token, refreshed.gatewayUrl);
          } else {
            writeJson(
              res,
              refreshed.status,
              { error: { code: refreshed.code, request_id: requestId } },
              requestId,
            );
            return;
          }
        } else {
          res.writeHead(401, {
            'content-type': 'application/json',
            'x-request-id': requestId,
          });
          res.end(rawErr);
          logSafe({
            level: 'warn',
            event: 'work.upstream_401',
            requestId,
            zone: 'work',
            provider,
            route,
            statusCode: 401,
            errorCode: errCode || 'unauthorized',
            latencyMs: Date.now() - startedAt,
          });
          return;
        }
      }

      const respHeaders = {
        'content-type': upstreamRes.headers.get('content-type') || 'application/octet-stream',
        'x-request-id': upstreamRes.headers.get('x-request-id') || requestId,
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
        event: 'work.completed',
        requestId,
        zone: 'work',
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
          { error: { code: isAbort ? 'client_abort' : 'gateway_unreachable', request_id: requestId } },
          requestId,
        );
      } else if (!res.writableEnded) {
        res.end();
      }
      logSafe({
        level: isAbort ? 'warn' : 'error',
        event: 'work.error',
        requestId,
        zone: 'work',
        provider,
        route,
        statusCode: isAbort ? 499 : 502,
        errorCode: isAbort ? 'client_abort' : 'gateway_unreachable',
        latencyMs: Date.now() - startedAt,
      });
    } finally {
      res.off('close', onClose);
    }
  }

  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    const rawUrl = req.url || '/';
    let parsed;
    try {
      parsed = new URL(rawUrl, `http://127.0.0.1:${port}`);
    } catch {
      writeJson(res, 400, { error: { code: 'bad_request', request_id: requestId } }, requestId);
      return;
    }

    if (parsed.pathname === '/health' && req.method === 'GET') {
      let session = null;
      let personalByokProviders = [];
      try {
        session = keychain.getWorkSession();
      } catch {
        session = null;
      }
      try {
        personalByokProviders = keychain.listByokProviders();
      } catch {
        personalByokProviders = [];
      }
      const bound = server.address();
      const actualPort = typeof bound === 'object' && bound ? bound.port : port;
      writeJson(
        res,
        200,
        {
          ok: true,
          product: 'aegis-daemon',
          stage: 'm2',
          bind: '127.0.0.1',
          port: actualPort,
          workLoggedIn: Boolean(session?.refreshToken && session?.gatewayUrl),
          workEmail: session?.email ?? null,
          personalByokProviders,
        },
        requestId,
      );
      return;
    }

    const match = parseZoneRoute(parsed.pathname);
    if (!match) {
      writeJson(res, 404, { error: { code: 'not_found', request_id: requestId } }, requestId);
      return;
    }

    if (match.zone === 'personal') {
      await handlePersonalZoneRequest(req, res, {
        provider: match.provider,
        subPath: match.subPath,
        rawSearch: parsed.search,
        requestId,
        keychain,
        env,
      });
      return;
    }

    await handleWorkZoneRequest(req, res, {
      provider: match.provider,
      subPath: match.subPath,
      rawSearch: parsed.search,
      requestId,
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  logSafe({
    level: 'info',
    event: 'daemon.started',
    route: `127.0.0.1:${actualPort}`,
    statusCode: 200,
  });

  return {
    server,
    port: actualPort,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
