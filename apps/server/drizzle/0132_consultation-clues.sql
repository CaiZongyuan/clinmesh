CREATE TABLE outpatient_consultation_clue_state (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  encounter_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  source_revision INTEGER NOT NULL CHECK(source_revision >= 0),
  clues_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(clues_json)),
  dismissed_packs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(dismissed_packs_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, epoch, encounter_id),
  UNIQUE(workspace_id, epoch, case_id)
) STRICT;
