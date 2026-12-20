INSERT INTO clinical_changeset(workspace_id,epoch,changeset_id,patient_id,subject_kind,subject_id,
  status,opened_by_actor_id,created_at,updated_at)
SELECT closure.workspace_id,closure.epoch,'closure-' || closure.closure_id,closure.patient_id,
  'diagnostic-closure',closure.closure_id,'open','system:followup',closure.updated_at,closure.updated_at
FROM diagnostic_closure AS closure
WHERE closure.status NOT IN ('closed','cancelled') AND NOT EXISTS (
  SELECT 1 FROM clinical_changeset AS changeset WHERE changeset.workspace_id=closure.workspace_id
    AND changeset.epoch=closure.epoch AND changeset.subject_kind='diagnostic-closure'
    AND changeset.subject_id=closure.closure_id AND changeset.status!='closed'
);

CREATE TRIGGER diagnostic_closure_immutable_events
BEFORE UPDATE OF release_events_json ON diagnostic_closure
WHEN EXISTS (
  SELECT 1 FROM json_each(OLD.release_events_json) AS prior
  WHERE json_extract(NEW.release_events_json,'$[' || prior.key || ']') IS NOT prior.value
)
BEGIN
  SELECT RAISE(ABORT,'IMMUTABLE_CLOSURE_RELEASE_EVENT');
END;
