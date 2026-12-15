CREATE TABLE consultation_new (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  case_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  mode TEXT NOT NULL DEFAULT 'simulated-agent' CHECK (mode IN ('simulated-agent','human-roleplay','face-to-face')),
  PRIMARY KEY (workspace_id, epoch, case_id),
  FOREIGN KEY (workspace_id, epoch, case_id)
    REFERENCES outpatient_case (workspace_id, epoch, case_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO consultation_new(workspace_id,epoch,case_id,version,mode)
SELECT workspace_id,epoch,case_id,version,mode FROM consultation;
DROP TABLE consultation;
ALTER TABLE consultation_new RENAME TO consultation;

CREATE TABLE consultation_turn_new (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  speaker TEXT NOT NULL CHECK (speaker IN ('doctor', 'patient')),
  kind TEXT NOT NULL CHECK (kind IN ('text', 'report-card')),
  source TEXT NOT NULL CHECK (source IN (
    'doctor-typed', 'patient-agent', 'persona-opening', 'report-card', 'legacy-question-answer',
    'asr-import', 'external-sync', 'patient-channel', 'patient-in-person'
  )),
  message_text TEXT NOT NULL,
  persona_revision INTEGER CHECK (persona_revision IS NULL OR persona_revision > 0),
  report_reference TEXT,
  actor_id TEXT,
  practitioner_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, turn_id),
  UNIQUE (workspace_id, epoch, case_id, sequence),
  FOREIGN KEY (workspace_id, epoch, case_id)
    REFERENCES consultation (workspace_id, epoch, case_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO consultation_turn_new SELECT * FROM consultation_turn;
DROP TABLE consultation_turn;
ALTER TABLE consultation_turn_new RENAME TO consultation_turn;

CREATE INDEX consultation_turn_case_sequence_idx
  ON consultation_turn (workspace_id, epoch, case_id, sequence);
