import type { NormalizedUsage } from './cost';
import type { Provider, SafeErrorCode } from './safe-logger';

export const DEFAULT_VELOCITY_5M_MICROS = 2_000_000; // $2.00 / 5 min
export const DEFAULT_DAILY_LIMIT_MICROS = 10_000_000; // $10.00 / day
export const VELOCITY_WINDOW_MS = 5 * 60 * 1000;
export const VELOCITY_FREEZE_MS = 60 * 60 * 1000; // 1 hour auto-freeze

export type BudgetCheckResult =
  | { ok: true }
  | { ok: false; status: 403 | 429; code: SafeErrorCode };

interface UserRow {
  id: string;
  status: 'active' | 'frozen' | 'revoked';
  daily_limit_micros: number | null;
  velocity_5m_limit_micros: number | null;
  frozen_until: number | null;
}

export async function enforceBudgetBeforeRequest(
  db: D1Database,
  userId: string,
  nowMs: number,
  usageDate: string,
  defaults: {
    dailyLimitMicros?: number;
    velocity5mLimitMicros?: number;
  } = {},
): Promise<BudgetCheckResult> {
  const user = await db
    .prepare(
      'SELECT id, status, daily_limit_micros, velocity_5m_limit_micros, frozen_until FROM users WHERE id = ?',
    )
    .bind(userId)
    .first<UserRow>();

  if (!user || user.status === 'revoked') {
    return { ok: false, status: 403, code: 'account_revoked' };
  }

  if (user.status === 'frozen' || (user.frozen_until !== null && user.frozen_until > nowMs)) {
    return { ok: false, status: 429, code: 'account_frozen' };
  }

  const velocityLimit =
    user.velocity_5m_limit_micros ?? defaults.velocity5mLimitMicros ?? DEFAULT_VELOCITY_5M_MICROS;
  const dailyLimit = user.daily_limit_micros ?? defaults.dailyLimitMicros ?? DEFAULT_DAILY_LIMIT_MICROS;

  const velRow = await db
    .prepare(
      'SELECT COALESCE(SUM(cost_micros), 0) AS total FROM usage_events WHERE user_id = ? AND occurred_at >= ?',
    )
    .bind(userId, nowMs - VELOCITY_WINDOW_MS)
    .first<{ total: number }>();

  const spend5m = Number(velRow?.total ?? 0);
  if (spend5m >= velocityLimit) {
    const freezeUntil = nowMs + VELOCITY_FREEZE_MS;
    await db.batch([
      db
        .prepare('UPDATE users SET frozen_until = ?, updated_at = ? WHERE id = ?')
        .bind(freezeUntil, nowMs, userId),
      db
        .prepare(
          'INSERT INTO audit_logs (id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          crypto.randomUUID(),
          null,
          'breaker.velocity_5m_tripped',
          'user',
          userId,
          JSON.stringify({ spendMicros: spend5m, limitMicros: velocityLimit, freezeUntil }),
          nowMs,
        ),
    ]);
    return { ok: false, status: 429, code: 'velocity_limit_exceeded' };
  }

  const dayRow = await db
    .prepare(
      'SELECT COALESCE(SUM(cost_micros), 0) AS total FROM daily_usage_rollups WHERE user_id = ? AND usage_date = ?',
    )
    .bind(userId, usageDate)
    .first<{ total: number }>();

  const spendToday = Number(dayRow?.total ?? 0);
  if (spendToday >= dailyLimit) {
    return { ok: false, status: 429, code: 'daily_budget_exceeded' };
  }

  return { ok: true };
}

export interface UsageEventWrite {
  requestId: string;
  occurredAt: number;
  usageDate: string;
  userId: string;
  provider: Provider;
  model: string;
  keySlot: string;
  clientTool: string;
  stream: boolean;
  statusCode: number;
  errorCode?: SafeErrorCode;
  retryCount: number;
  latencyMs: number;
  ttftMs?: number;
  usage: NormalizedUsage;
  costMicros: number;
  cacheSavedMicros: number;
  unpricedModel: boolean;
}

export async function recordUsageAndRollup(db: D1Database, ev: UsageEventWrite): Promise<void> {
  const isError = ev.statusCode >= 400 || Boolean(ev.errorCode);
  const cacheWriteTotal = ev.usage.cacheWrite5mTokens + ev.usage.cacheWrite1hTokens;
  const unpricedFlag = ev.unpricedModel ? 1 : 0;

  await db.batch([
    db
      .prepare(
        `INSERT INTO usage_events (
          id, request_id, occurred_at, usage_date, user_id, provider, model, key_slot,
          client_tool, stream, status_code, error_code, retry_count, latency_ms, ttft_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens,
          cache_write_1h_tokens, reasoning_tokens, cost_micros, cache_saved_micros, unpriced_model
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        ev.requestId,
        ev.occurredAt,
        ev.usageDate,
        ev.userId,
        ev.provider,
        ev.model,
        ev.keySlot,
        ev.clientTool,
        ev.stream ? 1 : 0,
        ev.statusCode,
        ev.errorCode ?? null,
        ev.retryCount,
        ev.latencyMs,
        ev.ttftMs ?? null,
        ev.usage.inputUncachedTokens,
        ev.usage.outputTokens,
        ev.usage.cacheReadTokens,
        ev.usage.cacheWrite5mTokens,
        ev.usage.cacheWrite1hTokens,
        ev.usage.reasoningTokens,
        ev.costMicros,
        ev.cacheSavedMicros,
        unpricedFlag,
      ),
    db
      .prepare(
        `INSERT INTO daily_usage_rollups (
          usage_date, user_id, provider, model, client_tool,
          request_count, error_count, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, reasoning_tokens,
          cost_micros, cache_saved_micros, unpriced_count
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (usage_date, user_id, provider, model, client_tool) DO UPDATE SET
          request_count      = request_count + 1,
          error_count        = error_count + excluded.error_count,
          input_tokens       = input_tokens + excluded.input_tokens,
          output_tokens      = output_tokens + excluded.output_tokens,
          cache_read_tokens  = cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
          reasoning_tokens   = reasoning_tokens + excluded.reasoning_tokens,
          cost_micros        = cost_micros + excluded.cost_micros,
          cache_saved_micros = cache_saved_micros + excluded.cache_saved_micros,
          unpriced_count     = unpriced_count + excluded.unpriced_count`,
      )
      .bind(
        ev.usageDate,
        ev.userId,
        ev.provider,
        ev.model,
        ev.clientTool,
        isError ? 1 : 0,
        ev.usage.inputUncachedTokens,
        ev.usage.outputTokens,
        ev.usage.cacheReadTokens,
        cacheWriteTotal,
        ev.usage.reasoningTokens,
        ev.costMicros,
        ev.cacheSavedMicros,
        unpricedFlag,
      ),
  ]);
}

export async function setMemberFreezeState(
  db: D1Database,
  actorUserId: string | null,
  targetUserId: string,
  freeze: boolean,
  nowMs: number,
): Promise<{ found: boolean; status?: 'active' | 'frozen' }> {
  const nextStatus = freeze ? 'frozen' : 'active';
  const res = await db
    .prepare(
      "UPDATE users SET status = ?, frozen_until = NULL, updated_at = ? WHERE id = ? AND status != 'revoked'",
    )
    .bind(nextStatus, nowMs, targetUserId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return { found: false };
  }

  await db
    .prepare(
      'INSERT INTO audit_logs (id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      crypto.randomUUID(),
      actorUserId,
      freeze ? 'admin.member_frozen' : 'admin.member_unfrozen',
      'user',
      targetUserId,
      JSON.stringify({ nextStatus }),
      nowMs,
    )
    .run();

  return { found: true, status: nextStatus };
}
