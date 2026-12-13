import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { patientEncounterFeedPayloadSchema } from '@clinmesh/contracts/narrow-ports'
import type { ClinicalFact, ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import { patientPackEnrollmentSchema, subjectPackBindingSchema, type AutomaticPackEvidence } from '@clinmesh/contracts/patient-pack-binding'
import { evaluatePackActivation } from '@clinmesh/core/disease-pack'
import type { DiseasePackApplicability } from '@clinmesh/contracts/disease-pack'
import type { CommandEffect } from '../../../kernel/index.ts'
import { InboundMessageProcessingError, type ActorContext, type InboundMessageHandler } from '../../../kernel/index.ts'
import type { PackVisit } from '../ports.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import type { DiseasePackRuntimeService } from './disease-pack-runtime-service.ts'
import type { PatientPackBindingService } from './patient-pack-binding-service.ts'
import type { ExternalReportIngestionService } from './external-report-ingestion-service.ts'

const reference = z.object({ reference: z.string() })
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hospitalReceipt = z.strictObject({
  fingerprint: z.string(), patientId: z.string(), outcome: z.enum(['accepted', 'duplicate', 'ignored-stale']),
})
type Source = Pick<AutomaticPackEvidence, 'kind' | 'code' | 'sourceReference' | 'sourceVersion' | 'reason'>
const clinicalResource = z.object({ subject: reference, encounter: reference, meta: z.object({ versionId: z.string() }), status: z.string().optional() })

function matchesSource(source: Source, applicability: DiseasePackApplicability) {
  const rules = applicability.autoActivateOn
  switch (source.kind) {
    case 'specialist-visit': return applicability.specialtyClinicCodes.includes(source.code)
    case 'hospital-enrollment': return rules.hospitalEnrollmentTags.includes(source.code)
    case 'confirmed-diagnosis': return rules.confirmedDiagnosisCodePrefixes.some(prefix => source.code.startsWith(prefix))
    case 'performed-procedure': return rules.completedProcedureCodePrefixes.some(prefix => source.code.startsWith(prefix))
  }
}

function bindingEffect(row: { bindingId: string; revision: number }): CommandEffect {
  return { kind: row.revision === 1 ? 'created' : 'updated', reference: `PatientPackBinding/${row.bindingId}`, versionId: String(row.revision) }
}

export class PackSelection {
  constructor(readonly bindings: PatientPackBindingService, readonly packs: DiseasePackRuntimeService,
    readonly resolvePatient: ExternalReportIngestionService['resolveFeedPatient'],
    readonly visitType: (context: ActorContext, id: string) => { code: string; version: number } | undefined) {}

  private clinicalSource(context: ActorContext, visit: PackVisit, encounterId: string, fact: ClinicalFact) {
    const { recordType, recordId, recordVersion } = fact.provenance
    if (!fact.eligibleForScoringAndRedLine || fact.presence !== 'present' || fact.institutionScope !== 'local'
      || fact.relation.supersededByFactId !== null || fact.sourceContext?.encounterId !== encounterId
      || (recordType !== 'Condition' && recordType !== 'Procedure')) return
    const resource = clinicalResource.safeParse(this.bindings.options.fhir.tryRead(context, recordType, recordId)).data
    if (!resource || resource.meta?.versionId !== recordVersion || resource.subject?.reference !== `Patient/${visit.patientId}`
      || resource.encounter?.reference !== `Encounter/${encounterId}`) return
    if (recordType === 'Condition' && (fact.category !== 'diagnosis' || fact.verificationStatus !== 'confirmed'
      || fact.sourceContext.clinicalStatus !== 'active')) return
    if (recordType === 'Procedure' && (fact.category !== 'procedure' || resource.status !== 'completed')) return
    return {
      kind: recordType === 'Condition' ? 'confirmed-diagnosis' as const : 'performed-procedure' as const,
      code: fact.itemCode.code, sourceReference: `${recordType}/${recordId}`, sourceVersion: recordVersion,
      reason: recordType === 'Condition' ? '本次就诊已确认诊断' : '本次就诊已完成专科操作',
    }
  }

  clinicalEvidenceCurrent(context: ActorContext, visit: PackVisit, ledger: ClinicalFactLedger, evidence: AutomaticPackEvidence) {
    const { resolved } = this.packs.selectionScope(context, visit)
    const encounterId = 'encounterId' in resolved ? resolved.encounterId : visit.id
    return ledger.facts.some(fact => {
      if (`${fact.provenance.recordType}/${fact.provenance.recordId}` !== evidence.sourceReference) return false
      const source = this.clinicalSource(context, visit, encounterId, fact)
      return source?.kind === evidence.kind && source.code === evidence.code && source.sourceVersion === evidence.sourceVersion
    })
  }

  #ordinaryPatientFeed: InboundMessageHandler | undefined

  readonly registerOrdinaryPatientFeed = (handler: InboundMessageHandler) => {
    this.#ordinaryPatientFeed = handler
    return () => {
      if (this.#ordinaryPatientFeed === handler) this.#ordinaryPatientFeed = undefined
    }
  }

  readonly ingest: InboundMessageHandler = handler => {
    const payload = patientEncounterFeedPayloadSchema.parse(handler.payload)
    const declaration = payload.hospitalEnrollment
    if (!declaration) return this.#ordinaryPatientFeed?.(handler) ?? { outcome: 'use-default' }
    const context = handler.systemActor
    const { fhir, outpatient, inpatient, commands, now, repository } = this.bindings.options
    const { externalPatientId, externalEncounterId, patientIdentifierSystem } = payload
    const unmatched = { outcome: 'dead-letter', failureKind: 'patient-unmatched', failureSummary: '无法唯一匹配医院入组患者及就诊' } as const
    if (!externalEncounterId || payload.sourceSystem !== handler.sourceSystem) return unmatched
    const patientId = this.resolvePatient(context, handler.sourceSystem, externalPatientId, patientIdentifierSystem)
    const encounter = z.object({ subject: reference, status: z.string() }).safeParse(fhir.tryRead(context, 'Encounter', externalEncounterId)).data
    if (!patientId || !encounter || encounter.subject.reference !== `Patient/${patientId}`) return unmatched
    const outpatientVisit = outpatient()?.listPatientOutpatientEncounters(context, patientId).find(row => row.encounter_id === externalEncounterId)
    const admission = inpatient()?.resolveInpatientSubject(context, externalEncounterId)
    const visit: PackVisit | undefined = outpatientVisit ? { patientId, kind: 'outpatient', id: outpatientVisit.case_id }
      : admission?.patientId === patientId ? { patientId, kind: 'inpatient', id: admission.admissionId } : undefined
    if (!visit || (payload.encounterClass && payload.encounterClass !== visit.kind)) return unmatched
    const { scope } = this.packs.selectionScope(context, visit)
    if (payload.departmentCode && payload.departmentCode !== scope.departmentCode) return unmatched
    const sourceReference = `HospitalEnrollment/${digest([handler.sourceSystem, declaration.sourceRecordId])}`
    const fingerprint = digest([patientId, visit.kind, visit.id, declaration])
    const sourceVersion = String(declaration.sourceVersion)
    const response = handler.executeAsSystem<z.infer<typeof hospitalReceipt>>({ dataSchema: hospitalReceipt }, () => {
      const previous = commands.latestPatientFeedRevision(context, sourceReference)
      if (previous && previous.patientId !== patientId) throw new InboundMessageProcessingError(unmatched.failureKind, unmatched.failureSummary)
      if (previous && previous.sourceVersion >= declaration.sourceVersion) {
        if (previous.sourceVersion === declaration.sourceVersion && previous.fingerprint !== fingerprint) {
          throw new InboundMessageProcessingError('idempotency-conflict', '医院入组同版本内容冲突')
        }
        return { data: { patientId, fingerprint, outcome: previous.sourceVersion === declaration.sourceVersion ? 'duplicate' : 'ignored-stale' }, effects: [] }
      }
      if (declaration.status === 'active' && (['cancelled', 'entered-in-error', 'completed', 'discharged', 'planned'].includes(encounter.status)
        || ['encounter-cancelled', 'encounter-discharged', 'discharge-summary-snapshot', 'patient-merged'].includes(payload.eventType)
        || (payload.encounterStatus && payload.encounterStatus !== 'in-progress'))) {
        throw new InboundMessageProcessingError(unmatched.failureKind, unmatched.failureSummary)
      }
      if (Date.parse(declaration.effectiveAt) > Date.parse(now(context))) throw new InboundMessageProcessingError('unsupported-status', '医院入组尚未生效')
      const effects: CommandEffect[] = [{ kind: previous ? 'updated' : 'created', reference: sourceReference, versionId: sourceVersion }]
      if (declaration.status === 'active') {
        effects.push(...this.select(context, visit, { kind: 'hospital-enrollment', code: declaration.tag, sourceReference, sourceVersion, reason: '医院专病入组' }))
      } else {
        for (const row of this.bindings.listLocked(context, { subjectKind: visit.kind, subjectId: visit.id }, patientId)) {
          if (row.status !== 'adopted' || !row.evidence.some(item => item.kind === 'hospital-enrollment' && item.sourceReference === sourceReference)) continue
          const updated = subjectPackBindingSchema.parse({ ...row, revision: row.revision + 1, updatedByActorId: context.actorId, updatedAt: new Date(now(context)).toISOString(),
            review: { reason: declaration.status === 'revoked' ? 'hospital-revoked' : 'hospital-expired', sourceReference, sourceVersion } })
          repository.saveSubject(context, updated)
          effects.push(bindingEffect(updated))
        }
      }
      return { data: { patientId, fingerprint, outcome: 'accepted' }, effects }
    })
    return response.data.outcome === 'accepted' ? { outcome: 'accepted', effects: response.effects } : { outcome: response.data.outcome }
  }

  factsChanged(context: ActorContext, visit: PackVisit) {
    return this.select(context, visit)
  }

  visitCreated(context: ActorContext, visit: PackVisit) {
    const registration = visit.kind === 'outpatient' ? this.bindings.options.outpatient()?.resolveOutpatientSubject(context, visit.id) : undefined
    const type = registration?.visitTypeId && this.visitType(context, registration.visitTypeId)
    if (!type || !registration?.registrationId) return []
    return this.select(context, visit, {
      kind: 'specialist-visit', code: type.code, sourceReference: `Registration/${registration.registrationId}`, sourceVersion: String(type.version), reason: '登记专病门诊号别',
    })
  }

  private select(context: ActorContext, visit: PackVisit, declaredSource?: Source) {
    const effects: CommandEffect[] = []
    const { repository, factLedger } = this.bindings.options
    if (!repository.database.driver.inTransaction) throw new Error('选包必须参与业务写事务')
    const { patientId, scope, resolved } = this.packs.selectionScope(context, visit)
    if (visit.patientId !== patientId) throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '主体与患者不匹配', 422)
    const encounterId = 'encounterId' in resolved ? resolved.encounterId : visit.id
    const now = new Date(this.bindings.options.now(context)).toISOString()
    const ledger = factLedger.buildInternalLedger(context, visit, { asOf: now })
    const sources = declaredSource ? [declaredSource] : ledger.facts.flatMap(fact => this.clinicalSource(context, visit, encounterId, fact) ?? [])
    const key = { subjectKind: visit.kind, subjectId: visit.id, patientId }
    const locked = this.bindings.listLocked(context, key, patientId)
    const enrollments = this.bindings.listEnrollments(context, patientId)
    for (const effective of this.packs.listEnabledEffectivePacks(context, scope)) {
      const { id: packId, version: packVersion, applicability } = effective.pack.manifest
      const prior = enrollments.find(row => row.packId === packId)
      const previous = locked.find(row => row.packId === packId)
      if (prior?.status === 'exited' || (previous && (previous.sourceKind !== 'trigger-suggestion' || previous.packVersion !== packVersion))) continue
      if (!applicability || (applicability.departmentCodes.length && !applicability.departmentCodes.includes(scope.departmentCode))) continue
      const source = sources.find(item => matchesSource(item, applicability))
      if (!source || evaluatePackActivation(effective, ledger, { asOf: now, vocabulary: this.packs.resolvePackVocabularyForContext(context, effective) }).activationStatus === 'inapplicable') continue
      const evidence: AutomaticPackEvidence = { ...source, subjectId: visit.id, subjectKind: visit.kind, departmentCode: scope.departmentCode, packVersion, contentHash: effective.contentHash }
      const common = { patientId, packId, sourceKind: source.kind, evidence: [evidence], decisionChoices: {}, revision: 1,
        createdByActorId: context.actorId, updatedByActorId: context.actorId, createdAt: now, updatedAt: now }
      if (!prior) {
        const enrollment = patientPackEnrollmentSchema.parse({
          ...common, bindingId: uuidv7(), bindingKind: 'enrollment', status: 'active', subjectId: null, subjectKind: null, packVersion: null,
          activatedAt: now, activatedByActorId: context.actorId, exitedAt: null, exitedByActorId: null, exitReason: null,
        })
        repository.save(context, enrollment, 0)
        effects.push(bindingEffect(enrollment))
      }
      const binding = subjectPackBindingSchema.parse({
        ...common, ...key, bindingId: previous?.bindingId ?? uuidv7(), bindingKind: 'subject', status: 'adopted', packVersion,
        createdAt: previous?.createdAt ?? now, createdByActorId: previous?.createdByActorId ?? context.actorId, revision: (previous?.revision ?? 0) + 1,
      })
      const reason = this.packs.reviewStage(context, visit, binding, ledger)
      if (reason) binding.review = { reason, sourceReference: `Ledger/${visit.id}`, sourceVersion: digest(ledger.facts) }
      repository.saveSubject(context, binding)
      effects.push(bindingEffect(binding))
    }
    return effects
  }
}
