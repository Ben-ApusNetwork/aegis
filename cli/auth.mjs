// CLI Google Workspace OIDC broker login & logout.
// No GOOGLE_CLIENT_SECRET ever lives on the developer machine; the Aegis cloud
// gateway brokers OIDC and returns a single-use PKCE-bound handoff code.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';

function assertSafeGatewayUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    throw new Error(`Invalid gateway URL: ${raw}`);
  }
  const isLoopback =
    url.hostname === '127.0.0.1' ||
    url.hostname === 'localhost' ||
    url.hostname === '::1' ||
    url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new Error('Gateway URL must use https:// (http:// is allowed only for loopback)');
  }
  return url.origin;
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function openBrowser(url) {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runCliLogin({ gatewayUrl, noOpen = false, keychain, timeoutMs = 180_000 }) {
  const safeGateway = assertSafeGatewayUrl(gatewayUrl);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const expectedState = crypto.randomBytes(24).toString('hex');

  let resolveCallback;
  let rejectCallback;
  const callbackPromise = new Promise((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = http.createServer((req, res) => {
    let parsed;
    try {
      parsed = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    if (parsed.pathname !== '/callback' || req.method !== 'GET') {
      res.writeHead(404).end('Not found');
      return;
    }
    const incomingState = parsed.searchParams.get('state') || '';
    const code = parsed.searchParams.get('code') || '';
    if (!code || !timingSafeEqualStr(incomingState, expectedState)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h3>Aegis 登录失败：状态校验不匹配</h3></body></html>');
      rejectCallback(new Error('OAuth callback state mismatch or missing code'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Aegis 登录成功</title></head>' +
        '<body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center">' +
        '<h2>Aegis 登录完成</h2><p>凭证已安全存入本机钥匙串，可以关闭此标签页。</p></body></html>',
    );
    resolveCallback({ code });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  const deviceLabel = os.hostname().slice(0, 64);
  const authorizeUrl = new URL(`${safeGateway}/auth/cli/start`);
  authorizeUrl.searchParams.set('port', String(port));
  authorizeUrl.searchParams.set('state', expectedState);
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('device', deviceLabel);

  const timer = setTimeout(() => {
    rejectCallback(new Error('Login timed out waiting for browser callback'));
  }, timeoutMs);

  try {
    if (noOpen) {
      process.stdout.write(`AEGIS_LOGIN_URL=${authorizeUrl.toString()}\n`);
    } else {
      const opened = openBrowser(authorizeUrl.toString());
      process.stdout.write(
        opened
          ? 'Opening browser for company Google Workspace login...\n'
          : `Open this URL to sign in:\n${authorizeUrl.toString()}\n`,
      );
    }

    const { code } = await callbackPromise;

    const exchangeRes = await fetch(`${safeGateway}/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: verifier }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await exchangeRes.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!exchangeRes.ok || !data?.ok || !data.refreshToken || !data.accessToken) {
      const errCode = data?.error?.code || `http_${exchangeRes.status}`;
      throw new Error(`Login exchange failed: ${errCode}`);
    }

    keychain.setWorkSession({
      gatewayUrl: safeGateway,
      email: data.user.email,
      role: data.user.role,
      refreshToken: data.refreshToken,
      accessToken: data.accessToken,
      accessExpiresAt: Number(data.expiresAt || Date.now() + 3_600_000),
    });

    process.stdout.write(
      `Logged in as ${data.user.email} (${data.user.role}) via ${safeGateway}\n`,
    );
    return {
      gatewayUrl: safeGateway,
      email: data.user.email,
      role: data.user.role,
    };
  } finally {
    clearTimeout(timer);
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

export async function runCliLogout({ keychain }) {
  const session = keychain.getWorkSession();
  if (session?.gatewayUrl && session?.refreshToken) {
    try {
      const safeGateway = assertSafeGatewayUrl(session.gatewayUrl);
      await fetch(`${safeGateway}/auth/cli/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort server revoke; local session is always deleted below.
    }
  }
  keychain.deleteWorkSession();
  process.stdout.write('Logged out from Aegis work session (personal BYOK keys untouched).\n');
}
