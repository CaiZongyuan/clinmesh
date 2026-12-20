ALTER TABLE registration_number_authority ADD COLUMN recovery_generation TEXT
  CHECK (recovery_generation IS NULL OR (
    length(recovery_generation) = 36 AND recovery_generation = authority_id
  ));

CREATE TABLE registration_authority_takeover_log (
  takeover_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(takeover_id)) > 0),
  previous_authority_id TEXT NOT NULL CHECK (length(previous_authority_id) = 36),
  new_authority_id TEXT NOT NULL UNIQUE CHECK (length(new_authority_id) = 36),
  recovery_generation TEXT NOT NULL UNIQUE CHECK (recovery_generation = new_authority_id),
  backup_source TEXT NOT NULL CHECK (length(trim(backup_source)) > 0),
  main_backup_sha256 TEXT NOT NULL CHECK (length(main_backup_sha256) = 64 AND main_backup_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_state_hash TEXT NOT NULL CHECK (length(source_state_hash) = 64 AND source_state_hash NOT GLOB '*[^0-9a-f]*'),
  protected_state_hash TEXT NOT NULL CHECK (length(protected_state_hash) = 64 AND protected_state_hash NOT GLOB '*[^0-9a-f]*'),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  isolation_confirmation TEXT NOT NULL CHECK (length(trim(isolation_confirmation)) > 0),
  range_start_date TEXT NOT NULL CHECK (
    length(range_start_date) = 10
    AND range_start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(range_start_date, '+0 days') IS NOT NULL
    AND date(range_start_date, '+0 days') = range_start_date
  ),
  range_end_date TEXT NOT NULL CHECK (
    length(range_end_date) = 10
    AND range_end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(range_end_date, '+0 days') IS NOT NULL
    AND date(range_end_date, '+0 days') = range_end_date
  ),
  executed_at TEXT NOT NULL CHECK (julianday(executed_at) IS NOT NULL AND executed_at GLOB '????-??-??T??:??:??.???Z'),
  executed_by TEXT NOT NULL CHECK (length(trim(executed_by)) > 0),
  CHECK (previous_authority_id <> new_authority_id),
  CHECK (range_start_date <= range_end_date)
) STRICT;
CREATE INDEX registration_authority_takeover_log_previous_idx
  ON registration_authority_takeover_log(previous_authority_id, executed_at);
