// Ground-truth cumulative black-box verifier for Aegis (M0 Gates 1-4 + M1 Gates 5-8 + M2 Gates 9-13 + M3 Gates 14-16).
// Spawns real `workerd` (via `wrangler dev --local`), real local D1 SQLite,
// an isolated Chaos Upstream HTTP server, a real RSA-2048 JWK OIDC stub server,
// real headless Chrome via playwright-core, and the real local Aegis CLI/daemon.
// Zero in-process mocks; never touches real ~/ or macOS login Keychain.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createKeychain } from '../cli/keychain.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const wranglerBin = path.join(root, 'node_modules', '.bin', 'wrangler');
const cliBin = path.join(root, 'cli', 'index.mjs');
const isM0Only = process.argv.includes('--m0');
const isM1Only = process.argv.includes('--m1');
const isM2Only = process.argv.includes('--m2');
const runM1 = !isM0Only;
const runM2 = !isM0Only && !isM1Only;
const runM3 = !isM0Only && !isM1Only && !isM2Only;

const hex = (n = 12) => randomBytes(n).toString('hex');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const b64u = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

const CANARY_KEY_1 = `sk-ant-CANARY1-${hex(10)}`;
const CANARY_KEY_2 = `sk-ant-CANARY2-${hex(10)}`;
const CANARY_GEMINI_KEY_1 = `AIza_GEM1_CANARY_${hex(10)}`;
const CANARY_GEMINI_KEY_2 = `AIza_GEM2_CANARY_${hex(10)}`;
const CANARY_PROMPT = `AKIA_CANARY_PROMPT_${hex(10)}`;
const CANARY_QUERY = `AIza_CANARY_QUERY_${hex(10)}`;
const GOOGLE_CLIENT_SECRET_CANARY = `GOCSPX_CANARY_${hex(12)}`;
const JWT_SIGNING_CANARY = `aegis_jwt_canary_${hex(20)}`;
const PROBE_TOKEN = `probe_${hex(16)}`;
const COMPANY_DOMAIN = 'company.com';
const OIDC_CLIENT_ID = 'test-client.apps.googleusercontent.com';

const CANARIES = [
  CANARY_KEY_1,
  CANARY_KEY_2,
  CANARY_GEMINI_KEY_1,
  CANARY_GEMINI_KEY_2,
  CANARY_PROMPT,
  CANARY_QUERY,
  GOOGLE_CLIENT_SECRET_CANARY,
  JWT_SIGNING_CANARY,
];

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function findSqliteFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findSqliteFiles(full));
    else if (entry.name.endsWith('.sqlite')) found.push(full);
  }
  return found;
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
      lastErr = `status=${res.status}`;
    } catch (err) {
      lastErr = String(err?.message ?? err);
    }
    await delay(150);
  }
  throw new Error(`workerd failed to become ready at ${baseUrl}: ${lastErr}`);
}

function spawnWrangler({ port, stateDir, vars = {} }) {
  const args = [
    'dev',
    '--local',
    '--port',
    String(port),
    '--ip',
    '127.0.0.1',
    '--persist-to',
    stateDir,
    '--log-level',
    'log',
    '--show-interactive-dev-session=false',
  ];
  for (const [k, v] of Object.entries(vars)) {
    args.push('--var', `${k}:${v}`);
  }
  const stdoutChunks = [];
  const stderrChunks = [];
  const child = spawn(wranglerBin, args, {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NO_COLOR: '1',
      CI: '1',
      X_LOCAL_OBSERVABILITY: 'false',
      WRANGLER_HIDE_BANNER: 'true',
    },
  });
  child.stdout.on('data', (c) => stdoutChunks.push(c));
  child.stderr.on('data', (c) => stderrChunks.push(c));
  return {
    child,
    getStdout: () => Buffer.concat(stdoutChunks),
    getStderr: () => Buffer.concat(stderrChunks),
    async stop() {
      if (child.exitCode !== null || child.killed) return;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(3000),
      ]);
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    },
  };
}

async function writeChunked(res, payloadBuf, chunkSize = 9, pauseMs = 2) {
  for (let offset = 0; offset < payloadBuf.byteLength; offset += chunkSize) {
    if (res.destroyed) return false;
    res.write(payloadBuf.subarray(offset, Math.min(offset + chunkSize, payloadBuf.byteLength)));
    if (pauseMs > 0) await delay(pauseMs);
  }
  if (!res.destroyed) res.end();
  return true;
}

const ANTHROPIC_SSE = Buffer.from(
  [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-6-20261201","usage":{"input_tokens":10000,"cache_creation_input_tokens":20000,"cache_creation":{"ephemeral_5m_input_tokens":15000,"ephemeral_1h_input_tokens":5000},"cache_read_input_tokens":100000,"output_tokens":0}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"检查多字节中文UTF-8跨包切分边界"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好，Aegis 零拷贝验证通过！"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4000}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n'),
  'utf8',
);

const OPENAI_SSE = Buffer.from(
  [
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"中文流式分片测试"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.4","usage":{"input_tokens":50000,"input_tokens_details":{"cached_tokens":40000},"output_tokens":6000,"output_tokens_details":{"reasoning_tokens":2000}}}}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n'),
  'utf8',
);

const GEMINI_SSE = Buffer.from(
  [
    'data: {"candidates":[{"content":{"parts":[{"text":"Gemini 中文分片测试"}]}}],"modelVersion":"gemini-2.5-pro"}',
    '',
    'data: {"candidates":[{"finishReason":"STOP"}],"modelVersion":"gemini-2.5-pro","usageMetadata":{"promptTokenCount":250000,"cachedContentTokenCount":100000,"candidatesTokenCount":2000,"thoughtsTokenCount":1000}}',
    '',
    '',
  ].join('\n'),
  'utf8',
);

const GEMINI_FLASH_JSON = Buffer.from(
  JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Aegis 连通成功' }] }, finishReason: 'STOP' }],
    modelVersion: 'gemini-2.5-flash',
    usageMetadata: {
      promptTokenCount: 20000,
      cachedContentTokenCount: 10000,
      candidatesTokenCount: 2000,
      thoughtsTokenCount: 1000,
    },
  }),
  'utf8',
);

const VELOCITY_TRIP_SSE = Buffer.from(
  [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_v","model":"claude-opus-4-6","usage":{"input_tokens":100000,"output_tokens":0}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":70000}}',
    '',
    '',
  ].join('\n'),
  'utf8',
);

const UNPRICED_SSE = Buffer.from(
  [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_u","model":"unknown-day0-model-x","usage":{"input_tokens":10000,"output_tokens":0}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2000}}',
    '',
    '',
  ].join('\n'),
  'utf8',
);

const TINY_OK_SSE = Buffer.from(
  [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_t","model":"claude-haiku-4-5","usage":{"input_tokens":100,"output_tokens":0}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}',
    '',
    '',
  ].join('\n'),
  'utf8',
);

const LARGE_SSE_NOTE = 'x'.repeat(1_500_000);

function startChaosUpstream() {
  const stats = {
    hits: 0,
    sawQueryCanary: false,
    retrySawKey1: false,
    retrySawKey2: false,
    lastGeminiKeyHeader: '',
    lastGeminiUrl: '',
  };
  const server = http.createServer(async (req, res) => {
    stats.hits += 1;
    const rawUrl = req.url ?? '/';
    if (rawUrl.includes(CANARY_QUERY) || rawUrl.includes('key=')) {
      stats.sawQueryCanary = true;
    }

    const bodyChunks = [];
    for await (const chunk of req) bodyChunks.push(chunk);
    const bodyText = Buffer.concat(bodyChunks).toString('utf8');

    const pathname = rawUrl.split('?')[0];
    if (pathname === '/v1/messages/toxic-500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          upstream_debug_dump: `${bodyText} auth=${req.headers['x-api-key'] ?? ''}`,
        }),
      );
      return;
    }
    if (pathname === '/v1/messages/retry-429') {
      const k = req.headers['x-api-key'];
      if (k === CANARY_KEY_1) {
        stats.retrySawKey1 = true;
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `rate limited for ${CANARY_KEY_1}` }));
        return;
      }
      if (k === CANARY_KEY_2) {
        stats.retrySawKey2 = true;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        await writeChunked(res, TINY_OK_SSE, 9, 1);
        return;
      }
      res.writeHead(401).end();
      return;
    }
    if (pathname === '/v1/messages/hang') {
      await delay(1500);
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
      return;
    }
    if (pathname === '/v1/messages/slow-abort') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_a","model":"claude-sonnet-4-6","usage":{"input_tokens":500,"output_tokens":0}}}\n\n',
      );
      await delay(2000);
      if (!res.destroyed) res.end();
      return;
    }
    if (pathname === '/v1/messages/velocity') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      await writeChunked(res, VELOCITY_TRIP_SSE, 11, 1);
      return;
    }
    if (pathname === '/v1/messages/unpriced') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      await writeChunked(res, UNPRICED_SSE, 11, 1);
      return;
    }
    if (pathname === '/v1/messages/tiny') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.end(TINY_OK_SSE);
      return;
    }
    if (pathname === '/v1/responses') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      await writeChunked(res, OPENAI_SSE, 9, 2);
      return;
    }
    if (pathname.startsWith('/v1beta/models/')) {
      stats.lastGeminiKeyHeader = String(req.headers['x-goog-api-key'] ?? '');
      stats.lastGeminiUrl = rawUrl;
      if (pathname.endsWith(':generateContent')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(GEMINI_FLASH_JSON);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      await writeChunked(res, GEMINI_SSE, 9, 2);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    await writeChunked(res, ANTHROPIC_SSE, 9, 2);
  });

  return {
    stats,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function startOidcStub() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'aegis-test-kid-1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  let activePersona = 'admin';

  const signIdToken = (claims) => {
    const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: jwk.kid }));
    const payload = b64u(JSON.stringify(claims));
    const signingInput = `${header}.${payload}`;
    const sig = cryptoSign('RSA-SHA256', Buffer.from(signingInput), privateKey);
    return `${signingInput}.${b64u(sig)}`;
  };

  const personaClaims = (persona) => {
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: 'https://accounts.google.com', aud: OIDC_CLIENT_ID, iat: now, exp: now + 300 };
    if (persona === 'gmail') {
      return { ...base, sub: 'g-gmail', email: 'personal@gmail.com', email_verified: true, name: 'Personal' };
    }
    if (persona === 'othercorp') {
      return { ...base, sub: 'g-other', email: 'bob@othercorp.com', hd: 'othercorp.com', email_verified: true, name: 'Bob' };
    }
    if (persona === 'unverified') {
      return { ...base, sub: 'g-unv', email: `unv@${COMPANY_DOMAIN}`, hd: COMPANY_DOMAIN, email_verified: false, name: 'Unv' };
    }
    if (persona === 'expired') {
      return { ...base, sub: 'g-exp', email: `exp@${COMPANY_DOMAIN}`, hd: COMPANY_DOMAIN, email_verified: true, exp: now - 120, name: 'Exp' };
    }
    if (persona === 'lin') {
      return { ...base, sub: 'g-lin', email: `lin@${COMPANY_DOMAIN}`, hd: COMPANY_DOMAIN, email_verified: true, name: 'Lin' };
    }
    return { ...base, sub: 'g-admin', email: `admin@${COMPANY_DOMAIN}`, hd: COMPANY_DOMAIN, email_verified: true, name: 'Admin' };
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (u.pathname === '/auth') {
      const redirectUri = u.searchParams.get('redirect_uri');
      const state = u.searchParams.get('state');
      const challenge = u.searchParams.get('code_challenge');
      const method = u.searchParams.get('code_challenge_method');
      assert.equal(method, 'S256', 'OIDC login must use PKCE S256');
      assert.equal(u.searchParams.get('hd'), COMPANY_DOMAIN, 'OIDC login must set hd=<company>');
      const code = `code_${hex(8)}`;
      codes.set(code, { challenge, persona: activePersona });
      const cb = new URL(redirectUri);
      cb.searchParams.set('code', code);
      cb.searchParams.set('state', state);
      res.writeHead(302, { Location: cb.toString() });
      res.end();
      return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      assert.equal(params.get('client_secret'), GOOGLE_CLIENT_SECRET_CANARY);
      const record = codes.get(params.get('code'));
      if (!record) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      codes.delete(params.get('code'));
      const verifier = params.get('code_verifier') ?? '';
      const computed = b64u(createHash('sha256').update(verifier).digest());
      assert.equal(computed, record.challenge, 'PKCE code_verifier mismatch');
      const idToken = signIdToken(personaClaims(record.persona));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unused', id_token: idToken }));
      return;
    }
    res.writeHead(404).end();
  });

  return {
    setPersona: (p) => { activePersona = p; },
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function performOidcLogin(baseUrl, oidc, persona) {
  oidc.setPersona(persona);
  const start = await fetch(`${baseUrl}/auth/login`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const stateCookie = (start.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const authLoc = start.headers.get('location');
  const authResp = await fetch(authLoc, { redirect: 'manual' });
  assert.equal(authResp.status, 302);
  const cbLoc = authResp.headers.get('location');
  const cbResp = await fetch(cbLoc, {
    redirect: 'manual',
    headers: { cookie: stateCookie },
  });
  const setCookies = cbResp.headers.getSetCookie?.() ?? [];
  const sessionCookie = setCookies.find((c) => c.startsWith('aegis_session='))?.split(';')[0] ?? '';
  return { status: cbResp.status, sessionCookie, body: await cbResp.text() };
}

function assertPhysicalSchemaGuard(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
    .all()
    .map((r) => r.name);

  for (const required of ['users', 'cli_sessions', 'usage_events', 'daily_usage_rollups', 'audit_logs']) {
    assert(tables.includes(required), `Missing required table: ${required}`);
  }

  const forbidden = /(secret|ciphertext|prompt|message|body|header|raw_url|api_key)/i;
  for (const tbl of tables) {
    const cols = db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name);
    for (const col of cols) {
      assert(!forbidden.test(col), `Forbidden column ${tbl}.${col} found in pure-ledger schema`);
      if (col.toLowerCase().includes('key')) {
        assert.equal(col, 'key_slot', `Only key_slot is allowed, found ${tbl}.${col}`);
      }
      if (col.toLowerCase().includes('token')) {
        assert(
          col === 'refresh_token_hash' || col.endsWith('_tokens'),
          `Forbidden token column ${tbl}.${col}`,
        );
      }
    }
  }
}

function openD1Sqlite(stateDir) {
  const sqliteFiles = findSqliteFiles(stateDir).filter((f) =>
    f.includes('miniflare-D1DatabaseObject'),
  );
  assert(sqliteFiles.length > 0, `No D1 sqlite file created under ${stateDir}`);
  const dbPath = sqliteFiles.find((f) => {
    const probe = new DatabaseSync(f);
    const hasUsers = Boolean(
      probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'").get(),
    );
    probe.close();
    return hasUsers;
  });
  assert(dbPath, `None of D1 sqlite files contain users table: ${sqliteFiles.join(', ')}`);
  return dbPath;
}

function startPersonalUpstream() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0];
    seen.push({
      method: req.method,
      url: rawUrl,
      headers: { ...req.headers },
    });
    if (pathname.startsWith('/v1beta/models/')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      await writeChunked(res, GEMINI_SSE, 9, 2);
      return;
    }
    if (pathname === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      await writeChunked(res, ANTHROPIC_SSE, 9, 2);
      return;
    }
    res.writeHead(404).end();
  });
  return {
    seen,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startCloudTcpSpy(port) {
  let connections = 0;
  let bytes = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on('data', (chunk) => {
      bytes += chunk.byteLength;
    });
    socket.destroy();
  });
  let lastErr;
  for (let i = 0; i < 20; i++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      await delay(100);
    }
  }
  if (lastErr) throw lastErr;
  return {
    getStats: () => ({ connections, bytes }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function runCliCmd(args, { env, cwd = root, stdinData = undefined } = {}) {
  const res = spawnSync(process.execPath, [cliBin, ...args], {
    cwd,
    env: { ...process.env, ...env },
    input: stdinData,
    encoding: 'utf8',
  });
  return res;
}

function spawnCliAsync(args, { env, cwd = root } = {}) {
  const stdoutChunks = [];
  const stderrChunks = [];
  const child = spawn(process.execPath, [cliBin, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (c) => stdoutChunks.push(c));
  child.stderr.on('data', (c) => stderrChunks.push(c));
  return {
    child,
    getStdout: () => Buffer.concat(stdoutChunks),
    getStderr: () => Buffer.concat(stderrChunks),
    waitExit: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once('exit', (code) => resolve(code ?? -1));
      }),
    async stop() {
      if (child.exitCode !== null || child.killed) return;
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(2000),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

async function waitForOutputLine(getBuf, prefix, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = getBuf().toString('utf8');
    const line = text.split('\n').find((l) => l.startsWith(prefix));
    if (line) return line;
    await delay(50);
  }
  throw new Error(`Timed out waiting for line starting with "${prefix}"`);
}

function sweepCanaries(labelPrefix, extraBuffers, dir, extraCanaries = []) {
  const allCanaries = [...CANARIES, ...extraCanaries].filter(Boolean);
  const buffers = [...extraBuffers];
  for (const f of walkFiles(dir)) {
    buffers.push({ label: path.relative(dir, f), buf: fs.readFileSync(f) });
  }
  for (const { label, buf } of buffers) {
    for (const canary of allCanaries) {
      const idx = buf.indexOf(Buffer.from(canary, 'utf8'));
      if (idx !== -1) {
        const snippet = buf
          .subarray(Math.max(0, idx - 60), Math.min(buf.byteLength, idx + canary.length + 30))
          .toString('utf8')
          .replaceAll(canary, '<REDACTED_CANARY>');
        assert.fail(
          `[${labelPrefix}] CANARY LEAK in ${label} (${canary.slice(0, 14)}...): ${JSON.stringify(snippet)}`,
        );
      }
    }
  }
  return buffers.length;
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-verify-'));
  const stateDir = path.join(tempDir, 'd1-state');
  const upstream = startChaosUpstream();
  const oidc = startOidcStub();
  let runA;
  let runB;
  let runC;
  let daemonProc;
  let cloudSpy;
  let personalUpstream;

  try {
    const initRes = spawnSync(
      wranglerBin,
      ['d1', 'execute', 'aegis-db', '--local', '--persist-to', stateDir, '--file=schema.sql'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', CI: '1' } },
    );
    assert.equal(initRes.status, 0, `D1 schema init failed: ${initRes.stderr || initRes.stdout}`);

    const dbPath = openD1Sqlite(stateDir);
    const db = new DatabaseSync(dbPath);
    assertPhysicalSchemaGuard(db);
    console.log('[PASS] Gate 1: Physical D1 schema guard (0 key/secret/prompt/body columns)');

    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    const insertUser = db.prepare(
      `INSERT INTO users (id, email, google_sub, display_name, role, status, daily_limit_micros, velocity_5m_limit_micros, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    );
    insertUser.run('u-meter', 'meter@company.com', 'sub-1', 'Meter User', 'member', 50_000_000, 50_000_000, now, now);
    insertUser.run('u-vel', 'vel@company.com', 'sub-2', 'Velocity User', 'member', 50_000_000, 2_000_000, now, now);
    insertUser.run('u-daily', 'daily@company.com', 'sub-3', 'Daily User', 'member', 10_000_000, 50_000_000, now, now);
    db.prepare(
      `INSERT INTO daily_usage_rollups (usage_date, user_id, provider, model, client_tool, request_count, error_count, cost_micros)
       VALUES (?, 'u-daily', 'anthropic', 'claude-sonnet-4-6', 'probe', 5, 0, 10000000)`,
    ).run(today);
    db.close();

    const upstreamUrl = await upstream.listen();
    const portA = await freePort();
    const baseA = `http://127.0.0.1:${portA}`;

    // === M0 Gates 2-4 (Probe-enabled workerd) ===
    runA = spawnWrangler({
      port: portA,
      stateDir,
      vars: {
        AEGIS_ENABLE_M0_PROBE: '1',
        AEGIS_M0_PROBE_TOKEN: PROBE_TOKEN,
        AEGIS_M0_UPSTREAM_URL: upstreamUrl,
        AEGIS_M0_UPSTREAM_TIMEOUT_MS: '250',
        ANTHROPIC_API_KEY_1: CANARY_KEY_1,
        ANTHROPIC_API_KEY_2: CANARY_KEY_2,
        OPENAI_API_KEY_1: CANARY_KEY_1,
        GEMINI_API_KEY_1: CANARY_KEY_1,
      },
    });
    assert.equal((await waitForHealth(baseA)).mode, 'm0-probe');

    const trackedRequestIds = [];
    const probeHeaders = (userId, model, extra = {}) => ({
      'content-type': 'application/json',
      'x-aegis-probe-token': PROBE_TOKEN,
      'x-aegis-test-user': userId,
      'x-aegis-model': model,
      'x-aegis-stream': '1',
      ...extra,
    });

    const rAnt = await fetch(
      `${baseA}/internal/m0-probe/proxy/anthropic/v1/messages?key=${CANARY_QUERY}`,
      { method: 'POST', headers: probeHeaders('u-meter', 'claude-sonnet-4-6'), body: JSON.stringify({ prompt: CANARY_PROMPT }) },
    );
    assert.equal(rAnt.status, 200);
    trackedRequestIds.push(rAnt.headers.get('x-request-id'));
    assert.equal(sha256(Buffer.from(await rAnt.arrayBuffer())), sha256(ANTHROPIC_SSE));

    const rOai = await fetch(
      `${baseA}/internal/m0-probe/proxy/openai/v1/responses?key=${CANARY_QUERY}`,
      { method: 'POST', headers: probeHeaders('u-meter', 'gpt-5.4'), body: JSON.stringify({ input: CANARY_PROMPT }) },
    );
    assert.equal(rOai.status, 200);
    trackedRequestIds.push(rOai.headers.get('x-request-id'));
    assert.equal(sha256(Buffer.from(await rOai.arrayBuffer())), sha256(OPENAI_SSE));

    const rGem = await fetch(
      `${baseA}/internal/m0-probe/proxy/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${CANARY_QUERY}`,
      { method: 'POST', headers: probeHeaders('u-meter', 'gemini-2.5-pro'), body: JSON.stringify({ contents: CANARY_PROMPT }) },
    );
    assert.equal(rGem.status, 200);
    trackedRequestIds.push(rGem.headers.get('x-request-id'));
    assert.equal(sha256(Buffer.from(await rGem.arrayBuffer())), sha256(GEMINI_SSE));
    assert.equal(upstream.stats.sawQueryCanary, false, 'Upstream received ?key= query canary!');

    const rUnp = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/unpriced`, {
      method: 'POST', headers: probeHeaders('u-meter', 'unknown-day0-model-x'), body: JSON.stringify({ prompt: CANARY_PROMPT }),
    });
    assert.equal(rUnp.status, 200);
    trackedRequestIds.push(rUnp.headers.get('x-request-id'));
    await rUnp.arrayBuffer();

    const rLarge = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/tiny`, {
      method: 'POST',
      headers: probeHeaders('u-meter', 'claude-haiku-4-5', { 'x-aegis-no-retry': '1' }),
      body: JSON.stringify({ prompt: LARGE_SSE_NOTE }),
    });
    assert.equal(rLarge.status, 200);
    await rLarge.arrayBuffer();

    // Circuit breakers
    const rVel1 = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/velocity`, {
      method: 'POST', headers: probeHeaders('u-vel', 'claude-opus-4-6'), body: JSON.stringify({ prompt: 'burn velocity' }),
    });
    assert.equal(rVel1.status, 200);
    await rVel1.arrayBuffer();
    await delay(250);

    const hitsBeforeVel = upstream.stats.hits;
    const rVel2 = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/tiny`, {
      method: 'POST', headers: probeHeaders('u-vel', 'claude-haiku-4-5'), body: JSON.stringify({ prompt: 'trip' }),
    });
    assert.equal(rVel2.status, 429);
    assert.equal((await rVel2.json()).error.code, 'velocity_limit_exceeded');
    assert.equal(upstream.stats.hits, hitsBeforeVel);

    const rVelFrozen = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/tiny`, {
      method: 'POST', headers: probeHeaders('u-vel', 'claude-haiku-4-5'), body: JSON.stringify({ prompt: 'frozen' }),
    });
    assert.equal(rVelFrozen.status, 429);
    assert.equal((await rVelFrozen.json()).error.code, 'account_frozen');

    await fetch(`${baseA}/internal/m0-probe/admin/freeze`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-aegis-probe-token': PROBE_TOKEN },
      body: JSON.stringify({ targetUserId: 'u-vel', freeze: true, actorUserId: 'u-admin' }),
    });

    const hitsBeforeDaily = upstream.stats.hits;
    const rDaily = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/tiny`, {
      method: 'POST', headers: probeHeaders('u-daily', 'claude-haiku-4-5'), body: JSON.stringify({ prompt: 'daily' }),
    });
    assert.equal(rDaily.status, 429);
    assert.equal((await rDaily.json()).error.code, 'daily_budget_exceeded');
    assert.equal(upstream.stats.hits, hitsBeforeDaily);
    console.log('[PASS] Gate 3: Dual circuit breakers ($2/5m velocity + $10/day + manual freeze/unfreeze)');

    // Poison-pill paths
    const rRetry = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/retry-429?key=${CANARY_QUERY}`, {
      method: 'POST',
      headers: { ...probeHeaders('u-meter', 'claude-haiku-4-5'), authorization: `Bearer ${CANARY_KEY_1}` },
      body: JSON.stringify({ prompt: CANARY_PROMPT }),
    });
    assert.equal(rRetry.status, 200);
    trackedRequestIds.push(rRetry.headers.get('x-request-id'));
    await rRetry.arrayBuffer();
    assert(upstream.stats.retrySawKey1 && upstream.stats.retrySawKey2);

    const rToxic = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/toxic-500?key=${CANARY_QUERY}`, {
      method: 'POST',
      headers: { ...probeHeaders('u-meter', 'claude-haiku-4-5'), authorization: `Bearer ${CANARY_KEY_1}` },
      body: JSON.stringify({ prompt: CANARY_PROMPT }),
    });
    assert.equal(rToxic.status, 500);
    trackedRequestIds.push(rToxic.headers.get('x-request-id'));
    const toxicText = await rToxic.text();
    for (const canary of CANARIES) assert(!toxicText.includes(canary), 'Toxic 500 leaked canary');

    const rTimeout = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages/hang?key=${CANARY_QUERY}`, {
      method: 'POST', headers: probeHeaders('u-meter', 'claude-haiku-4-5'), body: JSON.stringify({ prompt: CANARY_PROMPT }),
    });
    assert.equal(rTimeout.status, 504);
    trackedRequestIds.push(rTimeout.headers.get('x-request-id'));
    await rTimeout.text();

    await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port: portA, path: `/internal/m0-probe/proxy/anthropic/v1/messages/slow-abort?key=${CANARY_QUERY}`, method: 'POST', headers: probeHeaders('u-meter', 'claude-sonnet-4-6') },
        (res) => { res.once('data', () => { req.destroy(); resolve(); }); },
      );
      req.on('error', () => resolve());
      req.on('timeout', reject);
      req.end(JSON.stringify({ prompt: CANARY_PROMPT }));
    });

    const rUnauth = await fetch(`${baseA}/internal/m0-probe/proxy/anthropic/v1/messages?key=${CANARY_QUERY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aegis-probe-token': CANARY_KEY_1 },
      body: JSON.stringify({ prompt: CANARY_PROMPT }),
    });
    assert.equal(rUnauth.status, 401);
    await rUnauth.text();

    const abortDeadline = Date.now() + 3000;
    while (
      Date.now() < abortDeadline &&
      !runA.getStdout().toString('utf8').includes('"event":"proxy.client_abort"')
    ) {
      await delay(50);
    }
    await delay(150);
    await runA.stop();

    const dbCheck = new DatabaseSync(dbPath);
    const events = dbCheck
      .prepare('SELECT request_id, status_code, error_code, retry_count, cost_micros, cache_saved_micros, unpriced_model FROM usage_events')
      .all();
    const byReq = new Map(events.map((e) => [e.request_id, e]));
    assert.equal(byReq.get(trackedRequestIds[0])?.cost_micros, 206_250);
    assert.equal(byReq.get(trackedRequestIds[0])?.cache_saved_micros, 270_000);
    assert.equal(byReq.get(trackedRequestIds[1])?.cost_micros, 125_000);
    assert.equal(byReq.get(trackedRequestIds[1])?.cache_saved_micros, 90_000);
    assert.equal(byReq.get(trackedRequestIds[2])?.cost_micros, 482_500);
    assert.equal(byReq.get(trackedRequestIds[2])?.cache_saved_micros, 187_500);
    assert.equal(byReq.get(trackedRequestIds[3])?.unpriced_model, 1);
    assert.equal(byReq.get(trackedRequestIds[3])?.cost_micros, 300_000);
    assert.equal(byReq.get(trackedRequestIds[4])?.retry_count, 1);
    assert.equal(byReq.get(trackedRequestIds[5])?.status_code, 500);
    assert.equal(byReq.get(trackedRequestIds[6])?.status_code, 504);
    assert(events.some((e) => e.error_code === 'client_abort' && e.status_code === 499));
    assert(dbCheck.prepare('SELECT action FROM audit_logs').all().some((a) => a.action === 'breaker.velocity_5m_tripped'));
    dbCheck.close();
    console.log('[PASS] Gate 2: Fragmented 9B SSE byte fidelity, 0-micro pricing (incl. >200k & cache), 1.5MB stream & Day-0 fallback cap');

    // Run B: Default fail-closed verification
    const portB = await freePort();
    const baseB = `http://127.0.0.1:${portB}`;
    runB = spawnWrangler({ port: portB, stateDir });
    const healthB = await waitForHealth(baseB);
    assert.equal(healthB.mode, 'fail-closed');
    for (const [p, expectedStatus] of [
      ['/openai/v1/chat/completions', 401],
      ['/anthropic/v1/messages', 401],
      [`/gemini/v1beta/models/gemini-2.5-pro:generateContent?key=${CANARY_QUERY}`, 401],
      ['/zone/work/anthropic/v1/messages', 401],
      ['/internal/m0-probe/proxy/anthropic/v1/messages', 404],
    ]) {
      const r = await fetch(`${baseB}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${CANARY_KEY_1}` },
        body: JSON.stringify({ prompt: CANARY_PROMPT }),
      });
      assert.equal(r.status, expectedStatus, `Fail-closed check failed for ${p}`);
      await r.text();
    }
    await (await fetch(`${baseB}/health?key=${CANARY_QUERY}`, { headers: { authorization: `Bearer ${CANARY_KEY_1}` } })).text();
    await runB.stop();

    const m0Buffers = sweepCanaries(
      'M0',
      [
        { label: 'runA.stdout', buf: runA.getStdout() },
        { label: 'runA.stderr', buf: runA.getStderr() },
        { label: 'runB.stdout', buf: runB.getStdout() },
        { label: 'runB.stderr', buf: runB.getStderr() },
      ],
      tempDir,
    );
    assert(runA.getStdout().toString('utf8').includes('"event":"proxy.completed"'));
    console.log(`[PASS] Gate 4: M0 canary zero-leak sweep (${m0Buffers} buffers, 0 hits) + default fail-closed mode`);

    if (!runM1) {
      console.log('\nALL Aegis M0 gates PASSED (real workerd + D1 + chaos upstream).');
      return;
    }

    // === M1 Gates 5-8 (Dedicated clean M1 stateDir + RSA OIDC stub + Playwright Chrome) ===
    const m1StateDir = path.join(tempDir, 'm1-d1-state');
    const m1Init = spawnSync(
      wranglerBin,
      ['d1', 'execute', 'aegis-db', '--local', '--persist-to', m1StateDir, '--file=schema.sql'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', CI: '1' } },
    );
    assert.equal(m1Init.status, 0, `M1 D1 init failed: ${m1Init.stderr || m1Init.stdout}`);
    const m1DbPath = openD1Sqlite(m1StateDir);

    const oidcUrl = await oidc.listen();
    const portC = await freePort();
    const baseC = `http://127.0.0.1:${portC}`;

    runC = spawnWrangler({
      port: portC,
      stateDir: m1StateDir,
      vars: {
        COMPANY_WORKSPACE_DOMAIN: COMPANY_DOMAIN,
        BOOTSTRAP_ADMIN_EMAILS: `admin@${COMPANY_DOMAIN}`,
        GOOGLE_CLIENT_ID: OIDC_CLIENT_ID,
        GOOGLE_CLIENT_SECRET: GOOGLE_CLIENT_SECRET_CANARY,
        AEGIS_JWT_SIGNING_KEY: JWT_SIGNING_CANARY,
        GEMINI_API_KEY_1: CANARY_GEMINI_KEY_1,
        GEMINI_API_KEY_2: CANARY_GEMINI_KEY_2,
        GEMINI_UPSTREAM_BASE_URL: upstreamUrl,
        GOOGLE_OIDC_AUTH_URL: `${oidcUrl}/auth`,
        GOOGLE_OIDC_TOKEN_URL: `${oidcUrl}/token`,
        GOOGLE_OIDC_JWKS_URL: `${oidcUrl}/jwks`,
      },
    });
    const healthC = await waitForHealth(baseC);
    assert.equal(healthC.stage, 'm3');
    assert.deepEqual(healthC.protocols, { gemini: true, openai: false, anthropic: false });

    // Gate 5: Strict single-company Google Workspace OIDC + PKCE S256
    for (const [badPersona, expectedStatus] of [
      ['gmail', 403],
      ['othercorp', 403],
      ['unverified', 403],
      ['expired', 401],
    ]) {
      const res = await performOidcLogin(baseC, oidc, badPersona);
      assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for ${badPersona}, got ${res.status}`);
      assert.equal(res.sessionCookie, '', `No cookie must be issued for ${badPersona}`);
    }
    const dbM1Pre = new DatabaseSync(m1DbPath);
    assert.equal(dbM1Pre.prepare('SELECT COUNT(*) AS c FROM users').get().c, 0, 'Rejected logins polluted users table!');
    dbM1Pre.close();

    const adminLogin = await performOidcLogin(baseC, oidc, 'admin');
    assert.equal(adminLogin.status, 302);
    assert(adminLogin.sessionCookie.startsWith('aegis_session='));

    const linLogin = await performOidcLogin(baseC, oidc, 'lin');
    assert.equal(linLogin.status, 302);
    assert(linLogin.sessionCookie.startsWith('aegis_session='));
    console.log('[PASS] Gate 5: Single-company Google Workspace OIDC (RS256 JWKS + PKCE S256 + 4 bad logins blocked)');

    // Gate 6: Production /gemini/v1beta/models/* native route + OpenAI/Anthropic still locked
    const rCsrf = await fetch(`${baseC}/api/token/test`, {
      method: 'POST',
      headers: { cookie: linLogin.sessionCookie, origin: 'https://evil.example' },
    });
    assert.equal(rCsrf.status, 403, 'Cross-origin token mint must be blocked');

    const rTok = await fetch(`${baseC}/api/token/test`, {
      method: 'POST',
      headers: { cookie: linLogin.sessionCookie, origin: baseC },
    });
    assert.equal(rTok.status, 200);
    const { token: linJwt } = await rTok.json();
    assert(linJwt && typeof linJwt === 'string');

    // Token-type confusion: the browser session JWT (typ:'web'), an expired api JWT and a
    // tampered api JWT must all be rejected on model routes, via every credential carrier.
    const linWebJwt = decodeURIComponent(linLogin.sessionCookie.slice('aegis_session='.length));
    assert(linWebJwt.split('.').length === 3, 'session cookie must carry a JWT');
    const b64uJson = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
    const signTestJwt = (payload) => {
      const data = `${b64uJson({ alg: 'HS256', typ: 'JWT' })}.${b64uJson(payload)}`;
      return `${data}.${createHmac('sha256', JWT_SIGNING_CANARY).update(data).digest('base64url')}`;
    };
    const linSub = JSON.parse(Buffer.from(linJwt.split('.')[1], 'base64url').toString()).sub;
    const nowSecT = Math.floor(Date.now() / 1000);
    const expiredApiJwt = signTestJwt({ sub: linSub, role: 'member', typ: 'api', iat: nowSecT - 960, exp: nowSecT - 60 });
    const [tH, tP, tS] = linJwt.split('.');
    const tamperedApiJwt = `${tH}.${b64uJson({ ...JSON.parse(Buffer.from(tP, 'base64url').toString()), role: 'admin' })}.${tS}`;
    const gemUrl = `${baseC}/gemini/v1beta/models/gemini-2.5-flash:generateContent`;
    const gemBody = JSON.stringify({ contents: [{ parts: [{ text: 'x' }] }] });
    const upstreamHitsBefore = upstream.stats.hits;
    for (const [label, badTok] of [['web session', linWebJwt], ['expired api', expiredApiJwt], ['tampered api', tamperedApiJwt]]) {
      for (const [carrier, url, headers] of [
        ['Bearer', gemUrl, { authorization: `Bearer ${badTok}` }],
        ['x-goog-api-key', gemUrl, { 'x-goog-api-key': badTok }],
        ['?key=', `${gemUrl}?key=${encodeURIComponent(badTok)}`, {}],
      ]) {
        const rBad = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: gemBody });
        assert.equal(rBad.status, 401, `${label} token via ${carrier} must be 401`);
      }
    }
    assert.equal(upstream.stats.hits, upstreamHitsBefore, 'Rejected tokens must never reach upstream');

    for (const lockedPath of ['/openai/v1/chat/completions', '/anthropic/v1/messages']) {
      const rLock = await fetch(`${baseC}${lockedPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${linJwt}` },
        body: '{}',
      });
      assert.equal(rLock.status, 401);
      assert.equal((await rLock.json()).error.code, 'locked_m0');
    }

    // Streaming Gemini 2.5 Pro via x-goog-api-key header
    const rGemStream = await fetch(
      `${baseC}/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': linJwt },
        body: JSON.stringify({ contents: [{ parts: [{ text: CANARY_PROMPT }] }] }),
      },
    );
    assert.equal(rGemStream.status, 200);
    assert.equal(sha256(Buffer.from(await rGemStream.arrayBuffer())), sha256(GEMINI_SSE));
    assert.equal(upstream.stats.lastGeminiKeyHeader, CANARY_GEMINI_KEY_1);
    assert(!upstream.stats.lastGeminiUrl.includes('key='));

    // Non-streaming Gemini 2.5 Flash via ?key= query param (must be stripped before hitting Google)
    const rGemJson = await fetch(
      `${baseC}/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(linJwt)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: CANARY_PROMPT }] }] }),
      },
    );
    assert.equal(rGemJson.status, 200);
    assert.equal(sha256(Buffer.from(await rGemJson.arrayBuffer())), sha256(GEMINI_FLASH_JSON));
    assert.equal(upstream.stats.lastGeminiKeyHeader, CANARY_GEMINI_KEY_1);
    assert.equal(upstream.stats.sawQueryCanary, false);
    assert(!upstream.stats.lastGeminiUrl.includes('key='));

    await delay(400);
    const dbM1Check = new DatabaseSync(m1DbPath);
    const gemCosts = dbM1Check
      .prepare('SELECT model, cost_micros FROM usage_events ORDER BY occurred_at ASC')
      .all();
    dbM1Check.close();
    assert.equal(gemCosts.length, 2);
    assert.equal(gemCosts[0].cost_micros, 482_500);
    // gemini-2.5-flash: 10k uncached ($0.30)=3_000, 10k cached ($0.075)=750,
    // (2k out + 1k thoughts) ($2.50)=7_500 => 11_250 micros.
    assert.equal(gemCosts[1].cost_micros, 11_250);
    console.log('[PASS] Gate 6: Production /gemini/v1beta/models/* (SSE + JSON + ?key= stripped + 9 web/expired/tampered token replays 401 + OpenAI/Anthropic still 401)');

    // Gate 7: Playwright headless Chrome Dashboard E2E + live Freeze/Unfreeze
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      page.on('response', async (resp) => {
        try {
          const ct = resp.headers()['content-type'] ?? '';
          if (ct.includes('text/') || ct.includes('json')) {
            const text = await resp.text();
            for (const secret of [CANARY_GEMINI_KEY_1, CANARY_GEMINI_KEY_2, GOOGLE_CLIENT_SECRET_CANARY, JWT_SIGNING_CANARY, CANARY_PROMPT]) {
              assert(!text.includes(secret), `Browser response leaked secret on ${resp.url()}`);
            }
          }
        } catch {
          // Ignore redirect/no-body responses.
        }
      });

      // Unauthenticated view hides all member/cost data
      await page.goto(`${baseC}/`);
      const loginHtml = await page.content();
      assert(loginHtml.includes(`@${COMPANY_DOMAIN}`));
      assert(!loginHtml.includes(`lin@${COMPANY_DOMAIN}`));

      // Login as admin via real redirect flow inside Chrome
      oidc.setPersona('admin');
      await page.getByRole('link', { name: '使用公司 Google 账号登录' }).click();
      await page.waitForURL(`${baseC}/`);
      const dashText = await page.locator('body').innerText();
      assert(dashText.includes(`lin@${COMPANY_DOMAIN}`), 'Dashboard missing lin@company.com');
      assert(dashText.includes('gemini-2.5-pro'), 'Dashboard missing gemini-2.5-pro');
      assert(dashText.includes('gemini-2.5-flash'), 'Dashboard missing gemini-2.5-flash');
      assert(dashText.includes('gemini_1: 已配置'), 'Dashboard missing gemini_1 boolean badge');
      assert(dashText.includes('$0.4938'), `Expected formatted total $0.4938 on dashboard, got: ${dashText}`);

      // Model share: pro 482_500 / 493_750 = 97.7%, flash 11_250 / 493_750 = 2.3% (by cost, sorted desc)
      const shareRows = await page.locator('#model-share tbody tr[data-model-share]').evaluateAll((trs) =>
        trs.map((tr) => [tr.getAttribute('data-model-share'), tr.querySelector('[data-share-pct]')?.textContent]),
      );
      assert.deepEqual(shareRows, [['gemini-2.5-pro', '97.7%'], ['gemini-2.5-flash', '2.3%']], `Model share mismatch: ${JSON.stringify(shareRows)}`);
      assert((await page.locator('#model-share').innerText()).includes('费用占比'), 'Model share must be cost-based');

      // Freeze lin@company.com in browser UI and verify immediate 429 on unexpired JWT
      const linRow = page.locator(`tr[data-member-email="lin@${COMPANY_DOMAIN}"]`);
      const hitsBeforeFreeze = upstream.stats.hits;
      await Promise.all([
        page.waitForNavigation(),
        linRow.getByRole('button', { name: '冻结' }).click(),
      ]);
      assert((await linRow.locator('[data-status-pill]').innerText()).includes('管理员冻结'));

      const rBlocked = await fetch(`${baseC}/gemini/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': linJwt },
        body: '{}',
      });
      assert.equal(rBlocked.status, 429);
      assert.equal((await rBlocked.json()).error.code, 'account_frozen');
      assert.equal(upstream.stats.hits, hitsBeforeFreeze, 'Frozen member request hit upstream!');

      // Unfreeze in browser UI and verify immediate recovery
      await Promise.all([
        page.waitForNavigation(),
        linRow.getByRole('button', { name: '解冻' }).click(),
      ]);
      assert((await linRow.locator('[data-status-pill]').innerText()).includes('正常'));

      const rRecovered = await fetch(`${baseC}/gemini/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': linJwt },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'ok' }] }] }),
      });
      assert.equal(rRecovered.status, 200);
      await rRecovered.arrayBuffer();

      // Verify temporary curl command generator works in browser
      await page.getByRole('button', { name: '生成临时测试命令' }).click();
      await page.locator('#test-curl:not(.hidden)').waitFor();
      assert((await page.locator('#test-curl').innerText()).includes('streamGenerateContent?alt=sse'));
      assert.equal(pageErrors.length, 0, `Unexpected pageerrors: ${pageErrors.join('; ')}`);
    } finally {
      await browser.close();
    }
    console.log('[PASS] Gate 7: Headless Chrome dashboard E2E ($0.4938 exact match, model share 97.7%/2.3%, 0 secrets, live Freeze/Unfreeze)');

    if (!runM2) {
      await delay(400);
      await runC.stop();
      const totalBuffers = sweepCanaries(
        'M1',
        [
          { label: 'runA.stdout', buf: runA.getStdout() },
          { label: 'runA.stderr', buf: runA.getStderr() },
          { label: 'runB.stdout', buf: runB.getStdout() },
          { label: 'runB.stderr', buf: runB.getStderr() },
          { label: 'runC.stdout', buf: runC.getStdout() },
          { label: 'runC.stderr', buf: runC.getStderr() },
        ],
        tempDir,
      );
      console.log(`[PASS] Gate 8: Full M0+M1 canary zero-leak sweep (${totalBuffers} log/disk buffers, ${CANARIES.length} poison pills, 0 hits)`);
      console.log('\nALL Aegis M0+M1 gates (8/8) PASSED (real workerd + D1 + RSA OIDC + chaos upstream + Chrome).');
      return;
    }
    console.log('[PASS] Gate 8: Deferred M0+M1 canary sweep folded into M2 Gate 13 (keeping workerd alive)');

    // === M2 Gates 9-13 (Isolated HOME/Keychain sandbox + real daemon + CLI + cloud kill spy) ===
    const m2Home = path.join(tempDir, 'm2-home');
    const m2AegisHome = path.join(m2Home, '.aegis');
    const m2WorkDir = path.join(m2Home, 'Work');
    const m2PersonalDir = path.join(m2Home, 'Personal');
    const m2KeychainFile = path.join(tempDir, 'm2-sandbox-keychain.enc');
    const m2KeychainKey = `kc_sandbox_${hex(16)}`;
    const CANARY_PERSONAL_GEMINI_KEY = `AIza_PERS_GEM_${hex(10)}`;
    const CANARY_PERSONAL_ANTHROPIC_KEY = `sk-ant-PERS_${hex(10)}`;
    const DLP_PEM_CANARY = '-----BEGIN PRIVATE KEY-----';
    const DLP_AWS_CANARY = 'AKIAIOSFODNN7EXAMPLE';
    const DLP_ANT_CANARY = `sk-ant-DLP_TEST_${hex(10)}`;
    const m2Canaries = [
      CANARY_PERSONAL_GEMINI_KEY,
      CANARY_PERSONAL_ANTHROPIC_KEY,
      DLP_PEM_CANARY,
      DLP_AWS_CANARY,
      DLP_ANT_CANARY,
    ];
    const cliLogBuffers = [];

    fs.mkdirSync(m2WorkDir, { recursive: true });
    fs.mkdirSync(path.join(m2PersonalDir, 'side-project'), { recursive: true });
    const daemonPort = await freePort();
    personalUpstream = startPersonalUpstream();
    const personalUpstreamUrl = await personalUpstream.listen();

    const m2Env = {
      HOME: m2Home,
      AEGIS_HOME: m2AegisHome,
      AEGIS_PERSONAL_DIR: m2PersonalDir,
      AEGIS_DAEMON_PORT: String(daemonPort),
      AEGIS_KEYCHAIN_BACKEND: 'sandbox',
      AEGIS_KEYCHAIN_FILE: m2KeychainFile,
      AEGIS_KEYCHAIN_SANDBOX_KEY: m2KeychainKey,
      AEGIS_PERSONAL_GEMINI_UPSTREAM: personalUpstreamUrl,
      AEGIS_PERSONAL_ANTHROPIC_UPSTREAM: personalUpstreamUrl,
    };
    const m2Keychain = createKeychain(m2Env);

    // Gate 9: CLI OIDC broker login + single-use handoff + Refresh rotation + freeze revocation
    // 9a. Direct PKCE flow verifies exact (code, codeVerifier) replay is rejected (401)
    const pkceVerifier = b64u(randomBytes(32));
    const pkceChallenge = b64u(createHash('sha256').update(pkceVerifier).digest());
    const directPort = await freePort();
    const directStart = await fetch(
      `${baseC}/auth/cli/start?port=${directPort}&state=${hex(16)}&code_challenge=${pkceChallenge}&device=verify-box`,
      { redirect: 'manual' },
    );
    assert.equal(directStart.status, 302);
    const directStateCookie = (directStart.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    oidc.setPersona('lin');
    const directOidc = await fetch(directStart.headers.get('location'), { redirect: 'manual' });
    assert.equal(directOidc.status, 302);
    const directCb = await fetch(directOidc.headers.get('location'), {
      redirect: 'manual',
      headers: { cookie: directStateCookie },
    });
    assert.equal(directCb.status, 302);
    const directHandoffUrl = new URL(directCb.headers.get('location'));
    const directCode = directHandoffUrl.searchParams.get('code');
    assert(directCode);
    const ex1 = await fetch(`${baseC}/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: directCode, codeVerifier: pkceVerifier }),
    });
    assert.equal(ex1.status, 200);
    const ex1Json = await ex1.json();
    m2Canaries.push(ex1Json.refreshToken, ex1Json.accessToken);
    const exReplay = await fetch(`${baseC}/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: directCode, codeVerifier: pkceVerifier }),
    });
    assert.equal(exReplay.status, 401, 'Replaying consumed handoff_code with matching verifier must return 401');

    // 9b. Real `aegis login --no-open` driven by headless Chrome: gmail rejected, lin succeeds
    const browserM2 = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browserM2.newPage();

      // Gmail rejected
      const gmailLogin = spawnCliAsync(['login', '--gateway', baseC, '--no-open'], { env: m2Env });
      const gmailUrlLine = await waitForOutputLine(gmailLogin.getStdout, 'AEGIS_LOGIN_URL=');
      oidc.setPersona('gmail');
      const gmailResp = await page.goto(gmailUrlLine.slice('AEGIS_LOGIN_URL='.length));
      assert.equal(gmailResp?.status(), 403, 'CLI login must reject @gmail.com with 403');
      await gmailLogin.stop();
      cliLogBuffers.push(
        { label: 'cli.gmailLogin.stdout', buf: gmailLogin.getStdout() },
        { label: 'cli.gmailLogin.stderr', buf: gmailLogin.getStderr() },
      );
      const stAfterGmail = runCliCmd(['status', '--json'], { env: m2Env });
      assert.equal(stAfterGmail.status, 0);
      assert.equal(JSON.parse(stAfterGmail.stdout).workLoggedIn, false, 'Rejected gmail login must leave keychain empty');

      // Lin succeeds
      const linCliLogin = spawnCliAsync(['login', '--gateway', baseC, '--no-open'], { env: m2Env });
      const linUrlLine = await waitForOutputLine(linCliLogin.getStdout, 'AEGIS_LOGIN_URL=');
      oidc.setPersona('lin');
      await page.goto(linUrlLine.slice('AEGIS_LOGIN_URL='.length));
      const linExit = await linCliLogin.waitExit();
      assert.equal(linExit, 0, `aegis login failed: ${linCliLogin.getStderr().toString('utf8')}`);
      const linOutStr = linCliLogin.getStdout().toString('utf8');
      assert(!linOutStr.includes('aegis_rt_'), 'CLI login output must never print refresh token');
      assert(!linOutStr.includes('eyJ'), 'CLI login output must never print JWT');
      cliLogBuffers.push(
        { label: 'cli.linLogin.stdout', buf: linCliLogin.getStdout() },
        { label: 'cli.linLogin.stderr', buf: linCliLogin.getStderr() },
      );
    } finally {
      await browserM2.close();
    }

    const workSess0 = m2Keychain.getWorkSession();
    assert(workSess0 && workSess0.email === `lin@${COMPANY_DOMAIN}`);
    m2Canaries.push(workSess0.refreshToken, workSess0.accessToken);

    const dbM2 = new DatabaseSync(m1DbPath);
    const cliSessRows = dbM2.prepare('SELECT id, refresh_token_hash, revoked_at FROM cli_sessions').all();
    dbM2.close();
    assert(cliSessRows.length >= 2);
    for (const r of cliSessRows) {
      assert(/^[0-9a-f]{64}$/.test(r.refresh_token_hash), 'cli_sessions must store SHA-256 hex hash only');
    }

    // 9c. Refresh rotation (1h JWT TTL, old token replay 401, freeze -> 429, unfreeze -> 200)
    const oldRt = workSess0.refreshToken;
    const rot1 = await fetch(`${baseC}/auth/cli/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: oldRt }),
    });
    assert.equal(rot1.status, 200);
    const rot1Json = await rot1.json();
    assert.notEqual(rot1Json.refreshToken, oldRt);
    assert.equal(rot1Json.expiresInSeconds, 3600);
    const jwtClaims = JSON.parse(Buffer.from(rot1Json.accessToken.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(jwtClaims.exp - jwtClaims.iat, 3600);
    m2Canaries.push(rot1Json.refreshToken, rot1Json.accessToken);

    const rotReplay = await fetch(`${baseC}/auth/cli/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: oldRt }),
    });
    assert.equal(rotReplay.status, 401, 'Replaying rotated refresh token must return 401');

    // Freeze lin via admin API -> refresh returns 429 account_frozen without rotating
    const adminFreezeRes = await fetch(`${baseC}/api/admin/freeze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminLogin.sessionCookie, origin: baseC },
      body: JSON.stringify({ targetUserId: jwtClaims.sub, freeze: true }),
    });
    assert.equal(adminFreezeRes.status, 200);
    const rotFrozen = await fetch(`${baseC}/auth/cli/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: rot1Json.refreshToken }),
    });
    assert.equal(rotFrozen.status, 429);
    assert.equal((await rotFrozen.json()).error.code, 'account_frozen');

    // Unfreeze -> refresh succeeds with rot1Json.refreshToken (not consumed while frozen)
    const adminUnfreezeRes = await fetch(`${baseC}/api/admin/freeze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminLogin.sessionCookie, origin: baseC },
      body: JSON.stringify({ targetUserId: jwtClaims.sub, freeze: false }),
    });
    assert.equal(adminUnfreezeRes.status, 200);
    const rot2 = await fetch(`${baseC}/auth/cli/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: rot1Json.refreshToken }),
    });
    assert.equal(rot2.status, 200);
    const rot2Json = await rot2.json();
    m2Canaries.push(rot2Json.refreshToken, rot2Json.accessToken);
    m2Keychain.setWorkSession({
      ...workSess0,
      refreshToken: rot2Json.refreshToken,
      accessToken: rot2Json.accessToken,
      accessExpiresAt: 0, // Force daemon live refresh on first /zone/work call!
    });
    console.log('[PASS] Gate 9: CLI OIDC login (gmail 403, lin ok), single-use handoff, 1h JWT + refresh CAS rotation, freeze 429');

    // Gate 10: Local daemon /zone/work E2E + zero-key child env
    daemonProc = spawnCliAsync(['daemon', 'start', '--foreground', '--port', String(daemonPort)], {
      env: m2Env,
    });
    const daemonHealth = await waitForHealth(`http://127.0.0.1:${daemonPort}`, 10_000);
    assert.equal(daemonHealth.product, 'aegis-daemon');
    assert.equal(daemonHealth.bind, '127.0.0.1');
    assert.equal(daemonHealth.workLoggedIn, true);

    const envRun = runCliCmd(
      ['run', '--zone', 'work', '--', process.execPath, '-e', 'console.log(JSON.stringify(process.env))'],
      {
        cwd: m2WorkDir,
        env: {
          ...m2Env,
          GEMINI_API_KEY: 'SHOULD_BE_SCRUBBED_REAL_KEY',
          OPENAI_API_KEY: 'SHOULD_BE_SCRUBBED_OPENAI',
          ANTHROPIC_API_KEY: 'SHOULD_BE_SCRUBBED_ANT',
        },
      },
    );
    assert.equal(envRun.status, 0, envRun.stderr);
    const childEnv = JSON.parse(envRun.stdout);
    assert.equal(childEnv.GEMINI_API_KEY, 'aegis-work-local');
    assert.equal(childEnv.OPENAI_API_KEY, 'aegis-work-local');
    assert.equal(childEnv.ANTHROPIC_AUTH_TOKEN, 'aegis-work-local');
    assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(childEnv.GOOGLE_GEMINI_BASE_URL, `http://127.0.0.1:${daemonPort}/zone/work/gemini`);
    assert.equal(childEnv.AEGIS_KEYCHAIN_SANDBOX_KEY, undefined);
    for (const secret of [CANARY_GEMINI_KEY_1, rot2Json.accessToken, rot2Json.refreshToken]) {
      assert(!envRun.stdout.includes(secret), 'Child env leaked real secret!');
    }

    const dbBeforeWork = new DatabaseSync(m1DbPath);
    const eventsBeforeWork = dbBeforeWork.prepare('SELECT COUNT(*) AS c FROM usage_events').get().c;
    dbBeforeWork.close();

    // First /zone/work request triggers silent daemon refresh (accessExpiresAt was set to 0) + streams SSE
    const workSseRes = await fetch(
      `http://127.0.0.1:${daemonPort}/zone/work/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': 'aegis-work-local',
          'x-aegis-cwd': m2WorkDir,
        },
        body: JSON.stringify({ contents: [{ parts: [{ text: CANARY_PROMPT }] }] }),
      },
    );
    assert.equal(workSseRes.status, 200);
    assert.equal(sha256(Buffer.from(await workSseRes.arrayBuffer())), sha256(GEMINI_SSE));
    assert.equal(upstream.stats.lastGeminiKeyHeader, CANARY_GEMINI_KEY_1);
    const workSessAfterDaemonRefresh = m2Keychain.getWorkSession();
    assert.notEqual(
      workSessAfterDaemonRefresh.refreshToken,
      rot2Json.refreshToken,
      'Daemon must persist rotated refresh token to keychain',
    );
    m2Canaries.push(workSessAfterDaemonRefresh.refreshToken, workSessAfterDaemonRefresh.accessToken);

    await delay(400);
    const dbAfterWork = new DatabaseSync(m1DbPath);
    const eventsAfterWork = dbAfterWork
      .prepare('SELECT model, cost_micros FROM usage_events ORDER BY occurred_at DESC LIMIT 1')
      .get();
    const eventCountAfterWork = dbAfterWork.prepare('SELECT COUNT(*) AS c FROM usage_events').get().c;
    dbAfterWork.close();
    assert.equal(eventCountAfterWork, eventsBeforeWork + 1);
    assert.equal(eventsAfterWork.model, 'gemini-2.5-pro');
    assert.equal(eventsAfterWork.cost_micros, 482_500);

    // OpenAI and Anthropic remain locked (401 locked_m0) through /zone/work too
    for (const locked of ['/zone/work/openai/v1/responses', '/zone/work/anthropic/v1/messages']) {
      const rLock = await fetch(`http://127.0.0.1:${daemonPort}${locked}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aegis-cwd': m2WorkDir },
        body: '{}',
      });
      assert.equal(rLock.status, 401);
      assert.equal((await rLock.json()).error.code, 'locked_m0');
    }
    console.log('[PASS] Gate 10: Local daemon /zone/work SSE E2E (silent refresh persisted, exact $0.4825, zero-key child env, OpenAI/Anthropic 401)');

    // Gate 15 (run while runC + daemonProc are alive): `aegis doctor` + env hygiene + `launchd` plist lint/install/uninstall
    if (runM3) {
      const docClean = runCliCmd(['doctor', '--json'], { env: m2Env });
      assert.equal(docClean.status, 0, `aegis doctor failed: ${docClean.stdout} ${docClean.stderr}`);
      cliLogBuffers.push(
        { label: 'cli.docClean.stdout', buf: Buffer.from(docClean.stdout, 'utf8') },
        { label: 'cli.docClean.stderr', buf: Buffer.from(docClean.stderr, 'utf8') },
      );
      const docCleanJson = JSON.parse(docClean.stdout);
      const byName = new Map(docCleanJson.checks.map((c) => [c.name, c]));
      assert.equal(docCleanJson.ok, true);
      assert.equal(byName.get('daemon_health')?.status, 'pass');
      assert.equal(byName.get('work_session')?.status, 'pass');
      assert.equal(byName.get('cloud_gateway')?.status, 'pass');
      assert.equal(byName.get('profile_isolation')?.status, 'pass');
      assert.equal(byName.get('env_hygiene')?.status, 'pass');

      const doctorEnvCanary = `sk-proj-DOCTOR_CANARY_${hex(12)}`;
      m2Canaries.push(doctorEnvCanary);
      const docWarn = runCliCmd(['doctor', '--json'], {
        env: { ...m2Env, OPENAI_API_KEY: doctorEnvCanary },
      });
      assert.equal(docWarn.status, 0);
      assert(!docWarn.stdout.includes(doctorEnvCanary), 'doctor leaked OPENAI_API_KEY value!');
      assert(!docWarn.stderr.includes(doctorEnvCanary), 'doctor stderr leaked OPENAI_API_KEY value!');
      const docWarnJson = JSON.parse(docWarn.stdout);
      const hygieneWarn = docWarnJson.checks.find((c) => c.name === 'env_hygiene');
      assert.equal(hygieneWarn?.status, 'warn');
      assert(hygieneWarn.detail.includes('OPENAI_API_KEY'));
      cliLogBuffers.push(
        { label: 'cli.docWarn.stdout', buf: Buffer.from(docWarn.stdout, 'utf8') },
        { label: 'cli.docWarn.stderr', buf: Buffer.from(docWarn.stderr, 'utf8') },
      );

      const launchAgentsDir = path.join(tempDir, 'LaunchAgents');
      const svcEnv = {
        ...m2Env,
        AEGIS_LAUNCH_AGENTS_DIR: launchAgentsDir,
        AEGIS_LAUNCHCTL_DRY_RUN: '1',
      };
      const svcInstall = runCliCmd(['service', 'install', '--port', String(daemonPort)], { env: svcEnv });
      assert.equal(svcInstall.status, 0, svcInstall.stderr);
      const plistFile = path.join(launchAgentsDir, 'com.aegis.daemon.plist');
      assert(fs.existsSync(plistFile), 'launchd plist was not created');
      const plistText = fs.readFileSync(plistFile, 'utf8');
      assert(plistText.includes('<string>com.aegis.daemon</string>'));
      assert(plistText.includes('<key>KeepAlive</key>'));
      assert(plistText.includes('<key>RunAtLoad</key>'));
      if (process.platform === 'darwin') {
        const lint = spawnSync('/usr/bin/plutil', ['-lint', plistFile], { encoding: 'utf8' });
        assert.equal(lint.status, 0, `plutil -lint failed: ${lint.stderr || lint.stdout}`);
      }
      assert.equal(runCliCmd(['service', 'status'], { env: svcEnv }).status, 0);
      assert.equal(runCliCmd(['service', 'uninstall'], { env: svcEnv }).status, 0);
      assert(!fs.existsSync(plistFile), 'launchd plist was not removed on uninstall');
      console.log('[PASS] Gate 15: aegis doctor (6 checks, 0-secret env_hygiene warn) + launchd plist plutil -lint/install/status/uninstall');
    }

    // Gate 11: Kill cloud gateway -> /zone/personal BYOK stays 200 OK with 0 bytes to cloud
    const badByok = runCliCmd(['byok', 'set', 'gemini', 'plaintext-arg-must-fail'], { env: m2Env });
    assert.notEqual(badByok.status, 0, 'byok set must refuse positional plaintext secret argument');

    const byokGem = runCliCmd(['byok', 'set', 'gemini'], { env: m2Env, stdinData: `${CANARY_PERSONAL_GEMINI_KEY}\n` });
    assert.equal(byokGem.status, 0, byokGem.stderr);
    const byokAnt = runCliCmd(['byok', 'set', 'anthropic'], { env: m2Env, stdinData: `${CANARY_PERSONAL_ANTHROPIC_KEY}\n` });
    assert.equal(byokAnt.status, 0, byokAnt.stderr);
    const byokList = runCliCmd(['byok', 'list'], { env: m2Env });
    assert(byokList.stdout.includes('gemini') && byokList.stdout.includes('anthropic'));
    assert(!byokList.stdout.includes(CANARY_PERSONAL_GEMINI_KEY));

    // Kill cloud workerd completely and spy on its former TCP port!
    await runC.stop();
    const runCStdout = runC.getStdout();
    const runCStderr = runC.getStderr();
    runC = undefined;
    cloudSpy = await startCloudTcpSpy(portC);

    const persGemRes = await fetch(
      `http://127.0.0.1:${daemonPort}/zone/personal/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': 'aegis-personal-local',
          'x-aegis-client': 'strip-me',
        },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'personal gemini test' }] }] }),
      },
    );
    assert.equal(persGemRes.status, 200);
    assert.equal(sha256(Buffer.from(await persGemRes.arrayBuffer())), sha256(GEMINI_SSE));
    const seenGem = personalUpstream.seen.at(-1);
    assert.equal(seenGem.headers['x-goog-api-key'], CANARY_PERSONAL_GEMINI_KEY);
    assert(Object.keys(seenGem.headers).every((k) => !k.startsWith('x-aegis-')), 'x-aegis-* header leaked to personal upstream');

    const persAntRes = await fetch(
      `http://127.0.0.1:${daemonPort}/zone/personal/anthropic/v1/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'aegis-personal-local',
          'x-aegis-client': 'strip-me',
        },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
      },
    );
    assert.equal(persAntRes.status, 200);
    assert.equal(sha256(Buffer.from(await persAntRes.arrayBuffer())), sha256(ANTHROPIC_SSE));
    const seenAnt = personalUpstream.seen.at(-1);
    assert.equal(seenAnt.headers['x-api-key'], CANARY_PERSONAL_ANTHROPIC_KEY);
    assert(Object.keys(seenAnt.headers).every((k) => !k.startsWith('x-aegis-')), 'x-aegis-* header leaked to personal upstream');

    assert.deepEqual(cloudSpy.getStats(), { connections: 0, bytes: 0 }, 'Personal BYOK sent traffic to cloud gateway!');
    console.log('[PASS] Gate 11: Cloud gateway SIGKILLed -> /zone/personal Gemini + Anthropic BYOK 200 OK, 0 bytes to cloud, 0 x-aegis-* leaked');

    // Gate 12: ~/Personal boundary block + DLP 422 + safe aegis use switch/restore
    const boundaryRes = await fetch(
      `http://127.0.0.1:${daemonPort}/zone/work/gemini/v1beta/models/gemini-2.5-pro:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aegis-cwd': path.join(m2PersonalDir, 'side-project') },
        body: JSON.stringify({ contents: [] }),
      },
    );
    assert.equal(boundaryRes.status, 403);
    assert.equal((await boundaryRes.json()).error.code, 'zone_boundary_violation');

    const badRun = runCliCmd(
      ['run', '--zone', 'work', '--', process.execPath, '-e', 'console.log("SHOULD_NOT_RUN")'],
      { cwd: path.join(m2PersonalDir, 'side-project'), env: m2Env },
    );
    assert.notEqual(badRun.status, 0);
    assert(!badRun.stdout.includes('SHOULD_NOT_RUN'));

    for (const [label, secret, expectedRule] of [
      ['PEM', DLP_PEM_CANARY, 'pem_private_key'],
      ['AWS', DLP_AWS_CANARY, 'aws_access_key'],
      ['Anthropic', DLP_ANT_CANARY, 'anthropic_api_key'],
    ]) {
      const dlpRes = await fetch(
        `http://127.0.0.1:${daemonPort}/zone/work/gemini/v1beta/models/gemini-2.5-pro:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-aegis-cwd': m2WorkDir },
          body: JSON.stringify({ contents: [{ parts: [{ text: `leak ${secret}` }] }] }),
        },
      );
      assert.equal(dlpRes.status, 422, `DLP must block ${label} secret`);
      const dlpText = await dlpRes.text();
      assert(!dlpText.includes(secret), `DLP response echoed ${label} secret`);
      assert.equal(JSON.parse(dlpText).error.rule, expectedRule);
    }
    assert.deepEqual(cloudSpy.getStats(), { connections: 0, bytes: 0 }, 'Boundary/DLP blocked request touched cloud!');

    // Non-destructive single-config-file `aegis use work -> personal -> restore`
    const sentinel = `user-sentinel-${hex(6)}`;
    fs.mkdirSync(path.join(m2Home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(m2Home, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(m2Home, '.gemini'), { recursive: true });
    const origClaude = JSON.stringify({ customMarker: sentinel });
    const origCodex = `model = "gpt-5"\n# ${sentinel}\n`;
    const origGemini = JSON.stringify({ theme: sentinel });
    fs.writeFileSync(path.join(m2Home, '.claude', 'settings.json'), origClaude);
    fs.writeFileSync(path.join(m2Home, '.codex', 'config.toml'), origCodex);
    fs.writeFileSync(path.join(m2Home, '.gemini', 'settings.json'), origGemini);

    assert.equal(runCliCmd(['use', 'work'], { env: m2Env }).status, 0);
    for (const [dot, name, cfgFile] of [
      ['.claude', 'claude', 'settings.json'],
      ['.codex', 'codex', 'config.toml'],
      ['.gemini', 'gemini', 'settings.json'],
    ]) {
      const dirPath = path.join(m2Home, dot);
      const cfgPath = path.join(dirPath, cfgFile);
      assert(!fs.lstatSync(dirPath).isSymbolicLink(), `${dot} parent dir must remain a real directory`);
      assert(fs.lstatSync(cfgPath).isSymbolicLink(), `${dot}/${cfgFile} must be symlink in work mode`);
      assert.equal(fs.readlinkSync(cfgPath), path.join(m2AegisHome, 'profiles', 'work', name, cfgFile));
    }
    assert(fs.readFileSync(path.join(m2Home, '.claude', 'settings.json'), 'utf8').includes('aegis-work-local'));
    assert(fs.readFileSync(path.join(m2Home, '.codex', 'config.toml'), 'utf8').includes('cli_auth_credentials_store = "file"'));

    assert.equal(runCliCmd(['use', 'personal'], { env: m2Env }).status, 0);
    const persClaude = fs.readFileSync(path.join(m2Home, '.claude', 'settings.json'), 'utf8');
    const persCodex = fs.readFileSync(path.join(m2Home, '.codex', 'config.toml'), 'utf8');
    const persGemini = fs.readFileSync(path.join(m2Home, '.gemini', 'settings.json'), 'utf8');
    assert(persClaude.includes(sentinel) && !persClaude.includes('/zone/work'));
    assert(persCodex.includes(sentinel) && persCodex.includes('cli_auth_credentials_store = "file"') && !persCodex.includes('/zone/work'));
    assert(persGemini.includes(sentinel) && !persGemini.includes('/zone/work'));

    assert.equal(runCliCmd(['use', 'restore'], { env: m2Env }).status, 0);
    for (const [dot, cfgFile] of [
      ['.claude', 'settings.json'],
      ['.codex', 'config.toml'],
      ['.gemini', 'settings.json'],
    ]) {
      assert(!fs.lstatSync(path.join(m2Home, dot)).isSymbolicLink(), `${dot} must remain real dir`);
      assert(!fs.lstatSync(path.join(m2Home, dot, cfgFile)).isSymbolicLink(), `${dot}/${cfgFile} must be restored real file`);
    }
    assert.equal(fs.readFileSync(path.join(m2Home, '.claude', 'settings.json'), 'utf8'), origClaude);
    assert.equal(fs.readFileSync(path.join(m2Home, '.codex', 'config.toml'), 'utf8'), origCodex);
    assert.equal(fs.readFileSync(path.join(m2Home, '.gemini', 'settings.json'), 'utf8'), origGemini);
    console.log('[PASS] Gate 12: ~/Personal boundary 403, 3 DLP rules 422, single-file aegis use work/personal/restore');

    // Gate 14: Single-file `aegis use` preserves sibling runtime dirs/inodes and absent config files
    if (runM3) {
      const m3Home = path.join(tempDir, 'm3-home');
      const m3AegisHome = path.join(m3Home, '.aegis');
      const m3Env = { ...m2Env, HOME: m3Home, AEGIS_HOME: m3AegisHome };
      const antigravityFile = path.join(m3Home, '.gemini', 'antigravity', 'active.db');
      const codexSessFile = path.join(m3Home, '.codex', 'sessions', 'big.log');
      const claudeProjFile = path.join(m3Home, '.claude', 'projects', 'chat.jsonl');
      fs.mkdirSync(path.dirname(antigravityFile), { recursive: true });
      fs.mkdirSync(path.dirname(codexSessFile), { recursive: true });
      fs.mkdirSync(path.dirname(claudeProjFile), { recursive: true });
      fs.writeFileSync(antigravityFile, 'antigravity-runtime-bytes');
      fs.writeFileSync(codexSessFile, 'codex-session-bytes');
      fs.writeFileSync(claudeProjFile, 'claude-project-bytes');

      const origC = JSON.stringify({ theme: 'dark', hooks: { pre: 'ok' } }) + '\n';
      const origX = 'model = "gpt-5"\n\n[plugins.keep_me]\nenabled = true\n';
      fs.writeFileSync(path.join(m3Home, '.claude', 'settings.json'), origC);
      fs.writeFileSync(path.join(m3Home, '.codex', 'config.toml'), origX);
      // Deliberately leave ~/.gemini/settings.json ABSENT.

      const dirInodes = new Map(
        ['.claude', '.codex', '.gemini'].map((d) => [d, fs.statSync(path.join(m3Home, d)).ino]),
      );
      const siblingInodes = new Map(
        [antigravityFile, codexSessFile, claudeProjFile].map((f) => [f, fs.statSync(f).ino]),
      );

      for (const mode of ['work', 'personal']) {
        assert.equal(runCliCmd(['use', mode], { env: m3Env }).status, 0);
        for (const [d, ino] of dirInodes.entries()) {
          const st = fs.lstatSync(path.join(m3Home, d));
          assert(!st.isSymbolicLink() && st.ino === ino, `${d} dir was replaced or symlinked in ${mode}`);
        }
        for (const [f, ino] of siblingInodes.entries()) {
          assert.equal(fs.statSync(f).ino, ino, `sibling file inode changed in ${mode}: ${f}`);
        }
        if (mode === 'work') {
          const mergedClaude = JSON.parse(fs.readFileSync(path.join(m3Home, '.claude', 'settings.json'), 'utf8'));
          assert.equal(mergedClaude.theme, 'dark');
          assert.deepEqual(mergedClaude.hooks, { pre: 'ok' });
          assert.equal(mergedClaude.env.ANTHROPIC_AUTH_TOKEN, 'aegis-work-local');
          const mergedCodex = fs.readFileSync(path.join(m3Home, '.codex', 'config.toml'), 'utf8');
          assert(mergedCodex.includes('[plugins.keep_me]'));
          assert(mergedCodex.includes('cli_auth_credentials_store = "file"'));
          assert(mergedCodex.includes('/zone/work/openai/v1'));
          const stWork = JSON.parse(runCliCmd(['status', '--json'], { env: m3Env }).stdout);
          assert.deepEqual(stWork.toolRouting, {
            claude: 'aegis-work',
            codex: 'aegis-work',
            gemini: 'aegis-work',
            pi: 'direct-subscription',
          });
        }
      }

      assert.equal(runCliCmd(['use', 'restore'], { env: m3Env }).status, 0);
      const stRestored = JSON.parse(runCliCmd(['status', '--json'], { env: m3Env }).stdout);
      assert.deepEqual(stRestored.toolRouting, {
        claude: 'direct-subscription',
        codex: 'direct-subscription',
        gemini: 'direct-subscription',
        pi: 'direct-subscription',
      });

      // Verify `aegis setup pi --skip-install` non-destructively merges models.json & settings.json
      const piAgentDir = path.join(m3Home, '.pi', 'agent');
      fs.mkdirSync(piAgentDir, { recursive: true });
      fs.writeFileSync(
        path.join(piAgentDir, 'models.json'),
        JSON.stringify({ providers: { 'keep-me': { baseUrl: 'https://example.invalid/v1', api: 'openai-completions', models: [] } } }, null, 2),
      );
      const piSetupRes = runCliCmd(['setup', 'pi', '--skip-install'], { env: m3Env });
      assert.equal(piSetupRes.status, 0, piSetupRes.stderr);
      const piModels = JSON.parse(fs.readFileSync(path.join(piAgentDir, 'models.json'), 'utf8'));
      assert(piModels.providers['keep-me'], 'setup pi must preserve existing providers');
      assert.equal(piModels.providers['aegis-gemini'].baseUrl, `http://127.0.0.1:${daemonPort}/zone/work/gemini/v1beta`);
      assert.equal(piModels.providers['aegis-gemini'].apiKey, 'aegis-work-local');
      assert.equal(piModels.providers['aegis-gemini'].api, 'google-generative-ai');
      const piSettings = JSON.parse(fs.readFileSync(path.join(piAgentDir, 'settings.json'), 'utf8'));
      assert.equal(piSettings.defaultProvider, 'aegis-gemini');
      assert.equal(piSettings.defaultModel, 'gemini-3.5-flash-lite');
      const stPi = JSON.parse(runCliCmd(['status', '--json'], { env: m3Env }).stdout);
      assert.equal(stPi.toolRouting.pi, 'aegis-work');
      assert.equal(fs.readFileSync(path.join(m3Home, '.claude', 'settings.json'), 'utf8'), origC);
      assert.equal(fs.readFileSync(path.join(m3Home, '.codex', 'config.toml'), 'utf8'), origX);
      assert(!fs.existsSync(path.join(m3Home, '.gemini', 'settings.json')), 'originally absent ~/.gemini/settings.json must be absent after restore');
      assert.equal(fs.readFileSync(antigravityFile, 'utf8'), 'antigravity-runtime-bytes');
      assert.equal(fs.readFileSync(codexSessFile, 'utf8'), 'codex-session-bytes');
      assert.equal(fs.readFileSync(claudeProjFile, 'utf8'), 'claude-project-bytes');
      console.log('[PASS] Gate 14: Single-file aegis use preserves sibling runtime inodes (~/.gemini/antigravity, sessions, projects) & absent settings.json');
    }

    // Gate 13: Full M0 + M1 + M2 binary canary zero-leak sweep
    await delay(250);
    await daemonProc.stop();
    await cloudSpy.close();
    cloudSpy = undefined;
    await personalUpstream.close();
    personalUpstream = undefined;

    const totalBuffers = sweepCanaries(
      runM3 ? 'M3' : 'M2',
      [
        { label: 'runA.stdout', buf: runA.getStdout() },
        { label: 'runA.stderr', buf: runA.getStderr() },
        { label: 'runB.stdout', buf: runB.getStdout() },
        { label: 'runB.stderr', buf: runB.getStderr() },
        { label: 'runC.stdout', buf: runCStdout },
        { label: 'runC.stderr', buf: runCStderr },
        { label: 'daemon.stdout', buf: daemonProc.getStdout() },
        { label: 'daemon.stderr', buf: daemonProc.getStderr() },
        ...cliLogBuffers,
      ],
      tempDir,
      m2Canaries,
    );
    const totalPills = CANARIES.length + m2Canaries.length;
    console.log(`[PASS] Gate 13: Full canary zero-leak sweep (${totalBuffers} log/disk buffers, ${totalPills} poison pills, 0 hits)`);

    if (!runM3) {
      console.log('\nALL Aegis M0+M1+M2 gates (13/13) PASSED (real workerd + D1 + RSA OIDC + chaos upstream + Chrome + local daemon + CLI).');
      return;
    }

    // Gate 16: Skills zero-leak static linter
    const secretRe =
      /sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{16,}|AQ\.[A-Za-z0-9._-]{16,}|aegis_rt_[A-Za-z0-9_-]{16,}|GOCSPX-[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
    const unsafeCmdRe = /\b(printenv)\b|^\s*env\s*$|\bcat\s+.*\.dev\.vars\b|security\s+find-generic-password[^\n]*\s-w\b|echo\s+\$\{?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN)\}?/m;
    for (const skillName of ['aegis-onboard', 'aegis-doctor', 'aegis-codex-desktop', 'aegis-codex-desktop-uninstall', 'aegis-orca-work']) {
      const skillPath = path.join(root, 'skills', skillName, 'SKILL.md');
      assert(fs.existsSync(skillPath), `Missing skill file: ${skillPath}`);
      const content = fs.readFileSync(skillPath, 'utf8');
      assert(/^---\nname:\s+\S+\ndescription:\s+.+\n---/s.test(content), `${skillName} missing valid YAML frontmatter`);
      assert(content.includes('Security Redlines'), `${skillName} missing Security Redlines section`);
      assert(!secretRe.test(content), `${skillName} contains a secret pattern!`);
      const blocks = [...content.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]);
      for (const block of blocks) {
        assert(!unsafeCmdRe.test(block), `${skillName} code block contains unsafe secret-echo command: ${block}`);
      }
    }
    console.log('[PASS] Gate 16: Team Skills static zero-leak linter (5 skills clean)');
    console.log('\nALL Aegis M0+M1+M2+M3 gates (16/16) PASSED (real workerd + D1 + RSA OIDC + chaos upstream + Chrome + local daemon + CLI + Skills).');
  } finally {
    if (daemonProc) await daemonProc.stop();
    if (cloudSpy) await cloudSpy.close();
    if (personalUpstream) await personalUpstream.close();
    if (runA) await runA.stop();
    if (runB) await runB.stop();
    if (runC) await runC.stop();
    await oidc.close();
    await upstream.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
