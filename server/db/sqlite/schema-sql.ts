export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  daily_cost_limit_cny REAL,
  total_cost_limit_cny REAL,
  monthly_cost_limit_cny REAL,
  enforce_daily_cost_limit INTEGER NOT NULL DEFAULT 0,
  enforce_total_cost_limit INTEGER NOT NULL DEFAULT 1,
  enforce_monthly_cost_limit INTEGER NOT NULL DEFAULT 0,
  rpm_limit INTEGER,
  tpm_limit INTEGER,
  used_cost_cny REAL NOT NULL DEFAULT 0,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  used_requests INTEGER NOT NULL DEFAULT 0,
  allowed_groups_json TEXT NOT NULL DEFAULT '[]',
  allowed_models_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider_preset TEXT NOT NULL DEFAULT 'custom',
  provider_label TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL,
  api_key_enc TEXT NOT NULL DEFAULT '',
  api_keys_enc_json TEXT NOT NULL DEFAULT '[]',
  auth_type TEXT NOT NULL DEFAULT 'bearer',
  auth_header_name TEXT NOT NULL DEFAULT '',
  upstream_model TEXT NOT NULL,
  model_patterns_json TEXT NOT NULL DEFAULT '[]',
  protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
  endpoint_overrides_json TEXT NOT NULL DEFAULT '{}',
  extra_headers_json TEXT NOT NULL DEFAULT '{}',
  channel_group TEXT NOT NULL DEFAULT 'default',
  model_map_json TEXT NOT NULL DEFAULT '{}',
  quota_probe_type TEXT NOT NULL DEFAULT 'auto',
  low_balance_guard_cny REAL,
  tier INTEGER NOT NULL DEFAULT 1,
  weight INTEGER NOT NULL DEFAULT 100,
  max_concurrency INTEGER NOT NULL DEFAULT 6,
  rpm_limit INTEGER,
  quota_guard_percent INTEGER,
  health_probe_path TEXT NOT NULL DEFAULT '',
  health_probe_expected_status TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_channels_tier_enabled
  ON channels(tier, enabled);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  member_id TEXT,
  daily_token_soft_limit INTEGER,
  daily_cost_soft_limit_cny REAL,
  total_cost_limit_cny REAL,
  monthly_cost_limit_cny REAL,
  enforce_daily_token_limit INTEGER NOT NULL DEFAULT 0,
  enforce_daily_cost_limit INTEGER NOT NULL DEFAULT 0,
  enforce_total_cost_limit INTEGER NOT NULL DEFAULT 0,
  enforce_monthly_cost_limit INTEGER NOT NULL DEFAULT 0,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  used_cost_cny REAL NOT NULL DEFAULT 0,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  used_requests INTEGER NOT NULL DEFAULT 0,
  price_multiplier REAL NOT NULL DEFAULT 1.0,
  expires_at INTEGER,
  max_concurrency INTEGER,
  rpm_limit INTEGER,
  tpm_limit INTEGER,
  allowed_models_json TEXT NOT NULL DEFAULT '[]',
  allowed_groups_json TEXT NOT NULL DEFAULT '[]',
  allowed_ips_json TEXT NOT NULL DEFAULT '[]',
  model_aliases_json TEXT NOT NULL DEFAULT '{}',
  expose_upstream_quota INTEGER NOT NULL DEFAULT 1,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS request_logs (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  api_key_id TEXT,
  channel_id TEXT,
  client_protocol TEXT NOT NULL,
  upstream_protocol TEXT NOT NULL DEFAULT '',
  translated INTEGER NOT NULL DEFAULT 0,
  request_model TEXT NOT NULL,
  upstream_model TEXT NOT NULL DEFAULT '',
  stream INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  sticky_hit INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  duration_ms INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  request_units INTEGER NOT NULL DEFAULT 1,
  cost_cny REAL NOT NULL DEFAULT 0,
  error_summary TEXT NOT NULL DEFAULT '',
  attempt_trace_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_logs_created_at
  ON request_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_logs_channel_created
  ON request_logs(channel_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_logs_apikey_created
  ON request_logs(api_key_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_logs_outcome_created
  ON request_logs(outcome, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  created_by_user_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_admin_api_keys_hash
  ON admin_api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_admin_api_keys_created
  ON admin_api_keys(created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quota_adjustments (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  action TEXT NOT NULL,
  delta_total_limit_cny REAL,
  delta_used_cost_cny REAL,
  before_total_limit_cny REAL,
  after_total_limit_cny REAL,
  before_used_cost_cny REAL NOT NULL,
  after_used_cost_cny REAL NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_quota_adjustments_target_created
  ON quota_adjustments(target_type, target_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quota_adjustments_created
  ON quota_adjustments(created_at DESC);
`;
