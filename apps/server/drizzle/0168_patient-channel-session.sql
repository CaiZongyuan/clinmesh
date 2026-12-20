CREATE TABLE patient_channel_session (
 workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, session_id TEXT NOT NULL, patient_id TEXT NOT NULL,
 scope_kind TEXT NOT NULL CHECK(scope_kind IN ('previsit','result','followup','roleplay')), scope_id TEXT NOT NULL,
 entry_hash TEXT NOT NULL UNIQUE CHECK(length(entry_hash)=64 AND entry_hash NOT GLOB '*[^0-9a-f]*'),
 cookie_hash TEXT UNIQUE CHECK(cookie_hash IS NULL OR (length(cookie_hash)=64 AND cookie_hash NOT GLOB '*[^0-9a-f]*')),
 issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, exchanged_at TEXT, verified_at TEXT,
 failures INTEGER NOT NULL DEFAULT 0 CHECK(failures>=0), locked_at TEXT, revoked_at TEXT,
 writes INTEGER NOT NULL DEFAULT 0 CHECK(writes BETWEEN 0 AND 300),
 uploads INTEGER NOT NULL DEFAULT 0 CHECK(uploads BETWEEN 0 AND 20),
 PRIMARY KEY(workspace_id,epoch,session_id), FOREIGN KEY(workspace_id,epoch) REFERENCES workspace_epoch(workspace_id,epoch),
 CHECK((exchanged_at IS NULL)=(cookie_hash IS NULL)), CHECK(locked_at IS NULL OR failures>0),
 CHECK(verified_at IS NULL OR exchanged_at IS NOT NULL),
 CHECK(scope_kind NOT IN ('result','followup') OR exchanged_at IS NULL OR verified_at IS NOT NULL)
) STRICT;
CREATE INDEX channel_subject ON patient_channel_session(workspace_id,epoch,patient_id,scope_kind,scope_id);
