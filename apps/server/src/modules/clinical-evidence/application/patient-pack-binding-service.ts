import type { DiseasePackDeclarationReadPort, SubjectPackTransactionPort, PlanPackSignatureOwner } from '../ports.ts'
import { exitImpactResponseSchema, subjectPackWriteInputSchema, type ExitPatientPackBindingBody, type PatientPackEnrollment } from '@clinmesh/contracts/patient-pack-binding'
import type { PackBindingPlanImpactPort } from '../ports.ts'
import { readPackBindingPlanImpact } from './pack-binding-plan-impact.ts'
import { v7 as uuidv7 } from 'uuid'
import { subjectPackBindingSchema, subjectPackReadResponseSchema, subjectPackWriteResponseSchema, type SubjectPackKey, type SubjectPackWriteInput, type SubjectPackBinding, confirmPatientPackBindingResponseSchema, patientPackEnrollmentSchema, readPatientPackBindingsResponseSchema, type ConfirmPatientPackBindingBody } from '@clinmesh/contracts/patient-pack-binding'
import { resolveActorKind, type ActorContext, type CommandExecutor, type FhirRepository } from '../../../kernel/index.ts'
import type { AccessJudgmentPort, CareTeamServicePort } from '../../identity/ports.ts'
import type { ClinicalEvidenceFactLedgerPort, InpatientSubjectResolverPort, OutpatientSubjectResolverPort } from '../ports.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import { PatientPackBindingRepository } from '../infra/patient-pack-binding-repository.ts'
import type { ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'

export interface PatientPackBindingServiceOptions {
  planPatient?(context: ActorContext, id: string): string | undefined
  planImpact(): PackBindingPlanImpactPort | undefined
  declarations(): DiseasePackDeclarationReadPort
  commands: CommandExecutor
  repository: PatientPackBindingRepository
  fhir: FhirRepository
  diseasePacks: {
    enabledForVisit(context: ActorContext, subject: { id: string; kind: 'outpatient' | 'inpatient' }, packId: string): string | undefined
    reviewStage(context: ActorContext, subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string }, binding: SubjectPackBinding, ledger: ClinicalFactLedger): void
  }
  factLedger: ClinicalEvidenceFactLedgerPort
  now(context: ActorContext): string
  organizationPacks(context: ActorContext, organizationId: string): readonly { pack: { manifest: { id: string; version: string } } }[]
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

  #resolve(context: ActorContext, key: SubjectPackKey, write: boolean) {
    this.#assertDoctor(context, write)
    const { subjectKind, subjectId, patientId } = key
    const resolved = subjectKind === 'patient' ? { patientId: subjectId, writable: true }
      : subjectKind === 'care-plan' && !write ? { patientId: this.options.planPatient?.(context, subjectId), writable: false }
      : subjectKind === 'outpatient' ? this.options.outpatient()?.resolveOutpatientSubject(context, subjectId)
        : subjectKind === 'inpatient' ? this.options.inpatient()?.resolveInpatientSubject(context, subjectId) : undefined
    if (resolved?.patientId !== patientId || !this.options.fhir.exists(context, 'Patient', patientId)) {
      throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '主体与患者不匹配', 422)
    }
    const access = this.options.access()
    if (!access) throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '责任核验未就绪', 403)
    const target = { patientId, subjectKind, subjectId }
    if (!write) {
      access.assertSubjectRead(context, target)
      return
    }
    if (!resolved.writable || (subjectKind !== 'patient' && context.roleCode !== `${subjectKind}-doctor`)) {
      throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '当前岗位或就诊状态不允许修改专病采用', 403)
    }
    if (subjectKind === 'patient') return this.#assertResponsibility(context, patientId, { responsibility: { kind: subjectKind, id: subjectId } })
    access.assertSubjectWrite(context, target)
    return
  }

  assertHumanDoctor(context: ActorContext) {
    this.#assertDoctor(context, true)
  }

  listEnrollments(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, patientId: string) {
    return this.options.repository.list(context, patientId)
  }

  listLocked(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, key: Pick<SubjectPackKey, 'subjectKind' | 'subjectId'>, patientId?: string) {
    const items = this.options.repository.listSubject(context, key)
    for (const row of items) {
      if (patientId !== undefined && row.patientId !== patientId) throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '主体与患者不匹配', 422)
      this.declarationFor(row)
    }
    return items
  }

  readSubject(context: ActorContext, key: SubjectPackKey) {
    const operation = 'doctor.patient.disease-pack-binding.subject.read'
    try {
      this.#resolve(context, key, false)
      const items = this.listLocked(context, key, key.patientId)
      const result = subjectPackReadResponseSchema.parse({ ...key, items })
      this.options.commands.auditRead(context, operation, key, 'success')
      return result
    } catch (error) {
      this.options.commands.auditRead(context, operation, key, 'failed')
      throw error
    }
  }

  declarationFor(row: SubjectPackBinding) {
    const declaration = this.options.declarations().getDeclaration(row.packId, row.packVersion)
    if (!declaration) throw new DiseasePackRuntimeError('DISEASE_PACK_NOT_FOUND', '锁定版本不可用', 404)
    for (const evidence of row.evidence) {
      const hashes = 'contentHash' in evidence ? [evidence.contentHash] : evidence.kind === 'trigger-suggestion'
        ? [evidence.candidate.contentHash] : evidence.kind === 'clinician-confirm' ? evidence.suggestions?.map(item => item.candidate.contentHash) : []
      if (hashes?.some(hash => hash !== declaration.contentHash)) {
        throw new DiseasePackRuntimeError('PACK_BINDING_EVIDENCE_INVALID', '采用依据与锁定制品不匹配', 422)
      }
    }
    for (const choice of Object.values(row.decisionChoices)) {
      if (!declaration[choice.section].some(entry => entry.id === choice.declarationId)) {
        throw new DiseasePackRuntimeError('PACK_BINDING_EVIDENCE_INVALID', '选择未引用锁定包声明', 422)
      }
    }
    return declaration
  }

  writeSubject(context: ActorContext, input: SubjectPackWriteInput, action: 'adopt' | 'disable', idempotencyKey: string) {
    return this.options.commands.execute({
      context, input, operation: `doctor.patient.disease-pack-binding.${action}`, idempotencyKey,
      beforeReplay: () => this.#assertDoctor(context, true), authorize: () => this.#assertDoctor(context, true),
      expectedVersions: {}, dataSchema: subjectPackWriteResponseSchema.shape.data,
    }, () => {
      const binding = this.applySubject(context, input, action === 'adopt' ? 'adopted' : 'disabled')
      if (action === 'adopt' && (input.subjectKind === 'outpatient' || input.subjectKind === 'inpatient')) {
        const visit = { kind: input.subjectKind, id: input.subjectId, patientId: input.patientId }
        const ledger = this.options.factLedger.buildInternalLedger(context, visit, { asOf: binding.updatedAt })
        this.options.diseasePacks.reviewStage(context, visit, binding, ledger)
      }
      return { data: { binding }, effects: [{ kind: input.expectedRevision === 0 ? 'created' as const : 'updated' as const, reference: `PatientPackBinding/${binding.bindingId}`, versionId: String(binding.revision) }] }
    })
  }

  readonly adoptInTransaction: SubjectPackTransactionPort['adoptInTransaction'] = (context, input, owner, choices) => {
    if (input.subjectKind !== 'care-plan') throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '仅接受签批计划', 422)
    return this.applySubject(context, subjectPackWriteInputSchema.parse(input), 'adopted', { owner, choices })
  }

  applySubject(context: ActorContext, input: SubjectPackWriteInput, status: SubjectPackBinding['status'], options: {
    toggle?: { rows: readonly SubjectPackBinding[] }
    note?: string | null; owner?: PlanPackSignatureOwner; choices?: SubjectPackBinding['decisionChoices'] | undefined
  } = {}) {
    if (!this.options.repository.database.driver.inTransaction) throw new Error('主体采用必须在调用方事务内执行')
    this.#assertDoctor(context, true)
    const plan = input.subjectKind === 'care-plan' ? options.owner?.resolveForSignature(context, input.subjectId) : undefined
    if (plan && (plan.patientId !== input.patientId || !this.options.fhir.exists(context, 'Patient', input.patientId))) {
      throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '计划患者不匹配', 422)
    }
    const organizationId = plan ? undefined : this.#resolve(context, input, true)
    const { subjectKind, subjectId, patientId, packId, packVersion, expectedRevision } = input
    const rows = options.toggle?.rows ?? this.listLocked(context, input, patientId)
    const prior = rows.find(row => row.packId === packId)
    if ((prior?.revision ?? 0) !== expectedRevision) throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '采用修订已变化，请重新读取', 409)
    const version = prior?.packVersion ?? (plan
      ? this.options.declarations().listEnabledDeclarations(context, plan.scope).find(entry => entry.manifest.id === packId)?.manifest.version
      : subjectKind === 'outpatient' || subjectKind === 'inpatient'
        ? this.options.diseasePacks.enabledForVisit(context, { kind: subjectKind, id: subjectId }, packId)
      : organizationId && this.options.organizationPacks(context, organizationId).find(entry => entry.pack.manifest.id === packId)?.pack.manifest.version)
    if (version !== packVersion) throw new DiseasePackRuntimeError('DISEASE_PACK_NOT_FOUND', '不是当前启用或本主体锁定的版本', 404)
    const suggestions = prior?.evidence.flatMap(entry => entry.kind === 'trigger-suggestion' ? [entry]
      : entry.kind === 'clinician-confirm' ? entry.suggestions ?? [] : [])
    const now = new Date(this.options.now(context)).toISOString()
    const row = subjectPackBindingSchema.parse({
      bindingKind: 'subject', bindingId: prior?.bindingId ?? uuidv7(), subjectId, subjectKind, patientId, packId, packVersion, status,
      revision: expectedRevision + 1, decisionChoices: status === 'adopted' ? options.choices ?? prior?.decisionChoices ?? {} : {}, sourceKind: 'clinician-confirm',
      evidence: [{ kind: 'clinician-confirm', practitionerRoleId: context.practitionerRoleId, reason: input.reason, note: options.note,
        ...(suggestions?.length && { suggestions }) }],
      createdByActorId: prior?.createdByActorId ?? context.actorId, updatedByActorId: context.actorId, createdAt: prior?.createdAt ?? now, updatedAt: now,
    })
    this.declarationFor(row)
    if (rows.some(other => other.packId !== packId && Object.keys(other.decisionChoices).some(id => Object.hasOwn(row.decisionChoices, id)))) {
      throw new DiseasePackRuntimeError('PACK_BINDING_EVIDENCE_INVALID', '同一决定不能重复选择', 422)
    }
    this.options.repository.saveSubject(context, row)
    return row
  }

  read(context: ActorContext, patientId: string) {
    const operation = 'doctor.patient.disease-pack-binding.read'
    try {
      this.#assertDoctor(context)
      const access = this.options.access()
      if (access === undefined) throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '责任核验未就绪', 403)
      access.assertPatientRead(context, patientId)
      if (!this.options.fhir.exists(context, 'Patient', patientId)) throw new DiseasePackRuntimeError('PATIENT_NOT_FOUND', '患者不存在', 404)
      const items = this.options.repository.list(context, patientId).map(binding => {
        if (!binding.affectedPlans?.length) return binding
        try {
          this.#assertPatientResponsibility(context, patientId, 'read')
          this.#assertPlans(context, binding.affectedPlans)
          return binding
        } catch {
          const { affectedPlans: _hidden, ...visible } = binding
          return visible
        }
      })
      const result = readPatientPackBindingsResponseSchema.parse({ patientId, items })
      this.options.commands.auditRead(context, operation, { patientId }, 'success')
      return result
    } catch (error) {
      this.options.commands.auditRead(context, operation, { patientId }, 'failed')
      throw error
    }
  }

  #assertPatientResponsibility(context: ActorContext, patientId: string, mode: 'read' | 'write') {
    return this.#assertResponsibility(context, patientId, { responsibility: { kind: 'patient', id: patientId } }, mode === 'write')
  }

  #assertPlans(context: ActorContext, plans: NonNullable<PatientPackEnrollment['affectedPlans']>) {
    const provider = this.options.planImpact()
    if (!provider) throw new DiseasePackRuntimeError('PACK_BINDING_IMPACT_UNAVAILABLE', '无法核验完整计划范围', 503)
    try {
      for (const plan of plans) provider.assertPlanWrite(context, plan)
    } catch {
      throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '未具备全部计划的管理责任', 403)
    }
  }

  #impact(context: ActorContext, patientId: string, packId: string) {
    const impact = readPackBindingPlanImpact(this.options.planImpact(), context, { patientId, packId })
    if (impact.status === 'unavailable') throw new DiseasePackRuntimeError('PACK_BINDING_IMPACT_UNAVAILABLE', '无法核验完整计划范围', 503)
    this.#assertPlans(context, impact.plans)
    return impact
  }

  #active(context: ActorContext, patientId: string, packId: string, revision?: number) {
    const binding = this.options.repository.list(context, patientId).find(row => row.packId === packId)
    if (revision !== undefined && binding?.revision !== revision) throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '入组修订已变化，请重新读取', 409)
    if (binding?.status !== 'active') throw new DiseasePackRuntimeError('PACK_BINDING_NOT_ACTIVE', '患者未在长期管理中', 409)
    return binding
  }

  exitImpact(context: ActorContext, patientId: string, packId: string) {
    const operation = 'doctor.patient.disease-pack-binding.exit-impact.read'
    try {
      this.#assertPatientResponsibility(context, patientId, 'read')
      const { revision } = this.#active(context, patientId, packId)
      const result = exitImpactResponseSchema.parse({ patientId, packId, revision, ...this.#impact(context, patientId, packId) })
      this.options.commands.auditRead(context, operation, { patientId, packId }, 'success')
      return result
    } catch (error) {
      this.options.commands.auditRead(context, operation, { patientId, packId }, 'failed')
      throw error
    }
  }

  exit(context: ActorContext, patientId: string, body: ExitPatientPackBindingBody, idempotencyKey: string) {
    const checkedImpact = () => {
      const impact = this.#impact(context, patientId, body.packId)
      if (impact.fingerprint !== body.fingerprint) throw new DiseasePackRuntimeError('PACK_BINDING_IMPACT_CHANGED', '计划影响已变化，请重新核对', 409)
      return impact
    }
    return this.options.commands.execute({
      context, input: { patientId, ...body }, operation: 'doctor.patient.disease-pack-binding.exit', idempotencyKey, idempotencyScope: 'workspace',
      beforeReplay: () => this.#assertDoctor(context, true),
      expectedVersions: {}, dataSchema: confirmPatientPackBindingResponseSchema.shape.data,
      authorize: () => { this.#assertPatientResponsibility(context, patientId, 'write') },
      beforeCommit: () => {
        this.#assertPatientResponsibility(context, patientId, 'write')
        checkedImpact()
      },
    }, () => {
      const prior = this.#active(context, patientId, body.packId, body.expectedRevision)
      const impact = checkedImpact()
      const now = new Date(this.options.now(context)).toISOString()
      const binding = patientPackEnrollmentSchema.parse({ ...prior, status: 'exited', revision: prior.revision + 1,
        exitedByActorId: context.actorId, exitedAt: now, exitReason: body.reason, affectedPlans: impact.plans,
        updatedAt: now, updatedByActorId: context.actorId })
      this.options.repository.save(context, binding, prior.revision)
      return { data: { binding }, effects: [{ kind: 'updated' as const, reference: `PatientPackBinding/${binding.bindingId}`, versionId: String(binding.revision) }] }
    })
  }

  confirm(context: ActorContext, patientId: string, body: ConfirmPatientPackBindingBody, idempotencyKey: string) {
    let patientOrganizationId: string | undefined
    return this.options.commands.execute({
      context, input: { patientId, ...body }, operation: 'doctor.patient.disease-pack-binding.confirm', idempotencyKey, idempotencyScope: 'workspace',
      beforeReplay: () => this.#assertDoctor(context, true),
      expectedVersions: {}, dataSchema: confirmPatientPackBindingResponseSchema.shape.data,
      authorize: () => { patientOrganizationId = this.#assertResponsibility(context, patientId, body) },
    }, () => {
      const prior = this.options.repository.list(context, patientId).find(row => row.packId === body.packId)
      if ((prior?.revision ?? 0) !== body.expectedRevision) throw new DiseasePackRuntimeError('PACK_BINDING_REV_CONFLICT', '入组修订已变化，请重新读取', 409)
      const subject = body.responsibility
      const enabled = subject.kind === 'patient'
        ? patientOrganizationId !== undefined && this.options.organizationPacks(context, patientOrganizationId).some(entry => entry.pack.manifest.id === body.packId)
        : this.options.diseasePacks.enabledForVisit(context, { kind: subject.kind, id: subject.id }, body.packId) !== undefined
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
        revision: body.expectedRevision + 1, activatedAt: prior?.status === 'active' ? prior.activatedAt : now, activatedByActorId: prior?.status === 'active' ? prior.activatedByActorId : context.actorId,
        exitedAt: null, exitedByActorId: null, exitReason: null, createdByActorId: prior?.createdByActorId ?? context.actorId,
        updatedByActorId: context.actorId, createdAt: prior?.createdAt ?? now, updatedAt: now,
      })
      this.options.repository.save(context, binding, body.expectedRevision)
      return { data: { binding }, effects: [{ kind: prior === undefined ? 'created' as const : 'updated' as const, reference: `PatientPackBinding/${binding.bindingId}`, versionId: String(binding.revision) }] }
    })
  }

  #assertResponsibility(context: ActorContext, patientId: string, body: Pick<ConfirmPatientPackBindingBody, 'responsibility'>, human = true): string | undefined {
    this.#assertDoctor(context, human)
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
