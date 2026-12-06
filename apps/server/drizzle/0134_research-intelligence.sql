-- ClinMesh Research & Guideline Intelligence (L4 optional module: research, Phase 1)
-- Workspace-scoped research topics, deduplicated academic papers, reading collections,
-- PICO evidence records, LLM Wiki pages, and non-secret source connector config.
-- All tables persist across Epoch resets and remain strictly isolated from clinical rules.

CREATE TABLE IF NOT EXISTS research_topic (
  topic_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  queries_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(queries_json)),
  preferred_journals_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(preferred_journals_json)),
  mesh_terms_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(mesh_terms_json)),
  related_dataset_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(related_dataset_ids_json)),
  enabled_sources_json TEXT NOT NULL DEFAULT '["pubmed","europe-pmc","openalex","clinicaltrials"]' CHECK(json_valid(enabled_sources_json)),
  refresh_policy TEXT NOT NULL DEFAULT 'manual' CHECK(refresh_policy IN ('manual', 'daily', 'weekly')),
  last_synced_at TEXT,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_topic_workspace
  ON research_topic (workspace_id, deleted, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_paper (
  paper_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  pmid TEXT,
  doi TEXT,
  pmcid TEXT,
  arxiv_id TEXT,
  nct_id TEXT,
  canonical_key TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('pubmed', 'europe-pmc', 'openalex', 'clinicaltrials', 'preprints', 'zotero-local', 'web-firecrawl', 'manual')),
  title TEXT NOT NULL,
  abstract TEXT NOT NULL DEFAULT '',
  authors_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(authors_json)),
  journal TEXT,
  published_date TEXT,
  url TEXT,
  version_label TEXT,
  is_preprint INTEGER NOT NULL DEFAULT 0 CHECK(is_preprint IN (0, 1)),
  retraction_status TEXT NOT NULL DEFAULT 'active' CHECK(retraction_status IN ('active', 'corrected', 'retracted')),
  citation_count INTEGER CHECK(citation_count IS NULL OR citation_count >= 0),
  full_text_license TEXT,
  full_text_available INTEGER NOT NULL DEFAULT 0 CHECK(full_text_available IN (0, 1)),
  full_text_sections_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(full_text_sections_json)),
  reading_status TEXT NOT NULL DEFAULT 'unread' CHECK(reading_status IN ('unread', 'starred', 'read', 'ignored')),
  feedback_notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_research_paper_workspace_pmid
  ON research_paper (workspace_id, pmid)
  WHERE pmid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_research_paper_workspace_doi
  ON research_paper (workspace_id, doi)
  WHERE doi IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_research_paper_workspace_pmcid
  ON research_paper (workspace_id, pmcid)
  WHERE pmcid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_research_paper_workspace_canonical
  ON research_paper (workspace_id, canonical_key);

CREATE INDEX IF NOT EXISTS idx_research_paper_workspace_status
  ON research_paper (workspace_id, reading_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_paper_collection (
  collection_entry_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  reading_status TEXT NOT NULL DEFAULT 'unread' CHECK(reading_status IN ('unread', 'starred', 'read', 'ignored')),
  feedback_notes TEXT,
  added_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, topic_id, paper_id),
  FOREIGN KEY (topic_id) REFERENCES research_topic (topic_id) ON DELETE CASCADE,
  FOREIGN KEY (paper_id) REFERENCES research_paper (paper_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_paper_collection_topic
  ON research_paper_collection (workspace_id, topic_id, reading_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_research_paper_collection_paper
  ON research_paper_collection (workspace_id, paper_id);

CREATE TABLE IF NOT EXISTS research_evidence_record (
  evidence_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  paper_id TEXT,
  guideline_id TEXT,
  claim TEXT NOT NULL,
  population TEXT,
  intervention TEXT,
  comparator TEXT,
  outcome TEXT,
  study_design TEXT NOT NULL DEFAULT 'other' CHECK(study_design IN ('rct', 'systematic-review', 'meta-analysis', 'cohort', 'case-control', 'cross-sectional', 'case-series', 'clinical-trial-protocol', 'guideline', 'preprint', 'other')),
  effect_estimate TEXT,
  confidence_interval TEXT,
  limitations TEXT NOT NULL DEFAULT '',
  source_locator TEXT NOT NULL CHECK(length(trim(source_locator)) > 0),
  source_quote TEXT,
  review_status TEXT NOT NULL DEFAULT 'draft' CHECK(review_status IN ('draft', 'reviewed', 'rejected')),
  contradiction_flags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(contradiction_flags_json)),
  clinical_firewall_notice TEXT NOT NULL DEFAULT 'exploratory-research-only' CHECK(clinical_firewall_notice = 'exploratory-research-only'),
  created_by_actor_id TEXT NOT NULL,
  reviewed_by_actor_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (paper_id) REFERENCES research_paper (paper_id) ON DELETE SET NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_evidence_workspace
  ON research_evidence_record (workspace_id, review_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_research_evidence_paper
  ON research_evidence_record (workspace_id, paper_id);

CREATE TABLE IF NOT EXISTS research_wiki_page (
  page_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  markdown_body TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags_json)),
  source_paper_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_paper_ids_json)),
  evidence_record_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_record_ids_json)),
  search_text TEXT NOT NULL DEFAULT '',
  clinical_firewall_notice TEXT NOT NULL DEFAULT 'exploratory-research-only' CHECK(clinical_firewall_notice = 'exploratory-research-only'),
  updated_by_actor_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, slug)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_wiki_workspace
  ON research_wiki_page (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_source_config (
  workspace_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  updated_by_actor_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
