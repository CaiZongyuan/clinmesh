CREATE TABLE hospital_concept_mapping (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  mapping_id TEXT NOT NULL,
  hospital_id TEXT NOT NULL,
  domain TEXT NOT NULL CHECK (domain IN (
    'laboratory', 'diagnosis', 'medication-class', 'vital-sign',
    'procedure', 'examination', 'symptom-or-questionnaire', 'phenotype'
  )),
  source_system TEXT NOT NULL,
  source_code TEXT NOT NULL,
  source_display TEXT NOT NULL,
  target_concept_code TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('exact', 'close', 'broader', 'narrower')),
  review_status TEXT NOT NULL CHECK (review_status IN ('proposed', 'reviewed', 'approved', 'rejected', 'deprecated')),
  reviewer_id TEXT,
  reviewer_actor_id TEXT,
  proposed_by_actor_id TEXT,
  mapping_version TEXT NOT NULL,
  effective_date TEXT NOT NULL CHECK (effective_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  supersedes_mapping_id TEXT,
  approved_at TEXT,
  rejected_at TEXT,
  deprecated_at TEXT,
  notes_zh TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'hospital-catalog-import', 'disease-pack-overlay', 'manual', 'agent-proposal', 'external-sync'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, mapping_id),
  CHECK (review_status IN ('proposed', 'deprecated')
    OR (reviewer_id IS NOT NULL AND length(trim(reviewer_id)) > 0)),
  CHECK (source_kind NOT IN ('manual', 'agent-proposal', 'external-sync') OR review_status IN ('proposed', 'deprecated')
    OR reviewer_actor_id IS NOT NULL),
  CHECK (review_status != 'reviewed' OR source_kind IN ('hospital-catalog-import', 'disease-pack-overlay')),
  CHECK (source_kind NOT IN ('manual', 'agent-proposal') OR proposed_by_actor_id IS NOT NULL),
  CHECK (reviewer_actor_id IS NULL OR proposed_by_actor_id IS NULL
    OR reviewer_actor_id != proposed_by_actor_id),
  CHECK ((review_status = 'deprecated') = (deprecated_at IS NOT NULL)),
  CHECK ((review_status = 'rejected') = (rejected_at IS NOT NULL)),
  CHECK (review_status != 'approved' OR approved_at IS NOT NULL),
  CHECK (approved_at IS NULL OR review_status IN ('approved', 'deprecated')),
  CHECK (supersedes_mapping_id IS NULL OR supersedes_mapping_id != mapping_id),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, reviewer_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, proposed_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, supersedes_mapping_id)
    REFERENCES hospital_concept_mapping (workspace_id, epoch, mapping_id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX hospital_concept_mapping_approved_idx
  ON hospital_concept_mapping (workspace_id, epoch, hospital_id, source_system, source_code, target_concept_code)
  WHERE review_status = 'approved';

CREATE UNIQUE INDEX hospital_concept_mapping_pending_idx
  ON hospital_concept_mapping (workspace_id, epoch, hospital_id, source_system, source_code, target_concept_code)
  WHERE review_status IN ('proposed', 'reviewed');

CREATE UNIQUE INDEX hospital_concept_mapping_supersedes_idx
  ON hospital_concept_mapping (workspace_id, epoch, supersedes_mapping_id)
  WHERE supersedes_mapping_id IS NOT NULL;

CREATE INDEX hospital_concept_mapping_lookup_idx
  ON hospital_concept_mapping (workspace_id, epoch, hospital_id, source_system, source_code, review_status);

CREATE INDEX hospital_concept_mapping_target_idx
  ON hospital_concept_mapping (workspace_id, epoch, target_concept_code, review_status);

CREATE INDEX hospital_concept_mapping_review_queue_idx
  ON hospital_concept_mapping (workspace_id, epoch, created_at)
  WHERE review_status = 'proposed';
