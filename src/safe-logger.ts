export type Provider = 'openai' | 'anthropic' | 'gemini';

export type SafeErrorCode =
  | 'locked_m0'
  | 'unauthorized'
  | 'domain_not_allowed'
  | 'auth_not_configured'
  | 'upstream_not_configured'
  | 'csrf_blocked'
  | 'account_revoked'
  | 'account_frozen'
  | 'velocity_limit_exceeded'
  | 'daily_budget_exceeded'
  | 'upstream_rate_limit'
  | 'upstream_error'
  | 'upstream_timeout'
  | 'client_abort'
  | 'bad_request'
  | 'not_found'
  | 'internal_error';

export type SafeLogRecord = {
  ts: string;
  level: 'info' | 'warn' | 'error';
  event:
    | 'health.ok'
    | 'auth.locked_m0'
    | 'auth.unauthorized'
    | 'auth.login_ok'
    | 'auth.cli_login_ok'
    | 'auth.cli_refresh'
    | 'auth.cli_logout'
    | 'auth.domain_rejected'
    | 'auth.token_issued'
    | 'auth.csrf_blocked'
    | 'budget.blocked'
    | 'budget.velocity_tripped'
    | 'proxy.retry'
    | 'proxy.completed'
    | 'proxy.error'
    | 'proxy.client_abort'
    | 'admin.freeze_updated'
    | 'route.not_found'
    | 'server.error';
  requestId: string;
  route?: string;
  userId?: string;
  provider?: Provider;
  model?: string;
  keySlot?: string;
  statusCode?: number;
  errorCode?: SafeErrorCode;
  retryCount?: number;
  latencyMs?: number;
  ttftMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costMicros?: number;
  unpricedModel?: boolean;
};

const ALLOWED_KEYS = new Set<keyof SafeLogRecord>([
  'ts',
  'level',
  'event',
  'requestId',
  'route',
  'userId',
  'provider',
  'model',
  'keySlot',
  'statusCode',
  'errorCode',
  'retryCount',
  'latencyMs',
  'ttftMs',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'costMicros',
  'unpricedModel',
]);

const SENSITIVE_QUERY_KEYS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token']);
// Keep in sync with cli/safe-log.mjs.
const SECRET_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|AQ\.[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9_-]+|aegis_rt_[A-Za-z0-9_-]+|AKIA[0-9A-Z]+|ASIA[0-9A-Z]+|xox[baprs]-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_-]+|Bearer\s+\S+/i;

export function scrubSafeString(value: string, isRoute = false): string {
  let clean = value;
  if (isRoute) {
    const qIndex = clean.indexOf('?');
    if (qIndex !== -1) clean = clean.slice(0, qIndex);
  }
  if (SECRET_PATTERN.test(clean)) return '[REDACTED]';
  return clean.length > 96 ? clean.slice(0, 96) : clean;
}

export function sanitizeUrlPathname(rawUrl: string): {
  pathname: string;
  strippedSensitiveQuery: boolean;
} {
  try {
    const url = new URL(rawUrl);
    let strippedSensitiveQuery = false;
    for (const k of url.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        strippedSensitiveQuery = true;
        break;
      }
    }
    return { pathname: url.pathname, strippedSensitiveQuery };
  } catch {
    return { pathname: '/invalid', strippedSensitiveQuery: false };
  }
}

export function logSafe(record: SafeLogRecord): void {
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!ALLOWED_KEYS.has(k as keyof SafeLogRecord) || v === undefined) continue;
    if (typeof v === 'string') {
      clean[k] = scrubSafeString(v, k === 'route');
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      clean[k] = v;
    } else if (typeof v === 'boolean') {
      clean[k] = v;
    }
  }
  console.log(JSON.stringify(clean));
}
