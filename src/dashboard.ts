import type { Hono } from 'hono';
import { assertSameOrigin, authenticateWebUser, getApiTokenTtlSeconds } from './auth';
import { DEFAULT_DAILY_LIMIT_MICROS, setMemberFreezeState } from './circuit-breaker';
import { logSafe } from './safe-logger';
import { parseOptionalInt, todayUtc, type AppVariables, type Env } from './types';

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtUsd(micros: number): string {
  const usd = Number(micros || 0) / 1_000_000;
  if (usd > 0 && usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(4)}`;
}

function fmtInt(n: number): string {
  return Number(n || 0).toLocaleString('en-US');
}

function daysAgoUtc(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

const CSP_HEADER =
  "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'";

function renderLoginHtml(domainLabel: string, configured: boolean): string {
  const safeDomain = escapeHtml(domainLabel);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Aegis · 公司邮箱登录</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;padding:20px}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:36px 32px;max-width:440px;width:100%;box-shadow:0 8px 24px rgba(15,23,42,.05)}
  .mark{width:38px;height:38px;border-radius:10px;background:#2563eb;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;margin-bottom:16px}
  h1{margin:0 0 8px;font-size:20px}
  p{margin:0 0 18px;font-size:14px;color:#475569;line-height:1.6}
  .btn{display:block;text-align:center;width:100%;padding:11px 16px;border-radius:9px;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;font-size:14px}
  .btn:hover{background:#1d4ed8}
  .warn{background:#fef3c7;color:#92400e;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;font-size:12px;margin-bottom:14px}
  .foot{margin-top:16px;font-size:12px;color:#94a3b8;line-height:1.5}
  code{background:#f1f5f9;padding:2px 5px;border-radius:4px;font-size:12px;color:#0f172a}
</style>
</head>
<body>
  <div class="card">
    <div class="mark">A</div>
    <h1>Aegis 团队 AI 网关</h1>
    <p>已启用 <strong>Gemini 原生协议</strong>（支持网页看板与本机 CLI 守护代理）。本看板仅限公司 Google Workspace 域名 <code>@${safeDomain}</code> 登录，个人邮箱将被拒绝（403）。</p>
    ${configured ? '' : '<div class="warn">提示：服务端尚未配置完整的 Google OAuth 环境变量（COMPANY_WORKSPACE_DOMAIN / GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / AEGIS_JWT_SIGNING_KEY）。</div>'}
    <a class="btn" href="/auth/login">使用公司 Google 账号登录</a>
    <div class="foot">零密钥暴露：本系统不存储任何对话正文，看板仅只读展示成员、模型与折算费用元数据。</div>
  </div>
</body>
</html>`;
}

interface MemberRow {
  id: string;
  email: string;
  display_name: string;
  role: 'admin' | 'member';
  status: 'active' | 'frozen' | 'revoked';
  frozen_until: number | null;
  daily_limit_micros: number | null;
  today_cost: number;
}

interface ModelShareRow {
  model: string;
  request_count: number;
  cost_micros: number;
}

interface RollupRow {
  usage_date: string;
  email: string;
  model: string;
  request_count: number;
  error_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_micros: number;
  cache_saved_micros: number;
  unpriced_count: number;
}

export function registerDashboardRoutes(
  app: Hono<{ Bindings: Env; Variables: AppVariables }>,
): void {
  app.get('/', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Content-Security-Policy', CSP_HEADER);

    const user = await authenticateWebUser(c);
    if (!user) {
      const domain = (c.env.COMPANY_WORKSPACE_DOMAIN ?? '').trim() || '未配置';
      const configured = Boolean(
        c.env.COMPANY_WORKSPACE_DOMAIN &&
          c.env.GOOGLE_CLIENT_ID &&
          c.env.GOOGLE_CLIENT_SECRET &&
          (c.env.AEGIS_JWT_SIGNING_KEY ?? '').trim().length >= 24,
      );
      return c.html(renderLoginHtml(domain, configured), 200);
    }

    const nowMs = Date.now();
    const today = todayUtc();
    const since7d = daysAgoUtc(6);
    const origin = new URL(c.req.url).origin;
    const defaultDailyLimit =
      parseOptionalInt(c.env.DEFAULT_DAILY_LIMIT_MICROS) ?? DEFAULT_DAILY_LIMIT_MICROS;
    const apiTtlSec = getApiTokenTtlSeconds(c.env);
    const apiTtlLabel =
      apiTtlSec % 3600 === 0
        ? `${apiTtlSec / 3600} 小时`
        : `${Math.max(1, Math.round(apiTtlSec / 60))} 分钟`;

    const [todayAgg, weekAgg, membersRes, rollupsRes, modelShareRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT COALESCE(SUM(cost_micros), 0) AS cost_micros,
                COALESCE(SUM(cache_saved_micros), 0) AS cache_saved_micros,
                COALESCE(SUM(request_count), 0) AS request_count
         FROM daily_usage_rollups WHERE usage_date = ?`,
      ).bind(today),
      c.env.DB.prepare(
        `SELECT COALESCE(SUM(cost_micros), 0) AS cost_micros,
                COALESCE(SUM(cache_saved_micros), 0) AS cache_saved_micros,
                COALESCE(SUM(request_count), 0) AS request_count
         FROM daily_usage_rollups WHERE usage_date >= ?`,
      ).bind(since7d),
      c.env.DB.prepare(
        `SELECT u.id, u.email, u.display_name, u.role, u.status, u.frozen_until, u.daily_limit_micros,
                COALESCE(SUM(CASE WHEN r.usage_date = ? THEN r.cost_micros ELSE 0 END), 0) AS today_cost
         FROM users u
         LEFT JOIN daily_usage_rollups r ON r.user_id = u.id
         GROUP BY u.id
         ORDER BY today_cost DESC, u.email ASC`,
      ).bind(today),
      c.env.DB.prepare(
        `SELECT r.usage_date, u.email, r.model, r.request_count, r.error_count,
                r.input_tokens, r.cache_read_tokens, r.output_tokens, r.reasoning_tokens,
                r.cost_micros, r.cache_saved_micros, r.unpriced_count
         FROM daily_usage_rollups r
         JOIN users u ON u.id = r.user_id
         WHERE r.usage_date >= ?
         ORDER BY r.usage_date DESC, r.cost_micros DESC, u.email ASC
         LIMIT 200`,
      ).bind(since7d),
      // Separate aggregate so the share is exact even when the detail table above is capped.
      c.env.DB.prepare(
        `SELECT model,
                COALESCE(SUM(request_count), 0) AS request_count,
                COALESCE(SUM(cost_micros), 0) AS cost_micros
         FROM daily_usage_rollups
         WHERE usage_date >= ?
         GROUP BY model
         ORDER BY cost_micros DESC, request_count DESC, model ASC`,
      ).bind(since7d),
    ]);

    const todayRow = (todayAgg.results?.[0] ?? {}) as {
      cost_micros?: number;
      cache_saved_micros?: number;
      request_count?: number;
    };
    const weekRow = (weekAgg.results?.[0] ?? {}) as {
      cost_micros?: number;
      cache_saved_micros?: number;
      request_count?: number;
    };
    const members = (membersRes.results ?? []) as unknown as MemberRow[];
    const rollups = (rollupsRes.results ?? []) as unknown as RollupRow[];
    const modelShares = (modelShareRes.results ?? []) as unknown as ModelShareRow[];

    // Strictly boolean slot status — never touch or slice secret strings.
    const slot1Configured = Boolean(c.env.GEMINI_API_KEY_1);
    const slot2Configured = Boolean(c.env.GEMINI_API_KEY_2);

    const memberRowsHtml = members
      .map((m) => {
        const isAutoFrozen = m.frozen_until !== null && m.frozen_until > nowMs;
        let statusLabel = '正常';
        let statusClass = 'ok';
        if (m.status === 'revoked') {
          statusLabel = '已吊销';
          statusClass = 'bad';
        } else if (m.status === 'frozen') {
          statusLabel = '管理员冻结';
          statusClass = 'bad';
        } else if (isAutoFrozen) {
          statusLabel = '流速自动冻结';
          statusClass = 'warn';
        }

        const limitMicros = m.daily_limit_micros ?? defaultDailyLimit;
        let actionHtml = '<span class="muted">-</span>';
        if (user.role === 'admin' && m.id !== user.id && m.status !== 'revoked') {
          const isFrozen = m.status === 'frozen' || isAutoFrozen;
          actionHtml = `<button class="btn-sm ${isFrozen ? 'btn-unfreeze' : 'btn-freeze'}" data-user-id="${escapeHtml(m.id)}" data-freeze="${isFrozen ? 'false' : 'true'}">${isFrozen ? '解冻' : '冻结'}</button>`;
        }

        return `<tr data-member-email="${escapeHtml(m.email)}">
          <td>${escapeHtml(m.email)}</td>
          <td>${escapeHtml(m.role === 'admin' ? '管理员' : '成员')}</td>
          <td><span class="pill pill-${statusClass}" data-status-pill>${statusLabel}</span></td>
          <td class="num">${fmtUsd(m.today_cost)} / ${fmtUsd(limitMicros)}</td>
          <td class="num">${actionHtml}</td>
        </tr>`;
      })
      .join('');

    const rollupRowsHtml =
      rollups.length === 0
        ? '<tr><td colspan="7" class="empty">近 7 天暂无 Gemini 调用记录。点击下方「生成临时测试命令」发起第一笔验证请求。</td></tr>'
        : rollups
            .map((r) => {
              const badge =
                r.unpriced_count > 0 ? ' <span class="pill pill-warn">未定价兜底</span>' : '';
              return `<tr>
                <td>${escapeHtml(r.usage_date)}</td>
                <td>${escapeHtml(r.email)}</td>
                <td><code>${escapeHtml(r.model)}</code>${badge}</td>
                <td class="num">${fmtInt(r.request_count)}${r.error_count > 0 ? ` <span class="err">(${fmtInt(r.error_count)} err)</span>` : ''}</td>
                <td class="num">${fmtInt(r.input_tokens)} / ${fmtInt(r.cache_read_tokens)}</td>
                <td class="num">${fmtInt(r.output_tokens)} / ${fmtInt(r.reasoning_tokens)}</td>
                <td class="num"><strong>${fmtUsd(r.cost_micros)}</strong></td>
              </tr>`;
            })
            .join('');

    // Share by cost; if nothing has a price yet (all $0), fall back to share by request count.
    const shareTotalCost = modelShares.reduce((sum, m) => sum + Number(m.cost_micros || 0), 0);
    const shareTotalReq = modelShares.reduce((sum, m) => sum + Number(m.request_count || 0), 0);
    const shareByCost = shareTotalCost > 0;
    const modelShareRowsHtml =
      modelShares.length === 0
        ? '<tr><td colspan="4" class="empty">近 7 天暂无调用记录。</td></tr>'
        : modelShares
            .map((m) => {
              const part = shareByCost ? Number(m.cost_micros || 0) : Number(m.request_count || 0);
              const whole = shareByCost ? shareTotalCost : shareTotalReq;
              const pct = whole > 0 ? (part / whole) * 100 : 0;
              const pctLabel = `${pct.toFixed(1)}%`;
              return `<tr data-model-share="${escapeHtml(m.model)}">
                <td><code>${escapeHtml(m.model)}</code></td>
                <td class="num">${fmtInt(m.request_count)}</td>
                <td class="num">${fmtUsd(m.cost_micros)}</td>
                <td class="share-cell"><div class="share-bar"><span style="width:${pct.toFixed(2)}%"></span></div><span class="share-pct" data-share-pct>${pctLabel}</span></td>
              </tr>`;
            })
            .join('');

    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Aegis · 只读费用与风控看板</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;padding:24px;line-height:1.5}
  .wrap{max-width:1080px;margin:0 auto;display:flex;flex-direction:column;gap:18px}
  header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding-bottom:14px;border-bottom:1px solid #e2e8f0}
  .brand{display:flex;align-items:center;gap:10px}
  .mark{width:32px;height:32px;border-radius:8px;background:#2563eb;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700}
  h1{margin:0;font-size:18px}
  .sub{font-size:12px;color:#64748b}
  .pills{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid #e2e8f0;background:#f1f5f9;color:#334155}
  .pill-ok{background:#ecfdf5;color:#047857;border-color:#a7f3d0}
  .pill-warn{background:#fffbeb;color:#b45309;border-color:#fde68a}
  .pill-bad{background:#fef2f2;color:#b91c1c;border-color:#fecaca}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px}
  .kpi-label{font-size:12px;color:#64748b}
  .kpi-value{font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
  .kpi-sub{font-size:11px;color:#94a3b8;margin-top:4px}
  h2{margin:0 0 12px;font-size:14px}
  .table-wrap{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:9px 10px;border-bottom:1px solid #f1f5f9;text-align:left;white-space:nowrap}
  th{font-size:11px;color:#64748b;font-weight:600}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
  tr:last-child td{border-bottom:none}
  .empty{text-align:center;color:#94a3b8;padding:24px}
  .err{color:#b91c1c;font-size:11px}
  .muted{color:#94a3b8}
  code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .btn{border:none;border-radius:8px;padding:8px 14px;background:#2563eb;color:#fff;font-size:13px;font-weight:600;cursor:pointer}
  .btn:hover{background:#1d4ed8}
  .btn-ghost{background:#fff;color:#334155;border:1px solid #cbd5e1;padding:6px 12px;border-radius:7px;font-size:12px;cursor:pointer}
  .btn-sm{border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer}
  .btn-freeze{color:#b91c1c;border-color:#fca5a5}
  .btn-unfreeze{color:#047857;border-color:#6ee7b7}
  pre{background:#0f172a;color:#e2e8f0;border-radius:8px;padding:12px;overflow-x:auto;font-size:12px;line-height:1.5;margin:12px 0 0}
  .hidden{display:none}
  .share-cell{display:flex;align-items:center;gap:10px;min-width:220px}
  .share-bar{flex:1;height:8px;background:#f1f5f9;border-radius:999px;overflow:hidden}
  .share-bar span{display:block;height:100%;background:#2563eb;border-radius:999px}
  .share-pct{width:52px;text-align:right;font-variant-numeric:tabular-nums;font-size:12px;color:#334155}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="mark">A</div>
      <div>
        <h1>Aegis 只读费用与风控看板</h1>
        <div class="sub">${escapeHtml(user.email)}（${user.role === 'admin' ? '管理员' : '成员'}） · 零密钥回显 · 零对话正文</div>
      </div>
    </div>
    <div class="pills">
      <span class="pill pill-ok">Gemini: 已启用</span>
      <span class="pill">OpenAI: 未开放</span>
      <span class="pill">Anthropic: 未开放</span>
      <span class="pill ${slot1Configured ? 'pill-ok' : 'pill-warn'}">gemini_1: ${slot1Configured ? '已配置' : '未配置'}</span>
      <span class="pill ${slot2Configured ? 'pill-ok' : ''}">gemini_2: ${slot2Configured ? '已配置' : '未配置'}</span>
      <form method="post" action="/auth/logout" style="margin:0"><button class="btn-ghost" type="submit">退出</button></form>
    </div>
  </header>

  <section class="kpis">
    <div class="card">
      <div class="kpi-label">今日团队折算费用</div>
      <div class="kpi-value" id="kpi-today-cost">${fmtUsd(Number(todayRow.cost_micros ?? 0))}</div>
      <div class="kpi-sub">今日请求 ${fmtInt(Number(todayRow.request_count ?? 0))} 次</div>
    </div>
    <div class="card">
      <div class="kpi-label">近 7 天累计折算费用</div>
      <div class="kpi-value" id="kpi-week-cost">${fmtUsd(Number(weekRow.cost_micros ?? 0))}</div>
      <div class="kpi-sub">近 7 天请求 ${fmtInt(Number(weekRow.request_count ?? 0))} 次</div>
    </div>
    <div class="card">
      <div class="kpi-label">团队成员数</div>
      <div class="kpi-value" id="kpi-members">${fmtInt(members.length)}</div>
      <div class="kpi-sub">仅限 @${escapeHtml((c.env.COMPANY_WORKSPACE_DOMAIN ?? '').trim())}</div>
    </div>
    <div class="card">
      <div class="kpi-label">近 7 天 Cache 节省额</div>
      <div class="kpi-value" id="kpi-cache-saved">${fmtUsd(Number(weekRow.cache_saved_micros ?? 0))}</div>
      <div class="kpi-sub">基于官方商业单价折算</div>
    </div>
  </section>

  <section class="card">
    <h2>成员状态与单键止损</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>成员邮箱</th><th>角色</th><th>状态</th><th class="num">今日花费 / 日上限</th><th class="num">操作</th></tr></thead>
        <tbody>${memberRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <section class="card" id="model-share">
    <h2>近 7 天模型占比</h2>
    <div class="sub" style="margin-bottom:10px">${shareByCost ? '按折算费用计算占比' : '暂无计费金额，按请求数计算占比'} · 全团队合计</div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>模型</th><th class="num">请求数</th><th class="num">折算费用</th><th>${shareByCost ? '费用占比' : '请求占比'}</th></tr></thead>
        <tbody>${modelShareRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <h2>谁在用 · 近 7 天每日 Gemini 模型费用明细</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>日期</th><th>成员邮箱</th><th>模型</th><th class="num">请求数</th><th class="num">输入 / 缓存 Token</th><th class="num">输出 / 思考 Token</th><th class="num">折算费用</th></tr></thead>
        <tbody id="rollup-tbody">${rollupRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <h2>临时终端快速实测（Gemini 原生协议 · 有效期 ${escapeHtml(apiTtlLabel)}）</h2>
    <div class="sub" style="margin-bottom:10px">点击签发仅对你本人有效的短期令牌，直接通过 Aegis 转发真实或测试 Gemini 请求（不含任何上游真 Key）。</div>
    <button class="btn" id="btn-gen-token" type="button">生成临时测试命令</button>
    <span class="sub" id="token-status" style="margin-left:10px"></span>
    <pre id="test-curl" class="hidden"></pre>
  </section>
</div>

<script>
const ORIGIN = ${JSON.stringify(origin)};

document.querySelectorAll('button[data-user-id]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const targetUserId = btn.getAttribute('data-user-id');
    const freeze = btn.getAttribute('data-freeze') === 'true';
    try {
      const res = await fetch('/api/admin/freeze', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetUserId, freeze }),
      });
      if (!res.ok) {
        alert('操作失败: HTTP ' + res.status);
        btn.disabled = false;
        return;
      }
      location.reload();
    } catch {
      alert('网络错误，请重试');
      btn.disabled = false;
    }
  });
});

document.getElementById('btn-gen-token').addEventListener('click', async () => {
  const statusEl = document.getElementById('token-status');
  const preEl = document.getElementById('test-curl');
  statusEl.textContent = '签发中...';
  try {
    const res = await fetch('/api/token/test', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.token) {
      statusEl.textContent = '签发失败: ' + (data.error?.code || res.status);
      return;
    }
    const bodyJson = JSON.stringify({ contents: [{ parts: [{ text: '你好，请回复 Aegis 连通成功' }] }] });
    const cmd = [
      'curl -N "' + ORIGIN + '/gemini/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse" \\\\',
      '  -H "Content-Type: application/json" \\\\',
      '  -H "x-goog-api-key: ' + data.token + '" \\\\',
      "  -d '" + bodyJson + "'",
    ].join('\\n');
    preEl.textContent = cmd;
    preEl.classList.remove('hidden');
    const sec = Number(data.expiresInSeconds || 3600);
    const label = sec % 3600 === 0 ? (sec / 3600) + ' 小时' : Math.max(1, Math.round(sec / 60)) + ' 分钟';
    statusEl.textContent = '已生成（' + label + '后过期，请勿发给他人）';
  } catch {
    statusEl.textContent = '请求失败，请重试';
  }
});
</script>
</body>
</html>`;

    return c.html(html, 200);
  });

  app.post('/api/admin/freeze', async (c) => {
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
    if (user.role !== 'admin') {
      return c.json({ error: { code: 'unauthorized', request_id: requestId } }, 403);
    }

    let body: { targetUserId?: string; freeze?: boolean };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    if (!body.targetUserId || typeof body.freeze !== 'boolean') {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }
    if (body.targetUserId === user.id) {
      return c.json({ error: { code: 'bad_request', request_id: requestId } }, 400);
    }

    const res = await setMemberFreezeState(
      c.env.DB,
      user.id,
      body.targetUserId,
      body.freeze,
      Date.now(),
    );
    if (!res.found) {
      return c.json({ error: { code: 'not_found', request_id: requestId } }, 404);
    }

    logSafe({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'admin.freeze_updated',
      requestId,
      route: c.get('safePath'),
      userId: body.targetUserId,
      statusCode: 200,
    });
    return c.json({ ok: true, status: res.status });
  });
}
