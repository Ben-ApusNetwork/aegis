export interface Env {
  DB: D1Database;
  COMPANY_WORKSPACE_DOMAIN?: string;
  BOOTSTRAP_ADMIN_EMAILS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  AEGIS_JWT_SIGNING_KEY?: string;
  DEFAULT_DAILY_LIMIT_MICROS?: string;
  DEFAULT_VELOCITY_5M_MICROS?: string;
  AEGIS_API_TOKEN_TTL_SECONDS?: string;
  AEGIS_WEB_SESSION_TTL_SECONDS?: string;
  AEGIS_REFRESH_TOKEN_TTL_DAYS?: string;
  GEMINI_UPSTREAM_BASE_URL?: string;
  OPENAI_API_KEY_1?: string;
  OPENAI_API_KEY_2?: string;
  ANTHROPIC_API_KEY_1?: string;
  ANTHROPIC_API_KEY_2?: string;
  GEMINI_API_KEY_1?: string;
  GEMINI_API_KEY_2?: string;
  // Loopback-only test overrides. Ignored on non-loopback request hostnames.
  GOOGLE_OIDC_AUTH_URL?: string;
  GOOGLE_OIDC_TOKEN_URL?: string;
  GOOGLE_OIDC_JWKS_URL?: string;
  // Local verifier-only flags. Never set in production wrangler.toml.
  AEGIS_ENABLE_M0_PROBE?: string;
  AEGIS_M0_PROBE_TOKEN?: string;
  AEGIS_M0_UPSTREAM_URL?: string;
  AEGIS_M0_UPSTREAM_TIMEOUT_MS?: string;
}

export type AppVariables = {
  requestId: string;
  safePath: string;
};

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  role: 'admin' | 'member';
  status: 'active' | 'frozen' | 'revoked';
  frozen_until: number | null;
}

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function parseOptionalInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
