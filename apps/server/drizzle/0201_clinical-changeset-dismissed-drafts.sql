-- 将已忽略智能体草稿从 payload_json 的 $._dismissedDrafts 迁出为独立表列，并收紧冻结触发器
ALTER TABLE clinical_changeset_group ADD COLUMN dismissed_agent_draft_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(dismissed_agent_draft_json) AND json_type(dismissed_agent_draft_json) = 'array');

DROP TRIGGER IF EXISTS clinical_changeset_group_frozen_guard;

UPDATE clinical_changeset_group
SET dismissed_agent_draft_json = CASE
      WHEN json_type(payload_json, '$._dismissedDrafts') = 'array'
        THEN json_extract(payload_json, '$._dismissedDrafts')
      ELSE dismissed_agent_draft_json
    END,
    payload_json = json_remove(payload_json, '$._dismissedDrafts')
WHERE json_type(payload_json, '$._dismissedDrafts') IS NOT NULL;

CREATE TRIGGER clinical_changeset_group_frozen_guard
BEFORE UPDATE ON clinical_changeset_group
WHEN OLD.status != 'draft'
  AND NOT (NEW.status = 'draft' AND (OLD.status = 'queued' OR (OLD.status = 'failed' AND OLD.execution_binding IS 'internal-command')))
  AND (
    NEW.changeset_id != OLD.changeset_id
    OR NEW.group_id != OLD.group_id
    OR NEW.group_kind != OLD.group_kind
    OR NEW.investigation_kind IS NOT OLD.investigation_kind
    OR NEW.order_action IS NOT OLD.order_action
    OR NEW.step_no != OLD.step_no
    OR NEW.created_seq != OLD.created_seq
    OR NEW.payload_json != OLD.payload_json
    OR (
      NOT (OLD.status = 'discarded' AND OLD.approved_by_actor_id IS NULL)
      AND NEW.dismissed_agent_draft_json != OLD.dismissed_agent_draft_json
    )
    OR NEW.saga_definition_version IS NOT OLD.saga_definition_version
    OR NEW.execution_binding IS NOT OLD.execution_binding
    OR NEW.catalog_operation_id IS NOT OLD.catalog_operation_id
    OR NEW.command_operation IS NOT OLD.command_operation
    OR NEW.execution_idempotency_key IS NOT OLD.execution_idempotency_key
    OR NEW.frozen_payload_sha256 IS NOT OLD.frozen_payload_sha256
    OR NEW.approved_by_actor_id IS NOT OLD.approved_by_actor_id
    OR NEW.approved_by_practitioner_role_id IS NOT OLD.approved_by_practitioner_role_id
    OR NEW.approved_at IS NOT OLD.approved_at
    OR NEW.clinical_override_json IS NOT OLD.clinical_override_json
    OR (OLD.attempt_actor_id IS NOT NULL AND (
      NEW.attempt_actor_id IS NOT OLD.attempt_actor_id
      OR NEW.attempt_practitioner_role_id IS NOT OLD.attempt_practitioner_role_id
      OR NEW.frozen_acting_context_json IS NOT OLD.frozen_acting_context_json
      OR NEW.frozen_expected_versions_json IS NOT OLD.frozen_expected_versions_json
    ))
  )
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_CHANGESET_GROUP: frozen fields cannot change after signing started');
END;
