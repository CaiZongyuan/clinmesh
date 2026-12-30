CREATE TABLE inpatient_fluid_io_entry (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  id TEXT NOT NULL,
  admission_id TEXT NOT NULL,
  encounter_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('intake', 'output')),
  category TEXT NOT NULL,
  volume_ml INTEGER NOT NULL CHECK (volume_ml > 0),
  business_day TEXT NOT NULL,
  shift_code TEXT NOT NULL CHECK (shift_code IN ('day', 'evening', 'night')),
  note TEXT,
  observation_id TEXT NOT NULL,
  observation_version TEXT NOT NULL,
  provenance_id TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_by_display TEXT NOT NULL,
  recorded_by_role TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, id),
  FOREIGN KEY (workspace_id, epoch, admission_id)
    REFERENCES inpatient_admission (workspace_id, epoch, admission_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_inpatient_fluid_io_admission
  ON inpatient_fluid_io_entry (workspace_id, epoch, admission_id, business_day, recorded_at);

CREATE TABLE inpatient_glucose_reading (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  id TEXT NOT NULL,
  admission_id TEXT NOT NULL,
  encounter_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  value_mmol_l REAL NOT NULL CHECK (value_mmol_l > 0),
  flag TEXT NOT NULL,
  business_day TEXT NOT NULL,
  note TEXT,
  observation_id TEXT NOT NULL,
  observation_version TEXT NOT NULL,
  provenance_id TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_by_display TEXT NOT NULL,
  recorded_by_role TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, id),
  FOREIGN KEY (workspace_id, epoch, admission_id)
    REFERENCES inpatient_admission (workspace_id, epoch, admission_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_inpatient_glucose_admission
  ON inpatient_glucose_reading (workspace_id, epoch, admission_id, business_day, recorded_at);

CREATE TABLE inpatient_daily_care_entry (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  id TEXT NOT NULL,
  admission_id TEXT NOT NULL,
  encounter_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL,
  business_day TEXT NOT NULL,
  shift_code TEXT NOT NULL CHECK (shift_code IN ('day', 'evening', 'night')),
  escalate_to_doctor INTEGER NOT NULL DEFAULT 0 CHECK (escalate_to_doctor IN (0, 1)),
  care_json TEXT NOT NULL CHECK (json_valid(care_json)),
  recorded_by TEXT NOT NULL,
  recorded_by_display TEXT NOT NULL,
  recorded_by_role TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, id),
  FOREIGN KEY (workspace_id, epoch, admission_id)
    REFERENCES inpatient_admission (workspace_id, epoch, admission_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_inpatient_daily_care_admission
  ON inpatient_daily_care_entry (workspace_id, epoch, admission_id, business_day, recorded_at);
