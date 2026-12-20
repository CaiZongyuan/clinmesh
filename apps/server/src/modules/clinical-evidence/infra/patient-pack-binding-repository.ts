import { subjectPackBindingSchema, type SubjectPackBinding, type SubjectPackKey, patientPackEnrollmentSchema, type PatientPackEnrollment } from '@clinmesh/contracts/patient-pack-binding'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'

const storedSchema = patientPackEnrollmentSchema.omit({ evidence: true, decisionChoices: true, affectedPlans: true }).extend({ evidenceJson: z.string(), decisionChoicesJson: z.string(), affectedPlansJson: z.string().nullable() })
type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

export class PatientPackBindingRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  findEnrollmentPatient(scope: Scope, bindingId: string): string | undefined {
    const row = this.database.driver.prepare(`
      SELECT patient_id AS patientId FROM patient_pack_binding
      WHERE workspace_id=? AND epoch=? AND binding_id=? AND binding_kind='enrollment'
    `).get(scope.workspaceId, scope.epoch, bindingId)
    return z.object({ patientId: z.string() }).optional().parse(row)?.patientId
  }

  listSubject(scope: Scope, key: Pick<SubjectPackKey, 'subjectKind' | 'subjectId'>): SubjectPackBinding[] {
    return this.database.driver.prepare(`
      SELECT binding_id AS bindingId, binding_kind AS bindingKind, patient_id AS patientId, pack_id AS packId,
        subject_kind AS subjectKind, subject_id AS subjectId, pack_version AS packVersion, status,
        source_kind AS sourceKind, evidence_json AS evidenceJson, decision_choices_json AS decisionChoicesJson, revision, review_json AS reviewJson,
        created_by_actor_id AS createdByActorId, updated_by_actor_id AS updatedByActorId,
        created_at AS createdAt, updated_at AS updatedAt
      FROM patient_pack_binding WHERE workspace_id=? AND epoch=? AND binding_kind='subject' AND subject_kind=? AND subject_id=?
      ORDER BY pack_id
    `).all(scope.workspaceId, scope.epoch, key.subjectKind, key.subjectId).map(raw => {
      const { evidenceJson, decisionChoicesJson, reviewJson, ...row } = z.looseObject({ evidenceJson: z.string(), decisionChoicesJson: z.string(), reviewJson: z.string().nullable() }).parse(raw)
      return subjectPackBindingSchema.parse({ ...row, ...(reviewJson === null ? {} : { review: JSON.parse(reviewJson) as unknown }), evidence: JSON.parse(evidenceJson) as unknown, decisionChoices: JSON.parse(decisionChoicesJson) as unknown })
    })
  }

  withdrawSuggestion(scope: Scope, row: SubjectPackBinding): void {
    this.database.driver.prepare(`
      DELETE FROM patient_pack_binding WHERE workspace_id=? AND epoch=? AND binding_id=? AND revision=?
        AND binding_kind='subject' AND status='suggested' AND source_kind='trigger-suggestion'
    `).run(scope.workspaceId, scope.epoch, row.bindingId, row.revision)
  }

  saveSubject(scope: Scope, row: SubjectPackBinding, provenance: string | null = null): void {
    const result = this.database.driver.prepare(`
      INSERT INTO patient_pack_binding (workspace_id, epoch, binding_id, binding_kind, patient_id, subject_kind, subject_id,
        pack_id, pack_version, status, source_kind, evidence_json, decision_choices_json, revision,
        created_by_actor_id, updated_by_actor_id, created_at, updated_at, legacy_provenance_json, review_json)
      VALUES (?, ?, ?, 'subject', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, binding_id) DO UPDATE SET status=excluded.status, source_kind=excluded.source_kind,
        evidence_json=excluded.evidence_json, decision_choices_json=excluded.decision_choices_json, revision=excluded.revision,
        updated_by_actor_id=excluded.updated_by_actor_id, updated_at=excluded.updated_at, review_json=excluded.review_json
      WHERE binding_kind='subject' AND revision=excluded.revision-1 AND pack_version=excluded.pack_version
    `).run(scope.workspaceId, scope.epoch, row.bindingId, row.patientId, row.subjectKind, row.subjectId,
      row.packId, row.packVersion, row.status, row.sourceKind, JSON.stringify(row.evidence), JSON.stringify(row.decisionChoices), row.revision,
      row.createdByActorId, row.updatedByActorId, row.createdAt, row.updatedAt, provenance, row.review ? JSON.stringify(row.review) : null)
    if (result.changes !== 1) throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '采用修订已变化，请重新读取', 409)
  }

  list(scope: Scope, patientId: string): PatientPackEnrollment[] {
    return this.database.driver.prepare(`
      SELECT binding_id AS bindingId, binding_kind AS bindingKind, patient_id AS patientId, pack_id AS packId,
        subject_kind AS subjectKind, subject_id AS subjectId, pack_version AS packVersion, status,
        source_kind AS sourceKind, evidence_json AS evidenceJson, decision_choices_json AS decisionChoicesJson, revision,
        activated_at AS activatedAt, activated_by_actor_id AS activatedByActorId,
        exited_at AS exitedAt, exited_by_actor_id AS exitedByActorId, exit_reason AS exitReason, affected_plans_json AS affectedPlansJson,
        created_by_actor_id AS createdByActorId, updated_by_actor_id AS updatedByActorId,
        created_at AS createdAt, updated_at AS updatedAt
      FROM patient_pack_binding WHERE workspace_id=? AND epoch=? AND patient_id=? AND binding_kind='enrollment'
      ORDER BY pack_id, binding_id
    `).all(scope.workspaceId, scope.epoch, patientId).map(raw => {
      const { evidenceJson, decisionChoicesJson, affectedPlansJson, ...row } = storedSchema.parse(raw)
      const binding = patientPackEnrollmentSchema.parse({ ...row, evidence: JSON.parse(evidenceJson) as unknown, decisionChoices: JSON.parse(decisionChoicesJson) as unknown,
        ...(affectedPlansJson === null ? {} : { affectedPlans: JSON.parse(affectedPlansJson) as unknown }) })
      if ((binding.status !== 'suggested' && binding.sourceKind === 'trigger-suggestion')
        || !binding.evidence.some(entry => entry.kind === binding.sourceKind)
        || binding.evidence.some(entry => entry.kind === 'trigger-suggestion' && (entry.candidate.packId !== binding.packId
          || (entry.candidate.evaluation.subject !== null && entry.candidate.evaluation.subject.patientId !== binding.patientId)))) {
        throw new DiseasePackRuntimeError('PACK_BINDING_EVIDENCE_INVALID', '入组出处与患者或专病包不匹配', 422)
      }
      return binding
    })
  }

  save(scope: Scope, binding: PatientPackEnrollment, expectedRevision: number): void {
    if (expectedRevision === 0) {
      this.database.driver.prepare(`
        INSERT INTO patient_pack_binding (workspace_id, epoch, binding_id, binding_kind, patient_id, pack_id, status,
          source_kind, evidence_json, revision, activated_at, activated_by_actor_id,
          created_by_actor_id, updated_by_actor_id, created_at, updated_at)
        VALUES (?, ?, ?, 'enrollment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(scope.workspaceId, scope.epoch, binding.bindingId, binding.patientId, binding.packId, binding.status,
        binding.sourceKind, JSON.stringify(binding.evidence), binding.revision, binding.activatedAt, binding.activatedByActorId,
        binding.createdByActorId, binding.updatedByActorId, binding.createdAt, binding.updatedAt)
    } else {
      const result = this.database.driver.prepare(`
        UPDATE patient_pack_binding SET status=?, source_kind=?, evidence_json=?, revision=?, activated_at=?, activated_by_actor_id=?, updated_by_actor_id=?, updated_at=?,
          exited_at=?, exited_by_actor_id=?, exit_reason=?, affected_plans_json=?
        WHERE workspace_id=? AND epoch=? AND binding_id=? AND revision=? AND binding_kind='enrollment'
      `).run(binding.status, binding.sourceKind, JSON.stringify(binding.evidence), binding.revision, binding.activatedAt,
        binding.activatedByActorId, binding.updatedByActorId, binding.updatedAt, binding.exitedAt, binding.exitedByActorId, binding.exitReason,
        binding.affectedPlans === undefined ? null : JSON.stringify(binding.affectedPlans), scope.workspaceId, scope.epoch, binding.bindingId, expectedRevision)
      if (result.changes !== 1) throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '入组修订已变化，请重新读取', 409)
    }
  }
}
