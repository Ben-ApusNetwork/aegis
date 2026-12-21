// Strict allowlist structured JSON logger for the Aegis local CLI and daemon.
// Never logs prompts, headers, keys, tokens, raw URL query strings, or raw error stacks.

const ALLOWED_KEYS = new Set([
  'ts',
  'level',
  'event',
  'requestId',
  'zone',
  'provider',
  'route',
  'statusCode',
  'errorCode',
  'dlpRule',
  'latencyMs',
]);

const SECRET_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|AQ\.[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9_-]+|aegis_rt_[A-Za-z0-9_-]+|AKIA[0-9A-Z]+|ASIA[0-9A-Z]+|xox[baprs]-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_-]+|Bearer\s+\S+/i;

export function scrubString(value, isRoute = false) {
  let clean = String(value);
  if (isRoute) {
    const qIndex = clean.indexOf('?');
    if (qIndex !== -1) clean = clean.slice(0, qIndex);
  }
  if (SECRET_PATTERN.test(clean)) return '[REDACTED]';
  return clean.length > 120 ? clean.slice(0, 120) : clean;
}

export function stripSensitiveQuery(rawSearch) {
  if (!rawSearch) return '';
  const src = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!src) return '';
  const incoming = new URLSearchParams(src);
  const out = new URLSearchParams();
  const sensitive = new Set(['key', 'api_key', 'apikey', 'token', 'access_token']);
  for (const [k, v] of incoming.entries()) {
    if (!sensitive.has(k.toLowerCase())) {
      out.append(k, v);
    }
  }
  const qs = out.toString();
  return qs ? `?${qs}` : '';
}

export function logSafe(record) {
  const clean = { ts: new Date().toISOString() };
  for (const [k, v] of Object.entries(record)) {
    if (!ALLOWED_KEYS.has(k) || v === undefined || v === null) continue;
    if (typeof v === 'string') {
      clean[k] = scrubString(v, k === 'route');
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      clean[k] = v;
    }
  }
  process.stdout.write(`${JSON.stringify(clean)}\n`);
}
