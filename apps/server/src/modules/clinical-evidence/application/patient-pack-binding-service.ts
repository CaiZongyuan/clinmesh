import { v7 as uuidv7 } from 'uuid'
import { confirmPatientPackBindingBodySchema, confirmPatientPackBindingResponseSchema, patientPackEnrollmentSchema, readPatientPackBindingsResponseSchema, type ConfirmPatientPackBindingBody } from '@clinmesh/contracts/patient-pack-binding'
import { resolveActorKind, type ActorContext, type CommandExecutor, type FhirRepository } from '../../../kernel/index.ts'
import type { AccessJudgmentPort, CareTeamServicePort } from '../../identity/ports.ts'
import type { ClinicalEvidenceFactLedgerPort, ClinicalEvidenceDiseasePackRuntimePort, InpatientSubjectResolverPort, OutpatientSubjectResolverPort } from '../ports.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import { PatientPackBindingRepository } from '../infra/patient-pack-binding-repository.ts'

export interface PatientPackBindingServiceOptions {
  commands: CommandExecutor
  repository: PatientPackBindingRepository
  fhir: FhirRepository
  diseasePacks: ClinicalEvidenceDiseasePackRuntimePort
  factLedger: ClinicalEvidenceFactLedgerPort
  now(context: ActorContext): string
  patientScopeHasPack(context: ActorContext, organizationId: string, packId: string): boolean
  access(): AccessJudgmentPort | undefined
  careTeam(): CareTeamServicePort | undefined
  outpatient(): OutpatientSubjectResolverPort | undefined
  inpatient(): InpatientSubjectResolverPort | undefined
}

export class PatientPackBindingService {
  constructor(readonly options: PatientPackBindingServiceOptions) {}

  #assertDoctor(context: ActorContext, write = false): void {
    if (!['outpatient-doctor', 'inpatient-doctor'].includes(context.roleCode)
      || (write && (resolveActorKind(context) !== 'human' || context.practitionerRoleId === undefined || context.practitionerId === undefined))) {
      throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '长期入组确认仅允许当前责任人类医生', 403)
    }
  }

  read(context: ActorContext, patientId: string) {
    const operation = 'doctor.patient.disease-pack-binding.read'
    try {
      this.#assertDoctor(context)
      const access = this.options.access()
      if (access === undefined) throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '责任核验未就绪', 403)
      access.assertPatientRead(context, patientId)
      if (!this.options.fhir.exists(context, 'Patient', patientId)) throw new DiseasePackRuntimeError('PATIENT_NOT_FOUND', '患者不存在', 404)
      const result = readPatientPackBindingsResponseSchema.parse({ patientId, items: this.options.repository.list(context, patientId) })
      this.options.commands.auditRead(context, operation, { patientId }, 'success')
      return result
    } catch (error) {
      this.options.commands.auditRead(context, operation, { patientId }, 'failed')
      throw error
    }
  }

  confirm(context: ActorContext, patientId: string, rawBody: ConfirmPatientPackBindingBody, idempotencyKey: string) {
    const body = confirmPatientPackBindingBodySchema.parse(rawBody)
    let patientOrganizationId: string | undefined
    return this.options.commands.execute({
      context, input: { patientId, ...body }, operation: 'doctor.patient.disease-pack-binding.confirm', idempotencyKey, idempotencyScope: 'workspace',
      beforeReplay: () => this.#assertDoctor(context, true),
      expectedVersions: {}, dataSchema: confirmPatientPackBindingResponseSchema.shape.data,
      authorize: () => { patientOrganizationId = this.#assertResponsibility(context, patientId, body) },
    }, () => {
      const prior = this.options.repository.list(context, patientId).find(row => row.packId === body.packId)
      if ((prior?.revision ?? 0) !== body.expectedRevision) throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '入组修订已变化，请重新读取', 409)
      if (prior?.status === 'exited') throw new DiseasePackRuntimeError('PACK_BINDING_REENROLLMENT_NOT_ALLOWED', '本入口不支持重新入组', 409)
      const subject = body.responsibility
      const enabled = subject.kind === 'patient'
        ? patientOrganizationId !== undefined && this.options.patientScopeHasPack(context, patientOrganizationId, body.packId)
        : this.options.diseasePacks.registryForSubject?.(context, { kind: subject.kind, id: subject.id }).hasPack(body.packId) === true
      if (!enabled) throw new DiseasePackRuntimeError('DISEASE_PACK_NOT_FOUND', '责任主体范围内未启用此专病包', 404)
      const now = new Date(this.options.now(context)).toISOString()
      const references = body.evidence.filter(entry => entry.kind === 'clinical-fact')
      if (references.length > 0) {
        const ledger = this.options.factLedger.buildInternalLedger(context, { ...subject, patientId }, { asOf: now })
        for (const reference of references) {
          const fact = ledger.facts.find(fact => fact.factId === reference.factId)
          if (fact === undefined || !fact.eligibleForScoringAndRedLine || fact.presence !== 'present'
            || `${fact.provenance.recordType}/${fact.provenance.recordId}` !== reference.sourceReference
            || fact.provenance.recordVersion !== reference.sourceVersion) {
            throw new DiseasePackRuntimeError('PACK_BINDING_EVIDENCE_INVALID', '依据事实不存在、未核验或来源版本已变化', 422)
          }
        }
      }
      const binding = patientPackEnrollmentSchema.parse({
        bindingId: prior?.bindingId ?? uuidv7(), bindingKind: 'enrollment', patientId, packId: body.packId,
        subjectKind: null, subjectId: null, packVersion: null, decisionChoices: {}, status: 'active', sourceKind: 'clinician-confirm',
        evidence: [...(prior?.evidence.filter(entry => entry.kind !== 'clinician-confirm') ?? []), { kind: 'clinician-confirm', responsibility: subject, practitionerRoleId: context.practitionerRoleId!, reason: body.reason, basis: body.evidence }],
        revision: body.expectedRevision + 1, activatedAt: prior?.activatedAt ?? now, activatedByActorId: prior?.activatedByActorId ?? context.actorId,
        exitedAt: null, exitedByActorId: null, exitReason: null, createdByActorId: prior?.createdByActorId ?? context.actorId,
        updatedByActorId: context.actorId, createdAt: prior?.createdAt ?? now, updatedAt: now,
      })
      this.options.repository.save(context, binding, body.expectedRevision)
      return { data: { binding }, effects: [{ kind: prior === undefined ? 'created' as const : 'updated' as const, reference: `PatientPackBinding/${binding.bindingId}`, versionId: String(binding.revision) }] }
    })
  }

  #assertResponsibility(context: ActorContext, patientId: string, body: ConfirmPatientPackBindingBody): string | undefined {
    this.#assertDoctor(context, true)
    const subject = body.responsibility
    const resolved = subject.kind === 'patient' ? subject.id
      : subject.kind === 'outpatient' ? this.options.outpatient()?.resolveOutpatientSubject(context, subject.id)?.patientId
        : this.options.inpatient()?.resolveInpatientSubject(context, subject.id)?.patientId
    if (resolved !== patientId || !this.options.fhir.exists(context, 'Patient', patientId)) {
      throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '责任主体与患者不匹配', 422)
    }
    const access = this.options.access()
    if (access === undefined) throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '责任核验未就绪', 403)
    access.assertSubjectWrite(context, { subjectKind: subject.kind, subjectId: subject.id, patientId })
    if (subject.kind === 'patient') {
      const assignments = this.options.careTeam()?.listAssignments(context, { subjectKind: 'patient', subjectId: patientId, status: 'active' }).assignments
      const assignment = assignments?.find(row => row.patientId === patientId && row.practitionerRoleId === context.practitionerRoleId && row.teamRole !== 'unit-pool' && row.teamRole !== 'followup-nurse')
      if (assignment === undefined) {
        throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '未建立当前患者责任，不得以患者可读或其他就诊责任代替', 403)
      }
      return assignment.organizationId
    }
    return undefined
  }
}
