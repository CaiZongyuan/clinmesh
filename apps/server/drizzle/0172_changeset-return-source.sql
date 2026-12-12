ALTER TABLE clinical_changeset_group ADD COLUMN return_source_json TEXT
  CHECK (return_source_json IS NULL OR json_valid(return_source_json));

ALTER TABLE clinical_changeset_group ADD COLUMN return_history_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(return_history_json) AND json_type(return_history_json) = 'array');

CREATE UNIQUE INDEX clinical_changeset_active_return_source
  ON clinical_changeset_group(workspace_id, epoch, changeset_id, json_extract(return_source_json, '$.groupId'), json_extract(return_source_json, '$.downstreamStatusSeq'))
  WHERE return_source_json IS NOT NULL AND status IN ('draft', 'queued', 'executing', 'ambiguous', 'failed', 'committed');
