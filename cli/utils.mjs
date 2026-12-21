// Shared zero-dependency helpers for Aegis CLI modules.

import fs from 'node:fs';
import path from 'node:path';

export const SCRUBBED_SECRET_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'AEGIS_JWT_SIGNING_KEY',
  'GOOGLE_CLIENT_SECRET',
  'AEGIS_REFRESH_TOKEN',
  'AEGIS_KEYCHAIN_SANDBOX_KEY',
];

export function escapeXml(raw) {
  return String(raw)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function shellQuote(raw) {
  return `'${String(raw).replaceAll("'", "'\\''")}'`;
}

export function getGuiDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `gui/${uid}`;
}

export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.aegis-tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export async function isHttpOk(url, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
