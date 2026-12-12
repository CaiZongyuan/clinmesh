CREATE TABLE ambient_scribe_session (
 workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, session_id TEXT NOT NULL, case_id TEXT NOT NULL, business_date TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','recording','paused','declined','ended')),
 pause_count INTEGER NOT NULL DEFAULT 0 CHECK(pause_count>=0), declined_at TEXT, exam_active INTEGER NOT NULL DEFAULT 0 CHECK(exam_active IN (0,1)),
 revision INTEGER NOT NULL CHECK(revision>0), updated_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,epoch,session_id),
 CHECK(status!='declined' OR declined_at IS NOT NULL), CHECK(status='recording' OR exam_active=0)
) STRICT;
CREATE UNIQUE INDEX ambient_current ON ambient_scribe_session(workspace_id,epoch,case_id,business_date) WHERE status!='ended';
CREATE TABLE ambient_scribe_segment (
 workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>=0),
 stream_id TEXT NOT NULL, segment_id TEXT NOT NULL, transcript TEXT NOT NULL, speaker_hint TEXT,
 finalized INTEGER NOT NULL CHECK(finalized IN (0,1)), timing TEXT NOT NULL CHECK(timing IN ('known','unknown')),
 start_ms INTEGER, end_ms INTEGER, exam_lane INTEGER NOT NULL CHECK(exam_lane IN (0,1)),
 facts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(facts_json) AND json_type(facts_json)='array'),
 PRIMARY KEY(workspace_id,epoch,session_id,seq), UNIQUE(workspace_id,epoch,session_id,stream_id,segment_id),
 FOREIGN KEY(workspace_id,epoch,session_id) REFERENCES ambient_scribe_session(workspace_id,epoch,session_id),
 CHECK((timing='unknown' AND start_ms IS NULL AND end_ms IS NULL) OR (timing='known' AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND start_ms>=0 AND end_ms>=start_ms)),
 CHECK((finalized=1 AND timing='known') OR (exam_lane=0 AND json_array_length(facts_json)=0))
) STRICT;
