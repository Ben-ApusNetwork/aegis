-- Aegis M0 pure-ledger D1 schema.
-- Hard invariant: zero columns for API keys, ciphertexts, prompts, messages,
-- request/response bodies, headers, or raw URLs.

CREATE TABLE IF NOT EXISTS users (
  id                       TEXT PRIMARY KEY,
  email                    TEXT UNIQUE NOT NULL,
  google_sub               TEXT UNIQUE NOT NULL,
  display_name             TEXT NOT NULL,
  role                     TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'revoked')),
  daily_limit_micros       INTEGER,
  velocity_5m_limit_micros INTEGER,
  frozen_until             INTEGER,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cli_sessions (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id),
  device_label       TEXT NOT NULL,
  refresh_token_hash TEXT UNIQUE NOT NULL,
  expires_at         INTEGER NOT NULL,
  revoked_at         INTEGER,
  created_at         INTEGER NOT NULL,
  last_used_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id                    TEXT PRIMARY KEY,
  request_id            TEXT NOT NULL,
  occurred_at           INTEGER NOT NULL,
  usage_date            TEXT NOT NULL,
  user_id               TEXT NOT NULL REFERENCES users(id),
  provider              TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'gemini')),
  model                 TEXT NOT NULL,
  key_slot              TEXT NOT NULL,
  client_tool           TEXT NOT NULL DEFAULT 'unknown',
  stream                INTEGER NOT NULL DEFAULT 0,
  status_code           INTEGER NOT NULL,
  error_code            TEXT,
  retry_count           INTEGER NOT NULL DEFAULT 0,
  latency_ms            INTEGER NOT NULL,
  ttft_ms               INTEGER,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens      INTEGER NOT NULL DEFAULT 0,
  cost_micros           INTEGER NOT NULL DEFAULT 0,
  cache_saved_micros    INTEGER NOT NULL DEFAULT 0,
  unpriced_model        INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_usage_events_user_time ON usage_events (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_events_date_user ON usage_events (usage_date DESC, user_id);
CREATE INDEX IF NOT EXISTS idx_usage_events_request_id ON usage_events (request_id);

CREATE TABLE IF NOT EXISTS daily_usage_rollups (
  usage_date         TEXT NOT NULL,
  user_id            TEXT NOT NULL REFERENCES users(id),
  provider           TEXT NOT NULL,
  model              TEXT NOT NULL,
  client_tool        TEXT NOT NULL DEFAULT 'unknown',
  request_count      INTEGER NOT NULL DEFAULT 0,
  error_count        INTEGER NOT NULL DEFAULT 0,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_micros        INTEGER NOT NULL DEFAULT 0,
  cache_saved_micros INTEGER NOT NULL DEFAULT 0,
  unpriced_count     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (usage_date, user_id, provider, model, client_tool)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            TEXT PRIMARY KEY,
  actor_user_id TEXT,
  action        TEXT NOT NULL,
  target_type   TEXT NOT NULL,
  target_id     TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL
);
