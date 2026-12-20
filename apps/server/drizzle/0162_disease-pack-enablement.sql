CREATE TABLE disease_pack_enablement (
  workspace_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('hospital', 'department')),
  scope_key TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  pack_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('enabled', 'disabled')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  enabled_by_actor_id TEXT,
  enabled_at TEXT NOT NULL CHECK (julianday(enabled_at) IS NOT NULL AND enabled_at GLOB '????-??-??T??:??:??.???Z'),
  disabled_by_actor_id TEXT,
  disabled_at TEXT CHECK (disabled_at IS NULL OR (julianday(disabled_at) IS NOT NULL AND disabled_at GLOB '????-??-??T??:??:??.???Z')),
  note TEXT CHECK (note IS NULL OR length(trim(note)) BETWEEN 1 AND 500),
  PRIMARY KEY (workspace_id, scope_kind, scope_key, pack_id),
  CHECK ((scope_kind = 'hospital' AND scope_key = '*')
    OR (scope_kind = 'department' AND length(trim(scope_key)) BETWEEN 1 AND 128 AND scope_key <> '*')),
  CHECK ((status = 'disabled') = (disabled_at IS NOT NULL)),
  CHECK ((status = 'disabled') = (disabled_by_actor_id IS NOT NULL)),
  FOREIGN KEY (workspace_id, pack_id, pack_version)
    REFERENCES disease_pack_version (workspace_id, pack_id, pack_version) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, enabled_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, disabled_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX disease_pack_enablement_pack_idx
  ON disease_pack_enablement (workspace_id, pack_id, scope_kind, scope_key);

CREATE TRIGGER disease_pack_enablement_insert_actor
BEFORE INSERT ON disease_pack_enablement
WHEN NEW.enabled_by_actor_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM disease_pack_version v
  WHERE v.workspace_id = NEW.workspace_id AND v.pack_id = NEW.pack_id
    AND v.pack_version = NEW.pack_version AND v.trust_level = 'builtin'
)
BEGIN
  SELECT RAISE(ABORT, 'PACK_ENABLEMENT_ACTOR_REQUIRED');
END;

CREATE TRIGGER disease_pack_enablement_update_guard
BEFORE UPDATE ON disease_pack_enablement
BEGIN
  SELECT CASE WHEN NEW.workspace_id <> OLD.workspace_id OR NEW.scope_kind <> OLD.scope_kind
    OR NEW.scope_key <> OLD.scope_key OR NEW.pack_id <> OLD.pack_id
    OR NEW.revision <> OLD.revision + 1
    THEN RAISE(ABORT, 'PACK_ENABLEMENT_REV_CONFLICT') END;
  SELECT CASE WHEN NEW.enabled_by_actor_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM disease_pack_version v
    WHERE v.workspace_id = NEW.workspace_id AND v.pack_id = NEW.pack_id
      AND v.pack_version = NEW.pack_version AND v.trust_level = 'builtin'
  ) THEN RAISE(ABORT, 'PACK_ENABLEMENT_ACTOR_REQUIRED') END;
END;

CREATE TRIGGER disease_pack_enablement_no_delete
BEFORE DELETE ON disease_pack_enablement
BEGIN
  SELECT RAISE(ABORT, 'PACK_ENABLEMENT_RETAINED');
END;
