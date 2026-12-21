#!/usr/bin/env node
// Real upstream M1 smoke test (NOT part of the hermetic verify suite).
// Requires `npm run dev` running and a working GEMINI_API_KEY_1 in .dev.vars.
//
//   1. Preflight: call Google directly with GEMINI_API_KEY_1 (separates upstream billing issues from Aegis bugs)
//   2. Mint the same 15-min `typ:api` token that "生成 15 分钟测试命令" issues, for a user in local D1
//   3. Stream gemini-3.5-flash-lite (default; 2.5-flash is closed to new projects) through Aegis and require HTTP 200 + text
//   4. Require a new usage_events row (tokens + cost) for that request in local D1
//
// Secrets are never printed. Usage: npm run smoke:real [-- --email you@company.com --base http://127.0.0.1:8787]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const BASE = arg('base', 'http://127.0.0.1:8787');
const MODEL = arg('model', 'gemini-3.5-flash-lite');

function fail(msg) {
  console.error(`[FAIL] ${msg}`);
  process.exit(1);
}

function loadDevVars() {
  const file = path.join(ROOT, '.dev.vars');
  if (!fs.existsSync(file)) fail('.dev.vars not found');
  const vars = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) vars[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return vars;
}

function findLocalD1() {
  const dir = path.join(ROOT, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject');
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
    : [];
  if (files.length === 0) fail('local D1 not found — run `npm run db:init:local` and `npm run dev` first');
  return path.join(dir, files[0]);
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
function signHs256(payload, secret) {
  const data = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}`;
  return `${data}.${b64url(crypto.createHmac('sha256', secret).update(data).digest())}`;
}

const redact = (s, secrets) => secrets.reduce((acc, x) => (x ? acc.split(x).join('<redacted>') : acc), s);

async function main() {
  const vars = loadDevVars();
  const upstreamKey = (vars.GEMINI_API_KEY_1 ?? '').trim();
  const signingKey = (vars.AEGIS_JWT_SIGNING_KEY ?? '').trim();
  if (!upstreamKey) fail('GEMINI_API_KEY_1 missing in .dev.vars');
  if (signingKey.length < 24) fail('AEGIS_JWT_SIGNING_KEY missing/too short in .dev.vars');
  const secrets = [upstreamKey, signingKey];

  // 1. Upstream preflight
  const pre = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': upstreamKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with exactly: OK' }] }] }),
  });
  if (pre.status !== 200) {
    const body = redact(await pre.text(), secrets).slice(0, 400);
    const hint =
      pre.status === 402
        ? 'Key belongs to a Prepay project with $0 balance. Use an AI Studio Free-tier project key, or top up Prepay.'
        : pre.status === 429
          ? 'Free-tier quota/rate limit hit; wait and retry.'
          : 'Check the key and that Generative Language API is enabled/allowed.';
    fail(`Upstream preflight (direct to Google, Aegis not involved): HTTP ${pre.status}\n  ${hint}\n  ${body}`);
  }
  console.log(`[PASS] Upstream preflight: GEMINI_API_KEY_1 ([REDACTED], len ${upstreamKey.length}) → ${MODEL} 200`);

  // 2. Aegis health + user + token
  const health = await fetch(`${BASE}/health`).catch(() => null);
  if (!health || !health.ok) fail(`Aegis not reachable at ${BASE} — run \`npm run dev\``);

  const dbPath = findLocalD1();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const email = arg('email', (vars.BOOTSTRAP_ADMIN_EMAILS ?? '').split(',')[0]?.trim());
  const user = email
    ? db.prepare('SELECT id, email, role, status FROM users WHERE lower(email) = lower(?)').get(email)
    : db.prepare("SELECT id, email, role, status FROM users WHERE status = 'active' ORDER BY created_at LIMIT 1").get();
  if (!user) fail(`No user ${email ?? ''} in local D1 — log in once at ${BASE} with your company Google account`);
  if (user.status !== 'active') fail(`User ${user.email} is ${user.status} — unfreeze in dashboard first`);
  const before = db.prepare('SELECT count(*) AS n FROM usage_events WHERE user_id = ?').get(user.id).n;
  db.close();

  const nowSec = Math.floor(Date.now() / 1000);
  const token = signHs256({ sub: user.id, role: user.role, typ: 'api', iat: nowSec, exp: nowSec + 900 }, signingKey);
  secrets.push(token);
  console.log(`[PASS] Minted 15-min api token for ${user.email} (${user.role})`);

  // 3. Stream through Aegis
  const res = await fetch(`${BASE}/gemini/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': token, 'user-agent': 'aegis-smoke-real' },
    body: JSON.stringify({ contents: [{ parts: [{ text: '用一句话回复：Aegis 连通成功' }] }] }),
  });
  const raw = await res.text();
  const requestId = res.headers.get('x-request-id') ?? res.headers.get('x-aegis-request-id') ?? '';
  if (res.status !== 200) fail(`Aegis stream: HTTP ${res.status}\n  ${redact(raw, secrets).slice(0, 400)}`);
  let text = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const j = JSON.parse(line.slice(5));
      text += j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    } catch {}
  }
  if (!text.trim()) fail(`Aegis stream returned 200 but no text:\n  ${redact(raw, secrets).slice(0, 400)}`);
  console.log(`[PASS] Aegis SSE stream 200 → "${text.trim().slice(0, 80)}"${requestId ? ` (request ${requestId})` : ''}`);

  // 4. Ledger row
  let row;
  for (let i = 0; i < 20 && !row; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const n = db2.prepare('SELECT count(*) AS n FROM usage_events WHERE user_id = ?').get(user.id).n;
    if (n > before) row = db2.prepare('SELECT * FROM usage_events WHERE user_id = ? ORDER BY occurred_at DESC LIMIT 1').get(user.id);
    db2.close();
  }
  if (!row) fail('No new usage_events row recorded for this request');
  const pick = Object.fromEntries(
    Object.entries(row).filter(([k]) => /model|key_slot|stream|status|token|cost|micros|latency/.test(k)),
  );
  const rowJson = JSON.stringify(row);
  if (secrets.some((s) => rowJson.includes(s))) fail('Secret material found in usage_events row!');
  console.log(`[PASS] Ledger row recorded (0 secrets): ${JSON.stringify(pick)}`);
  console.log(`\nM1 real upstream smoke PASSED. Refresh ${BASE} to see it on the dashboard.`);
}

main().catch((e) => fail(e?.stack ?? String(e)));
