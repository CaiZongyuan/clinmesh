CREATE TABLE previsit_intake_session_v2 (
 workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, session_id TEXT NOT NULL,
 patient_id TEXT NOT NULL, visit_kind TEXT NOT NULL CHECK(visit_kind IN ('appointment','registration')),
 visit_id TEXT NOT NULL, visit_date TEXT NOT NULL, department_id TEXT NOT NULL, slot_kind TEXT NOT NULL,
 packs_json TEXT NOT NULL CHECK(json_valid(packs_json) AND json_type(packs_json)='array'),
 channel_session_id TEXT NOT NULL, revisit INTEGER NOT NULL CHECK(revisit IN (0,1)),
 respondent TEXT NOT NULL CHECK(respondent IN ('self','family')),
 roleplay_mode TEXT CHECK(roleplay_mode IN ('simulated-agent','human-roleplay')),
 status TEXT NOT NULL CHECK(status IN ('active','submitted','bound','expired')), case_id TEXT,
 rounds INTEGER NOT NULL CHECK(rounds BETWEEN 0 AND 64),
 static_done INTEGER NOT NULL CHECK(static_done IN (0,1) AND static_done<=rounds),
 turns_json TEXT NOT NULL CHECK(json_valid(turns_json) AND json_type(turns_json)='array' AND json_array_length(turns_json)=rounds),
 pending_card_json TEXT CHECK(pending_card_json IS NULL OR (json_valid(pending_card_json) AND json_type(pending_card_json)='object')),
 flags_json TEXT NOT NULL CHECK(json_valid(flags_json) AND json_type(flags_json)='array'),
 notified_roles_json TEXT NOT NULL CHECK(json_valid(notified_roles_json) AND json_type(notified_roles_json)='array'),
 unresolved_json TEXT NOT NULL CHECK(json_valid(unresolved_json) AND json_type(unresolved_json)='array'),
 summary TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), updated_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,epoch,session_id), UNIQUE(workspace_id,epoch,channel_session_id),
 CHECK((status='bound')=(case_id IS NOT NULL))
) STRICT;

INSERT INTO previsit_intake_session_v2 SELECT * FROM previsit_intake_session;
DROP TABLE previsit_intake_session;
ALTER TABLE previsit_intake_session_v2 RENAME TO previsit_intake_session;

CREATE INDEX previsit_visit ON previsit_intake_session(workspace_id,epoch,visit_kind,visit_id,patient_id);
CREATE INDEX previsit_case ON previsit_intake_session(workspace_id,epoch,case_id) WHERE status='bound';

ALTER TABLE coronary_handoff ADD COLUMN previsit_mode TEXT NOT NULL DEFAULT 'human' CHECK(previsit_mode IN ('human','ai'));
