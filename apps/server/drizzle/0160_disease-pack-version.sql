CREATE TABLE disease_pack_version (
  workspace_id TEXT NOT NULL,
  pack_id TEXT NOT NULL CHECK (length(trim(pack_id)) BETWEEN 1 AND 64),
  pack_version TEXT NOT NULL CHECK (length(trim(pack_version)) BETWEEN 1 AND 64),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  publisher TEXT NOT NULL CHECK (length(trim(publisher)) BETWEEN 1 AND 128),
  signing_key_id TEXT CHECK (signing_key_id IS NULL OR length(trim(signing_key_id)) BETWEEN 1 AND 128),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('builtin', 'trusted-signed', 'dev-unsigned')),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json) AND json_type(manifest_json) = 'object'),
  signature_json TEXT CHECK (signature_json IS NULL OR (json_valid(signature_json) AND json_type(signature_json) = 'object')),
  compatibility_json TEXT NOT NULL CHECK (json_valid(compatibility_json) AND json_type(compatibility_json) = 'object'),
  exam_result_json TEXT NOT NULL CHECK (json_valid(exam_result_json) AND json_type(exam_result_json) = 'object'),
  operator_locks_json TEXT NOT NULL CHECK (json_valid(operator_locks_json) AND json_type(operator_locks_json) = 'array'),
  artifact_key TEXT NOT NULL CHECK (artifact_key = 'disease-packs/' || content_hash || '.tar.gz'),
  installed_by_actor_id TEXT,
  installed_at TEXT NOT NULL CHECK (julianday(installed_at) IS NOT NULL AND installed_at GLOB '????-??-??T??:??:??.???Z'),
  PRIMARY KEY (workspace_id, pack_id, pack_version),
  UNIQUE (workspace_id, content_hash),
  CHECK (json_extract(manifest_json, '$.formatVersion') IS 2),
  CHECK (json_extract(manifest_json, '$.id') IS pack_id),
  CHECK (json_extract(manifest_json, '$.version') IS pack_version),
  CHECK (json_extract(manifest_json, '$.publisher') IS publisher),
  CHECK (json_extract(manifest_json, '$.signingKeyId') IS signing_key_id),
  CHECK (json_extract(exam_result_json, '$.passed') IS 1),
  CHECK (json_extract(exam_result_json, '$.llmInvocationCount') IS 0),
  CHECK ((trust_level = 'trusted-signed') = (signature_json IS NOT NULL)),
  CHECK ((trust_level = 'trusted-signed') = (signing_key_id IS NOT NULL)),
  CHECK (signature_json IS NULL OR (
    json_extract(signature_json, '$.algorithm') IS 'Ed25519'
    AND json_extract(signature_json, '$.keyId') IS signing_key_id
    AND length(trim(coalesce(json_extract(signature_json, '$.signature'), ''))) > 0
  )),
  CHECK (trust_level = 'builtin' OR installed_by_actor_id IS NOT NULL),
  FOREIGN KEY (workspace_id) REFERENCES workspace (workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, installed_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX disease_pack_version_identity_idx
  ON disease_pack_version (pack_id, pack_version, content_hash);

CREATE TRIGGER disease_pack_version_no_update
BEFORE UPDATE ON disease_pack_version
BEGIN
  SELECT RAISE(ABORT, 'PACK_VERSION_IMMUTABLE');
END;

CREATE TRIGGER disease_pack_version_no_delete
BEFORE DELETE ON disease_pack_version
BEGIN
  SELECT RAISE(ABORT, 'PACK_VERSION_IMMUTABLE');
END;
