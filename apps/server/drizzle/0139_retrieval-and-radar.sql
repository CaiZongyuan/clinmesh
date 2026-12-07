-- M1/M4: Retrieval Core & Research Radar 5-concept operational tables
-- Owned by `retrieval` (L3): retrieval_provider_setting, retrieval_item_record, retrieval_source
-- Owned by `research` (L4): research_subscription, research_actor_feed_item, research_digest

CREATE TABLE IF NOT EXISTS retrieval_provider_setting (
  workspace_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  scenario_clinical INTEGER NOT NULL DEFAULT 0,
  scenario_research INTEGER NOT NULL DEFAULT 1,
  scenario_subscribe INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 50,
  mailto TEXT,
  base_url TEXT,
  allowed_domains_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, provider_id)
);

CREATE TABLE IF NOT EXISTS retrieval_item_record (
  workspace_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  source_id TEXT,
  title TEXT NOT NULL,
  english_title TEXT,
  abstract TEXT NOT NULL DEFAULT '',
  takeaway TEXT,
  key_metrics_json TEXT NOT NULL DEFAULT '[]',
  authors_json TEXT NOT NULL DEFAULT '[]',
  journal TEXT,
  published_at TEXT,
  url TEXT,
  doi TEXT,
  pmid TEXT,
  pmcid TEXT,
  nct_id TEXT,
  identifiers_json TEXT NOT NULL DEFAULT '{}',
  jurisdiction TEXT NOT NULL DEFAULT 'Global',
  retention TEXT NOT NULL DEFAULT 'reference-only',
  indexed_in_fts5 INTEGER NOT NULL DEFAULT 0,
  blob_sha256 TEXT,
  full_text_sections_json TEXT NOT NULL DEFAULT '[]',
  retraction_status TEXT NOT NULL DEFAULT 'active',
  is_preprint INTEGER NOT NULL DEFAULT 0,
  published_version_doi TEXT,
  citation_count INTEGER,
  rights_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, item_id),
  UNIQUE (workspace_id, canonical_key)
);

CREATE INDEX IF NOT EXISTS idx_retrieval_item_doi
  ON retrieval_item_record (workspace_id, doi);

CREATE INDEX IF NOT EXISTS idx_retrieval_item_pmid
  ON retrieval_item_record (workspace_id, pmid);

CREATE INDEX IF NOT EXISTS idx_retrieval_item_retention
  ON retrieval_item_record (workspace_id, retention, updated_at DESC);

CREATE TABLE IF NOT EXISTS retrieval_source (
  source_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  stable_key TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  sync_cursor TEXT,
  etag TEXT,
  last_modified TEXT,
  last_success_watermark TEXT,
  last_attempt_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  total_items_synced INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, provider_id, stable_key)
);

CREATE INDEX IF NOT EXISTS idx_retrieval_source_workspace
  ON retrieval_source (workspace_id, last_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_subscription (
  subscription_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  topic_id TEXT,
  filter_keywords_json TEXT NOT NULL DEFAULT '[]',
  cadence TEXT NOT NULL DEFAULT 'daily 08:00',
  push_mode TEXT NOT NULL DEFAULT 'daily-digest',
  schedule_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, actor_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_research_subscription_actor
  ON research_subscription (workspace_id, actor_id, enabled);

CREATE TABLE IF NOT EXISTS research_actor_feed_item (
  feed_item_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  subscription_id TEXT,
  match_reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unread',
  starred INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, actor_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_research_actor_feed_inbox
  ON research_actor_feed_item (workspace_id, actor_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS research_digest (
  digest_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  period TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  item_ids_json TEXT NOT NULL DEFAULT '[]',
  delivered_channels_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_research_digest_actor
  ON research_digest (workspace_id, actor_id, created_at DESC);
