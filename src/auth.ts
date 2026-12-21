import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { logSafe } from './safe-logger';
import type { AppVariables, AuthUser, Env } from './types';

const DEFAULT_GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

const OIDC_STATE_COOKIE = 'aegis_oidc_state';
const SESSION_COOKIE = 'aegis_session';
const DEFAULT_API_TOKEN_TTL_SECONDS = 3600; // 1 hour
const DEFAULT_WEB_SESSION_TTL_SECONDS = 28800; // 8 hours
const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 30;
const CLI_HANDOFF_TTL_SECONDS = 60;
const OIDC_STATE_TTL_SECONDS = 600; // 10 minutes
const JWKS_CACHE_TTL_MS = 15 * 60 * 1000;

function parseClampedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function getApiTokenTtlSeconds(env: Env): number {
  return parseClampedInt(env.AEGIS_API_TOKEN_TTL_SECONDS, DEFAULT_API_TOKEN_TTL_SECONDS, 300, 86400);
}

export function getWebSessionTtlSeconds(env: Env): number {
  return parseClampedInt(env.AEGIS_WEB_SESSION_TTL_SECONDS, DEFAULT_WEB_SESSION_TTL_SECONDS, 900, 86400);
}

export function getRefreshTokenTtlDays(env: Env): number {
  return parseClampedInt(env.AEGIS_REFRESH_TOKEN_TTL_DAYS, DEFAULT_REFRESH_TOKEN_TTL_DAYS, 1, 90);
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return new Uint8Array(digest);
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = await sha256Bytes(input);
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Base64Url(input: string): Promise<string> {
  return base64UrlEncode(await sha256Bytes(input));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function sanitizeDeviceLabel(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || 'mac-cli';
}

function isUserFrozen(user: AuthUser, nowMs: number): boolean {
  return user.status === 'frozen' || (user.frozen_until !== null && user.frozen_until > nowMs);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

type JwtPayload = Record<string, unknown>;

interface JwkEntry {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

const jwksCache = new Map<string, { keys: JwkEntry[]; fetchedAt: number }>();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) {
    throw new Error('invalid_base64url');
  }
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

function isLoopbackRequest(reqUrl: string): boolean {
  try {
    const h = new URL(reqUrl).hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

function isHttpsRequest(reqUrl: string): boolean {
  try {
    return new URL(reqUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

function getOidcEndpoints(env: Env, reqUrl: string) {
  const allowOverride = isLoopbackRequest(reqUrl);
  return {
    authUrl: allowOverride && env.GOOGLE_OIDC_AUTH_URL ? env.GOOGLE_OIDC_AUTH_URL : DEFAULT_GOOGLE_AUTH_URL,
    tokenUrl: allowOverride && env.GOOGLE_OIDC_TOKEN_URL ? env.GOOGLE_OIDC_TOKEN_URL : DEFAULT_GOOGLE_TOKEN_URL,
    jwksUrl: allowOverride && env.GOOGLE_OIDC_JWKS_URL ? env.GOOGLE_OIDC_JWKS_URL : DEFAULT_GOOGLE_JWKS_URL,
  };
}

function hasAuthConfig(env: Env): {
  ok: true;
  domain: string;
  clientId: string;
  clientSecret: string;
  signingKey: string;
} | { ok: false } {
  const domain = (env.COMPANY_WORKSPACE_DOMAIN ?? '').trim().toLowerCase();
  const clientId = (env.GOOGLE_CLIENT_ID ?? '').trim();
  const clientSecret = (env.GOOGLE_CLIENT_SECRET ?? '').trim();
  const signingKey = (env.AEGIS_JWT_SIGNING_KEY ?? '').trim();
  if (!domain || !clientId || !clientSecret || signingKey.length < 24) {
    return { ok: false };
  }
  return { ok: true, domain, clientId, clientSecret, signingKey };
}

function isBootstrapAdmin(env: Env, email: string): boolean {
  const list = (env.BOOTSTRAP_ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.toLowerCase());
}

async function importHmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

export async function signHs256Jwt(payload: JwtPayload, secret: string): Promise<string> {
  if (secret.length < 24) throw new Error('signing_key_too_short');
  const headerPart = base64UrlEncode(textEncoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadPart = base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const data = `${headerPart}.${payloadPart}`;
  const key = await importHmacKey(secret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(data));
  return `${data}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyHs256Jwt(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<JwtPayload | null> {
  if (!token || secret.length < 24) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, sigPart] = parts;
  try {
    const header = JSON.parse(textDecoder.decode(base64UrlDecode(headerPart))) as { alg?: string };
    if (header.alg !== 'HS256') return null;
    const key = await importHmacKey(secret, ['verify']);
    const sigBytes = base64UrlDecode(sigPart);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      toArrayBuffer(sigBytes),
      textEncoder.encode(`${headerPart}.${payloadPart}`),
    );
    if (!valid) return null;
    const payload = JSON.parse(textDecoder.decode(base64UrlDecode(payloadPart))) as JwtPayload;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

async function fetchJwkByKid(jwksUrl: string, kid: string): Promise<JwkEntry | null> {
  const now = Date.now();
  const cached = jwksCache.get(jwksUrl);
  if (cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    const hit = cached.keys.find((k) => k.kid === kid);
    if (hit) return hit;
  }
  const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error('jwks_fetch_failed');
  const body = (await res.json()) as { keys?: JwkEntry[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(jwksUrl, { keys, fetchedAt: now });
  return keys.find((k) => k.kid === kid) ?? null;
}

export async function verifyGoogleIdToken(opts: {
  idToken: string;
  clientId: string;
  allowedDomain: string;
  jwksUrl: string;
  nowSec?: number;
}): Promise<
  | { ok: true; sub: string; email: string; name: string }
  | { ok: false; code: 'unauthorized' | 'domain_not_allowed' }
> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const parts = opts.idToken.split('.');
  if (parts.length !== 3) return { ok: false, code: 'unauthorized' };
  const [headerPart, payloadPart, sigPart] = parts;

  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  let sigBytes: Uint8Array;
  try {
    header = JSON.parse(textDecoder.decode(base64UrlDecode(headerPart))) as {
      alg?: string;
      kid?: string;
    };
    claims = JSON.parse(textDecoder.decode(base64UrlDecode(payloadPart))) as Record<string, unknown>;
    sigBytes = base64UrlDecode(sigPart);
  } catch {
    return { ok: false, code: 'unauthorized' };
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return { ok: false, code: 'unauthorized' };
  }

  let jwk: JwkEntry | null;
  try {
    jwk = await fetchJwkByKid(opts.jwksUrl, header.kid);
  } catch {
    return { ok: false, code: 'unauthorized' };
  }
  if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
    return { ok: false, code: 'unauthorized' };
  }

  let validSig = false;
  try {
    const pubKey = await crypto.subtle.importKey(
      'jwk',
      jwk as JsonWebKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    validSig = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      pubKey,
      toArrayBuffer(sigBytes),
      textEncoder.encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    return { ok: false, code: 'unauthorized' };
  }
  if (!validSig) return { ok: false, code: 'unauthorized' };

  const iss = claims.iss;
  if (iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') {
    return { ok: false, code: 'unauthorized' };
  }
  if (claims.aud !== opts.clientId) return { ok: false, code: 'unauthorized' };
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec - 30) {
    return { ok: false, code: 'unauthorized' };
  }
  if (typeof claims.iat === 'number' && claims.iat > nowSec + 60) {
    return { ok: false, code: 'unauthorized' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub) {
    return { ok: false, code: 'unauthorized' };
  }

  // Strict single-company Google Workspace domain gate.
  const domain = opts.allowedDomain.trim().toLowerCase();
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const hd = typeof claims.hd === 'string' ? claims.hd.trim().toLowerCase() : '';
  if (claims.email_verified !== true || hd !== domain || !email.endsWith(`@${domain}`)) {
    return { ok: false, code: 'domain_not_allowed' };
  }

  const rawName = typeof claims.name === 'string' ? claims.name.trim() : '';
  const displayName = (rawName || email.split('@')[0] || 'member').slice(0, 64);
  return { ok: true, sub: claims.sub, email, name: displayName };
}

async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const verifier = base64UrlEncode(random);
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function assertSameOrigin(c: Context<{ Bindings: Env; Variables: AppVariables }>): boolean {
  const originHeader = c.req.header('origin');
  if (!originHeader) return false;
  try {
    return new URL(originHeader).origin === new URL(c.req.url).origin;
  } catch {
    return false;
  }
}

async function loadUserById(db: D1Database, userId: string): Promise<AuthUser | null> {
  return db
    .prepare(
      'SELECT id, email, display_name, role, status, frozen_until FROM users WHERE id = ?',
    )
    .bind(userId)
    .first<AuthUser>();
}

export async function authenticateWebUser(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
): Promise<AuthUser | null> {
  const signingKey = (c.env.AEGIS_JWT_SIGNING_KEY ?? '').trim();
  if (signingKey.length < 24) return null;
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const payload = await verifyHs256Jwt(token, signingKey);
  if (!payload || payload.typ !== 'web' || typeof payload.sub !== 'string') return null;
  const user = await loadUserById(c.env.DB, payload.sub);
  if (!user || user.status === 'revoked') return null;
  return user;
}

export async function authenticateApiUser(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
): Promise<
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401 | 403; code: 'unauthorized' | 'account_revoked' }
> {
  const signingKey = (c.env.AEGIS_JWT_SIGNING_KEY ?? '').trim();
  if (signingKey.length < 24) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }

  let token = '';
  const authHeader = c.req.header('authorization') ?? '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    token = authHeader.slice(7).trim();
  }
  if (!token) {
    token = (c.req.header('x-goog-api-key') ?? '').trim();
  }
  if (!token) {
    try {
      token = (new URL(c.req.url).searchParams.get('key') ?? '').trim();
    } catch {
      token = '';
    }
  }
  if (!token) return { ok: false, status: 401, code: 'unauthorized' };

  const payload = await verifyHs256Jwt(token, signingKey);
  // Only short-lived `typ:'api'` tokens may call model routes. A leaked browser
  // session (`typ:'web'`, HttpOnly cookie) must never be replayable as an API key.
  if (!payload || payload.typ !== 'api' || typeof payload.sub !== 'string') {
    return { ok: false, status: 401, code: 'unauthorized' };
  }

  const user = await loadUserById(c.env.DB, payload.sub);
  if (!user) return { ok: false, status: 401, code: 'unauthorized' };
  if (user.status === 'revoked') return { ok: false, status: 403, code: 'account_revoked' };
  return { ok: true, user };
}

function renderDomainDeniedHtml(allowedDomain: string, requestId: string): string {
  const safeDomain = allowedDomain.replace(/[^a-z0-9.-]/gi, '');
  const safeReq = requestId.replace(/[^a-z0-9-]/gi, '');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>访问被拒绝 - Aegis</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.box{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;max-width:440px;text-align:center}
h1{font-size:18px;margin:0 0 12px;color:#b91c1c}p{font-size:14px;color:#475569;line-height:1.6}
code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:12px}
a{display:inline-block;margin-top:16px;padding:8px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-size:14px}</style></head>
<body><div class="box"><h1>仅限公司邮箱登录</h1><p>当前账号不属于 <code>@${safeDomain}</code> 或邮箱未通过验证，已拒绝访问（403）。</p>
<p style="font-size:12px;color:#94a3b8">Request ID: ${safeReq}</p><a href="/">返回重新选择账号</a></div></body></html>`;
}

export function registerAuthRoutes(app: Hono<{ Bindings: Env; Variables: AppVariables }>): void {
  app.get('/auth/login', async (c) => {
    const requestId = c.get('requestId');
    const cfg = hasAuthConfig(c.env);
    if (!cfg.ok) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.unauthorized',
        requestId,
        route: c.get('safePath'),
        statusCode: 503,
        errorCode: 'auth_not_configured',
      });
      return c.json({ error: { code: 'auth_not_configured', request_id: requestId } }, 503);
    }

    const { authUrl } = getOidcEndpoints(c.env, c.req.url);
    const redirectUri = `${new URL(c.req.url).origin}/auth/callback`;
    const state = randomHex(24);
    const { verifier, challenge } = await generatePkcePair();
    const nowSec = Math.floor(Date.now() / 1000);

    const stateJwt = await signHs256Jwt(
      { state, verifier, redirectUri, iat: nowSec, exp: nowSec + OIDC_STATE_TTL_SECONDS },
      cfg.signingKey,
    );

    setCookie(c, OIDC_STATE_COOKIE, stateJwt, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttpsRequest(c.req.url),
      path: '/auth',
      maxAge: OIDC_STATE_TTL_SECONDS,
    });

    const target = new URL(authUrl);
    target.searchParams.set('client_id', cfg.clientId);
    target.searchParams.set('redirect_uri', redirectUri);
    target.searchParams.set('response_type', 'code');
    target.searchParams.set('scope', 'openid email profile');
    target.searchParams.set('hd', cfg.domain);
    target.searchParams.set('prompt', 'select_account');
    target.searchParams.set('state', state);
    target.searchParams.set('code_challenge', challenge);
    target.searchParams.set('code_challenge_method', 'S256');

    return c.redirect(target.toString(), 302);
  });

  app.get('/auth/cli/start', async (c) => {
    const requestId = c.get('requestId');
    const cfg = hasAuthConfig(c.env);
    if (!cfg.ok) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.unauthorized',
        requestId,
        route: c.get('safePath'),
        statusCode: 503,
        errorCode: 'auth_not_configured',
      });
      return c.json({ error: { code: 'auth_not_configured', request_id: requestId } }, 503);
    }

    const rawPort = (c.req.query('port') ?? '').trim();
    const cliState = (c.req.query('state') ?? '').trim();
    const cliChallenge = (c.req.query('code_challenge') ?? '').trim();
    const deviceLabel = sanitizeDeviceLabel(c.req.query('device'));

    if (!/^\d+$/.test(rawPort)) {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    const cliPort = Number.parseInt(rawPort, 10);
    if (!Number.isFinite(cliPort) || cliPort < 1024 || cliPort > 65535) {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(cliState) || !/^[A-Za-z0-9_-]{43,128}$/.test(cliChallenge)) {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }

    const { authUrl } = getOidcEndpoints(c.env, c.req.url);
    const redirectUri = `${new URL(c.req.url).origin}/auth/callback`;
    const state = randomHex(24);
    const { verifier, challenge } = await generatePkcePair();
    const nowSec = Math.floor(Date.now() / 1000);

    const stateJwt = await signHs256Jwt(
      {
        flow: 'cli',
        state,
        verifier,
        redirectUri,
        cliPort,
        cliState,
        cliChallenge,
        deviceLabel,
        iat: nowSec,
        exp: nowSec + OIDC_STATE_TTL_SECONDS,
      },
      cfg.signingKey,
    );

    setCookie(c, OIDC_STATE_COOKIE, stateJwt, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttpsRequest(c.req.url),
      path: '/auth',
      maxAge: OIDC_STATE_TTL_SECONDS,
    });

    const target = new URL(authUrl);
    target.searchParams.set('client_id', cfg.clientId);
    target.searchParams.set('redirect_uri', redirectUri);
    target.searchParams.set('response_type', 'code');
    target.searchParams.set('scope', 'openid email profile');
    target.searchParams.set('hd', cfg.domain);
    target.searchParams.set('prompt', 'select_account');
    target.searchParams.set('state', state);
    target.searchParams.set('code_challenge', challenge);
    target.searchParams.set('code_challenge_method', 'S256');

    return c.redirect(target.toString(), 302);
  });

  app.get('/auth/callback', async (c) => {
    const requestId = c.get('requestId');
    const cfg = hasAuthConfig(c.env);
    if (!cfg.ok) {
      return c.json({ error: { code: 'auth_not_configured', request_id: requestId } }, 503);
    }

    const stateCookie = getCookie(c, OIDC_STATE_COOKIE) ?? '';
    deleteCookie(c, OIDC_STATE_COOKIE, { path: '/auth' });

    const incomingState = c.req.query('state') ?? '';
    const code = c.req.query('code') ?? '';
    const statePayload = await verifyHs256Jwt(stateCookie, cfg.signingKey);

    if (
      !statePayload ||
      !code ||
      !incomingState ||
      statePayload.state !== incomingState ||
      typeof statePayload.verifier !== 'string' ||
      typeof statePayload.redirectUri !== 'string'
    ) {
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

    const { tokenUrl, jwksUrl } = getOidcEndpoints(c.env, c.req.url);
    let tokenJson: { id_token?: string };
    try {
      const form = new URLSearchParams({
        code,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: statePayload.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: statePayload.verifier,
      });
      const tokenRes = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokenRes.ok) {
        await tokenRes.body?.cancel();
        throw new Error('token_exchange_failed');
      }
      tokenJson = (await tokenRes.json()) as { id_token?: string };
    } catch {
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

    if (typeof tokenJson.id_token !== 'string' || !tokenJson.id_token) {
      return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 401);
    }

    const verified = await verifyGoogleIdToken({
      idToken: tokenJson.id_token,
      clientId: cfg.clientId,
      allowedDomain: cfg.domain,
      jwksUrl,
    });

    if (!verified.ok) {
      if (verified.code === 'domain_not_allowed') {
        logSafe({
          ts: new Date().toISOString(),
          level: 'warn',
          event: 'auth.domain_rejected',
          requestId,
          route: c.get('safePath'),
          statusCode: 403,
          errorCode: 'domain_not_allowed',
        });
        return c.html(renderDomainDeniedHtml(cfg.domain, requestId), 403);
      }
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

    const nowMs = Date.now();
    const initialRole = isBootstrapAdmin(c.env, verified.email) ? 'admin' : 'member';
    const candidateId = crypto.randomUUID();

    await c.env.DB.prepare(
      `INSERT INTO users (id, email, google_sub, display_name, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(google_sub) DO UPDATE SET
         email        = excluded.email,
         display_name = excluded.display_name,
         role         = CASE WHEN excluded.role = 'admin' THEN 'admin' ELSE users.role END,
         updated_at   = excluded.updated_at`,
    )
      .bind(candidateId, verified.email, verified.sub, verified.name, initialRole, nowMs, nowMs)
      .run();

    const user = await c.env.DB.prepare(
      'SELECT id, email, display_name, role, status, frozen_until FROM users WHERE google_sub = ?',
    )
      .bind(verified.sub)
      .first<AuthUser>();

    if (!user || user.status === 'revoked') {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.unauthorized',
        requestId,
        route: c.get('safePath'),
        userId: user?.id,
        statusCode: 403,
        errorCode: 'account_revoked',
      });
      return c.json({ error: { code: 'account_revoked', request_id: requestId } }, 403);
    }

    const nowSec = Math.floor(nowMs / 1000);
    if (statePayload.flow === 'cli') {
      const cliPort = statePayload.cliPort;
      const cliState = statePayload.cliState;
      const cliChallenge = statePayload.cliChallenge;
      const deviceLabel = sanitizeDeviceLabel(
        typeof statePayload.deviceLabel === 'string' ? statePayload.deviceLabel : undefined,
      );
      if (
        typeof cliPort !== 'number' ||
        !Number.isInteger(cliPort) ||
        cliPort < 1024 ||
        cliPort > 65535 ||
        typeof cliState !== 'string' ||
        typeof cliChallenge !== 'string'
      ) {
        return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 401);
      }
      if (isUserFrozen(user, nowMs)) {
        return c.json({ error: { code: 'account_frozen', request_id: requestId } }, 429);
      }

      const sessionId = crypto.randomUUID();
      const handoffCode = await signHs256Jwt(
        {
          typ: 'cli_handoff',
          sid: sessionId,
          sub: user.id,
          cc: cliChallenge,
          dev: deviceLabel,
          iat: nowSec,
          exp: nowSec + CLI_HANDOFF_TTL_SECONDS,
        },
        cfg.signingKey,
      );
      const loopback = new URL(`http://127.0.0.1:${cliPort}/callback`);
      loopback.searchParams.set('code', handoffCode);
      loopback.searchParams.set('state', cliState);
      return c.redirect(loopback.toString(), 302);
    }

    const webTtlSec = getWebSessionTtlSeconds(c.env);
    const sessionJwt = await signHs256Jwt(
      { sub: user.id, role: user.role, typ: 'web', iat: nowSec, exp: nowSec + webTtlSec },
      cfg.signingKey,
    );

    setCookie(c, SESSION_COOKIE, sessionJwt, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttpsRequest(c.req.url),
      path: '/',
      maxAge: webTtlSec,
    });

    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(crypto.randomUUID(), user.id, 'auth.web_login', 'user', user.id, '{}', nowMs)
      .run();

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'auth.login_ok',
      requestId,
      route: c.get('safePath'),
      userId: user.id,
      statusCode: 302,
    });

    return c.redirect('/', 302);
  });

  app.post('/auth/logout', (c) => {
    const requestId = c.get('requestId');
    if (!assertSameOrigin(c)) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.csrf_blocked',
        requestId,
        route: c.get('safePath'),
        statusCode: 403,
        errorCode: 'csrf_blocked',
      });
      return c.json({ error: { code: 'csrf_blocked', request_id: requestId } }, 403);
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/', 302);
  });

  app.post('/api/token/test', async (c) => {
    const requestId = c.get('requestId');
    if (!assertSameOrigin(c)) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'auth.csrf_blocked',
        requestId,
        route: c.get('safePath'),
        statusCode: 403,
        errorCode: 'csrf_blocked',
      });
      return c.json({ error: { code: 'csrf_blocked', request_id: requestId } }, 403);
    }

    const user = await authenticateWebUser(c);
    if (!user) {
      return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 401);
    }
    const nowMs = Date.now();
    if (user.status === 'frozen' || (user.frozen_until !== null && user.frozen_until > nowMs)) {
      return c.json({ error: { code: 'account_frozen', request_id: requestId } }, 429);
    }

    const signingKey = (c.env.AEGIS_JWT_SIGNING_KEY ?? '').trim();
    const apiTtlSec = getApiTokenTtlSeconds(c.env);
    const nowSec = Math.floor(nowMs / 1000);
    const token = await signHs256Jwt(
      { sub: user.id, role: user.role, typ: 'api', iat: nowSec, exp: nowSec + apiTtlSec },
      signingKey,
    );

    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        crypto.randomUUID(),
        user.id,
        'auth.test_token_issued',
        'user',
        user.id,
        JSON.stringify({ ttlSeconds: apiTtlSec }),
        nowMs,
      )
      .run();

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'auth.token_issued',
      requestId,
      route: c.get('safePath'),
      userId: user.id,
      statusCode: 200,
    });

    return c.json({ ok: true, token, expiresInSeconds: apiTtlSec });
  });

  app.post('/auth/cli/exchange', async (c) => {
    const requestId = c.get('requestId');
    const signingKey = (c.env.AEGIS_JWT_SIGNING_KEY ?? '').trim();
    if (signingKey.length < 24) {
      return c.json({ error: { code: 'auth_not_configured', request_id: requestId } }, 503);
    }

    let body: { code?: unknown; codeVerifier?: unknown };
    try {
      body = (await c.req.json()) as { code?: unknown; codeVerifier?: unknown };
    } catch {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    if (
      typeof body.code !== 'string' ||
      !body.code ||
      typeof body.codeVerifier !== 'string' ||
      body.codeVerifier.length < 43 ||
      body.codeVerifier.length > 128
    ) {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }

    const payload = await verifyHs256Jwt(body.code, signingKey);
    if (
      !payload ||
      payload.typ !== 'cli_handoff' ||
      typeof payload.sid !== 'string' ||
      !payload.sid ||
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      typeof payload.cc !== 'string' ||
      !payload.cc
    ) {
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

    const computedChallenge = await sha256Base64Url(body.codeVerifier);
    if (!timingSafeEqualStr(computedChallenge, payload.cc)) {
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

    const user = await loadUserById(c.env.DB, payload.sub);
    if (!user) {
      return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 401);
    }
    if (user.status === 'revoked') {
      return c.json({ error: { code: 'account_revoked', request_id: requestId } }, 403);
    }
    const nowMs = Date.now();
    if (isUserFrozen(user, nowMs)) {
      return c.json({ error: { code: 'account_frozen', request_id: requestId } }, 429);
    }

    const refreshToken = `aegis_rt_${randomHex(32)}`;
    const refreshHash = await sha256Hex(refreshToken);
    const refreshTtlDays = getRefreshTokenTtlDays(c.env);
    const expiresAt = nowMs + refreshTtlDays * 86_400_000;
    const deviceLabel = sanitizeDeviceLabel(typeof payload.dev === 'string' ? payload.dev : undefined);

    try {
      await c.env.DB.prepare(
        `INSERT INTO cli_sessions (id, user_id, device_label, refresh_token_hash, expires_at, revoked_at, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
        .bind(payload.sid, user.id, deviceLabel, refreshHash, expiresAt, nowMs, nowMs)
        .run();
    } catch {
      // Primary key collision means handoff code was already exchanged once.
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

    const nowSec = Math.floor(nowMs / 1000);
    const apiTtlSec = getApiTokenTtlSeconds(c.env);
    const accessToken = await signHs256Jwt(
      { sub: user.id, role: user.role, typ: 'api', iat: nowSec, exp: nowSec + apiTtlSec },
      signingKey,
    );

    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        crypto.randomUUID(),
        user.id,
        'auth.cli_login',
        'cli_session',
        payload.sid,
        JSON.stringify({ ttlSeconds: apiTtlSec, refreshTtlDays }),
        nowMs,
      )
      .run();

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'auth.cli_login_ok',
      requestId,
      route: c.get('safePath'),
      userId: user.id,
      statusCode: 200,
    });

    return c.json({
      ok: true,
      accessToken,
      refreshToken,
      expiresInSeconds: apiTtlSec,
      expiresAt: (nowSec + apiTtlSec) * 1000,
      user: { email: user.email, role: user.role },
    });
  });

  app.post('/auth/cli/refresh', async (c) => {
    const requestId = c.get('requestId');
    const signingKey = (c.env.AEGIS_JWT_SIGNING_KEY ?? '').trim();
    if (signingKey.length < 24) {
      return c.json({ error: { code: 'auth_not_configured', request_id: requestId } }, 503);
    }

    let body: { refreshToken?: unknown };
    try {
      body = (await c.req.json()) as { refreshToken?: unknown };
    } catch {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    if (typeof body.refreshToken !== 'string' || !body.refreshToken.startsWith('aegis_rt_')) {
      return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 401);
    }

    const nowMs = Date.now();
    const oldHash = await sha256Hex(body.refreshToken);
    const session = await c.env.DB.prepare(
      'SELECT id, user_id, expires_at, revoked_at FROM cli_sessions WHERE refresh_token_hash = ?',
    )
      .bind(oldHash)
      .first<{ id: string; user_id: string; expires_at: number; revoked_at: number | null }>();

    if (!session || session.revoked_at !== null || session.expires_at <= nowMs) {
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

    const user = await loadUserById(c.env.DB, session.user_id);
    if (!user || user.status === 'revoked') {
      await c.env.DB.prepare(
        'UPDATE cli_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      )
        .bind(nowMs, session.id)
        .run();
      return c.json({ error: { code: 'account_revoked', request_id: requestId } }, 403);
    }
    if (isUserFrozen(user, nowMs)) {
      logSafe({
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'budget.blocked',
        requestId,
        route: c.get('safePath'),
        userId: user.id,
        statusCode: 429,
        errorCode: 'account_frozen',
      });
      return c.json({ error: { code: 'account_frozen', request_id: requestId } }, 429);
    }

    const newRefreshToken = `aegis_rt_${randomHex(32)}`;
    const newHash = await sha256Hex(newRefreshToken);
    const refreshTtlDays = getRefreshTokenTtlDays(c.env);
    const newExpiresAt = nowMs + refreshTtlDays * 86_400_000;

    const updated = await c.env.DB.prepare(
      `UPDATE cli_sessions
       SET refresh_token_hash = ?, expires_at = ?, last_used_at = ?
       WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL`,
    )
      .bind(newHash, newExpiresAt, nowMs, session.id, oldHash)
      .run();

    if ((updated.meta?.changes ?? 0) !== 1) {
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

    const nowSec = Math.floor(nowMs / 1000);
    const apiTtlSec = getApiTokenTtlSeconds(c.env);
    const accessToken = await signHs256Jwt(
      { sub: user.id, role: user.role, typ: 'api', iat: nowSec, exp: nowSec + apiTtlSec },
      signingKey,
    );

    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        crypto.randomUUID(),
        user.id,
        'auth.cli_refresh',
        'cli_session',
        session.id,
        JSON.stringify({ ttlSeconds: apiTtlSec }),
        nowMs,
      )
      .run();

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'auth.cli_refresh',
      requestId,
      route: c.get('safePath'),
      userId: user.id,
      statusCode: 200,
    });

    return c.json({
      ok: true,
      accessToken,
      refreshToken: newRefreshToken,
      expiresInSeconds: apiTtlSec,
      expiresAt: (nowSec + apiTtlSec) * 1000,
      user: { email: user.email, role: user.role },
    });
  });

  app.post('/auth/cli/logout', async (c) => {
    const requestId = c.get('requestId');
    let body: { refreshToken?: unknown };
    try {
      body = (await c.req.json()) as { refreshToken?: unknown };
    } catch {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    if (typeof body.refreshToken !== 'string' || !body.refreshToken.startsWith('aegis_rt_')) {
      return c.json({ ok: true });
    }
    const nowMs = Date.now();
    const hash = await sha256Hex(body.refreshToken);
    await c.env.DB.prepare(
      'UPDATE cli_sessions SET revoked_at = ? WHERE refresh_token_hash = ? AND revoked_at IS NULL',
    )
      .bind(nowMs, hash)
      .run();

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'auth.cli_logout',
      requestId,
      route: c.get('safePath'),
      statusCode: 200,
    });
    return c.json({ ok: true });
  });
}
