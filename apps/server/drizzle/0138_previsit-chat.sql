CREATE TABLE previsit_chat_turn (
  id INTEGER PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  session_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  turn_json TEXT NOT NULL CHECK (json_valid(turn_json)),
  summaries_json TEXT NOT NULL CHECK (json_valid(summaries_json)),
  calls_json TEXT NOT NULL CHECK (json_valid(calls_json)),
  FOREIGN KEY (workspace_id, epoch) REFERENCES workspace_epoch (workspace_id, epoch)
) STRICT;

CREATE INDEX previsit_chat_turn_session ON previsit_chat_turn (workspace_id, epoch, session_id, id);
