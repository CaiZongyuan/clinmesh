CREATE TABLE care_plan (
  workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, plan_id TEXT NOT NULL, fhir_id TEXT NOT NULL,
  patient_id TEXT NOT NULL, patient_type TEXT GENERATED ALWAYS AS ('Patient') STORED,
  origin_encounter_id TEXT, encounter_type TEXT GENERATED ALWAYS AS ('Encounter') STORED,
  author_role_id TEXT NOT NULL, organization_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','active','on-hold','completed','revoked')),
  current_version INTEGER NOT NULL CHECK(current_version > 0), effective_at TEXT,
  pack_id TEXT NOT NULL, pack_version TEXT NOT NULL, protocol_id TEXT NOT NULL, protocol_version TEXT NOT NULL,
  goals_json TEXT NOT NULL CHECK(json_valid(goals_json) AND json_array_length(goals_json)>0),
  termination_reason TEXT,
  PRIMARY KEY(workspace_id,epoch,plan_id), UNIQUE(workspace_id,epoch,fhir_id),
  CHECK(plan_id=fhir_id AND length(trim(plan_id))>0 AND length(trim(organization_id))>0),
  CHECK(length(trim(protocol_id))>0 AND length(trim(protocol_version))>0),
  CHECK(length(trim(pack_id))>0 AND length(trim(pack_version))>0),
  CHECK(effective_at IS NULL OR julianday(effective_at) IS NOT NULL),
  CHECK((status='draft')=(effective_at IS NULL)),
  CHECK(CASE WHEN status IN ('completed','revoked') THEN length(trim(coalesce(termination_reason,'')))>0 ELSE termination_reason IS NULL END),
  FOREIGN KEY(workspace_id,epoch,patient_type,patient_id) REFERENCES fhir_resource(workspace_id,epoch,resource_type,resource_id),
  FOREIGN KEY(workspace_id,epoch,encounter_type,origin_encounter_id) REFERENCES fhir_resource(workspace_id,epoch,resource_type,resource_id),
  FOREIGN KEY(workspace_id,author_role_id) REFERENCES practitioner_role_binding(workspace_id,practitioner_role_id),
  FOREIGN KEY(workspace_id,epoch,plan_id,current_version) REFERENCES care_plan_revision(workspace_id,epoch,plan_id,version) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX care_plan_patient ON care_plan(workspace_id,epoch,patient_id,pack_id,plan_id);
CREATE TRIGGER care_plan_locked_pack BEFORE UPDATE OF pack_id,pack_version ON care_plan
WHEN NEW.pack_id IS NOT OLD.pack_id OR NEW.pack_version IS NOT OLD.pack_version
BEGIN SELECT RAISE(ABORT,'Care plan pack constraint violated'); END;
CREATE TABLE care_plan_revision (
  workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, plan_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
  author_role_id TEXT NOT NULL, revision_reason TEXT NOT NULL CHECK(length(trim(revision_reason))>0), created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,epoch,plan_id,version),
  CHECK(json_extract(snapshot_json,'$.planId') IS plan_id AND json_extract(snapshot_json,'$.version') IS version
    AND json_extract(snapshot_json,'$.authorRoleId') IS author_role_id),
  CHECK(version<>1 OR coalesce(
    json_type(snapshot_json,'$.version')='integer' AND json_extract(snapshot_json,'$.kind')='activate'
    AND json_extract(snapshot_json,'$.status')='active' AND json_extract(snapshot_json,'$.effectiveAt')=created_at
    AND json_extract(snapshot_json,'$.reason')=revision_reason
    AND json_extract(snapshot_json,'$.subjectKind') IN ('patient','outpatient')
    AND json_type(snapshot_json,'$.subjectId')='text' AND length(trim(json_extract(snapshot_json,'$.subjectId'))) BETWEEN 1 AND 128
    AND json_type(snapshot_json,'$.decisionId')='text' AND length(json_extract(snapshot_json,'$.decisionId')) BETWEEN 1 AND 128
    AND json_extract(snapshot_json,'$.decisionId') GLOB '[a-z]*' AND json_extract(snapshot_json,'$.decisionId') NOT GLOB '*[^a-z0-9.-]*'
    AND json_type(snapshot_json,'$.bindingRevision')='integer' AND json_extract(snapshot_json,'$.bindingRevision')>0
    AND json_type(snapshot_json,'$.attendingRoleId')='text' AND length(trim(json_extract(snapshot_json,'$.attendingRoleId')))>0
    AND json_type(snapshot_json,'$.contentHash')='text' AND length(trim(json_extract(snapshot_json,'$.contentHash')))>0
    AND json_type(snapshot_json,'$.protocol.titleZh')='text' AND length(trim(json_extract(snapshot_json,'$.protocol.titleZh')))>0
    AND json_array_length(snapshot_json,'$.protocol.applicableStageIds')>0
    AND json_array_length(snapshot_json,'$.protocol.candidateTimepoints')>0
    AND json_array_length(snapshot_json,'$.protocol.abnormalityRules')>0
    AND json_array_length(snapshot_json,'$.protocol.escalationThresholds')>0
    AND json_array_length(snapshot_json,'$.protocol.exitConditions')>0
    AND json_array_length(snapshot_json,'$.protocol.referralConditions')>0
    AND json_type(snapshot_json,'$.protocol.derivedInputs')='array'
    AND json_type(snapshot_json,'$.protocol.educationNodes')='array'
    AND json_type(snapshot_json,'$.protocol.mandatoryInPersonTimepointIds')='array',0)),
  FOREIGN KEY(workspace_id,epoch,plan_id) REFERENCES care_plan(workspace_id,epoch,plan_id),
  FOREIGN KEY(workspace_id,author_role_id) REFERENCES practitioner_role_binding(workspace_id,practitioner_role_id)
) STRICT;
CREATE UNIQUE INDEX care_plan_source_decision ON care_plan_revision(workspace_id,epoch,
  json_extract(snapshot_json,'$.subjectKind'),json_extract(snapshot_json,'$.subjectId'),json_extract(snapshot_json,'$.decisionId')) WHERE version=1;
CREATE TRIGGER care_plan_first_snapshot BEFORE INSERT ON care_plan_revision WHEN NEW.version=1
BEGIN
  SELECT RAISE(ABORT,'INVALID_CARE_PLAN_SNAPSHOT') FROM care_plan AS plan
  WHERE plan.workspace_id=NEW.workspace_id AND plan.epoch=NEW.epoch AND plan.plan_id=NEW.plan_id
    AND NOT coalesce(plan.author_role_id=NEW.author_role_id AND plan.effective_at=NEW.created_at
      AND json_extract(NEW.snapshot_json,'$.patientId') IS plan.patient_id
      AND json_extract(NEW.snapshot_json,'$.organizationId') IS plan.organization_id
      AND json_extract(NEW.snapshot_json,'$.packId') IS plan.pack_id
      AND json_extract(NEW.snapshot_json,'$.packVersion') IS plan.pack_version
      AND json_extract(NEW.snapshot_json,'$.protocol.id') IS plan.protocol_id
      AND json_extract(NEW.snapshot_json,'$.protocol.version') IS plan.protocol_version
      AND json_extract(NEW.snapshot_json,'$.goals')=json(plan.goals_json)
      AND json_type(NEW.snapshot_json,'$.goals')='array'
      AND NOT EXISTS (SELECT 1 FROM json_each(plan.goals_json) WHERE type<>'text' OR length(trim(value))=0)
      AND json_extract(NEW.snapshot_json,'$.originEncounterId') IS plan.origin_encounter_id
      AND CASE json_extract(NEW.snapshot_json,'$.subjectKind')
        WHEN 'patient' THEN json_type(NEW.snapshot_json,'$.originEncounterId')='null'
          AND json_extract(NEW.snapshot_json,'$.subjectId') IS plan.patient_id
        WHEN 'outpatient' THEN EXISTS (SELECT 1 FROM outpatient_case AS visit
          WHERE visit.workspace_id=plan.workspace_id AND visit.epoch=plan.epoch AND visit.patient_id=plan.patient_id
            AND visit.encounter_id=plan.origin_encounter_id AND visit.case_id=json_extract(NEW.snapshot_json,'$.subjectId'))
      END,0);
END;
CREATE TRIGGER care_plan_revision_no_update BEFORE UPDATE ON care_plan_revision
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_CARE_PLAN_REVISION'); END;
CREATE TRIGGER care_plan_revision_no_delete BEFORE DELETE ON care_plan_revision
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_CARE_PLAN_REVISION'); END;
