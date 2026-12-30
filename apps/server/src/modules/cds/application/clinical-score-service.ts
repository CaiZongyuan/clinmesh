import {
  bedsideQuestionnaireStateSchema,
  clinicalRiskAssessmentFieldsInputSchema,
  outpatientRiskAssessmentResponseSchema,
  type BedsideQuestionnaireItemState,
  type BedsidePackMissing,
  type BedsideQuestionnaireState,
  type BedsideQuestionnaireValueInput,
  type ClinicalRiskAssessmentFieldsInput,
  type ClinicalRiskAssessmentRecord,
  type ClinicalRiskAssessmentValues,
  type ClinicalScoreBundle,
  type ClinicalScoreSourceReference,
  type ClinicalScoreVitalSummary,
  type EffectiveStSegmentDeviation,
  type InpatientBedsideQuestionnaireRecordInput,
  type InpatientRiskAssessmentInput,
  type InpatientVitalSignsInput,
  type InpatientVitalSignsRecord,
  type OutpatientBedsideQuestionnaireRecordInput,
  type OutpatientRiskAssessmentInput,
} from '@clinmesh/contracts/clinical-scores'
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  guidelineSourceIdSchema,
  type GuidelineTopicBundle,
  type GuidelineTopicId,
} from '@clinmesh/contracts/guideline-topics'
import { inpatientFullClinicalResponseSchema } from '@clinmesh/contracts/inpatient-clinical'
import { investigationResultContentSchema } from '@clinmesh/contracts/scenario'
import { isAtOrBeforeCutoff, parseIsoTimestampMs, resolveCutoffTimestampMs, toShanghaiCalendarDate } from '@clinmesh/core/as-of-cutoff'
import { LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS, normalizeBedsideItemCode, transcribeBedsideQuestionnaireFacts } from '@clinmesh/core/clinical-fact-ledger'
import { PUBLIC_CONCEPT_VOCABULARY, resolvePharmacologyClassesFromVocabulary } from '@clinmesh/core/concept-vocabulary'
import {
  calculateCkdEpi2021Egfr,
  evaluateClinicalScores,
  type ClinicalScoreObjectiveFacts,
} from '@clinmesh/core/clinical-scores'
import {
  clinicalScoreDiagnosisCodes, clinicalScoreLabCode, clinicalScorePresentation, matchesCoronaryStent, matchesCoronaryRevascularization, evaluateTroponinElevation,
  isReportedRiskInSubjectScope, qualifiesClinicalScoreMeasurement,
} from '@clinmesh/core/clinical-score-input-rules'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  CommandExecutor,
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
  type CommandTransaction,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import {
  ANTIHYPERTENSIVE_TEXT_PATTERN,
  EMPTY_RISK_VALUES,
  LIPID_LOWERING_TEXT_PATTERN,
  LIPID_WASHOUT_MS,
  PURE_ANTIHYPERTENSIVE_TEXT_PATTERN,
  RISK_ASSESSMENT_SYSTEM,
  buildRiskObservationComponents,
  buildVitalObservationComponents,
  businessDate,
  completedAgeYears,
  countClusteredEventDays,
  extractEncounterEndIso,
  extractEncounterStartIso,
  findLatestSameSpecimenTcHdlPair,
  hasPositiveStDeviationText,
  hasPositiveStElevationText,
  isExplicitNormalStLead,
  mergeQuestionnaireAnswersIntoLegacyFields,
  mergeRiskValues,
  riskFieldsToQuestionnaireAnswers,
  normalizeCutoffIso,
  parseResourceTimestampMs,
  resolveMedicationBoundsDurationMs,
  resolvePatientGuidelinePopulation,
} from '../domain/clinical-score-helpers.ts'
import type { CdsRepository } from '../infra/cds-repository.ts'
import {
  CdsDomainError,
  type CdsClinicalDataPort,
  type CdsDiseasePackRuntimePort,
  type CdsFactLedgerPort,
  type CdsGuidelineCorpusPort,
  type CdsGuidelinePdfStorePort,
  type CdsInpatientDataPort,
  type CdsMedicationCatalogPort,
  type CdsOutpatientDataPort,
} from '../ports.ts'
import {
  attachGuidelinePdfAvailability,
  buildSynchronousTopicBundle,
} from './guideline-topic-service.ts'

export { buildVitalObservationComponents }

const codingItemSchema = z.object({
  code: z.string().optional(),
  display: z.string().optional(),
  system: z.string().optional(),
}).loose()

const observationResourceSchema = z.object({
  category: z.array(z.object({
    coding: z.array(codingItemSchema).optional(),
  }).loose()).optional(),
  code: z.object({
    coding: z.array(codingItemSchema).optional(),
    text: z.string().optional(),
  }).loose().optional(),
  effectiveDateTime: z.string().optional(),
  encounter: z.object({ reference: z.string().optional() }).loose().optional(),
  id: z.string().min(1),
  interpretation: z.array(z.object({
    coding: z.array(codingItemSchema).optional(),
    text: z.string().optional(),
  }).loose()).optional(),
  meta: z.object({ versionId: z.string().optional() }).loose().optional(),
  referenceRange: z.array(z.object({
    high: z.object({ value: z.number().finite().optional() }).loose().optional(),
    low: z.object({ value: z.number().finite().optional() }).loose().optional(),
  }).loose()).optional(),
  specimen: z.object({ reference: z.string().optional() }).loose().optional(),
  status: z.string().optional(),
  valueBoolean: z.boolean().optional(),
  valueCodeableConcept: z.object({
    coding: z.array(codingItemSchema).optional(),
    text: z.string().optional(),
  }).loose().optional(),
  valueQuantity: z.object({
    code: z.string().optional(),
    unit: z.string().optional(),
    value: z.number().finite().optional(),
  }).loose().optional(),
  valueString: z.string().optional(),
}).loose()

const diagnosticReportResourceSchema = z.object({
  effectiveDateTime: z.string().optional(),
  id: z.string().min(1),
  issued: z.string().optional(),
  meta: z.object({ versionId: z.string().optional() }).loose().optional(),
  result: z.array(z.object({ reference: z.string().optional() }).loose()).optional(),
  status: z.string().optional(),
}).loose()

const conditionResourceSchema = z.object({
  clinicalStatus: z.object({ coding: z.array(codingItemSchema).optional() }).loose().optional(),
  code: z.object({ coding: z.array(codingItemSchema).optional(), text: z.string().optional() }).loose().optional(),
  encounter: z.object({ reference: z.string().optional() }).loose().optional(),
  id: z.string().min(1),
  identifier: z.array(z.object({ system: z.string().optional(), value: z.string().optional() }).loose()).optional(),
  meta: z.object({ versionId: z.string().optional() }).loose().optional(),
  onsetDateTime: z.string().optional(),
  onsetPeriod: z.object({ start: z.string().optional() }).loose().optional(),
  recordedDate: z.string().optional(),
  verificationStatus: z.object({ coding: z.array(codingItemSchema).optional() }).loose().optional(),
}).loose()

const procedureResourceSchema = z.object({
  code: z.object({ coding: z.array(codingItemSchema).optional(), text: z.string().optional() }).loose().optional(),
  encounter: z.object({ reference: z.string().optional() }).loose().optional(),
  id: z.string().min(1),
  meta: z.object({ versionId: z.string().optional() }).loose().optional(),
  performedDateTime: z.string().optional(),
  performedPeriod: z.object({ start: z.string().optional() }).loose().optional(),
  status: z.string().optional(),
}).loose()

const durationQuantitySchema = z.object({
  code: z.string().optional(),
  unit: z.string().optional(),
  value: z.number().finite().positive().optional(),
}).loose()

const medicationAdministrationResourceSchema = z.object({
  effectiveDateTime: z.string().optional(),
  effectivePeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
  occurenceDateTime: z.string().optional(),
  occurencePeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
  occurrenceDateTime: z.string().optional(),
  occurrencePeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
  recorded: z.string().optional(),
  status: z.string().optional(),
}).loose()

const medicationDispenseResourceSchema = z.object({
  daysSupply: durationQuantitySchema.optional(),
  status: z.string().optional(),
  whenHandedOver: z.string().optional(),
  whenPrepared: z.string().optional(),
}).loose()

const medicationRequestResourceSchema = z.object({
  authoredOn: z.string().optional(),
  dispenseRequest: z.object({
    expectedSupplyDuration: durationQuantitySchema.optional(),
    validityPeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
  }).loose().optional(),
  dosageInstruction: z.array(z.object({
    timing: z.object({
      repeat: z.object({
        boundsDuration: durationQuantitySchema.optional(),
        boundsPeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
      }).loose().optional(),
    }).loose().optional(),
  }).loose()).optional(),
  effectiveDosePeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
  encounter: z.object({ reference: z.string().optional() }).loose().optional(),
  id: z.string().min(1),
  medication: z.object({
    concept: z.object({ coding: z.array(codingItemSchema).optional(), text: z.string().optional() }).loose().optional(),
    reference: z.object({ display: z.string().optional(), reference: z.string().optional() }).loose().optional(),
  }).loose().optional(),
  meta: z.object({ versionId: z.string().optional() }).loose().optional(),
  reason: z.array(z.object({
    concept: z.object({ coding: z.array(codingItemSchema).optional(), text: z.string().optional() }).loose().optional(),
    reference: z.object({ reference: z.string().optional() }).loose().optional(),
  }).loose()).optional(),
  status: z.string().optional(),
  statusChanged: z.string().optional(),
}).loose()

export interface ClinicalScoreServiceOptions {
  readonly clinicalData: CdsClinicalDataPort
  readonly commands: CommandExecutor
  readonly diseasePacks?: CdsDiseasePackRuntimePort | undefined
  readonly factLedger?: CdsFactLedgerPort | undefined
  readonly fhir: FhirRepository
  readonly guidelinePdfStore?: CdsGuidelinePdfStorePort | undefined
  readonly guidelines?: CdsGuidelineCorpusPort | undefined
  readonly inpatientData?: CdsInpatientDataPort | undefined
  readonly medicationCatalog: CdsMedicationCatalogPort
  readonly outpatientData: CdsOutpatientDataPort
  readonly repository: CdsRepository
}

export class ClinicalScoreService {
  readonly #clinicalData: CdsClinicalDataPort
  readonly #commands: CommandExecutor
  #diseasePacks: CdsDiseasePackRuntimePort | undefined
  readonly #factLedger: CdsFactLedgerPort | undefined
  readonly #fhir: FhirRepository
  readonly #guidelinePdfStore: CdsGuidelinePdfStorePort | undefined
  readonly #guidelines: CdsGuidelineCorpusPort | undefined
  #inpatientData: CdsInpatientDataPort | undefined
  readonly #medicationCatalog: CdsMedicationCatalogPort
  readonly #outpatientData: CdsOutpatientDataPort
  readonly #repository: CdsRepository

  constructor(options: ClinicalScoreServiceOptions) {
    this.#clinicalData = options.clinicalData
    this.#commands = options.commands
    this.#diseasePacks = options.diseasePacks
    this.#factLedger = options.factLedger
    this.#fhir = options.fhir
    this.#guidelinePdfStore = options.guidelinePdfStore
    this.#guidelines = options.guidelines
    this.#inpatientData = options.inpatientData
    this.#medicationCatalog = options.medicationCatalog
    this.#outpatientData = options.outpatientData
    this.#repository = options.repository
  }

  attachInpatientData(inpatientData: CdsInpatientDataPort): void {
    this.#inpatientData = inpatientData
  }

  #outpatientConflict(message: string): Error {
    return this.#outpatientData.createConflictError?.('WORKFLOW_CONFLICT', message)
      ?? new CdsDomainError('WORKFLOW_CONFLICT', message, 409)
  }

  #inpatientConflict(
    inpatient: CdsInpatientDataPort,
    code: 'INPATIENT_STATE_CONFLICT' | 'INPATIENT_VITAL_SIGNS_CONFLICT' | 'INPATIENT_RISK_ASSESSMENT_CONFLICT',
    message: string,
  ): Error {
    return inpatient.createConflictError?.(code, message)
      ?? new CdsDomainError(code, message, 409)
  }

  setDiseasePacks(diseasePacks: CdsDiseasePackRuntimePort): void {
    this.#diseasePacks = diseasePacks
  }

  initialInpatientVitalSigns(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#readInpatientVitalSignsByOrder(context, admissionId, 'ASC')
  }

  initialInpatientVitalSignsWithWeight(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#readInpatientVitalSignsByOrder(context, admissionId, 'ASC', 'weightKg')
  }

  latestInpatientVitalSigns(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#readInpatientVitalSignsByOrder(context, admissionId, 'DESC')
  }

  latestInpatientVitalSignsWithHeight(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#readInpatientVitalSignsByOrder(context, admissionId, 'DESC', 'heightCm')
  }

  latestInpatientVitalSignsWithWeight(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#readInpatientVitalSignsByOrder(context, admissionId, 'DESC', 'weightKg')
  }

  #readInpatientVitalSignsByOrder(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    direction: 'ASC' | 'DESC',
    requiredField?: 'weightKg' | 'heightCm',
    inpatient?: CdsInpatientDataPort,
  ): InpatientVitalSignsRecord | undefined {
    const reader = inpatient ?? this.#inpatientData
    if (reader !== undefined) {
      return reader.readVitalSigns(context, admissionId, direction, requiredField)
    }
    return this.#clinicalData.readInpatientVitalSigns?.(context, admissionId, direction, requiredField)
  }

  /** 已由首份已签 12 导联心电图回答、床旁不再算缺项的项目代码。 */
  satisfiedBedsideCodes(context: RepositoryContext, subjectId: string, cutoffIso?: string): string[] {
    return this.latestRiskAssessment(context, subjectId, cutoffIso).effectiveStSegmentDeviation?.source === 'ecg-report'
      ? ['st-segment-deviation']
      : []
  }

  latestRiskAssessment(
    context: RepositoryContext,
    caseId: string,
    cutoffIso?: string,
  ): ClinicalRiskAssessmentRecord {
    return this.#readRiskAssessment(context, caseId, cutoffIso).assessment
  }

  #readRiskAssessment(context: RepositoryContext, caseId: string, cutoffIso?: string) {
    const history = this.#repository.readBedsideHistory(context, caseId, cutoffIso)
    const row = history.risks.at(-1)
    const answers = history.questionnaires.at(-1)
    const revisions = [
      ...history.risks.map(risk => ({
        revisionId: risk.observationId, revisionNumber: risk.revision, recordedAt: risk.recordedAt,
        observationId: risk.observationId, observationVersion: risk.observationVersion, values: risk.values,
      })),
      ...history.questionnaires.map(questionnaire => ({
        revisionId: `questionnaire-${caseId}-rev-${questionnaire.revision}`, revisionNumber: questionnaire.revision, recordedAt: questionnaire.recordedAt,
        ...(questionnaire.changedCodes === undefined ? {} : { changedCodes: questionnaire.changedCodes }),
        ...(questionnaire.riskObservationId === undefined ? {} : { riskObservationId: questionnaire.riskObservationId, ...(questionnaire.riskWritten === undefined ? {} : { riskWritten: questionnaire.riskWritten }) }),
        extraAnswers: questionnaire.answers.map(answer => ({ code: normalizeBedsideItemCode(answer.code), ...(answer.presence === undefined ? {} : { presence: answer.presence }), value: answer.booleanValue ?? answer.numberValue ?? answer.textValue ?? null })),
      })),
    ]
    const facts = new Map(transcribeBedsideQuestionnaireFacts({ revisions }).map(fact => [fact.itemCode.code, fact]))
    const questionnaireAnswers: BedsideQuestionnaireValueInput[] = [...facts.values()].map(fact => {
      const code = fact.itemCode.code
      const value = fact.value.normalizedValue
      if (fact.presence === 'unknown') return { code, presence: 'unknown' }
      if (typeof value === 'boolean') return { code, booleanValue: value }
      if (typeof value === 'number') return { code, numberValue: value }
      return { code, textValue: typeof value === 'string' ? value : null }
    })
    const values = mergeRiskValues({ ...EMPTY_RISK_VALUES }, mergeQuestionnaireAnswersIntoLegacyFields({}, questionnaireAnswers))
    const effectiveStSegmentDeviation = this.#resolveEffectiveStDeviation(
      context,
      caseId,
      values,
      row === undefined ? null : { observationId: row.observationId, observationVersion: row.observationVersion },
      cutoffIso,
    )
    const assessment: ClinicalRiskAssessmentRecord = {
      effectiveStSegmentDeviation,
      observationId: row?.observationId ?? null,
      observationVersion: row?.observationVersion ?? null,
      provenanceId: row?.provenanceId ?? null,
      ...(row === undefined && answers === undefined ? {} : { questionnaireAnswers }),
      recordedAt: row?.recordedAt ?? null,
      recordedBy: row?.recordedBy ?? null,
      revision: Math.max(row?.revision ?? 0, answers?.revision ?? 0),
      values,
    }
    const sources = new Map([...facts].map(([code, fact]) => {
      const risk = history.risks.find(item => item.observationId === fact.provenance.recordId)
      const questionnaire = history.questionnaires.find(item => `questionnaire-${caseId}-rev-${item.revision}` === fact.provenance.recordId)
      return [code, { recordedAt: risk?.recordedAt ?? questionnaire?.recordedAt ?? null, recordedBy: risk?.recordedBy ?? questionnaire?.recordedByActorId ?? null }]
    }))
    return { assessment, sources, answerRow: answers }
  }

  recordOutpatientRiskAssessment(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    payload: OutpatientRiskAssessmentInput
  }) {
    const parsedInput = input.payload
    return this.#commands.execute({
      authorize: () => {
        this.#outpatientData.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatientData.caseByEncounter(input.context, input.encounterId)
        this.#outpatientData.assertCaseResponsibility(input.context, outpatientCase.caseId)
      },
      context: input.context,
      dataSchema: outpatientRiskAssessmentResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, ...parsedInput },
      operation: 'encounter.risk-assessment.record',
    }, transaction => {
      this.#outpatientData.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#outpatientData.caseByEncounter(input.context, input.encounterId)
      this.#outpatientData.assertCaseResponsibility(input.context, outpatientCase.caseId)
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
        throw this.#outpatientConflict('当前门诊就诊不可修改专病风险评估')
      }
      this.#outpatientData.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      this.#assertLegacyAnswerTypes(parsedInput.questionnaireAnswers)
      const now = this.#outpatientData.virtualTime(input.context)
      const previousAnswers = this.latestRiskAssessment(input.context, outpatientCase.caseId).questionnaireAnswers ?? []
      const { effects, record } = this.#persistRiskAssessment(transaction, input.context, {
        caseId: outpatientCase.caseId,
        encounterId: outpatientCase.encounterId,
        expectedRevision: parsedInput.expectedRevision,
        fields: mergeQuestionnaireAnswersIntoLegacyFields(parsedInput.fields, parsedInput.questionnaireAnswers),
        now,
        onConflict: () => {
          throw this.#outpatientConflict('专病风险评估修订号已变化，请刷新后重试')
        },
        patientId: outpatientCase.patientId,
      })
      const answers = riskFieldsToQuestionnaireAnswers(parsedInput.fields, parsedInput.questionnaireAnswers)
      this.#persistBedsideAnswersSync(input.context, {
        answers,
        previousAnswers,
        nextRevision: record.revision,
        riskWritten: true,
        now,
        patientId: outpatientCase.patientId,
        subjectId: outpatientCase.caseId,
        subjectKind: 'outpatient',
      })
      return {
        data: {
          encounterVersion: encounter.meta?.versionId ?? '1',
          riskAssessment: this.latestRiskAssessment(input.context, outpatientCase.caseId),
        },
        effects,
      }
    })
  }

  recordInpatientVitalSigns(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    input: InpatientVitalSignsInput,
    idempotencyKey: string,
  ) {
    const commands = inpatient.commands ?? this.#commands
    return commands.execute({
      authorize: () => {
        inpatient.assertRole(context, ['ward-nurse', 'inpatient-doctor'])
        inpatient.admissionBinding(context, input.admissionId)
      },
      context,
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'inpatient.vital-signs.record',
    }, transaction => {
      inpatient.assertNotArchived(context, input.admissionId)
      const admission = inpatient.readAdmissionDetail(context, input.admissionId)
      if (!['admitted', 'discharge-pending'].includes(admission.status)) {
        throw this.#inpatientConflict(inpatient, 'INPATIENT_STATE_CONFLICT', '患者当前不在床，不能录入护理生命体征')
      }
      const previous = this.#readInpatientVitalSignsByOrder(context, input.admissionId, 'DESC', undefined, inpatient)
      const currentRevision = previous?.revision ?? 0
      if (currentRevision !== input.expectedRevision) {
        throw this.#inpatientConflict(inpatient, 'INPATIENT_VITAL_SIGNS_CONFLICT', '护理生命体征修订号已变化，请刷新后重试')
      }
      const now = inpatient.virtualTime(context)
      const recordedAt = input.measuredAt ?? now
      if (input.measuredAt !== undefined) {
        const measuredMs = Date.parse(input.measuredAt)
        const nowMs = Date.parse(now)
        if (Number.isNaN(measuredMs) || measuredMs > nowMs + 60_000 || measuredMs < nowMs - 30 * 24 * 60 * 60 * 1000) {
          throw this.#inpatientConflict(
            inpatient,
            'INPATIENT_STATE_CONFLICT',
            '生命体征测量时间不得晚于当前时间或早于 30 天前',
          )
        }
      }
      const effects: CommandEffect[] = []
      const values = {
        bloodPressure: input.bloodPressure,
        ...(input.consciousness === undefined ? {} : { consciousness: input.consciousness }),
        ...(input.heightCm === undefined ? {} : { heightCm: input.heightCm }),
        ...(input.note === undefined ? {} : { note: input.note }),
        oxygenSaturationPct: input.oxygenSaturationPct,
        ...(input.oxygenSupport === undefined ? {} : { oxygenSupport: input.oxygenSupport }),
        ...(input.painNrs === undefined ? {} : { painNrs: input.painNrs }),
        pulseBpm: input.pulseBpm,
        respirationBpm: input.respirationBpm,
        ...(input.shiftCode === undefined ? {} : { shiftCode: input.shiftCode }),
        temperatureC: input.temperatureC,
        ...(input.weightKg === undefined ? {} : { weightKg: input.weightKg }),
      }
      const observation = transaction.fhir.create(context, {
        category: [{
          coding: [{
            code: 'vital-signs',
            display: 'Vital Signs',
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
          }],
        }],
        code: { text: 'Inpatient nursing vital signs' },
        component: buildVitalObservationComponents(values),
        effectiveDateTime: recordedAt,
        encounter: { reference: `Encounter/${admission.id}` },
        id: uuidv7(),
        performer: context.practitionerId === undefined ? [] : [{ reference: `Practitioner/${context.practitionerId}` }],
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: `Patient/${admission.patientId}` },
      })
      const observationVersion = observation.meta?.versionId ?? '1'
      effects.push({ kind: 'created', reference: `Observation/${observation.id}`, versionId: observationVersion })

      const provenance = transaction.fhir.createImmutable(context, {
        activity: { text: previous === undefined ? 'Inpatient nursing vital signs recording' : 'Inpatient nursing vital signs revision' },
        agent: provenanceAgents(context, 'Inpatient vital signs recorder'),
        ...(previous === undefined ? {} : { entity: [{ role: 'revision', what: { reference: `Observation/${previous.observationId}` } }] }),
        id: uuidv7(),
        recorded: now,
        resourceType: 'Provenance',
        target: [{ reference: `Observation/${observation.id}` }],
      })
      effects.push({
        kind: 'created',
        reference: `Provenance/${provenance.id}`,
        versionId: provenance.meta?.versionId ?? '1',
      })

      inpatient.insertVitalSigns(context, {
        admissionId: admission.id,
        observationId: observation.id,
        observationVersion,
        provenanceId: provenance.id,
        recordedAt,
        recordedBy: context.actorId,
        revision: currentRevision + 1,
        values,
      })
      return { data: inpatient.readFullClinical(context, admission.id), effects }
    })
  }

  recordInpatientRiskAssessment(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    input: InpatientRiskAssessmentInput,
    idempotencyKey: string,
  ) {
    const commands = inpatient.commands ?? this.#commands
    return commands.execute({
      authorize: () => {
        inpatient.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
        inpatient.admissionBinding(context, input.admissionId)
      },
      context,
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'inpatient.risk-assessment.record',
    }, transaction => {
      inpatient.assertNotArchived(context, input.admissionId)
      const admission = inpatient.readAdmissionDetail(context, input.admissionId)
      if (!['admitted', 'discharge-pending'].includes(admission.status)) {
        throw this.#inpatientConflict(inpatient, 'INPATIENT_STATE_CONFLICT', '患者当前状态不能修改住院专病风险评估')
      }
      this.#assertLegacyAnswerTypes(input.questionnaireAnswers)
      const now = inpatient.virtualTime(context)
      const previousAnswers = this.latestRiskAssessment(context, admission.id).questionnaireAnswers ?? []
      const { effects, record } = this.#persistRiskAssessment(transaction, context, {
        caseId: admission.id,
        encounterId: admission.id,
        expectedRevision: input.expectedRevision,
        fields: mergeQuestionnaireAnswersIntoLegacyFields(input.fields, input.questionnaireAnswers),
        now,
        onConflict: () => {
          throw this.#inpatientConflict(inpatient, 'INPATIENT_RISK_ASSESSMENT_CONFLICT', '专病风险评估修订号已变化，请刷新后重试')
        },
        patientId: admission.patientId,
      })
      const answers = riskFieldsToQuestionnaireAnswers(input.fields, input.questionnaireAnswers)
      this.#persistBedsideAnswersSync(context, {
        answers,
        previousAnswers,
        nextRevision: record.revision,
        riskWritten: true,
        now,
        patientId: admission.patientId,
        subjectId: admission.id,
        subjectKind: 'inpatient',
      })
      return { data: inpatient.readFullClinical(context, admission.id), effects }
    })
  }

  readOutpatientClinicalScores(context: ActorContext, caseId: string): ClinicalScoreBundle {
    let bundle: ClinicalScoreBundle
    try {
      bundle = this.outpatientSnapshot(context, caseId)
      const caseFacts = this.#outpatientData.readCaseSnapshotFacts(context, caseId)
      if (caseFacts !== undefined && this.#diseasePacks !== undefined) {
        const activeRuntime = this.#diseasePacks.activeRuntimeSummaryForSubject(
          context,
          { id: caseId, kind: 'outpatient', patientId: caseFacts.patientId },
          bundle.evaluatedAt,
        )
        if (activeRuntime.sourcePacks.length > 0) {
          bundle = {
            ...bundle,
            ...(activeRuntime.primaryPack === undefined
              ? {}
              : { packId: activeRuntime.primaryPack.packId, packVersion: activeRuntime.primaryPack.packVersion }),
            sourcePacks: [...activeRuntime.sourcePacks],
          }
        }
      }
    } catch (error) {
      try { this.#commands.auditRead(context, 'doctor.case.clinical-scores.read', { caseId }, 'failed') } catch { /* preserve original error */ }
      throw error
    }
    this.#commands.auditRead(context, 'doctor.case.clinical-scores.read', { caseId }, 'success')
    return bundle
  }

  readInpatientClinicalScores(inpatient: CdsInpatientDataPort, context: ActorContext, admissionId: string): ClinicalScoreBundle {
    const commands = inpatient.commands ?? this.#commands
    let bundle: ClinicalScoreBundle
    try {
      bundle = this.inpatientSnapshot(inpatient, context, admissionId)
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      if (this.#diseasePacks !== undefined) {
        const activeRuntime = this.#diseasePacks.activeRuntimeSummaryForSubject(
          context,
          { id: admissionId, kind: 'inpatient', patientId: binding.patientId },
          bundle.evaluatedAt,
        )
        if (activeRuntime.sourcePacks.length > 0) {
          bundle = {
            ...bundle,
            ...(activeRuntime.primaryPack === undefined
              ? {}
              : { packId: activeRuntime.primaryPack.packId, packVersion: activeRuntime.primaryPack.packVersion }),
            sourcePacks: [...activeRuntime.sourcePacks],
          }
        }
      }
    } catch (error) {
      try { commands.auditRead(context, 'inpatient.clinical-scores.read', { admissionId }, 'failed') } catch { /* preserve original error */ }
      throw error
    }
    commands.auditRead(context, 'inpatient.clinical-scores.read', { admissionId }, 'success')
    return bundle
  }

  async readOutpatientGuidelineTopics(
    context: ActorContext,
    caseId: string,
    topicId?: GuidelineTopicId,
  ): Promise<GuidelineTopicBundle> {
    const auditInput = topicId === undefined ? { caseId } : { caseId, topicId }
    let bundle: GuidelineTopicBundle
    try {
      this.#outpatientData.requireDoctorCase(context, caseId)
      if (this.#outpatientData.assertCaseReadable !== undefined) {
        this.#outpatientData.assertCaseReadable(context, caseId)
      } else {
        this.#outpatientData.assertCaseResponsibility(context, caseId)
      }
      const caseFacts = this.#outpatientData.readCaseSnapshotFacts(context, caseId)
      if (caseFacts === undefined) {
        throw this.#outpatientConflict('The outpatient case was not found')
      }
      const patient = this.#fhir.read(context, 'Patient', caseFacts.patientId)
      const rawEncounter = this.#fhir.read(context, 'Encounter', caseFacts.encounterId)
      const now = this.#outpatientData.virtualTime(context)
      const encCompleted = rawEncounter.status === 'completed'
      const referenceCutoffIso = encCompleted
        ? (extractEncounterEndIso(rawEncounter) ?? (caseFacts.visitDate ? `${caseFacts.visitDate}T23:59:59.999+08:00` : now))
        : now
      const scores = this.outpatientSnapshot(context, caseId, referenceCutoffIso, encCompleted)
      const activeRuntime = this.#diseasePacks?.activeRuntimeSummaryForSubject(
        context,
        { id: caseId, kind: 'outpatient', patientId: caseFacts.patientId },
        referenceCutoffIso,
      )
      const syncBundle = buildSynchronousTopicBundle({
        activeRuntime,
        caseId,
        clinicalData: this.#clinicalData,
        context,
        corpus: this.#guidelines,
        encounterId: caseFacts.encounterId,
        evaluatedAt: now,
        fhir: this.#fhir,
        isArchivedCutoff: encCompleted,
        patientBirthDate: typeof patient.birthDate === 'string' ? patient.birthDate : undefined,
        patientId: caseFacts.patientId,
        populationReferenceIso: encCompleted ? referenceCutoffIso : (caseFacts.visitDate ?? now),
        referenceCutoffIso,
        registry: activeRuntime?.registry,
        scores,
        topicId,
      })
      bundle = await attachGuidelinePdfAvailability(syncBundle, this.#guidelinePdfStore)
    } catch (error) {
      try { this.#commands.auditRead(context, 'doctor.case.guideline-topics.read', auditInput, 'failed') } catch { /* preserve original error */ }
      throw error
    }
    this.#commands.auditRead(context, 'doctor.case.guideline-topics.read', auditInput, 'success')
    return bundle
  }

  async readOutpatientGuidelineSourcePdf(
    context: ActorContext,
    caseId: string,
    sourceId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly sourceId: string; readonly title: string }> {
    const auditInput = { caseId, sourceId }
    try {
      if (
        (context.actorKind !== undefined && context.actorKind !== 'human')
        || context.agentGrantId !== undefined
        || (context.delegatedSessionId !== undefined && context.delegatedSessionId !== null)
        || context.systemScope !== undefined
      ) {
        throw new CdsDomainError('ROLE_NOT_ALLOWED', '仅限人类临床责任医生只读查阅指南原件 PDF', 403)
      }
      this.#outpatientData.requireDoctorCase(context, caseId)
      this.#outpatientData.assertCaseResponsibility(context, caseId)
      if (!guidelineSourceIdSchema.safeParse(sourceId).success) {
        throw new CdsDomainError('GUIDELINE_PDF_NOT_FOUND', '该指南条目的原始 PDF 不可用或未通过完整性校验', 404)
      }
      const caseFacts = this.#outpatientData.readCaseSnapshotFacts(context, caseId)
      if (caseFacts === undefined) {
        throw this.#outpatientConflict('The outpatient case was not found')
      }
      const patient = this.#fhir.read(context, 'Patient', caseFacts.patientId)
      const rawEncounter = this.#fhir.read(context, 'Encounter', caseFacts.encounterId)
      const now = this.#outpatientData.virtualTime(context)
      const encCompleted = rawEncounter.status === 'completed'
      const referenceCutoffIso = encCompleted
        ? (extractEncounterEndIso(rawEncounter) ?? (caseFacts.visitDate ? `${caseFacts.visitDate}T23:59:59.999+08:00` : now))
        : now
      const populationReferenceIso = encCompleted ? referenceCutoffIso : (caseFacts.visitDate ?? now)
      const population = resolvePatientGuidelinePopulation(
        typeof patient.birthDate === 'string' ? patient.birthDate : undefined,
        populationReferenceIso,
      )
      const source = this.#guidelines?.findUsablePdfSource?.(sourceId, { population })
      if (source === undefined || this.#guidelinePdfStore === undefined) {
        throw new CdsDomainError('GUIDELINE_PDF_NOT_FOUND', '该指南条目的原始 PDF 不可用或未通过完整性校验', 404)
      }
      const bytes = await this.#guidelinePdfStore.readPdf(source.id, source.sha256)
      if (bytes === undefined) {
        throw new CdsDomainError('GUIDELINE_PDF_NOT_FOUND', '该指南条目的原始 PDF 不可用或未通过完整性校验', 404)
      }
      this.#commands.auditRead(context, 'doctor.case.guideline-source.pdf.read', auditInput, 'success')
      return { bytes, sourceId: source.id, title: source.title }
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'doctor.case.guideline-source.pdf.read', auditInput, 'failed')
      } catch { /* preserve original error */ }
      throw error
    }
  }

  readOutpatientBedsideQuestionnaire(context: ActorContext, caseId: string): BedsideQuestionnaireState {
    try {
      this.#outpatientData.requireDoctorCase(context, caseId)
      if (this.#outpatientData.assertCaseReadable !== undefined) {
        this.#outpatientData.assertCaseReadable(context, caseId)
      } else {
        this.#outpatientData.assertCaseResponsibility(context, caseId)
      }
      const caseFacts = this.#outpatientData.readCaseSnapshotFacts(context, caseId)
      if (caseFacts === undefined) {
        throw this.#outpatientConflict('The outpatient case was not found')
      }
      const encounter = this.#fhir.read(context, 'Encounter', caseFacts.encounterId)
      const asOf = this.#outpatientData.virtualTime(context)
      const state = this.#buildBedsideQuestionnaireState(context, {
        asOf,
        encounterId: caseFacts.encounterId,
        encounterVersion: encounter.meta?.versionId ?? '1',
        patientId: caseFacts.patientId,
        subjectId: caseId,
        subjectKind: 'outpatient',
      })
      this.#commands.auditRead(context, 'doctor.case.bedside-questionnaire.read', { caseId }, 'success')
      return state
    } catch (error) {
      try { this.#commands.auditRead(context, 'doctor.case.bedside-questionnaire.read', { caseId }, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  recordOutpatientBedsideQuestionnaire(
    context: ActorContext,
    input: OutpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ) {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatientData.requireDoctorCase(context, input.caseId)
        this.#outpatientData.assertCaseResponsibility(context, input.caseId)
      },
      context,
      dataSchema: bedsideQuestionnaireStateSchema,
      expectedVersions: { [`Encounter/${this.#outpatientEncounterId(context, input.caseId)}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'doctor.case.bedside-questionnaire.record',
    }, transaction => {
      const caseFacts = this.#outpatientData.readCaseSnapshotFacts(context, input.caseId)
      if (caseFacts === undefined) {
        throw this.#outpatientConflict('The outpatient case was not found')
      }
      const outpatientCase = this.#outpatientData.caseByEncounter(context, caseFacts.encounterId)
      const encounter = transaction.fhir.read(context, 'Encounter', outpatientCase.encounterId)
      if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
        throw this.#outpatientConflict('当前门诊就诊不可修改床旁问答')
      }
      this.#outpatientData.assertExpectedVersions(
        { [`Encounter/${outpatientCase.encounterId}`]: input.encounterVersion },
        [`Encounter/${outpatientCase.encounterId}`],
      )
      const now = this.#outpatientData.virtualTime(context)
      return this.#applyBedsideQuestionnaireWrite(transaction, context, {
        answers: input.answers,
        encounterId: outpatientCase.encounterId,
        encounterVersion: encounter.meta?.versionId ?? '1',
        expectedRevision: input.expectedRevision,
        now,
        onConflict: () => {
          throw this.#outpatientConflict('床旁问答修订号已变化，请刷新后重试')
        },
        patientId: outpatientCase.patientId,
        subjectId: input.caseId,
        subjectKind: 'outpatient',
      })
    })
  }

  readInpatientBedsideQuestionnaire(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    admissionId: string,
  ): BedsideQuestionnaireState {
    const commands = inpatient.commands ?? this.#commands
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const encounter = this.#fhir.read(context, 'Encounter', admissionId)
      const asOf = inpatient.virtualTime(context)
      const state = this.#buildBedsideQuestionnaireState(context, {
        asOf,
        encounterId: admissionId,
        encounterVersion: encounter.meta?.versionId ?? '1',
        patientId: binding.patientId,
        subjectId: admissionId,
        subjectKind: 'inpatient',
      })
      commands.auditRead(context, 'inpatient.bedside-questionnaire.read', { admissionId }, 'success')
      return state
    } catch (error) {
      try { commands.auditRead(context, 'inpatient.bedside-questionnaire.read', { admissionId }, 'failed') } catch { /* preserve original error */ }
      throw error
    }
  }

  recordInpatientBedsideQuestionnaire(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    input: InpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ) {
    const commands = inpatient.commands ?? this.#commands
    return commands.execute({
      authorize: () => {
        inpatient.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
        inpatient.admissionBinding(context, input.admissionId)
      },
      context,
      dataSchema: bedsideQuestionnaireStateSchema,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'inpatient.bedside-questionnaire.record',
    }, transaction => {
      inpatient.assertNotArchived(context, input.admissionId)
      const admission = inpatient.readAdmissionDetail(context, input.admissionId)
      if (!['admitted', 'discharge-pending'].includes(admission.status)) {
        throw this.#inpatientConflict(inpatient, 'INPATIENT_STATE_CONFLICT', '患者当前状态不能修改住院床旁问答')
      }
      const now = inpatient.virtualTime(context)
      return this.#applyBedsideQuestionnaireWrite(transaction, context, {
        answers: input.answers,
        encounterId: admission.id,
        encounterVersion: admission.versionId ?? input.encounterVersion,
        expectedRevision: input.expectedRevision,
        now,
        onConflict: () => {
          throw this.#inpatientConflict(inpatient, 'INPATIENT_RISK_ASSESSMENT_CONFLICT', '床旁问答修订号已变化，请刷新后重试')
        },
        patientId: admission.patientId,
        subjectId: admission.id,
        subjectKind: 'inpatient',
      })
    })
  }

  #outpatientEncounterId(context: RepositoryContext, caseId: string): string {
    return this.#outpatientData.readCaseSnapshotFacts(context, caseId)?.encounterId ?? caseId
  }

  #latestBedsideAnswersRow(
    context: RepositoryContext,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
  ) {
    return this.#repository.findLatestBedsideAnswers(context, subjectKind, subjectId)
  }

  #assertLegacyAnswerTypes(answers: readonly BedsideQuestionnaireValueInput[] = []): void {
    for (const answer of answers) {
      const code = normalizeBedsideItemCode(answer.code)
      const descriptor = LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS.find(field => field.code === code)
      if (descriptor === undefined) continue
      const values = [answer.booleanValue, answer.numberValue, answer.textValue].filter(value => value != null)
      if (values.length > 1 || !clinicalRiskAssessmentFieldsInputSchema.shape[descriptor.key].safeParse(values[0] ?? null).success) {
        throw new CdsDomainError('INVALID_INPUT', `${descriptor.display}的答案类型或取值无效`, 400)
      }
    }
  }

  #persistBedsideAnswersSync(
    context: ActorContext,
    options: {
      answers: readonly BedsideQuestionnaireValueInput[]
      previousAnswers: readonly BedsideQuestionnaireValueInput[]
      nextRevision: number
      riskWritten: boolean
      now: string
      patientId: string
      subjectId: string
      subjectKind: 'outpatient' | 'inpatient'
    },
  ): number {
    const existingRow = this.#latestBedsideAnswersRow(context, options.subjectKind, options.subjectId)
    const mergedByCode = new Map<string, BedsideQuestionnaireValueInput>()
    for (const prev of options.previousAnswers) {
      mergedByCode.set(normalizeBedsideItemCode(prev.code), { ...prev, code: normalizeBedsideItemCode(prev.code) })
    }
    for (const ans of options.answers) {
      const code = normalizeBedsideItemCode(ans.code)
      mergedByCode.set(code, { ...ans, code })
    }
    const revision = Math.max(options.nextRevision, (existingRow?.revision ?? 0) + 1)
    this.#repository.insertBedsideAnswers(context, {
      changedCodes: options.answers.map(answer => normalizeBedsideItemCode(answer.code)),
      riskWritten: options.riskWritten,
      riskObservationId: this.#repository.findLatestRiskAssessment(context, options.subjectId)?.observationId ?? null,
      answers: [...mergedByCode.values()],
      patientId: options.patientId,
      recordedAt: options.now,
      recordedByActorId: context.actorId,
      revision,
      subjectId: options.subjectId,
      subjectKind: options.subjectKind,
    })
    return revision
  }

  #applyBedsideQuestionnaireWrite(
    transaction: CommandTransaction,
    context: ActorContext,
    options: {
      answers: readonly BedsideQuestionnaireValueInput[]
      encounterId: string
      encounterVersion: string
      expectedRevision: number
      now: string
      onConflict: () => never
      patientId: string
      subjectId: string
      subjectKind: 'outpatient' | 'inpatient'
    },
  ) {
    this.#assertLegacyAnswerTypes(options.answers)
    const latestRisk = this.latestRiskAssessment(context, options.subjectId)
    const latestAnswersRow = this.#latestBedsideAnswersRow(context, options.subjectKind, options.subjectId)
    const currentRevision = Math.max(latestRisk.revision, latestAnswersRow?.revision ?? 0)
    if (currentRevision !== options.expectedRevision) options.onConflict()

    const legacyFieldsPatch = mergeQuestionnaireAnswersIntoLegacyFields({}, options.answers)
    const effects: CommandEffect[] = []
    let nextRevision = currentRevision + 1

    if (Object.keys(legacyFieldsPatch).length > 0) {
      const riskResult = this.#persistRiskAssessment(transaction, context, {
        caseId: options.subjectId,
        encounterId: options.encounterId,
        expectedRevision: latestRisk.revision,
        fields: legacyFieldsPatch,
        now: options.now,
        onConflict: options.onConflict,
        patientId: options.patientId,
      })
      effects.push(...riskResult.effects)
      nextRevision = Math.max(nextRevision, riskResult.record.revision)
    }

    const answerRev = this.#persistBedsideAnswersSync(context, {
      answers: options.answers,
      previousAnswers: latestRisk.questionnaireAnswers ?? [],
      nextRevision,
      riskWritten: Object.keys(legacyFieldsPatch).length > 0,
      now: options.now,
      patientId: options.patientId,
      subjectId: options.subjectId,
      subjectKind: options.subjectKind,
    })
    effects.push({
      kind: latestAnswersRow === undefined ? 'created' : 'updated',
      reference: `BedsideQuestionnaire/${options.subjectKind}:${options.subjectId}`,
      versionId: String(answerRev),
    })

    const state = this.#buildBedsideQuestionnaireState(context, {
      asOf: options.now,
      encounterId: options.encounterId,
      encounterVersion: options.encounterVersion,
      patientId: options.patientId,
      subjectId: options.subjectId,
      subjectKind: options.subjectKind,
    })
    return { data: state, effects }
  }

  #buildBedsideQuestionnaireState(
    context: ActorContext,
    options: {
      asOf: string
      encounterId: string
      encounterVersion: string
      patientId: string
      subjectId: string
      subjectKind: 'outpatient' | 'inpatient'
    },
  ): BedsideQuestionnaireState {
    const { assessment: legacyRiskAssessment, sources, answerRow } = this.#readRiskAssessment(context, options.subjectId)
    const activeSummary = this.#diseasePacks?.activeRuntimeSummaryForSubject(
      context,
      { id: options.subjectId, kind: options.subjectKind, patientId: options.patientId },
      options.asOf,
    )
    const storedByCode = new Map<string, BedsideQuestionnaireValueInput>()
    for (const ans of legacyRiskAssessment.questionnaireAnswers ?? []) {
      storedByCode.set(normalizeBedsideItemCode(ans.code), ans)
    }

    const legacyValueByCode = new Map<string, ClinicalRiskAssessmentValues[keyof ClinicalRiskAssessmentValues]>()
    for (const descriptor of LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS) {
      const val = legacyRiskAssessment.values[descriptor.key]
      if (val !== null) legacyValueByCode.set(descriptor.code, val)
    }

    const itemsByCode = new Map<string, BedsideQuestionnaireItemState>()
    const pushItemState = (spec: {
      code: string
      labelZh: string
      options?: readonly string[]
      packIds: readonly string[]
      unit?: string
      valueType: 'boolean' | 'number' | 'enum' | 'text'
    }) => {
      const code = normalizeBedsideItemCode(spec.code)
      const stored = storedByCode.get(code)
      const legacyVal = legacyValueByCode.get(code)
      const rawVal: boolean | number | string | null | undefined = stored !== undefined
        ? (stored.booleanValue ?? stored.numberValue ?? stored.textValue ?? null)
        : legacyVal
      const presence = stored?.presence === 'unknown' ? 'unknown' :
        rawVal === null || rawVal === undefined
          ? 'not-asked'
          : typeof rawVal === 'boolean'
            ? (rawVal ? 'present' : 'absent')
            : typeof rawVal === 'number'
              ? (code === 'angina-episodes-24h' && rawVal === 0 ? 'absent' : 'present')
              : (['never', 'none', 'negative'].includes(String(rawVal)) ? 'absent' : 'present')
      const valueText = presence === 'unknown' ? '不详（患者答不清）' :
        rawVal === null || rawVal === undefined
          ? '没问到'
          : typeof rawVal === 'boolean'
            ? (rawVal ? '是' : '否')
            : typeof rawVal === 'number' && spec.unit
              ? `${rawVal} ${spec.unit}`
              : String(rawVal)
      const source = sources.get(code)
      const recordedAt = presence === 'not-asked' ? null : source?.recordedAt ?? null
      const recordedBy = presence === 'not-asked' ? null : source?.recordedBy ?? null

      itemsByCode.set(code, {
        ...(typeof rawVal === 'boolean' ? { booleanValue: rawVal } : {}),
        code,
        labelZh: spec.labelZh,
        ...(typeof rawVal === 'number' ? { numberValue: rawVal } : {}),
        ...(spec.options === undefined ? {} : { options: [...spec.options] }),
        packIds: [...spec.packIds],
        presence,
        recordedAt,
        recordedBy,
        ...(typeof rawVal === 'string' ? { textValue: rawVal } : {}),
        ...(spec.unit === undefined ? {} : { unit: spec.unit }),
        valueText,
        valueType: spec.valueType,
      })
    }

    for (const activeItem of activeSummary?.activeQuestionnaireItems ?? []) {
      pushItemState({
        code: activeItem.code,
        labelZh: activeItem.labelZh,
        ...(activeItem.options === undefined ? {} : { options: activeItem.options }),
        packIds: activeItem.packIds,
        ...(activeItem.unit === undefined ? {} : { unit: activeItem.unit }),
        valueType: activeItem.valueType,
      })
    }

    for (const descriptor of LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS) {
      const code = normalizeBedsideItemCode(descriptor.code)
      if (!itemsByCode.has(code) && (legacyValueByCode.has(code) || storedByCode.has(code))) {
        const val = legacyValueByCode.get(code) ?? storedByCode.get(code)?.booleanValue ?? storedByCode.get(code)?.numberValue ?? storedByCode.get(code)?.textValue
        pushItemState({
          code,
          labelZh: descriptor.display,
          packIds: ['hospital-baseline'],
          valueType: typeof val === 'boolean' ? 'boolean' : typeof val === 'number' ? 'number' : 'text',
        })
      }
    }

    for (const [code, ans] of storedByCode) {
      if (itemsByCode.has(code)) continue
      pushItemState({
        code,
        labelZh: this.#resolveStoredBedsideLabelZh(code),
        packIds: ['hospital-baseline'],
        valueType: ans.booleanValue != null ? 'boolean' : ans.numberValue != null ? 'number' : 'text',
      })
    }

    const packMissing: BedsidePackMissing[] = []
    if (options.subjectKind === 'inpatient') {
      const satisfiedCodes = this.satisfiedBedsideCodes(context, options.subjectId)
      for (const effective of activeSummary?.activePacks ?? []) {
        const entry = activeSummary?.entries.find(item => item.packId === effective.pack.manifest.id)
        const stage = effective.pack.stages.find(item => item.id === entry?.currentStageId)
        const stageCodes = stage?.questionnaireItemCodes
        const missingItems = (effective.pack.questionnaireItems ?? [])
          .filter(item => stageCodes === undefined || stageCodes.length === 0 || stageCodes.includes(item.code))
          .filter(item => !satisfiedCodes.includes(item.code))
          .filter(item => ['not-asked', 'unknown'].includes(itemsByCode.get(normalizeBedsideItemCode(item.code))?.presence ?? 'not-asked'))
          .map(item => ({ code: item.code, labelZh: item.labelZh, presence: itemsByCode.get(normalizeBedsideItemCode(item.code))?.presence === 'unknown' ? 'unknown' as const : 'not-asked' as const }))
        if (missingItems.length > 0) {
          packMissing.push({
            missingCount: missingItems.length,
            missingItems,
            packId: effective.pack.manifest.id,
            titleZh: effective.pack.manifest.titleZh,
          })
        }
      }
    }

    const revision = Math.max(legacyRiskAssessment.revision, answerRow?.revision ?? 0)
    const recordedAtCandidates = [legacyRiskAssessment.recordedAt, answerRow?.recordedAt].filter((v): v is string => typeof v === 'string').sort()
    return bedsideQuestionnaireStateSchema.parse({
      encounterId: options.encounterId,
      encounterVersion: options.encounterVersion,
      items: [...itemsByCode.values()],
      legacyRiskAssessment,
      packMissing,
      recordedAt: recordedAtCandidates.at(-1) ?? null,
      revision,
      subjectId: options.subjectId,
      subjectKind: options.subjectKind,
    })
  }

  outpatientSnapshot(
    context: ActorContext,
    caseId: string,
    referenceCutoffIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle {
    this.#outpatientData.requireDoctorCase(context, caseId)
    if (this.#outpatientData.assertCaseReadable !== undefined) {
      this.#outpatientData.assertCaseReadable(context, caseId)
    } else {
      this.#outpatientData.assertCaseResponsibility(context, caseId)
    }
    const row = this.#outpatientData.readCaseSnapshotFacts(context, caseId)
    if (row === undefined) throw this.#outpatientConflict('The outpatient case was not found')
    const encounter = this.#fhir.read(context, 'Encounter', row.encounterId)
    const virtualNow = this.#outpatientData.virtualTime(context)
    const isArchivedCutoff = enforceAsOfCutoff ?? (encounter.status === 'completed')
    const derivedCutoffIso =
      isArchivedCutoff
        ? (extractEncounterEndIso(encounter) ?? (row.visitDate ? `${row.visitDate}T23:59:59.999+08:00` : virtualNow))
        : virtualNow
    const now = normalizeCutoffIso(referenceCutoffIso ?? derivedCutoffIso)
    let vitalSummary: ClinicalScoreVitalSummary | null = null
    if (row.triage !== null) {
      const triage = row.triage
      const triageObservation = this.#resolveTriageVitalObservation(
        context,
        row.patientId,
        row.encounterId,
        triage.recordedAt,
        triage.observationId,
        triage.observationVersion,
      )
      vitalSummary = {
        bloodPressure: { ...triage.bloodPressure },
        ...(triage.heightCm === undefined ? {} : { heightCm: triage.heightCm }),
        observationId: triageObservation?.id ?? `triage-${row.caseId}`,
        observationVersion: triageObservation?.versionId ?? '1',
        oxygenSaturationPct: triage.oxygenSaturationPct,
        pulseBpm: triage.pulseBpm,
        recordedAt: triage.recordedAt,
        respirationBpm: triage.respirationBpm,
        temperatureC: triage.temperatureC,
        ...(triage.weightKg === undefined ? {} : { weightKg: triage.weightKg }),
      }
    }
    const presentationIso = extractEncounterStartIso(encounter) ?? row.triage?.recordedAt ?? now
    return this.#evaluateSnapshot(context, {
      caseId: row.caseId,
      encounterId: row.encounterId,
      encounterVersion: encounter.meta?.versionId ?? '1',
      evaluatedAt: virtualNow,
      inpatient: undefined,
      inpatientTimingGate: undefined,
      isArchivedCutoff,
      legacyDiagnosticReportId: row.diagnosticReportId,
      now,
      patientId: row.patientId,
      presentationIso,
      vitalSummary,
    })
  }

  inpatientSnapshot(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    admissionId: string,
    referenceTimeIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle {
    inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    const binding = inpatient.readAdmissionBinding(context, admissionId)
    const encounter = this.#fhir.read(context, 'Encounter', admissionId)
    const virtualNow = inpatient.virtualTime(context)
    const departureIso = inpatient.readActiveDepartureTime(context, admissionId)
    const isArchivedCutoff =
      enforceAsOfCutoff
      ?? (departureIso !== undefined || binding.status === 'departed' || binding.status === 'cleared')
    const departedAt = isArchivedCutoff ? (departureIso ?? extractEncounterEndIso(encounter)) : undefined
    const now = normalizeCutoffIso(referenceTimeIso ?? departedAt ?? virtualNow)
    const admTiming = inpatient.readAdmissionTiming(context, admissionId)
    const admissionAnchorIso = admTiming?.admittedAt ?? extractEncounterStartIso(encounter) ?? admTiming?.registeredAt
    const admissionAnchorMs = parseResourceTimestampMs(admissionAnchorIso)

    const surgeryExecTimes = inpatient.listSurgeryExecutionTimes(context, admissionId)
    let earliestSurgeryMs: number | undefined
    for (const performedAt of surgeryExecTimes) {
      const ms = parseResourceTimestampMs(performedAt)
      if (ms !== undefined && (earliestSurgeryMs === undefined || ms < earliestSurgeryMs)) {
        earliestSurgeryMs = ms
      }
    }

    const medExecRows = this.#clinicalData.listCompletedInpatientMedicationExecutions(context, admissionId)
    let earliestMedExecMs: number | undefined
    for (const exec of medExecRows) {
      let adminMs: number | undefined
      if (exec.administrationId !== null) {
        try {
          const admin = medicationAdministrationResourceSchema.safeParse(
            this.#fhir.read(context, 'MedicationAdministration', exec.administrationId),
          )
          if (admin.success) {
            adminMs = parseResourceTimestampMs(
              admin.data.occurencePeriod?.start
              ?? admin.data.occurrencePeriod?.start
              ?? admin.data.effectivePeriod?.start
              ?? admin.data.occurenceDateTime
              ?? admin.data.occurrenceDateTime
              ?? admin.data.effectiveDateTime
              ?? admin.data.recorded,
            )
          }
        } catch {
          adminMs = undefined
        }
      }
      const candidateMs = adminMs ?? parseResourceTimestampMs(exec.scheduledFor)
      if (candidateMs !== undefined && (earliestMedExecMs === undefined || candidateMs < earliestMedExecMs)) {
        earliestMedExecMs = candidateMs
      }
    }

    const initialVitals = this.#readInpatientVitalSignsByOrder(context, admissionId, 'ASC', undefined, inpatient)
    const latestVitals = this.#readInpatientVitalSignsByOrder(context, admissionId, 'DESC', undefined, inpatient)
    const initialVitalsRecordedMs = parseResourceTimestampMs(initialVitals?.recordedAt)
    const timingGate = { admissionAnchorMs, earliestSurgeryMs, earliestMedExecMs }
    const qualifiesAsAdmissionVitals = initialVitals !== undefined
      && qualifiesClinicalScoreMeasurement(initialVitalsRecordedMs, timingGate, 'admission-vital')

    const initialWeightedVitals = this.#readInpatientVitalSignsByOrder(context, admissionId, 'ASC', 'weightKg', inpatient)
    const initialWeightRecordedMs = parseResourceTimestampMs(initialWeightedVitals?.recordedAt)
    const qualifiesAsBaselineWeight = initialWeightedVitals !== undefined
      && qualifiesClinicalScoreMeasurement(initialWeightRecordedMs, timingGate, 'baseline')

    const toVitalSummary = (v: InpatientVitalSignsRecord | undefined): ClinicalScoreVitalSummary | null =>
      v === undefined
        ? null
        : {
            bloodPressure: v.bloodPressure,
            ...(v.heightCm === undefined ? {} : { heightCm: v.heightCm }),
            observationId: v.observationId,
            observationVersion: v.observationVersion,
            oxygenSaturationPct: v.oxygenSaturationPct,
            pulseBpm: v.pulseBpm,
            recordedAt: v.recordedAt,
            respirationBpm: v.respirationBpm,
            temperatureC: v.temperatureC,
            ...(v.weightKg === undefined ? {} : { weightKg: v.weightKg }),
          }
    const latestHeightVitals = this.#readInpatientVitalSignsByOrder(context, admissionId, 'DESC', 'heightCm', inpatient)
    const latestWeightVitals = this.#readInpatientVitalSignsByOrder(context, admissionId, 'DESC', 'weightKg', inpatient)
    const admissionVitalSummary = qualifiesAsAdmissionVitals ? toVitalSummary(initialVitals) : null
    const baselineWeightVitalSummary = qualifiesAsBaselineWeight ? toVitalSummary(initialWeightedVitals) : null
    const latestHeightVitalSummary = toVitalSummary(latestHeightVitals)
    const latestWeightVitalSummary = toVitalSummary(latestWeightVitals)
    const vitalSummary = toVitalSummary(latestVitals)
    const presentationIso = extractEncounterStartIso(encounter) ?? initialVitals?.recordedAt ?? now
    return this.#evaluateSnapshot(context, {
      admissionVitalSummary,
      baselineWeightVitalSummary,
      caseId: admissionId,
      latestHeightVitalSummary,
      latestWeightVitalSummary,
      encounterId: admissionId,
      encounterVersion: encounter.meta?.versionId ?? '1',
      evaluatedAt: virtualNow,
      inpatient,
      inpatientTimingGate: {
        admissionAnchorMs,
        earliestMedExecMs,
        earliestSurgeryMs,
      },
      isArchivedCutoff,
      legacyDiagnosticReportId: null,
      now,
      patientId: binding.patientId,
      presentationIso,
      vitalSummary,
    })
  }

  #persistRiskAssessment(
    transaction: CommandTransaction,
    context: ActorContext,
    options: {
      caseId: string
      encounterId: string
      expectedRevision: number
      fields: ClinicalRiskAssessmentFieldsInput
      now: string
      onConflict: () => never
      patientId: string
    },
  ): { effects: CommandEffect[]; record: ClinicalRiskAssessmentRecord } {
    const existingRow = this.#repository.findLatestRiskAssessment(context, options.caseId)
    const currentRevision = this.latestRiskAssessment(context, options.caseId).revision
    if (currentRevision !== options.expectedRevision) options.onConflict()
    const previousValues = this.latestRiskAssessment(context, options.caseId).values
    const nextValues = mergeRiskValues(previousValues, options.fields)

    const effects: CommandEffect[] = []
    if (existingRow !== undefined) {
      const priorObservation = transaction.fhir.read(context, 'Observation', existingRow.observationId)
      const superseded = transaction.fhir.update(
        context,
        { ...priorObservation, status: 'entered-in-error' },
        priorObservation.meta?.versionId ?? existingRow.observationVersion,
      )
      effects.push({
        kind: 'updated',
        reference: `Observation/${superseded.id}`,
        versionId: superseded.meta?.versionId ?? '2',
      })
    }

    const observation = transaction.fhir.create(context, {
      category: [{
        coding: [{
          code: 'exam',
          display: 'Exam',
          system: 'http://terminology.hl7.org/CodeSystem/observation-category',
        }],
      }],
      code: {
        coding: [{ code: 'clinical-risk-assessment', display: '专病风险评估', system: RISK_ASSESSMENT_SYSTEM }],
        text: 'Clinical Risk Assessment',
      },
      component: buildRiskObservationComponents(nextValues),
      effectiveDateTime: options.now,
      encounter: { reference: `Encounter/${options.encounterId}` },
      id: uuidv7(),
      performer: context.practitionerId === undefined ? [] : [{ reference: `Practitioner/${context.practitionerId}` }],
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${options.patientId}` },
    })
    const observationVersion = observation.meta?.versionId ?? '1'
    effects.push({ kind: 'created', reference: `Observation/${observation.id}`, versionId: observationVersion })

    const provenance = transaction.fhir.createImmutable(context, {
      activity: { text: existingRow === undefined ? 'Clinical risk assessment recording' : 'Clinical risk assessment revision' },
      agent: provenanceAgents(context, 'Clinical risk assessment author'),
      ...(existingRow === undefined ? {} : { entity: [{ role: 'revision', what: { reference: `Observation/${existingRow.observationId}` } }] }),
      id: uuidv7(),
      recorded: options.now,
      resourceType: 'Provenance',
      target: [{ reference: `Observation/${observation.id}` }],
    })
    effects.push({
      kind: 'created',
      reference: `Provenance/${provenance.id}`,
      versionId: provenance.meta?.versionId ?? '1',
    })

    this.#repository.insertRiskAssessment(context, {
      caseId: options.caseId,
      observationId: observation.id,
      observationVersion,
      provenanceId: provenance.id,
      recordedAt: options.now,
      recordedBy: context.actorId,
      revision: currentRevision + 1,
      values: nextValues,
    })

    return {
      effects,
      record: this.latestRiskAssessment(context, options.caseId),
    }
  }

  #resolveTriageVitalObservation(
    context: RepositoryContext,
    patientId: string,
    encounterId: string,
    triageRecordedAt: string,
    persistedObservationId: string | null,
    persistedObservationVersion: string | null,
  ): { id: string; versionId: string } | undefined {
    if (persistedObservationId !== null) {
      try {
        const obs = this.#fhir.read(context, 'Observation', persistedObservationId)
        return { id: obs.id, versionId: obs.meta?.versionId ?? persistedObservationVersion ?? '1' }
      } catch {
        return { id: persistedObservationId, versionId: persistedObservationVersion ?? '1' }
      }
    }
    const params = new URLSearchParams({ _count: '100', encounter: `Encounter/${encounterId}`, patient: `Patient/${patientId}` })
    let triageTitleFallback: { id: string; versionId: string } | undefined
    for (;;) {
      const page = this.#fhir.search(context, 'Observation', params)
      for (const resource of page.resources) {
        const parsed = observationResourceSchema.safeParse(resource)
        if (!parsed.success || parsed.data.status !== 'final') continue
        const text = parsed.data.code?.text ?? ''
        if (text === 'Outpatient triage vital signs') {
          const candidate = { id: parsed.data.id, versionId: parsed.data.meta?.versionId ?? '1' }
          if (parsed.data.effectiveDateTime === triageRecordedAt) return candidate
          triageTitleFallback ??= candidate
        }
      }
      if (page.nextCursor === undefined) break
      params.set('_cursor', page.nextCursor)
    }
    return triageTitleFallback
  }

  #buildReportRevisionIndex(context: RepositoryContext) {
    const revRows = this.#clinicalData.listLaboratoryReportRevisions(context)
    const supersededReports = new Set<string>()
    const parentByReportId = new Map<string, string>()
    for (const row of revRows) {
      supersededReports.add(row.revisionOfDiagnosticReportId)
      parentByReportId.set(row.diagnosticReportId, row.revisionOfDiagnosticReportId)
    }

    const rootMetaCache = new Map<string, {
      obsIsoByCode: Map<string, string>
      obsIsoByIndex: Array<string | undefined>
      reportIso: string | undefined
      rootReportId: string
    }>()

    const resolveRootMeta = (reportId: string) => {
      if (!parentByReportId.has(reportId)) return undefined
      const cached = rootMetaCache.get(reportId)
      if (cached !== undefined) return cached
      let currentId = reportId
      const seen = new Set<string>()
      while (parentByReportId.has(currentId) && !seen.has(currentId)) {
        seen.add(currentId)
        currentId = parentByReportId.get(currentId)!
      }
      const rootReportId = currentId
      let reportIso: string | undefined
      const obsIsoByIndex: Array<string | undefined> = []
      const obsIsoByCode = new Map<string, string>()
      try {
        const rootReport = diagnosticReportResourceSchema.safeParse(
          this.#fhir.read(context, 'DiagnosticReport', rootReportId),
        )
        if (rootReport.success) {
          reportIso = rootReport.data.effectiveDateTime ?? rootReport.data.issued
          for (const [idx, ref] of (rootReport.data.result ?? []).entries()) {
            const obsId = ref.reference?.startsWith('Observation/') ? ref.reference.slice('Observation/'.length) : undefined
            if (!obsId) continue
            try {
              const rootObs = observationResourceSchema.safeParse(this.#fhir.read(context, 'Observation', obsId))
              if (rootObs.success) {
                const iso = rootObs.data.effectiveDateTime ?? reportIso
                obsIsoByIndex[idx] = iso
                if (iso !== undefined) {
                  for (const coding of rootObs.data.code?.coding ?? []) {
                    if (coding.code?.trim()) {
                      obsIsoByCode.set(coding.code.trim(), iso)
                    }
                  }
                }
              }
            } catch { /* ignore unreadable historical observation */ }
          }
        }
      } catch { /* ignore unreadable historical report */ }
      if (reportIso === undefined) {
        reportIso = this.#clinicalData.readExaminationReportIssuedAt(context, rootReportId)
      }
      const entry = { obsIsoByCode, obsIsoByIndex, reportIso, rootReportId }
      rootMetaCache.set(reportId, entry)
      return entry
    }

    const resolveObservationOriginalIso = (
      reportId: string | undefined,
      resultIndex: number | undefined,
      obs: z.infer<typeof observationResourceSchema>,
      fallbackReportIso: string | undefined,
    ): string | undefined => {
      if (reportId !== undefined) {
        const rootMeta = resolveRootMeta(reportId)
        if (rootMeta !== undefined) {
          for (const coding of obs.code?.coding ?? []) {
            const c = coding.code?.trim()
            if (c && rootMeta.obsIsoByCode.has(c)) {
              return rootMeta.obsIsoByCode.get(c)
            }
          }
          if (resultIndex !== undefined && rootMeta.obsIsoByIndex[resultIndex] !== undefined) {
            return rootMeta.obsIsoByIndex[resultIndex]
          }
          if (rootMeta.reportIso !== undefined) {
            return rootMeta.reportIso
          }
        }
      }
      return obs.effectiveDateTime ?? fallbackReportIso
    }

    const resolveReportOriginalIso = (reportId: string, fallbackIso: string | undefined): string | undefined => {
      const rootMeta = resolveRootMeta(reportId)
      return rootMeta?.reportIso ?? fallbackIso
    }

    return {
      resolveObservationOriginalIso,
      resolveReportOriginalIso,
      resolveRootMeta,
      supersededReports,
    }
  }

  #resolveEffectiveStDeviation(
    context: RepositoryContext,
    caseId: string,
    values: ClinicalRiskAssessmentValues,
    bedsideObservation: { observationId: string; observationVersion: string } | null,
    cutoffIso?: string,
  ): EffectiveStSegmentDeviation | null {
    const revisionIndex = this.#buildReportRevisionIndex(context)
    const ecgRows = this.#clinicalData.listCaseEcgExaminationReports(context, caseId)

    const ecgCandidates = ecgRows
      .map((ecgRow, seq) => {
        const report = this.#fhir.read(context, 'DiagnosticReport', ecgRow.diagnosticReportId)
        const fallbackEffStr = typeof report.effectiveDateTime === 'string'
          ? report.effectiveDateTime
          : typeof report.issued === 'string'
            ? report.issued
            : (ecgRow.issuedAt ?? ecgRow.authoredAt ?? undefined)
        const effStr = revisionIndex.resolveReportOriginalIso(ecgRow.diagnosticReportId, fallbackEffStr)
        const tsMs = parseIsoTimestampMs(effStr)
        return {
          ecgRow,
          effStr,
          report,
          seq,
          timestampMs: tsMs ?? undefined,
        }
      })
      .filter(candidate => cutoffIso === undefined || isAtOrBeforeCutoff(candidate.effStr, cutoffIso))
      .sort((a, b) => {
        if (a.timestampMs !== undefined && b.timestampMs !== undefined && a.timestampMs !== b.timestampMs) {
          return a.timestampMs - b.timestampMs
        }
        return a.seq - b.seq
      })

    for (const { ecgRow, report } of ecgCandidates) {
      const content = investigationResultContentSchema.safeParse(JSON.parse(ecgRow.contentJson))
      if (!content.success) continue
      const versionId = report.meta?.versionId ?? '1'
      const leads = content.data.results.filter(item => ['st-t-anterior', 'st-t-inferior', 'st-t-lateral'].includes(item.code))
      const hasPositiveLead = leads.some(lead => typeof lead.value === 'string' && hasPositiveStDeviationText(lead.value))
        || hasPositiveStDeviationText(content.data.conclusion)
      if (hasPositiveLead) {
        return {
          source: 'ecg-report',
          sourceReference: `DiagnosticReport/${ecgRow.diagnosticReportId}`,
          value: true,
          versionId,
        }
      }
      if (leads.length === 3 && leads.every(lead => isExplicitNormalStLead(lead.value, lead.interpretation))) {
        return {
          source: 'ecg-report',
          sourceReference: `DiagnosticReport/${ecgRow.diagnosticReportId}`,
          value: false,
          versionId,
        }
      }
      // Restrict ST-segment ECG resolution strictly to the earliest valid presentation 12-lead ECG
      break
    }

    if (values.stSegmentDeviation !== null && bedsideObservation !== null) {
      return {
        source: 'bedside',
        sourceReference: `Observation/${bedsideObservation.observationId}`,
        value: values.stSegmentDeviation,
        versionId: bedsideObservation.observationVersion,
      }
    }
    return null
  }

  #readMedicationDeliveryEvidence(
    context: ActorContext,
    medicationRequestId: string,
    cutoffMs: number,
    isArchivedCutoff: boolean,
  ): {
    earliestEvidenceMs: number | undefined
    hasActiveSupplyAtCutoff: boolean
    hasEvidence: boolean
    hasOpenEndedEvidence: boolean
    supplyWindows: ReadonlyArray<{ endMs: number; startMs: number }>
  } {
    let hasEvidence = false
    let earliestEvidenceMs: number | undefined
    let hasOpenEndedEvidence = false
    const supplyWindows: Array<{ endMs: number; startMs: number }> = []

    const dispenseParams = new URLSearchParams({
      _count: '50',
      prescription: `MedicationRequest/${medicationRequestId}`,
    })
    for (;;) {
      const dispPage = this.#fhir.search(context, 'MedicationDispense', dispenseParams)
      for (const rawDisp of dispPage.resources) {
        const disp = medicationDispenseResourceSchema.safeParse(rawDisp)
        if (!disp.success) continue
        const status = disp.data.status ?? ''
        if (['entered-in-error', 'cancelled', 'declined', 'preparation', 'unknown', ''].includes(status)) continue
        const handedIso = disp.data.whenHandedOver ?? disp.data.whenPrepared
        const handedMs = parseResourceTimestampMs(handedIso)
        if (!Number.isFinite(cutoffMs)) continue
        if (handedMs === undefined ? isArchivedCutoff : handedMs > cutoffMs) continue
        hasEvidence = true
        if (handedMs !== undefined) {
          if (earliestEvidenceMs === undefined || handedMs < earliestEvidenceMs) {
            earliestEvidenceMs = handedMs
          }
          const supplyMs = resolveMedicationBoundsDurationMs(disp.data.daysSupply)
          if (typeof supplyMs === 'number') {
            supplyWindows.push({ endMs: handedMs + supplyMs, startMs: handedMs })
          } else {
            hasOpenEndedEvidence = true
          }
        } else {
          hasOpenEndedEvidence = true
        }
      }
      if (dispPage.nextCursor === undefined) break
      dispenseParams.set('_cursor', dispPage.nextCursor)
    }

    const adminParams = new URLSearchParams({
      _count: '50',
      request: `MedicationRequest/${medicationRequestId}`,
    })
    for (;;) {
      const adminPage = this.#fhir.search(context, 'MedicationAdministration', adminParams)
      for (const rawAdmin of adminPage.resources) {
        const admin = medicationAdministrationResourceSchema.safeParse(rawAdmin)
        if (!admin.success) continue
        const status = admin.data.status ?? ''
        if (['entered-in-error', 'not-done', 'unknown', ''].includes(status)) continue
        const adminStartIso =
          admin.data.occurencePeriod?.start
          ?? admin.data.occurrencePeriod?.start
          ?? admin.data.effectivePeriod?.start
          ?? admin.data.occurenceDateTime
          ?? admin.data.occurrenceDateTime
          ?? admin.data.effectiveDateTime
          ?? admin.data.recorded
        const adminStartMs = parseResourceTimestampMs(adminStartIso)
        if (!Number.isFinite(cutoffMs)) continue
        if (adminStartMs === undefined ? isArchivedCutoff : adminStartMs > cutoffMs) continue
        hasEvidence = true
        hasOpenEndedEvidence = true
        if (adminStartMs !== undefined && (earliestEvidenceMs === undefined || adminStartMs < earliestEvidenceMs)) {
          earliestEvidenceMs = adminStartMs
        }
      }
      if (adminPage.nextCursor === undefined) break
      adminParams.set('_cursor', adminPage.nextCursor)
    }

    const hasActiveSupplyAtCutoff =
      Number.isFinite(cutoffMs)
      && supplyWindows.some(w => cutoffMs >= w.startMs && cutoffMs <= w.endMs)

    return {
      earliestEvidenceMs,
      hasActiveSupplyAtCutoff,
      hasEvidence,
      hasOpenEndedEvidence,
      supplyWindows,
    }
  }

  #resolveExternalEncounterStartMs(
    context: RepositoryContext,
    encRef: string | undefined,
    cache: Map<string, number | undefined>,
  ): number | undefined {
    const encId = encRef?.startsWith('Encounter/') ? encRef.slice('Encounter/'.length) : undefined
    if (!encId) return undefined
    if (cache.has(encId)) return cache.get(encId)
    let startMs: number | undefined
    try {
      startMs = parseResourceTimestampMs(extractEncounterStartIso(this.#fhir.read(context, 'Encounter', encId)))
    } catch {
      startMs = undefined
    }
    cache.set(encId, startMs)
    return startMs
  }

  #evaluateSnapshot(
    context: ActorContext,
    options: {
      admissionVitalSummary?: ClinicalScoreVitalSummary | null
      baselineWeightVitalSummary?: ClinicalScoreVitalSummary | null
      caseId: string
      encounterId: string
      encounterVersion: string
      evaluatedAt: string
      inpatient: CdsInpatientDataPort | undefined
      inpatientTimingGate:
        | {
            admissionAnchorMs: number | undefined
            earliestMedExecMs: number | undefined
            earliestSurgeryMs: number | undefined
          }
        | undefined
      isArchivedCutoff: boolean
      latestHeightVitalSummary?: ClinicalScoreVitalSummary | null
      latestWeightVitalSummary?: ClinicalScoreVitalSummary | null
      legacyDiagnosticReportId: string | null
      now: string
      patientId: string
      presentationIso?: string
      vitalSummary: ClinicalScoreVitalSummary | null
    },
  ): ClinicalScoreBundle {
    const patient = this.#fhir.read(context, 'Patient', options.patientId)
    const patientRef: ClinicalScoreSourceReference = {
      label: '患者人口学',
      reference: `Patient/${patient.id}`,
      versionId: patient.meta?.versionId ?? '1',
    }
    const birthDateRaw = typeof patient.birthDate === 'string' ? patient.birthDate : undefined
    const age = completedAgeYears(birthDateRaw, businessDate(options.now))
    const admissionAge = completedAgeYears(birthDateRaw, businessDate(options.presentationIso ?? options.now))
    const sex = patient.gender === 'male' ? 'male' : patient.gender === 'female' ? 'female' : undefined

    const riskAssessment = this.latestRiskAssessment(context, options.caseId, options.isArchivedCutoff ? options.now : undefined)
    const riskRef: ClinicalScoreSourceReference | undefined = riskAssessment.observationId !== null && riskAssessment.observationVersion !== null
      ? {
          label: '专病风险评估',
          reference: `Observation/${riskAssessment.observationId}`,
          versionId: riskAssessment.observationVersion,
        }
      : undefined

    const vitalRef: ClinicalScoreSourceReference | undefined = options.vitalSummary === null
      ? undefined
      : {
          label: '生命体征',
          reference: `Observation/${options.vitalSummary.observationId}`,
          versionId: options.vitalSummary.observationVersion,
        }
    const effectiveAdmissionVital = options.admissionVitalSummary === undefined ? options.vitalSummary : options.admissionVitalSummary
    const admissionVitalRef: ClinicalScoreSourceReference | undefined = effectiveAdmissionVital === null
      ? undefined
      : {
          label: '入院首诊生命体征',
          reference: `Observation/${effectiveAdmissionVital.observationId}`,
          versionId: effectiveAdmissionVital.observationVersion,
        }
    const effectiveBaselineWeightVital =
      options.baselineWeightVitalSummary === undefined ? options.vitalSummary : options.baselineWeightVitalSummary
    const baselineWeightRef: ClinicalScoreSourceReference | undefined = effectiveBaselineWeightVital === null
      ? undefined
      : {
          label: '基线体重记录',
          reference: `Observation/${effectiveBaselineWeightVital.observationId}`,
          versionId: effectiveBaselineWeightVital.observationVersion,
        }

    const effectiveLatestWeightVital = options.latestWeightVitalSummary ?? options.vitalSummary
    const latestWeightRef: ClinicalScoreSourceReference | undefined =
      effectiveLatestWeightVital == null
        ? undefined
        : {
            label: '体重记录',
            reference: `Observation/${effectiveLatestWeightVital.observationId}`,
            versionId: effectiveLatestWeightVital.observationVersion,
          }
    const effectiveLatestHeightVital = options.latestHeightVitalSummary ?? options.vitalSummary
    const latestHeightRef: ClinicalScoreSourceReference | undefined =
      effectiveLatestHeightVital == null
        ? undefined
        : {
            label: '身高记录',
            reference: `Observation/${effectiveLatestHeightVital.observationId}`,
            versionId: effectiveLatestHeightVital.observationVersion,
          }

    const birthDateStr = typeof patient.birthDate === 'string' ? patient.birthDate : undefined
    const cutoffMs = resolveCutoffTimestampMs(options.now).cutoffMs
    const evaluatedLedger = this.#factLedger?.buildInternalLedger(
      context,
      { kind: options.inpatient ? 'inpatient' : 'outpatient', id: options.caseId, patientId: options.patientId },
      { asOf: options.now, includeSuperseded: false },
    )
    const eligibleIngestedEntries = this.#factLedger?.listEligibleIngestedObservations(context, options.patientId, options.now) ?? []
    const eligibleIngestedByObsId = new Map(
      eligibleIngestedEntries.map(entry => [entry.observation.id, entry.observation]),
    )
    const ineligibleObservationIds = new Set(
      evaluatedLedger?.facts
        .filter(f => (
          f.institutionScope === 'local'
          && f.provenance.recordType === 'Observation'
          && f.ineligibleReasons.some(reason => reason !== 'expired')
        ))
        .map(f => f.provenance.recordId) ?? [],
    )
    const verifiedSupplementalFacts = evaluatedLedger?.facts.filter(
      f => (f.institutionScope === 'external' || f.provenance.recordType === 'ClinicalReportedFact')
        && f.clinicianVerification.verified && f.eligibleForScoringAndRedLine,
    ) ?? []
    const eligibleIngestedLocalFacts = evaluatedLedger?.facts.filter(
      f =>
        f.institutionScope === 'local'
        && f.provenance.recordType === 'Observation'
        && f.eligibleForScoringAndRedLine
        && eligibleIngestedByObsId.has(f.provenance.recordId),
    ) ?? []
    const factGate = {
      ineligibleObservationIds,
      verifiedSupplementalFacts,
      eligibleIngestedLocalFacts,
      eligibleIngestedByObsId,
      ...(options.isArchivedCutoff ? { historicalCutoffMs: cutoffMs } : {}),
    }
    const labs = this.#extractLaboratoryAnalytes(
      context,
      options.caseId,
      options.legacyDiagnosticReportId,
      options.inpatientTimingGate,
      factGate,
    )
    let ckdChronicity: {
      ckdLt30Chronicity?: { source: ClinicalScoreSourceReference; value: 'confirmed' | 'excluded' }
      ckdLt60Chronicity?: { source: ClinicalScoreSourceReference; value: 'confirmed' | 'excluded' }
    } = {}
    if (labs.serumCreatinine !== undefined && age !== undefined && age >= 18 && age <= 120 && sex !== undefined) {
      let currentEgfr: number | undefined
      try {
        currentEgfr = calculateCkdEpi2021Egfr({
          ageYears: age,
          serumCreatinine: labs.serumCreatinine.value,
          sex,
        }).value
      } catch {
        currentEgfr = undefined
      }
      if (currentEgfr !== undefined && currentEgfr < 60) {
        ckdChronicity = this.#extractPatientEgfrChronicity(
          context,
          options.patientId,
          options.encounterId,
          birthDateStr,
          age,
          sex,
          cutoffMs,
          ineligibleObservationIds,
        )
      }
    }
    const history = this.#extractClinicalHistoryFlags(
      context,
      options.patientId,
      options.encounterId,
      birthDateStr,
      sex,
      options.inpatient,
      options.caseId,
      cutoffMs,
      options.isArchivedCutoff,
    )
    const encounterApplicability = this.#extractEncounterScoreApplicability(
      context,
      options.patientId,
      options.encounterId,
      options.caseId,
      options.inpatient,
      options.now,
      options.isArchivedCutoff,
    )
    const onAntihypertensive = this.#extractAntihypertensiveFlag(
      context,
      options.patientId,
      options.encounterId,
      options.inpatient,
      options.caseId,
      options.now,
      history.hypertensionConditionRefs,
      options.isArchivedCutoff,
    )
    const lipidStratification = this.#extractPatientLipidStratification(
      context,
      options.patientId,
      options.encounterId,
      options.caseId,
      options.now,
      labs.latestLipidObservationMs,
      options.isArchivedCutoff,
      ineligibleObservationIds,
    )
    const readReportedRisk = <T>(code: string, schema: z.ZodType<T>): { source: ClinicalScoreSourceReference; value: T } | undefined => {
      if (riskAssessment.questionnaireAnswers?.some(answer => normalizeBedsideItemCode(answer.code) === code && answer.presence === 'unknown')) return undefined
      const fact = evaluatedLedger?.facts
        .filter(fact => fact.provenance.recordType === 'ClinicalReportedFact'
          && fact.category === 'bedside-questionnaire' && normalizeBedsideItemCode(fact.itemCode.code) === code
          && isReportedRiskInSubjectScope(fact, { kind: options.inpatient ? 'inpatient' : 'outpatient', id: options.caseId }))
        .sort((a, b) => (b.effectiveAt ?? b.reportedAt ?? b.ingestedAt).localeCompare(a.effectiveAt ?? a.reportedAt ?? a.ingestedAt)
          || b.ingestedAt.localeCompare(a.ingestedAt) || a.factId.localeCompare(b.factId))[0]
      if (fact === undefined || !fact.eligibleForScoringAndRedLine || !fact.clinicianVerification.verified) return undefined
      const parsed = schema.safeParse(fact.value.normalizedValue)
      if (!parsed.success) return undefined
      return { value: parsed.data, source: {
        label: `已采信自报 ${fact.itemCode.display}`.slice(0, 120),
        reference: fact.provenance.recordId, versionId: fact.provenance.recordVersion,
      } }
    }
    const fields = clinicalRiskAssessmentFieldsInputSchema.shape
    const reportedRisk = {
      anginaEpisodes24h: readReportedRisk('angina-episodes-24h', fields.anginaEpisodes24h.unwrap().unwrap()),
      aspirinUsedLast7Days: readReportedRisk('aspirin-used-last-7-days', fields.aspirinUsedLast7Days.unwrap().unwrap()),
      cardiacArrestOnAdmission: readReportedRisk('cardiac-arrest-on-admission', fields.cardiacArrestOnAdmission.unwrap().unwrap()),
      familyHistoryPrematureCad: readReportedRisk('family-history-premature-cad', fields.familyHistoryPrematureCad.unwrap().unwrap()),
      killipClass: readReportedRisk('killip-class', fields.killipClass.unwrap().unwrap()),
      knownCoronaryStenosisGe50: readReportedRisk('known-coronary-stenosis-ge-50', fields.knownCoronaryStenosisGe50.unwrap().unwrap()),
      priorBleedingHistory: readReportedRisk('prior-bleeding-history', fields.priorBleedingHistory.unwrap().unwrap()),
      smokingStatus: readReportedRisk('smoking-status', fields.smokingStatus.unwrap().unwrap()),
      stSegmentDeviation: readReportedRisk('st-segment-deviation', fields.stSegmentDeviation.unwrap().unwrap()),
    }
    const bedsideKnownStenosis =
      riskRef !== undefined && riskAssessment.values.knownCoronaryStenosisGe50 !== null
        ? { source: riskRef, value: riskAssessment.values.knownCoronaryStenosisGe50 }
        : undefined
    const effectiveKnownStenosis =
      history.knownCoronaryRevascularizationOrStenosisGe50?.value === true
        ? history.knownCoronaryRevascularizationOrStenosisGe50
        : bedsideKnownStenosis?.value === true
          ? bedsideKnownStenosis
          : (history.knownCoronaryRevascularizationOrStenosisGe50 ?? bedsideKnownStenosis ?? reportedRisk.knownCoronaryStenosisGe50)
    const facts: ClinicalScoreObjectiveFacts = {
      ...(reportedRisk.anginaEpisodes24h === undefined ? {} : { anginaEpisodes24h: reportedRisk.anginaEpisodes24h }),
      ...(reportedRisk.cardiacArrestOnAdmission === undefined ? {} : { cardiacArrestOnAdmission: reportedRisk.cardiacArrestOnAdmission }),
      ...(reportedRisk.killipClass === undefined ? {} : { killipClass: reportedRisk.killipClass }),
      ...(reportedRisk.stSegmentDeviation === undefined ? {} : { stSegmentDeviation: reportedRisk.stSegmentDeviation }),
      ...(reportedRisk.smokingStatus === undefined ? {} : { smokingStatus: reportedRisk.smokingStatus }),
      ...(reportedRisk.aspirinUsedLast7Days === undefined ? {} : { aspirinUsedLast7Days: reportedRisk.aspirinUsedLast7Days }),
      ...(reportedRisk.priorBleedingHistory === undefined ? {} : { priorBleedingHistory: reportedRisk.priorBleedingHistory }),
      ...(reportedRisk.familyHistoryPrematureCad === undefined ? {} : { familyHistoryPrematureCad: reportedRisk.familyHistoryPrematureCad }),
      acsPresentation: encounterApplicability.acsPresentation,
      pciDaptIndication: encounterApplicability.pciDaptIndication,
      uaNstemiPresentation: encounterApplicability.uaNstemiPresentation,
      ...(labs.sameSpecimenTcHdl === undefined ? {} : { sameSpecimenTcHdl: labs.sameSpecimenTcHdl }),
      ...(admissionAge === undefined ? {} : { admissionAgeYears: { source: patientRef, value: admissionAge } }),
      ...(age === undefined ? {} : { ageYears: { source: patientRef, value: age } }),
      ...(sex === undefined ? {} : { sex: { source: patientRef, value: sex } }),
      admissionHeartRateBpm:
        effectiveAdmissionVital === null || admissionVitalRef === undefined
          ? null
          : { source: admissionVitalRef, value: effectiveAdmissionVital.pulseBpm },
      admissionSystolicBpMmHg:
        effectiveAdmissionVital === null
        || admissionVitalRef === undefined
        || effectiveAdmissionVital.bloodPressure.systolicMmHg <= effectiveAdmissionVital.bloodPressure.diastolicMmHg
          ? null
          : { source: admissionVitalRef, value: effectiveAdmissionVital.bloodPressure.systolicMmHg },
      ...(options.vitalSummary === null || vitalRef === undefined
        ? {}
        : {
            heartRateBpm: { source: vitalRef, value: options.vitalSummary.pulseBpm },
            ...(options.vitalSummary.bloodPressure.systolicMmHg > options.vitalSummary.bloodPressure.diastolicMmHg
              ? {
                  diastolicBpMmHg: { source: vitalRef, value: options.vitalSummary.bloodPressure.diastolicMmHg },
                  systolicBpMmHg: { source: vitalRef, value: options.vitalSummary.bloodPressure.systolicMmHg },
                }
              : {}),
          }),
      ...(effectiveLatestHeightVital == null
        || latestHeightRef === undefined
        || effectiveLatestHeightVital.heightCm === undefined
        ? {}
        : { heightCm: { source: latestHeightRef, value: effectiveLatestHeightVital.heightCm } }),
      ...(effectiveLatestWeightVital == null
        || latestWeightRef === undefined
        || effectiveLatestWeightVital.weightKg === undefined
        ? {}
        : { weightKg: { source: latestWeightRef, value: effectiveLatestWeightVital.weightKg } }),
      baselineWeightKg:
        effectiveBaselineWeightVital === null
        || baselineWeightRef === undefined
        || effectiveBaselineWeightVital.weightKg === undefined
          ? null
          : { source: baselineWeightRef, value: effectiveBaselineWeightVital.weightKg },
      admissionSerumCreatinine: labs.admissionSerumCreatinine,
      baselineSerumCreatinine: labs.baselineSerumCreatinine,
      ...(labs.serumCreatinine === undefined ? {} : { serumCreatinine: labs.serumCreatinine }),
      ...(labs.elevatedCardiacBiomarker === undefined ? {} : { elevatedCardiacBiomarker: labs.elevatedCardiacBiomarker }),
      baselineWbc: labs.baselineWbc,
      ...(labs.wbc === undefined ? {} : { wbc: labs.wbc }),
      baselineHemoglobin: labs.baselineHemoglobin,
      ...(labs.hemoglobin === undefined ? {} : { hemoglobin: labs.hemoglobin }),
      ...(labs.totalCholesterol === undefined ? {} : { totalCholesterol: labs.totalCholesterol }),
      ...(labs.hdlCholesterol === undefined ? {} : { hdlCholesterol: labs.hdlCholesterol }),
      ...(labs.ldlCholesterol === undefined ? {} : { ldlCholesterol: labs.ldlCholesterol }),
      ...(labs.nonHdlPairedTcCholesterol === undefined
        ? {}
        : { nonHdlPairedTcCholesterol: labs.nonHdlPairedTcCholesterol }),
      ...(labs.nonHdlPairedHdlCholesterol === undefined
        ? {}
        : { nonHdlPairedHdlCholesterol: labs.nonHdlPairedHdlCholesterol }),
      ...(lipidStratification.lipidLoweringMedicationActive === undefined
        ? {}
        : { lipidLoweringMedicationActive: lipidStratification.lipidLoweringMedicationActive }),
      ...(lipidStratification.pretreatmentTotalCholesterol === undefined
        ? {}
        : { pretreatmentTotalCholesterol: lipidStratification.pretreatmentTotalCholesterol }),
      ...(lipidStratification.pretreatmentHdlCholesterol === undefined
        ? {}
        : { pretreatmentHdlCholesterol: lipidStratification.pretreatmentHdlCholesterol }),
      ...(lipidStratification.pretreatmentLdlCholesterol === undefined
        ? {}
        : { pretreatmentLdlCholesterol: lipidStratification.pretreatmentLdlCholesterol }),
      ...(lipidStratification.pretreatmentNonHdlPairedTcCholesterol === undefined
        ? {}
        : { pretreatmentNonHdlPairedTcCholesterol: lipidStratification.pretreatmentNonHdlPairedTcCholesterol }),
      ...(lipidStratification.pretreatmentNonHdlPairedHdlCholesterol === undefined
        ? {}
        : { pretreatmentNonHdlPairedHdlCholesterol: lipidStratification.pretreatmentNonHdlPairedHdlCholesterol }),
      ...(lipidStratification.pretreatmentSameSpecimenTcHdl === undefined
        ? {}
        : { pretreatmentSameSpecimenTcHdl: lipidStratification.pretreatmentSameSpecimenTcHdl }),
      ...(riskRef !== undefined && riskAssessment.values.killipClass !== null
        ? { killipClass: { source: riskRef, value: riskAssessment.values.killipClass } }
        : {}),
      ...(riskRef !== undefined && riskAssessment.values.cardiacArrestOnAdmission !== null
        ? { cardiacArrestOnAdmission: { source: riskRef, value: riskAssessment.values.cardiacArrestOnAdmission } }
        : {}),
      ...(riskRef !== undefined && riskAssessment.values.anginaEpisodes24h !== null
        ? { anginaEpisodes24h: { source: riskRef, value: riskAssessment.values.anginaEpisodes24h } }
        : {}),
      ...(riskAssessment.effectiveStSegmentDeviation !== null
        ? {
            stSegmentDeviation: {
              source: {
                label: riskAssessment.effectiveStSegmentDeviation.source === 'ecg-report' ? '12 导联心电图报告' : '床旁 ST 段评估',
                reference: riskAssessment.effectiveStSegmentDeviation.sourceReference,
                versionId: riskAssessment.effectiveStSegmentDeviation.versionId,
              },
              value: riskAssessment.effectiveStSegmentDeviation.value,
            },
          }
        : {}),
      ...(riskRef !== undefined && riskAssessment.values.aspirinUsedLast7Days !== null
        ? { aspirinUsedLast7Days: { source: riskRef, value: riskAssessment.values.aspirinUsedLast7Days } }
        : {}),
      ...(riskRef !== undefined && riskAssessment.values.smokingStatus !== null
        ? { smokingStatus: { source: riskRef, value: riskAssessment.values.smokingStatus } }
        : {}),
      ...(riskRef !== undefined && riskAssessment.values.priorBleedingHistory !== null
        ? { priorBleedingHistory: { source: riskRef, value: riskAssessment.values.priorBleedingHistory } }
        : {}),
      ...(riskRef !== undefined && riskAssessment.values.familyHistoryPrematureCad !== null
        ? { familyHistoryPrematureCad: { source: riskRef, value: riskAssessment.values.familyHistoryPrematureCad } }
        : {}),
      antihypertensiveMedicationActive: onAntihypertensive,
      ...(history.cadOnsetAgeYears === undefined ? {} : { cadOnsetAgeYears: history.cadOnsetAgeYears }),
      ...(ckdChronicity.ckdLt30Chronicity === undefined ? {} : { ckdLt30Chronicity: ckdChronicity.ckdLt30Chronicity }),
      ...(ckdChronicity.ckdLt60Chronicity === undefined ? {} : { ckdLt60Chronicity: ckdChronicity.ckdLt60Chronicity }),
      confirmedDiagnoses: history.confirmedDiagnoses,
      ...(effectiveKnownStenosis === undefined
        ? {}
        : { knownCoronaryRevascularizationOrStenosisGe50: effectiveKnownStenosis }),
      ...(history.priorCoronaryRevascularization === undefined
        ? {}
        : { priorCoronaryRevascularization: history.priorCoronaryRevascularization }),
      ...(history.severeAscvdEventCount === undefined
        ? {}
        : { severeAscvdEventCount: history.severeAscvdEventCount }),
    }

    return {
      encounterId: options.encounterId,
      encounterVersion: options.encounterVersion,
      evaluatedAt: options.evaluatedAt,
      riskAssessment,
      scores: evaluateClinicalScores(facts),
      vitalSigns: options.vitalSummary,
    }
  }

  #extractEncounterScoreApplicability(
    context: ActorContext,
    patientId: string,
    encounterId: string,
    caseId: string,
    inpatient: CdsInpatientDataPort | undefined,
    nowIso: string,
    isArchivedCutoff: boolean,
  ): {
    acsPresentation: { source?: ClinicalScoreSourceReference; value: boolean }
    pciDaptIndication: { source?: ClinicalScoreSourceReference; value: boolean }
    uaNstemiPresentation: { source?: ClinicalScoreSourceReference; value: boolean }
  } {
    let acsSource: ClinicalScoreSourceReference | undefined
    let uaNstemiSource: ClinicalScoreSourceReference | undefined
    let stemiSource: ClinicalScoreSourceReference | undefined
    let genericAcsSource: ClinicalScoreSourceReference | undefined

    // 1. Check presentation 12-lead ECG for acute ST-segment elevation
    const ecgRows = this.#clinicalData.listCaseEcgExaminationReports(context, caseId, { excludeSuperseded: true })
    const revisionIndex = this.#buildReportRevisionIndex(context)
    const sortedPresentationEcgs = ecgRows
      .map((row, seq) => {
        const report = diagnosticReportResourceSchema.safeParse(this.#fhir.read(context, 'DiagnosticReport', row.diagnosticReportId))
        const fallbackEffStr = report.success
          ? (report.data.effectiveDateTime ?? report.data.issued ?? row.issuedAt ?? row.authoredAt ?? undefined)
          : (row.issuedAt ?? row.authoredAt ?? undefined)
        const effStr = revisionIndex.resolveReportOriginalIso(row.diagnosticReportId, fallbackEffStr)
        const tsMs = parseIsoTimestampMs(effStr)
        return { report, row, seq, timestampMs: tsMs ?? undefined }
      })
      .sort((a, b) => {
        if (a.timestampMs !== undefined && b.timestampMs !== undefined && a.timestampMs !== b.timestampMs) {
          return a.timestampMs - b.timestampMs
        }
        return a.seq - b.seq
      })
    let hasExplicitNonStElevationEcg = false
    for (const { report, row } of sortedPresentationEcgs) {
      if (!report.success || !['final', 'amended', 'corrected'].includes(report.data.status ?? '')) continue
      const content = investigationResultContentSchema.safeParse(JSON.parse(row.contentJson))
      if (!content.success) continue
      const combinedText = [
        content.data.conclusion,
        ...content.data.results.map(item => typeof item.value === 'string' ? item.value : ''),
      ].filter(Boolean).join('；')
      if (hasPositiveStElevationText(combinedText)) {
        stemiSource = {
          label: '首份 12 导联心电图 ST 段抬高',
          reference: `DiagnosticReport/${row.diagnosticReportId}`,
          versionId: report.data.meta?.versionId ?? '1',
        }
      } else {
        const hasCompleteLeadStAssessment = ['st-t-anterior', 'st-t-inferior', 'st-t-lateral'].every(leadCode => {
          const entry = content.data.results.find(item => item.code === leadCode)
          return (
            entry !== undefined
            && typeof entry.value === 'string'
            && (isExplicitNormalStLead(entry.value, entry.interpretation) || hasPositiveStDeviationText(entry.value))
          )
        })
        const hasExplicitNoStElevationConclusion =
          /(?:无|未见|否认)(?:明显)?\s*ST\s*段?\s*(?:抬高|上抬)|\bno\s+ST[- ]?(?:segment\s*)?elevation\b/i.test(combinedText)
        if (hasCompleteLeadStAssessment || hasExplicitNoStElevationConclusion) {
          hasExplicitNonStElevationEcg = true
        }
      }
      // Restrict STEMI/non-ST-elevation ECG subtype evaluation strictly to the earliest valid presentation 12-lead ECG
      break
    }

    // 2. Check current Encounter Condition resources (confirmed or working provisional)
    const encCondParams = new URLSearchParams({ _count: '100', encounter: `Encounter/${encounterId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'Condition', encCondParams)
      for (const raw of page.resources) {
        const parsed = conditionResourceSchema.safeParse(raw)
        if (!parsed.success) continue
        const verStatus = parsed.data.verificationStatus?.coding?.[0]?.code
        const clinStatus = parsed.data.clinicalStatus?.coding?.[0]?.code
        if (verStatus === 'entered-in-error' || verStatus === 'refuted') continue
        if (clinStatus === 'inactive' || clinStatus === 'resolved') continue
        const codes = (parsed.data.code?.coding ?? []).map(c => c.code?.trim().toUpperCase() ?? '').filter(Boolean)
        const text = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
        const ref: ClinicalScoreSourceReference = {
          label: parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? `诊断 ${parsed.data.id}`,
          reference: `Condition/${parsed.data.id}`,
          versionId: parsed.data.meta?.versionId ?? '1',
        }
        const subtype = clinicalScorePresentation(codes, text)
        const isStemi = subtype === 'stemi'
        const isUaNstemi = subtype === 'ua-nstemi'
        const isGenericAcs = subtype === 'acs'
        if (isStemi) {
          stemiSource ??= ref
          acsSource ??= ref
        } else if (isUaNstemi) {
          uaNstemiSource ??= ref
          acsSource ??= ref
        } else if (isGenericAcs) {
          genericAcsSource ??= ref
          acsSource ??= ref
        }
      }
      if (page.nextCursor === undefined) break
      encCondParams.set('_cursor', page.nextCursor)
    }

    const effectiveUaNstemiSource =
      stemiSource !== undefined
        ? undefined
        : (uaNstemiSource ?? (genericAcsSource !== undefined && hasExplicitNonStElevationEcg ? genericAcsSource : undefined))

    // 3. Check PCI / coronary stenting + DAPT indication for PRECISE-DAPT
    const nowMs = parseIsoTimestampMs(nowIso) ?? Number.NaN
    const encounterTimeCache = new Map<string, number | undefined>()
    let pciStentEncounterSource: ClinicalScoreSourceReference | undefined
    let priorCoronaryStentSource: ClinicalScoreSourceReference | undefined
    let hasActiveP2y12 = false
    let hasActiveAspirin = false
    let activeP2y12Source: ClinicalScoreSourceReference | undefined

    if (inpatient !== undefined) {
      const surgery = inpatient.readSurgerySummary(context, caseId)
      for (const req of surgery.requests) {
        if (req.status === 'cancelled') continue
        if (matchesCoronaryStent([req.plannedProcedure.coding.code], req.plannedProcedure.coding.display)) {
          pciStentEncounterSource ??= {
            label: req.plannedProcedure.coding.display,
            reference: `ServiceRequest/${req.id}`,
            versionId: String(req.version),
          }
        }
      }
      for (const exec of surgery.executions) {
        if (matchesCoronaryStent([exec.actualProcedure.coding.code], exec.actualProcedure.coding.display)) {
          pciStentEncounterSource ??= {
            label: exec.actualProcedure.coding.display,
            reference: `Procedure/${exec.id}`,
            versionId: '1',
          }
        }
      }
      const activeOrders = this.#clinicalData.listActiveExecutedInpatientMedicationOrders(context, caseId)
      for (const order of activeOrders) {
        const hay = `${order.catalogItemId} ${order.display}`
        if (/氯吡格雷|替格瑞洛|普拉格雷|clopidogrel|ticagrelor|prasugrel/i.test(hay)) {
          hasActiveP2y12 = true
          activeP2y12Source ??= {
            label: `在用医嘱 ${order.display}`,
            reference: `MedicationRequest/${order.orderId}`,
            versionId: String(order.version),
          }
        }
        if (/阿司匹林|aspirin/i.test(hay)) {
          hasActiveAspirin = true
        }
      }
    }

    if (pciStentEncounterSource === undefined) {
      const procParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
      for (;;) {
        const page = this.#fhir.search(context, 'Procedure', procParams)
        for (const raw of page.resources) {
          const parsed = procedureResourceSchema.safeParse(raw)
          if (!parsed.success || !['completed', 'in-progress'].includes(parsed.data.status ?? '')) continue
          const codes = (parsed.data.code?.coding ?? []).map(c => c.code ?? '').filter(Boolean)
          const text = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
          if (matchesCoronaryStent(codes, text)) {
            const ref: ClinicalScoreSourceReference = {
              label: parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? `操作 ${parsed.data.id}`,
              reference: `Procedure/${parsed.data.id}`,
              versionId: parsed.data.meta?.versionId ?? '1',
            }
            if (parsed.data.encounter?.reference === `Encounter/${encounterId}`) {
              pciStentEncounterSource ??= ref
            } else if (parsed.data.status === 'completed') {
              const procTsMs =
                parseResourceTimestampMs(parsed.data.performedDateTime ?? parsed.data.performedPeriod?.start)
                ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
              if (Number.isFinite(nowMs) && (procTsMs === undefined ? isArchivedCutoff : procTsMs > nowMs)) continue
              priorCoronaryStentSource ??= ref
            }
          }
        }
        if (page.nextCursor === undefined) break
        procParams.set('_cursor', page.nextCursor)
      }
    }

    if (pciStentEncounterSource === undefined && priorCoronaryStentSource === undefined) {
      const stentCondParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
      for (;;) {
        const page = this.#fhir.search(context, 'Condition', stentCondParams)
        for (const raw of page.resources) {
          const parsed = conditionResourceSchema.safeParse(raw)
          if (!parsed.success || parsed.data.verificationStatus?.coding?.[0]?.code !== 'confirmed') continue
          if (parsed.data.encounter?.reference !== `Encounter/${encounterId}` && Number.isFinite(nowMs)) {
            const condTsMs =
              parseResourceTimestampMs(parsed.data.recordedDate ?? parsed.data.onsetDateTime ?? parsed.data.onsetPeriod?.start)
              ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
            if (condTsMs === undefined ? isArchivedCutoff : condTsMs > nowMs) continue
          }
          const codes = (parsed.data.code?.coding ?? []).map(c => c.code?.trim().toUpperCase() ?? '')
          const text = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
          if (
            codes.some(code => code.startsWith('Z95.5') || code.startsWith('Z98.61'))
            || (/冠脉支架置入术后|支架植入术后|PCI术后|coronary stent/i.test(text) && !/(?:无|否认|排除)/i.test(text))
          ) {
            priorCoronaryStentSource = {
              label: parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? `诊断 ${parsed.data.id}`,
              reference: `Condition/${parsed.data.id}`,
              versionId: parsed.data.meta?.versionId ?? '1',
            }
            break
          }
        }
        if (priorCoronaryStentSource !== undefined || page.nextCursor === undefined) break
        stentCondParams.set('_cursor', page.nextCursor)
      }
    }

    if (pciStentEncounterSource === undefined && priorCoronaryStentSource !== undefined && (!hasActiveP2y12 || !hasActiveAspirin)) {
      const localPrescriptionByMedReqId = this.#clinicalData.readLocalPrescriptionMetaByMedicationRequestId(context)
      const withdrawnIds = this.#clinicalData.listWithdrawnPrescriptionMedicationRequestIds(context)
      const medParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
      for (;;) {
        const page = this.#fhir.search(context, 'MedicationRequest', medParams)
        for (const raw of page.resources) {
          const parsed = medicationRequestResourceSchema.safeParse(raw)
          if (!parsed.success || parsed.data.status !== 'active' || withdrawnIds.has(parsed.data.id)) continue
          const display = [
            parsed.data.medication?.reference?.display,
            parsed.data.medication?.concept?.text,
            ...(parsed.data.medication?.concept?.coding ?? []).map(c => c.display),
          ].filter(Boolean).join(' ')
          const isP2y12 = /氯吡格雷|替格瑞洛|普拉格雷|clopidogrel|ticagrelor|prasugrel/i.test(display)
          const isAspirin = /阿司匹林|aspirin/i.test(display)
          if (!isP2y12 && !isAspirin) continue
          const isCurrentEncounter = parsed.data.encounter?.reference === `Encounter/${encounterId}`
          if (!isCurrentEncounter && Number.isFinite(nowMs)) {
            const medTsMs =
              parseResourceTimestampMs(parsed.data.authoredOn)
              ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
            if (medTsMs === undefined ? isArchivedCutoff : medTsMs > nowMs) continue
          }
          const rawDaptBoundsMs = resolveMedicationBoundsDurationMs(
            parsed.data.dosageInstruction?.[0]?.timing?.repeat?.boundsDuration
            ?? parsed.data.dispenseRequest?.expectedSupplyDuration,
          )
          if (rawDaptBoundsMs === 'invalid') continue
          const delivery = this.#readMedicationDeliveryEvidence(
            context,
            parsed.data.id,
            nowMs,
            isArchivedCutoff,
          )
          if (!delivery.hasEvidence) continue
          const daptBoundsMs = rawDaptBoundsMs ?? localPrescriptionByMedReqId.get(parsed.data.id)?.courseDurationMs
          if (Number.isFinite(nowMs)) {
            if (daptBoundsMs !== undefined) {
              const anchorMs = delivery.earliestEvidenceMs ?? parseResourceTimestampMs(parsed.data.authoredOn)
              const inCourseWindow = anchorMs !== undefined && nowMs >= anchorMs && nowMs <= anchorMs + daptBoundsMs
              if (!inCourseWindow && !delivery.hasActiveSupplyAtCutoff) continue
            } else if (!delivery.hasOpenEndedEvidence && !delivery.hasActiveSupplyAtCutoff) {
              continue
            }
          }
          if (isP2y12) {
            hasActiveP2y12 = true
            activeP2y12Source ??= {
              label: `在用处方 ${display || parsed.data.id}`,
              reference: `MedicationRequest/${parsed.data.id}`,
              versionId: parsed.data.meta?.versionId ?? '1',
            }
          }
          if (isAspirin) {
            hasActiveAspirin = true
          }
        }
        if ((hasActiveP2y12 && hasActiveAspirin) || page.nextCursor === undefined) break
        medParams.set('_cursor', page.nextCursor)
      }
    }

    const pciDaptSource =
      pciStentEncounterSource
      ?? (priorCoronaryStentSource !== undefined && hasActiveP2y12 && hasActiveAspirin
        ? (activeP2y12Source ?? priorCoronaryStentSource)
        : undefined)

    return {
      acsPresentation: acsSource === undefined ? { value: false } : { source: acsSource, value: true },
      pciDaptIndication: pciDaptSource === undefined ? { value: false } : { source: pciDaptSource, value: true },
      uaNstemiPresentation:
        effectiveUaNstemiSource !== undefined
          ? { source: effectiveUaNstemiSource, value: true }
          : stemiSource !== undefined
            ? { source: stemiSource, value: false }
            : { value: false },
    }
  }

  #extractPatientEgfrChronicity(
    context: RepositoryContext,
    patientId: string,
    encounterId: string,
    birthDateStr: string | undefined,
    fallbackAgeYears: number,
    sex: 'male' | 'female',
    cutoffMs: number,
    ineligibleObservationIds?: ReadonlySet<string>,
  ): {
    ckdLt30Chronicity?: { source: ClinicalScoreSourceReference; value: 'confirmed' | 'excluded' }
    ckdLt60Chronicity?: { source: ClinicalScoreSourceReference; value: 'confirmed' | 'excluded' }
  } {
    const revisionIndex = this.#buildReportRevisionIndex(context)
    const excludedObsIds = new Set<string>()
    const reportMetaByObsId = new Map<string, { fallbackIso: string | undefined; reportId: string; resultIndex: number }>()
    const reportParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'DiagnosticReport', reportParams)
      for (const raw of page.resources) {
        const parsed = diagnosticReportResourceSchema.safeParse(raw)
        if (!parsed.success) continue
        const isSupersededOrInvalid =
          revisionIndex.supersededReports.has(parsed.data.id)
          || !['final', 'amended', 'corrected'].includes(parsed.data.status ?? '')
        for (const [resultIndex, ref] of (parsed.data.result ?? []).entries()) {
          const obsId = ref.reference?.startsWith('Observation/') ? ref.reference.slice('Observation/'.length) : undefined
          if (!obsId) continue
          if (isSupersededOrInvalid) {
            excludedObsIds.add(obsId)
          } else {
            reportMetaByObsId.set(obsId, {
              fallbackIso: parsed.data.effectiveDateTime ?? parsed.data.issued,
              reportId: parsed.data.id,
              resultIndex,
            })
          }
        }
      }
      if (page.nextCursor === undefined) break
      reportParams.set('_cursor', page.nextCursor)
    }

    const hits: Array<{ egfr: number; source: ClinicalScoreSourceReference; timestampMs: number }> = []
    const obsParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'Observation', obsParams)
      for (const raw of page.resources) {
        const obs = observationResourceSchema.safeParse(raw)
        if (!obs.success || excludedObsIds.has(obs.data.id) || ineligibleObservationIds?.has(obs.data.id)) continue
        if (!['final', 'amended', 'corrected'].includes(obs.data.status ?? '')) continue
        const codes = new Set(
          (obs.data.code?.coding ?? [])
            .map(item => item.code?.trim())
            .filter((item): item is string => Boolean(item)),
        )
        const display = [
          obs.data.code?.text,
          ...(obs.data.code?.coding ?? []).map(item => item.display),
        ].filter((item): item is string => Boolean(item)).join(' ')
        const unit = obs.data.valueQuantity?.code ?? obs.data.valueQuantity?.unit
        const quantity = obs.data.valueQuantity?.value
        if (
          quantity === undefined
          || unit === undefined
          || clinicalScoreLabCode([...codes], display) !== '2160-0'
        ) {
          continue
        }
        const reportMeta = reportMetaByObsId.get(obs.data.id)
        const rawTs = revisionIndex.resolveObservationOriginalIso(
          reportMeta?.reportId,
          reportMeta?.resultIndex,
          obs.data,
          reportMeta?.fallbackIso,
        )
        const tsMs = parseResourceTimestampMs(rawTs) ?? Number.NaN
        if (!Number.isFinite(tsMs)) continue
        if (obs.data.encounter?.reference !== `Encounter/${encounterId}` && (!Number.isFinite(cutoffMs) || tsMs > cutoffMs)) continue
        const obsDay = rawTs ? toShanghaiCalendarDate(rawTs) : ''
        const obsAge =
          obsDay && birthDateStr
            ? (completedAgeYears(birthDateStr, obsDay) ?? fallbackAgeYears)
            : fallbackAgeYears
        if (obsAge < 18 || obsAge > 120) continue
        try {
          const egfr = calculateCkdEpi2021Egfr({
            ageYears: obsAge,
            serumCreatinine: { unit, value: quantity },
            sex,
          }).value
          hits.push({
            egfr,
            source: {
              label: obs.data.code?.coding?.[0]?.display ?? obs.data.code?.text ?? `检验 ${obs.data.id}`,
              reference: `Observation/${obs.data.id}`,
              versionId: obs.data.meta?.versionId ?? '1',
            },
            timestampMs: tsMs,
          })
        } catch {
          // ignore malformed out-of-bounds historical value
        }
      }
      if (page.nextCursor === undefined) break
      obsParams.set('_cursor', page.nextCursor)
    }

    if (hits.length < 2) return {}
    hits.sort((a, b) => a.timestampMs - b.timestampMs)
    const latest = hits.at(-1)!
    const NINETY_DAYS_MS = 90 * 86_400_000

    const evaluateThreshold = (
      threshold: number,
    ): { source: ClinicalScoreSourceReference; value: 'confirmed' | 'excluded' } | undefined => {
      if (latest.egfr >= threshold) return undefined
      let lastAbove: (typeof hits)[number] | undefined
      let streakStart = latest
      for (let i = hits.length - 1; i >= 0; i--) {
        const item = hits[i]!
        if (item.egfr >= threshold) {
          lastAbove = item
          break
        }
        streakStart = item
      }
      if (lastAbove !== undefined && latest.timestampMs - lastAbove.timestampMs < NINETY_DAYS_MS) {
        return { source: lastAbove.source, value: 'excluded' }
      }
      if (latest.timestampMs - streakStart.timestampMs >= NINETY_DAYS_MS) {
        return { source: streakStart.source, value: 'confirmed' }
      }
      return undefined
    }

    const ckdLt60Chronicity = evaluateThreshold(60)
    const ckdLt30Chronicity = evaluateThreshold(30)
    return {
      ...(ckdLt30Chronicity === undefined ? {} : { ckdLt30Chronicity }),
      ...(ckdLt60Chronicity === undefined ? {} : { ckdLt60Chronicity }),
    }
  }

  #extractLaboratoryAnalytes(
    context: RepositoryContext,
    caseId: string,
    legacyDiagnosticReportId: string | null,
    inpatientTimingGate?:
      | {
          admissionAnchorMs: number | undefined
          earliestMedExecMs: number | undefined
          earliestSurgeryMs: number | undefined
        }
      | undefined,
    factGate?: {
      ineligibleObservationIds: ReadonlySet<string>
      verifiedSupplementalFacts: readonly ClinicalFact[]
      eligibleIngestedLocalFacts?: readonly ClinicalFact[]
      eligibleIngestedByObsId?: ReadonlyMap<string, unknown>
      historicalCutoffMs?: number | undefined
    },
  ) {
    const rows = this.#clinicalData.listCaseActiveLaboratoryReports(context, caseId)
    const reportEntries = rows.map(row => ({ reportId: row.diagnosticReportId, reportTime: row.reportTime }))
    if (legacyDiagnosticReportId !== null && !reportEntries.some(item => item.reportId === legacyDiagnosticReportId)) {
      reportEntries.push({ reportId: legacyDiagnosticReportId, reportTime: null })
    }

    const creatinineHitsDesc: Array<{
      source: ClinicalScoreSourceReference
      timestampMs: number | undefined
      value: { unit: string; value: number }
    }> = []
    const troponinHitsDesc: Array<{
      elevated: boolean
      source: ClinicalScoreSourceReference
      timestampMs: number | undefined
    }> = []
    const wbcHitsDesc: Array<{
      source: ClinicalScoreSourceReference
      timestampMs: number | undefined
      value: { unit: string; value: number }
    }> = []
    const hemoglobinHitsDesc: Array<{
      source: ClinicalScoreSourceReference
      timestampMs: number | undefined
      value: { unit: string; value: number }
    }> = []
    const tcHitsDesc: Array<{
      source: ClinicalScoreSourceReference
      specimenKey: string
      timestampMs: number | undefined
      value: { unit: string; value: number }
    }> = []
    const hdlHitsDesc: Array<{
      source: ClinicalScoreSourceReference
      specimenKey: string
      timestampMs: number | undefined
      value: { unit: string; value: number }
    }> = []
    const ldlHitsDesc: Array<{
      source: ClinicalScoreSourceReference
      timestampMs: number | undefined
      value: { unit: string; value: number }
    }> = []

    const seenReportObservationIds = new Set<string>()
    const revisionIndex = this.#buildReportRevisionIndex(context)
    for (const { reportId, reportTime } of reportEntries) {
      const rawReport = this.#fhir.read(context, 'DiagnosticReport', reportId)
      const report = diagnosticReportResourceSchema.safeParse(rawReport)
      if (!report.success || !['final', 'amended', 'corrected'].includes(report.data.status ?? '')) continue
      const reportTsMs = parseResourceTimestampMs(report.data.issued ?? reportTime ?? report.data.effectiveDateTime)
      if (factGate?.historicalCutoffMs !== undefined && reportTsMs !== undefined && reportTsMs > factGate.historicalCutoffMs) {
        continue
      }
      const rootReportId = revisionIndex.resolveRootMeta(reportId)?.rootReportId ?? reportId
      const fallbackReportIso = report.data.effectiveDateTime ?? report.data.issued ?? reportTime ?? undefined
      for (const [resultIndex, ref] of (report.data.result ?? []).entries()) {
        const obsId = ref.reference?.startsWith('Observation/') ? ref.reference.slice('Observation/'.length) : undefined
        if (!obsId) continue
        const obs = observationResourceSchema.safeParse(this.#fhir.read(context, 'Observation', obsId))
        if (!obs.success || !['final', 'amended', 'corrected'].includes(obs.data.status ?? '')) continue
        const obsIssued = typeof obs.data['issued'] === 'string' ? obs.data['issued'] : undefined
        const obsTsMs = parseResourceTimestampMs(obsIssued ?? obs.data.effectiveDateTime ?? fallbackReportIso)
        if (factGate?.historicalCutoffMs !== undefined && obsTsMs !== undefined && obsTsMs > factGate.historicalCutoffMs) {
          continue
        }
        seenReportObservationIds.add(obs.data.id)
        if (factGate?.ineligibleObservationIds.has(obs.data.id)) continue

        const codes = new Set(
          (obs.data.code?.coding ?? [])
            .map(item => item.code?.trim())
            .filter((item): item is string => Boolean(item)),
        )
        const display = [
          obs.data.code?.text,
          ...(obs.data.code?.coding ?? []).map(item => item.display),
        ].filter((item): item is string => Boolean(item)).join(' ')
        const unit = obs.data.valueQuantity?.code ?? obs.data.valueQuantity?.unit
        const quantity = obs.data.valueQuantity?.value
        const source: ClinicalScoreSourceReference = {
          label: obs.data.code?.coding?.[0]?.display ?? obs.data.code?.text ?? `检验 ${obsId}`,
          reference: `Observation/${obs.data.id}`,
          versionId: obs.data.meta?.versionId ?? '1',
        }
        const rawObsIso = revisionIndex.resolveObservationOriginalIso(
          reportId,
          resultIndex,
          obs.data,
          fallbackReportIso,
        )
        const obsTimestampMs = parseResourceTimestampMs(rawObsIso)
        const specimenKey = obs.data.specimen?.reference ?? `DiagnosticReport/${rootReportId}`

        if (
          quantity !== undefined
          && unit !== undefined
          && clinicalScoreLabCode([...codes], display) === '2160-0'
        ) {
          creatinineHitsDesc.push({
            source,
            timestampMs: obsTimestampMs,
            value: { unit, value: quantity },
          })
        }
        if (
          ['89579-7', '10839-9', '6597-9'].includes(clinicalScoreLabCode([...codes], display) ?? '')
        ) {
          const elevated = this.#evaluateTroponinElevation(obs.data)
          if (elevated !== undefined) {
            troponinHitsDesc.push({
              elevated,
              source,
              timestampMs: obsTimestampMs,
            })
          }
        }
        if (
          quantity !== undefined
          && unit !== undefined
          && clinicalScoreLabCode([...codes], display) === '6690-2'
        ) {
          wbcHitsDesc.push({
            source,
            timestampMs: obsTimestampMs,
            value: { unit, value: quantity },
          })
        }
        if (
          quantity !== undefined
          && unit !== undefined
          && clinicalScoreLabCode([...codes], display) === '718-7'
        ) {
          hemoglobinHitsDesc.push({
            source,
            timestampMs: obsTimestampMs,
            value: { unit, value: quantity },
          })
        }
        if (
          quantity !== undefined
          && unit !== undefined
          && clinicalScoreLabCode([...codes], display) === '2093-3'
        ) {
          tcHitsDesc.push({
            source,
            specimenKey,
            timestampMs: obsTimestampMs,
            value: { unit, value: quantity },
          })
        }
        if (
          quantity !== undefined
          && unit !== undefined
          && clinicalScoreLabCode([...codes], display) === '2085-9'
        ) {
          hdlHitsDesc.push({
            source,
            specimenKey,
            timestampMs: obsTimestampMs,
            value: { unit, value: quantity },
          })
        }
        if (
          quantity !== undefined
          && unit !== undefined
          && clinicalScoreLabCode([...codes], display) === '13457-7'
        ) {
          ldlHitsDesc.push({
            source,
            timestampMs: obsTimestampMs,
            value: { unit, value: quantity },
          })
        }
      }
    }

    const appendFactToAnalyteHits = (
      fact: ClinicalFact,
      source: ClinicalScoreSourceReference,
      ingestedObs?: unknown,
    ): void => {
      if (fact.category !== 'laboratory' || (fact.presence === 'not-asked' || fact.presence === 'unknown')) return
      const timestampMs = parseResourceTimestampMs(fact.effectiveAt ?? fact.reportedAt ?? fact.ingestedAt)
      const val = fact.value.normalizedValue
      if (typeof val === 'object' && val !== null && 'value' in val && 'unit' in val) {
        if (fact.itemCode.code === '2160-0' && fact.presence === 'present') creatinineHitsDesc.push({ source, timestampMs, value: val })
        else if (fact.itemCode.code === '6690-2' && fact.presence === 'present') wbcHitsDesc.push({ source, timestampMs, value: val })
        else if (fact.itemCode.code === '718-7' && fact.presence === 'present') hemoglobinHitsDesc.push({ source, timestampMs, value: val })
        else if (fact.itemCode.code === '2093-3' && fact.presence === 'present') tcHitsDesc.push({ source, specimenKey: fact.specimenOrSite?.specimenId ?? fact.sourceContext?.specimenGroup ?? fact.provenance.recordId, timestampMs, value: val })
        else if (fact.itemCode.code === '2085-9' && fact.presence === 'present') hdlHitsDesc.push({ source, specimenKey: fact.specimenOrSite?.specimenId ?? fact.sourceContext?.specimenGroup ?? fact.provenance.recordId, timestampMs, value: val })
        else if (fact.itemCode.code === '13457-7' && fact.presence === 'present') ldlHitsDesc.push({ source, timestampMs, value: val })
        else if (fact.itemCode.code === '89579-7' || fact.itemCode.code === '6597-9' || fact.itemCode.code === '10839-9') {
          const parsedObs = ingestedObs !== undefined ? observationResourceSchema.safeParse(ingestedObs) : undefined
          const obsElevated = parsedObs?.success ? this.#evaluateTroponinElevation(parsedObs.data) : undefined
          const fallbackThreshold = fact.itemCode.code === '10839-9' ? 0.04 : 14
          troponinHitsDesc.push({ elevated: obsElevated ?? val.value > fallbackThreshold, source, timestampMs })
        }
      } else if (
        (fact.itemCode.code === '89579-7' || fact.itemCode.code === '10839-9' || fact.itemCode.code === '6597-9')
        && (typeof val === 'boolean' || typeof val === 'string')
      ) {
        const elevated = typeof val === 'boolean' ? val : /阳性|升高|positive|elevated|high/i.test(val)
        troponinHitsDesc.push({ elevated, source, timestampMs })
      }
    }

    for (const fact of factGate?.eligibleIngestedLocalFacts ?? []) {
      if (seenReportObservationIds.has(fact.provenance.recordId)) continue
      appendFactToAnalyteHits(
        fact,
        {
          label: fact.itemCode.display.slice(0, 120),
          reference: `Observation/${fact.provenance.recordId}`,
          versionId: fact.provenance.recordVersion,
        },
        factGate?.eligibleIngestedByObsId?.get(fact.provenance.recordId),
      )
    }

    for (const fact of factGate?.verifiedSupplementalFacts ?? []) {
      appendFactToAnalyteHits(fact, {
        label: `${fact.provenance.recordType === 'ClinicalReportedFact' ? '已采信自报' : '外院已核实'} ${fact.itemCode.display}`.slice(0, 120),
        reference: fact.provenance.recordId,
        versionId: fact.provenance.recordVersion,
      })
    }

    const troponinChronological = [...troponinHitsDesc]
      .reverse()
      .map((item, seq) => ({ ...item, seq }))
      .sort((a, b) => {
        if (a.timestampMs !== undefined && b.timestampMs !== undefined && a.timestampMs !== b.timestampMs) {
          return a.timestampMs - b.timestampMs
        }
        return a.seq - b.seq
      })
    const qualifiesAsInpatientAdmissionLab = (timestampMs: number | undefined): boolean =>
      qualifiesClinicalScoreMeasurement(timestampMs, inpatientTimingGate, 'admission-lab')
    const qualifiesAsInpatientBaselineLab = (timestampMs: number | undefined): boolean =>
      qualifiesClinicalScoreMeasurement(timestampMs, inpatientTimingGate, 'baseline')

    const initialTroponin = troponinChronological[0]
    let elevatedCardiacBiomarker: ClinicalScoreObjectiveFacts['elevatedCardiacBiomarker']
    if (initialTroponin !== undefined && qualifiesAsInpatientAdmissionLab(initialTroponin.timestampMs)) {
      if (initialTroponin.elevated) {
        elevatedCardiacBiomarker = { source: initialTroponin.source, value: true }
      } else {
        const earlySerialPositive =
          initialTroponin.timestampMs === undefined
            ? undefined
            : troponinChronological.find(
                item =>
                  item.elevated
                  && qualifiesAsInpatientAdmissionLab(item.timestampMs)
                  && item.timestampMs !== undefined
                  && item.timestampMs - initialTroponin.timestampMs! <= 6 * 60 * 60 * 1000,
              )
        elevatedCardiacBiomarker = earlySerialPositive
          ? { source: earlySerialPositive.source, value: true }
          : { source: initialTroponin.source, value: false }
      }
    }

    const creatinineChronological = [...creatinineHitsDesc]
      .reverse()
      .map((item, seq) => ({ ...item, seq }))
      .sort((a, b) => {
        if (a.timestampMs !== undefined && b.timestampMs !== undefined && a.timestampMs !== b.timestampMs) {
          return a.timestampMs - b.timestampMs
        }
        return a.seq - b.seq
      })
    const initialScr = creatinineChronological[0]
    const latestScr = creatinineChronological.at(-1)
    const admissionSerumCreatinine: ClinicalScoreObjectiveFacts['admissionSerumCreatinine'] =
      initialScr !== undefined && qualifiesAsInpatientAdmissionLab(initialScr.timestampMs)
        ? { source: initialScr.source, value: initialScr.value }
        : null
    const baselineSerumCreatinine: ClinicalScoreObjectiveFacts['baselineSerumCreatinine'] =
      initialScr !== undefined && qualifiesAsInpatientBaselineLab(initialScr.timestampMs)
        ? { source: initialScr.source, value: initialScr.value }
        : null
    const serumCreatinine: ClinicalScoreObjectiveFacts['serumCreatinine'] =
      latestScr === undefined ? undefined : { source: latestScr.source, value: latestScr.value }

    const sortChrono = <T extends { timestampMs: number | undefined }>(desc: readonly T[]) =>
      [...desc]
        .reverse()
        .map((item, seq) => ({ ...item, seq }))
        .sort((a, b) => {
          if (a.timestampMs !== undefined && b.timestampMs !== undefined && a.timestampMs !== b.timestampMs) {
            return a.timestampMs - b.timestampMs
          }
          return a.seq - b.seq
        })
    const wbcChronological = sortChrono(wbcHitsDesc)
    const hbChronological = sortChrono(hemoglobinHitsDesc)
    const initialWbc = wbcChronological[0]
    const latestWbc = wbcChronological.at(-1)
    const initialHb = hbChronological[0]
    const latestHb = hbChronological.at(-1)
    const baselineWbc: ClinicalScoreObjectiveFacts['baselineWbc'] =
      initialWbc !== undefined && qualifiesAsInpatientBaselineLab(initialWbc.timestampMs)
        ? { source: initialWbc.source, value: initialWbc.value }
        : null
    const wbc: ClinicalScoreObjectiveFacts['wbc'] =
      latestWbc === undefined ? undefined : { source: latestWbc.source, value: latestWbc.value }
    const baselineHemoglobin: ClinicalScoreObjectiveFacts['baselineHemoglobin'] =
      initialHb !== undefined && qualifiesAsInpatientBaselineLab(initialHb.timestampMs)
        ? { source: initialHb.source, value: initialHb.value }
        : null
    const hemoglobin: ClinicalScoreObjectiveFacts['hemoglobin'] =
      latestHb === undefined ? undefined : { source: latestHb.source, value: latestHb.value }
    const tcChrono = sortChrono(tcHitsDesc)
    const hdlChrono = sortChrono(hdlHitsDesc)
    const latestTc = tcChrono.at(-1)
    const latestHdl = hdlChrono.at(-1)
    const latestLdl = sortChrono(ldlHitsDesc).at(-1)
    const sameSpecimenPair = findLatestSameSpecimenTcHdlPair(tcChrono, hdlChrono)
    const latestLipidObservationMs = [latestLdl?.timestampMs, latestTc?.timestampMs, latestHdl?.timestampMs]
      .filter((item): item is number => item !== undefined)
      .reduce<number | undefined>((max, item) => (max === undefined || item > max ? item : max), undefined)
    const sameSpecimenTcHdl =
      latestTc !== undefined && latestHdl !== undefined
        ? latestTc.specimenKey === latestHdl.specimenKey
        : undefined
    const totalCholesterol: ClinicalScoreObjectiveFacts['totalCholesterol'] =
      latestTc === undefined ? undefined : { source: latestTc.source, value: latestTc.value }
    const hdlCholesterol: ClinicalScoreObjectiveFacts['hdlCholesterol'] =
      latestHdl === undefined ? undefined : { source: latestHdl.source, value: latestHdl.value }
    const ldlCholesterol: ClinicalScoreObjectiveFacts['ldlCholesterol'] =
      latestLdl === undefined ? undefined : { source: latestLdl.source, value: latestLdl.value }
    const nonHdlPairedTcCholesterol: ClinicalScoreObjectiveFacts['nonHdlPairedTcCholesterol'] =
      sameSpecimenPair === undefined ? undefined : { source: sameSpecimenPair.tc.source, value: sameSpecimenPair.tc.value }
    const nonHdlPairedHdlCholesterol: ClinicalScoreObjectiveFacts['nonHdlPairedHdlCholesterol'] =
      sameSpecimenPair === undefined ? undefined : { source: sameSpecimenPair.hdl.source, value: sameSpecimenPair.hdl.value }

    return {
      admissionSerumCreatinine,
      baselineHemoglobin,
      baselineSerumCreatinine,
      baselineWbc,
      elevatedCardiacBiomarker,
      hdlCholesterol,
      hemoglobin,
      latestLipidObservationMs,
      ldlCholesterol,
      nonHdlPairedHdlCholesterol,
      nonHdlPairedTcCholesterol,
      sameSpecimenTcHdl,
      serumCreatinine,
      totalCholesterol,
      wbc,
    }
  }

  #evaluateTroponinElevation(obs: z.infer<typeof observationResourceSchema>): boolean | undefined {
    return evaluateTroponinElevation(obs)
  }

  #extractClinicalHistoryFlags(
    context: ActorContext,
    patientId: string,
    encounterId: string,
    patientBirthDate: string | undefined,
    patientSex: 'male' | 'female' | undefined,
    inpatient: CdsInpatientDataPort | undefined,
    caseId: string,
    cutoffMs: number,
    isArchivedCutoff: boolean,
  ) {
    const encounterTimeCache = new Map<string, number | undefined>()
    const confirmedDiagnoses: ClinicalScoreObjectiveFacts['confirmedDiagnoses'] = []
    let knownCad: ClinicalScoreObjectiveFacts['knownCoronaryRevascularizationOrStenosisGe50']
    let priorCoronaryRevascularization: ClinicalScoreObjectiveFacts['priorCoronaryRevascularization']
    let cadOnsetAgeYears: ClinicalScoreObjectiveFacts['cadOnsetAgeYears']
    let hasUndatedCadRecord = false
    const coronaryEpisodeDays: string[] = []
    const strokeEpisodeDays: string[] = []
    let hasAnyCoronarySevereEvent = false
    let hasAnyStrokeEvent = false
    let hasSubsequentMiCode = false
    let earliestPriorMiRecordedDay: string | undefined
    let latestActiveAcuteAcsRecordedDay: string | undefined
    let earliestPriorStrokeRecordedDay: string | undefined
    let latestActiveStrokeRecordedDay: string | undefined
    const hypertensionConditionRefs = new Set<string>()
    let firstSevereEventRef: ClinicalScoreSourceReference | undefined
    const encounterStartDayCache = new Map<string, string | undefined>()
    const resolveEncounterStartDay = (encRef: string | undefined): string | undefined => {
      if (!encRef?.startsWith('Encounter/')) return undefined
      const encId = encRef.slice('Encounter/'.length)
      if (encounterStartDayCache.has(encId)) return encounterStartDayCache.get(encId)
      let startDay: string | undefined
      try {
        const startIso = extractEncounterStartIso(this.#fhir.read(context, 'Encounter', encId))
        const calDay = toShanghaiCalendarDate(startIso)
        if (calDay) startDay = calDay
      } catch { /* ignore unreadable external encounter */ }
      encounterStartDayCache.set(encId, startDay)
      return startDay
    }
    const recordCadEventDate = (rawIso: string | undefined, ref: ClinicalScoreSourceReference) => {
      const dateStr = toShanghaiCalendarDate(rawIso)
      if (!dateStr || !patientBirthDate) {
        hasUndatedCadRecord = true
        return
      }
      const eventAge = completedAgeYears(patientBirthDate, dateStr)
      if (eventAge === undefined) {
        hasUndatedCadRecord = true
        return
      }
      if (cadOnsetAgeYears === undefined || eventAge < cadOnsetAgeYears.value) {
        cadOnsetAgeYears = { source: ref, value: eventAge }
      }
    }

    const conditionParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'Condition', conditionParams)
      for (const raw of page.resources) {
        const parsed = conditionResourceSchema.safeParse(raw)
        if (!parsed.success) continue
        const verStatus = parsed.data.verificationStatus?.coding?.[0]?.code
        const clinStatus = parsed.data.clinicalStatus?.coding?.[0]?.code
        if (verStatus !== 'confirmed') continue
        if (parsed.data.encounter?.reference !== `Encounter/${encounterId}`) {
          if (!Number.isFinite(cutoffMs)) continue
          const condTsMs =
            parseResourceTimestampMs(parsed.data.recordedDate ?? parsed.data.onsetDateTime ?? parsed.data.onsetPeriod?.start)
            ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
          if (condTsMs === undefined ? isArchivedCutoff : condTsMs > cutoffMs) continue
        }
        const codes = [...new Set((parsed.data.code?.coding ?? []).map(item => item.code?.trim() ?? '').filter(Boolean))]
        const text = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(item => item.display)].filter(Boolean).join(' ')
        const isHistoricalAscvdOrRevasc =
          codes.some(code => /^(?:I2[0-5]|I6[356]|I70|I73\.9|G45|Z95\.[158]|Z98\.61|Z89|Z82\.4)/i.test(code))
          || codes.includes('22298006')
          || codes.includes('53741008')
          || codes.includes('230690007')
          || /冠心病|冠状动脉|心绞痛|心肌梗死|脑梗死|缺血性卒中|短暂性脑缺血|支架植入|冠脉搭桥|经皮冠状动脉介入|外周动脉|coronary|myocardial infarction|ischemic stroke/i.test(text)
        if ((clinStatus === 'inactive' || clinStatus === 'resolved') && !isHistoricalAscvdOrRevasc) continue
        const ref: ClinicalScoreSourceReference = {
          label: parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? `诊断 ${parsed.data.id}`,
          reference: `Condition/${parsed.data.id}`,
          versionId: parsed.data.meta?.versionId ?? '1',
        }
        const conditionEffectiveCodes = clinicalScoreDiagnosisCodes(codes, text)
        for (const code of conditionEffectiveCodes) {
          confirmedDiagnoses.push({ code, source: ref })
          if (/^I1[0-5]/i.test(code)) hypertensionConditionRefs.add(ref.reference)
        }
        if (conditionEffectiveCodes.some(code => /^(?:I2[0-5]|Z95\.[15]|Z98\.61)/i.test(code))) {
          recordCadEventDate(
            parsed.data.onsetDateTime ?? parsed.data.onsetPeriod?.start,
            ref,
          )
        }
        const isAcuteAcs = conditionEffectiveCodes.some(code => /^(?:I20\.0|I2[1-4])/i.test(code))
        const isPriorMi = conditionEffectiveCodes.some(code => /^I25\.2/i.test(code))
        const isStroke = conditionEffectiveCodes.some(code => /^I63/i.test(code))
        const onsetRaw = parsed.data.onsetDateTime ?? parsed.data.onsetPeriod?.start
        const onsetDay = toShanghaiCalendarDate(onsetRaw) || undefined
        const recordedDay =
          toShanghaiCalendarDate(parsed.data.recordedDate)
          || resolveEncounterStartDay(parsed.data.encounter?.reference)
        const isActiveClinStatus = clinStatus !== 'inactive' && clinStatus !== 'resolved'
        if (isAcuteAcs || isPriorMi) {
          hasAnyCoronarySevereEvent = true
          if (conditionEffectiveCodes.some(code => /^I22/i.test(code))) hasSubsequentMiCode = true
          if (onsetDay !== undefined) {
            coronaryEpisodeDays.push(onsetDay)
          } else if (isAcuteAcs && isActiveClinStatus && recordedDay !== undefined) {
            coronaryEpisodeDays.push(recordedDay)
          }
          if ((isPriorMi || !isActiveClinStatus) && recordedDay !== undefined && (earliestPriorMiRecordedDay === undefined || recordedDay < earliestPriorMiRecordedDay)) {
            earliestPriorMiRecordedDay = recordedDay
          }
          if (isAcuteAcs && isActiveClinStatus && recordedDay !== undefined && (latestActiveAcuteAcsRecordedDay === undefined || recordedDay > latestActiveAcuteAcsRecordedDay)) {
            latestActiveAcuteAcsRecordedDay = recordedDay
          }
          firstSevereEventRef ??= ref
        }
        if (isStroke) {
          hasAnyStrokeEvent = true
          if (onsetDay !== undefined) {
            strokeEpisodeDays.push(onsetDay)
          } else if (isActiveClinStatus && recordedDay !== undefined) {
            strokeEpisodeDays.push(recordedDay)
          }
          if (!isActiveClinStatus && recordedDay !== undefined && (earliestPriorStrokeRecordedDay === undefined || recordedDay < earliestPriorStrokeRecordedDay)) {
            earliestPriorStrokeRecordedDay = recordedDay
          }
          if (isActiveClinStatus && recordedDay !== undefined && (latestActiveStrokeRecordedDay === undefined || recordedDay > latestActiveStrokeRecordedDay)) {
            latestActiveStrokeRecordedDay = recordedDay
          }
          firstSevereEventRef ??= ref
        }
        if (
          priorCoronaryRevascularization === undefined
          && (
            codes.some(code => /^(?:Z95\.[15]|Z98\.61)/i.test(code))
            || /支架植入|冠脉搭桥|经皮冠状动脉介入|coronary angioplasty|coronary bypass/i.test(text)
          )
        ) {
          priorCoronaryRevascularization = { source: ref, value: true }
        }
        if (
          knownCad === undefined
          && (
            codes.some(code => /^(?:Z95\.[15]|Z98\.61|I25\.2)/i.test(code))
            || /支架植入|冠脉搭桥|经皮冠状动脉介入|陈旧性心肌梗死|coronary angioplasty|coronary bypass/i.test(text)
          )
        ) {
          knownCad = { source: ref, value: true }
        }
      }
      if (page.nextCursor === undefined) break
      conditionParams.set('_cursor', page.nextCursor)
    }

    const procedureParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'Procedure', procedureParams)
      for (const raw of page.resources) {
        const parsed = procedureResourceSchema.safeParse(raw)
        if (!parsed.success || parsed.data.status !== 'completed') continue
        if (parsed.data.encounter?.reference !== `Encounter/${encounterId}`) {
          if (!Number.isFinite(cutoffMs)) continue
          const procTsMs =
            parseResourceTimestampMs(parsed.data.performedDateTime ?? parsed.data.performedPeriod?.start)
            ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
          if (procTsMs === undefined ? isArchivedCutoff : procTsMs > cutoffMs) continue
        }
        const codes = (parsed.data.code?.coding ?? []).map(item => item.code ?? '').filter(Boolean)
        const text = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(item => item.display)].filter(Boolean).join(' ')
        if (matchesCoronaryRevascularization(codes, text)) {
          const ref: ClinicalScoreSourceReference = {
            label: parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? `操作 ${parsed.data.id}`,
            reference: `Procedure/${parsed.data.id}`,
            versionId: parsed.data.meta?.versionId ?? '1',
          }
          const procIso = parsed.data.performedDateTime ?? parsed.data.performedPeriod?.start
          const procPrematureCutoff = patientSex === 'female' ? 65 : 55
          const procDay = toShanghaiCalendarDate(procIso)
          if (procDay && patientBirthDate) {
            const procAge = completedAgeYears(patientBirthDate, procDay)
            if (procAge !== undefined && procAge < procPrematureCutoff && (cadOnsetAgeYears === undefined || procAge < cadOnsetAgeYears.value)) {
              cadOnsetAgeYears = { source: ref, value: procAge }
            }
          }
          priorCoronaryRevascularization ??= { source: ref, value: true }
          knownCad ??= { source: ref, value: true }
        }
      }
      if (page.nextCursor === undefined) break
      procedureParams.set('_cursor', page.nextCursor)
    }

    if (inpatient !== undefined) {
      for (const report of inpatient.readAngiographyReports(context, caseId)) {
        if (!['final', 'partial'].includes(report.status)) continue
        let reportVersionId = String(report.version)
        try {
          reportVersionId = this.#fhir.read(context, 'DiagnosticReport', report.id).meta?.versionId ?? reportVersionId
        } catch { /* fallback to report.version */ }
        if (report.vessels.some(vessel => vessel.stenosisPercent >= 50)) {
          const ref: ClinicalScoreSourceReference = {
            label: '冠状动脉造影报告（狭窄≥50%）',
            reference: `DiagnosticReport/${report.id}`,
            versionId: reportVersionId,
          }
          knownCad = { source: ref, value: true }
          break
        }
        if (knownCad === undefined && report.status === 'final' && report.vessels.length > 0) {
          knownCad = {
            source: {
              label: '冠状动脉造影报告（狭窄<50%）',
              reference: `DiagnosticReport/${report.id}`,
              versionId: reportVersionId,
            },
            value: false,
          }
        }
      }
    }

    const prematureCutoff = patientSex === 'female' ? 65 : 55
    if (hasUndatedCadRecord && !(cadOnsetAgeYears !== undefined && cadOnsetAgeYears.value < prematureCutoff)) {
      cadOnsetAgeYears = undefined
    }

    let coronarySevereCount = Math.max(
      countClusteredEventDays(coronaryEpisodeDays),
      hasAnyCoronarySevereEvent ? 1 : 0,
    )
    if (hasSubsequentMiCode) {
      coronarySevereCount = Math.max(coronarySevereCount, 2)
    }
    if (
      coronarySevereCount < 2
      && earliestPriorMiRecordedDay !== undefined
      && latestActiveAcuteAcsRecordedDay !== undefined
      && (Date.parse(latestActiveAcuteAcsRecordedDay) - Date.parse(earliestPriorMiRecordedDay)) / 86_400_000 > 28
    ) {
      coronarySevereCount = 2
    }
    let strokeSevereCount = Math.max(
      countClusteredEventDays(strokeEpisodeDays),
      hasAnyStrokeEvent ? 1 : 0,
    )
    if (
      strokeSevereCount < 2
      && earliestPriorStrokeRecordedDay !== undefined
      && latestActiveStrokeRecordedDay !== undefined
      && (Date.parse(latestActiveStrokeRecordedDay) - Date.parse(earliestPriorStrokeRecordedDay)) / 86_400_000 > 28
    ) {
      strokeSevereCount = 2
    }
    const severeEventTotal = coronarySevereCount + strokeSevereCount

    return {
      cadOnsetAgeYears,
      confirmedDiagnoses,
      hypertensionConditionRefs,
      knownCoronaryRevascularizationOrStenosisGe50: knownCad,
      priorCoronaryRevascularization,
      severeAscvdEventCount:
        firstSevereEventRef === undefined
          ? undefined
          : { source: firstSevereEventRef, value: severeEventTotal },
    }
  }

  #extractAntihypertensiveFlag(
    context: ActorContext,
    patientId: string,
    encounterId: string,
    inpatient: CdsInpatientDataPort | undefined,
    caseId: string,
    nowIso: string,
    hypertensionConditionRefs: ReadonlySet<string>,
    isArchivedCutoff: boolean,
  ): { source?: ClinicalScoreSourceReference; value: boolean } {
    if (inpatient !== undefined) {
      const activeOrders = this.#clinicalData.listActiveExecutedInpatientMedicationOrders(context, caseId)
      for (const order of activeOrders) {
        if (this.#isAntihypertensiveForHypertension(context, order.catalogItemId, order.display, hypertensionConditionRefs.size > 0)) {
          return {
            source: {
              label: `在用医嘱 ${order.display}`,
              reference: `MedicationRequest/${order.orderId}`,
              versionId: String(order.version),
            },
            value: true,
          }
        }
      }
    }

    const nowMs = parseIsoTimestampMs(nowIso) ?? Number.NaN
    const encounterTimeCache = new Map<string, number | undefined>()
    const localPrescriptionByMedReqId = this.#clinicalData.readLocalPrescriptionMetaByMedicationRequestId(context)
    const withdrawnIds = this.#clinicalData.listWithdrawnPrescriptionMedicationRequestIds(context)

    const medParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'MedicationRequest', medParams)
      for (const raw of page.resources) {
        const parsed = medicationRequestResourceSchema.safeParse(raw)
        if (!parsed.success || parsed.data.status !== 'active') continue
        if (withdrawnIds.has(parsed.data.id)) continue
        const isCurrentEncounter = parsed.data.encounter?.reference === `Encounter/${encounterId}`
        if (!isCurrentEncounter && Number.isFinite(nowMs)) {
          const medTsMs =
            parseResourceTimestampMs(parsed.data.authoredOn)
            ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
          if (medTsMs === undefined ? isArchivedCutoff : medTsMs > nowMs) continue
        }
        const rawHtnBoundsMs = resolveMedicationBoundsDurationMs(
          parsed.data.dosageInstruction?.[0]?.timing?.repeat?.boundsDuration
          ?? parsed.data.dispenseRequest?.expectedSupplyDuration,
        )
        if (rawHtnBoundsMs === 'invalid') continue
        const hasExplicitHtnReason = (parsed.data.reason ?? []).some(reason => {
          const ref = reason.reference?.reference
          if (ref !== undefined && hypertensionConditionRefs.has(ref)) return true
          const codes = (reason.concept?.coding ?? []).map(c => c.code ?? '')
          const text = [reason.concept?.text, ...(reason.concept?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
          return codes.some(code => /^(?:I1[0-5]|38341003|59621000)/i.test(code)) || /高血压|hypertension/i.test(text)
        })
        const medRef = parsed.data.medication?.reference?.reference
        const medId = medRef?.startsWith('Medication/') ? medRef.slice('Medication/'.length) : undefined
        const display = [
          parsed.data.medication?.reference?.display,
          parsed.data.medication?.concept?.text,
          ...(parsed.data.medication?.concept?.coding ?? []).map(item => item.display),
        ].filter(Boolean).join(' ')
        if (!this.#isAntihypertensiveForHypertension(context, medId, display, hasExplicitHtnReason)) continue
        const localMeta = localPrescriptionByMedReqId.get(parsed.data.id)
        const delivery = this.#readMedicationDeliveryEvidence(
          context,
          parsed.data.id,
          nowMs,
          isArchivedCutoff,
        )
        if (localMeta !== undefined && !delivery.hasEvidence) continue
        const htnBoundsMs = rawHtnBoundsMs ?? localMeta?.courseDurationMs
        if (Number.isFinite(nowMs)) {
          if (htnBoundsMs !== undefined) {
            const anchorMs = delivery.earliestEvidenceMs ?? parseResourceTimestampMs(parsed.data.authoredOn)
            const inCourseWindow = anchorMs !== undefined && nowMs >= anchorMs && nowMs <= anchorMs + htnBoundsMs
            if (!inCourseWindow && !delivery.hasActiveSupplyAtCutoff) continue
          } else if (!delivery.hasOpenEndedEvidence && !delivery.hasActiveSupplyAtCutoff) {
            continue
          }
        }
        return {
          source: {
            label: `在用处方 ${display || parsed.data.id}`,
            reference: `MedicationRequest/${parsed.data.id}`,
            versionId: parsed.data.meta?.versionId ?? '1',
          },
          value: true,
        }
      }
      if (page.nextCursor === undefined) break
      medParams.set('_cursor', page.nextCursor)
    }

    return { value: false }
  }

  #isAntihypertensiveForHypertension(
    context: RepositoryContext,
    catalogItemId: string | undefined,
    display: string,
    hasHypertensionIndication: boolean,
  ): boolean {
    if (catalogItemId !== undefined) {
      const safety = this.#medicationCatalog.standardMedicationSafety(catalogItemId)
      if (safety !== undefined) {
        if (!resolvePharmacologyClassesFromVocabulary(safety.pharmacologyClasses, PUBLIC_CONCEPT_VOCABULARY).includes('antihypertensive')) {
          return false
        }
        if (hasHypertensionIndication) return true
        return (
          safety.indicationPrefixes.length > 0
          && safety.indicationPrefixes.every(prefix => /^I1[0-5]/i.test(prefix))
        )
      }
      const catalogEntry = this.#medicationCatalog.readMedication(context, catalogItemId)
      if (catalogEntry !== undefined) {
        const parsed = z.object({
          safety: z.object({
            indicationPrefixes: z.array(z.string()).optional(),
            pharmacologyClasses: z.array(z.string()).optional(),
          }).loose().optional(),
        }).loose().safeParse(JSON.parse(catalogEntry.configJson))
        if (
          parsed.success
          && parsed.data.safety?.pharmacologyClasses !== undefined
          && resolvePharmacologyClassesFromVocabulary(parsed.data.safety.pharmacologyClasses, PUBLIC_CONCEPT_VOCABULARY).includes('antihypertensive')
        ) {
          if (hasHypertensionIndication) return true
          const prefixes = parsed.data.safety.indicationPrefixes ?? []
          return prefixes.length > 0 && prefixes.every(prefix => /^I1[0-5]/i.test(prefix))
        }
      }
    }
    return hasHypertensionIndication
      ? ANTIHYPERTENSIVE_TEXT_PATTERN.test(display)
      : PURE_ANTIHYPERTENSIVE_TEXT_PATTERN.test(display)
  }

  #extractPatientLipidStratification(
    context: ActorContext,
    patientId: string,
    encounterId: string,
    caseId: string,
    nowIso: string,
    latestCurrentCaseLipidMs: number | undefined,
    isArchivedCutoff: boolean,
    ineligibleObservationIds?: ReadonlySet<string>,
  ): {
    lipidLoweringMedicationActive?: { source: ClinicalScoreSourceReference; value: boolean }
    pretreatmentHdlCholesterol?: { source: ClinicalScoreSourceReference; value: { unit: string; value: number } }
    pretreatmentLdlCholesterol?: { source: ClinicalScoreSourceReference; value: { unit: string; value: number } }
    pretreatmentNonHdlPairedHdlCholesterol?: { source: ClinicalScoreSourceReference; value: { unit: string; value: number } }
    pretreatmentNonHdlPairedTcCholesterol?: { source: ClinicalScoreSourceReference; value: { unit: string; value: number } }
    pretreatmentSameSpecimenTcHdl?: boolean
    pretreatmentTotalCholesterol?: { source: ClinicalScoreSourceReference; value: { unit: string; value: number } }
  } {
    const nowMs = parseIsoTimestampMs(nowIso) ?? Number.NaN
    const encounterTimeCache = new Map<string, number | undefined>()
    const exposures: Array<{
      endMs: number
      source: ClinicalScoreSourceReference
      startMs: number | undefined
    }> = []
    const seenMedicationRequestIds = new Set<string>()

    const readAdminTimestampMs = (adminId: string | null, preferEnd: boolean): number | undefined => {
      if (adminId === null) return undefined
      try {
        const admin = medicationAdministrationResourceSchema.safeParse(
          this.#fhir.read(context, 'MedicationAdministration', adminId),
        )
        if (!admin.success) return undefined
        const adminIso = preferEnd
          ? (
              admin.data.occurencePeriod?.end
              ?? admin.data.occurrencePeriod?.end
              ?? admin.data.effectivePeriod?.end
              ?? admin.data.occurenceDateTime
              ?? admin.data.occurrenceDateTime
              ?? admin.data.effectiveDateTime
              ?? admin.data.recorded
            )
          : (
              admin.data.occurencePeriod?.start
              ?? admin.data.occurrencePeriod?.start
              ?? admin.data.effectivePeriod?.start
              ?? admin.data.occurenceDateTime
              ?? admin.data.occurrenceDateTime
              ?? admin.data.effectiveDateTime
              ?? admin.data.recorded
            )
        return parseIsoTimestampMs(adminIso) ?? undefined
      } catch {
        return undefined
      }
    }

    const patientOrders = this.#clinicalData.listPatientInpatientMedicationOrdersWithExecutions(context, patientId)
    for (const order of patientOrders) {
      seenMedicationRequestIds.add(order.orderId)
      if (!this.#isLipidLoweringMedication(context, order.catalogItemId, order.display)) continue
      const completedExecs = order.completedExecutions
      if (completedExecs.length === 0) {
        continue
      }
      let startMs: number | undefined
      let maxDoseEndMs: number | undefined
      for (const exec of completedExecs) {
        const fallbackSched = parseIsoTimestampMs(exec.scheduledFor) ?? undefined
        const doseStart = readAdminTimestampMs(exec.administrationId, false) ?? fallbackSched
        const doseEnd = readAdminTimestampMs(exec.administrationId, true) ?? fallbackSched
        if (doseStart !== undefined && (startMs === undefined || doseStart < startMs)) {
          startMs = doseStart
        }
        if (doseEnd !== undefined && (maxDoseEndMs === undefined || doseEnd > maxDoseEndMs)) {
          maxDoseEndMs = doseEnd
        }
      }
      if (order.admissionId !== caseId && Number.isFinite(nowMs) && startMs !== undefined && startMs > nowMs) {
        continue
      }
      const parsedStop = parseIsoTimestampMs(order.stoppedAt) ?? Number.NaN
      const terminalMs = maxDoseEndMs !== undefined ? maxDoseEndMs : parsedStop
      const endMs =
        (order.state === 'stopped' || order.state === 'completed') && Number.isFinite(terminalMs)
          ? terminalMs + LIPID_WASHOUT_MS
          : Number.POSITIVE_INFINITY
      exposures.push({
        endMs,
        source: {
          label: `降脂医嘱 ${order.display}`,
          reference: `MedicationRequest/${order.orderId}`,
          versionId: String(order.version),
        },
        startMs,
      })
    }

    const localPrescriptionByMedReqId = this.#clinicalData.readLocalPrescriptionMetaByMedicationRequestId(context)
    const withdrawnIds = this.#clinicalData.listWithdrawnPrescriptionMedicationRequestIds(context)
    const medParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'MedicationRequest', medParams)
      for (const raw of page.resources) {
        const parsed = medicationRequestResourceSchema.safeParse(raw)
        if (!parsed.success) continue
        if (seenMedicationRequestIds.has(parsed.data.id) || withdrawnIds.has(parsed.data.id)) continue
        const status = parsed.data.status ?? ''
        if (['entered-in-error', 'cancelled', 'draft', 'unknown'].includes(status)) continue
        const medRef = parsed.data.medication?.reference?.reference
        const medId = medRef?.startsWith('Medication/') ? medRef.slice('Medication/'.length) : undefined
        const display = [
          parsed.data.medication?.reference?.display,
          parsed.data.medication?.concept?.text,
          ...(parsed.data.medication?.concept?.coding ?? []).map(item => item.display),
        ].filter(Boolean).join(' ')
        if (!this.#isLipidLoweringMedication(context, medId, display)) continue
        const localPrescription = localPrescriptionByMedReqId.get(parsed.data.id)
        const isCurrentEncounter = parsed.data.encounter?.reference === `Encounter/${encounterId}`
        let earliestAnyDispenseMs: number | undefined
        let validDispenseCount = 0
        let hasUntimedDispense = false
        const dispenseWindows: Array<{ endMs: number; startMs: number }> = []
        const unsuppliedDispenseStarts: number[] = []
        const dispenseParams = new URLSearchParams({
          _count: '50',
          prescription: `MedicationRequest/${parsed.data.id}`,
        })
        for (;;) {
          const dispPage = this.#fhir.search(context, 'MedicationDispense', dispenseParams)
          for (const rawDisp of dispPage.resources) {
            const disp = medicationDispenseResourceSchema.safeParse(rawDisp)
            const dispStatus = disp.success ? (disp.data.status ?? '') : ''
            if (!disp.success || ['entered-in-error', 'cancelled', 'declined', 'preparation', 'unknown', ''].includes(dispStatus)) continue
            const handedIso = disp.data.whenHandedOver ?? disp.data.whenPrepared
            const handedMs = parseResourceTimestampMs(handedIso)
            if (handedMs !== undefined && (earliestAnyDispenseMs === undefined || handedMs < earliestAnyDispenseMs)) {
              earliestAnyDispenseMs = handedMs
            }
            if (Number.isFinite(nowMs)) {
              if (handedMs === undefined ? isArchivedCutoff : handedMs > nowMs) continue
            }
            validDispenseCount += 1
            if (handedMs !== undefined) {
              const supplyMs = resolveMedicationBoundsDurationMs(disp.data.daysSupply)
              if (typeof supplyMs === 'number') {
                dispenseWindows.push({ endMs: handedMs + supplyMs + LIPID_WASHOUT_MS, startMs: handedMs })
              } else {
                unsuppliedDispenseStarts.push(handedMs)
              }
            } else {
              hasUntimedDispense = true
            }
          }
          if (dispPage.nextCursor === undefined) break
          dispenseParams.set('_cursor', dispPage.nextCursor)
        }

        let earliestAnyAdminMs: number | undefined
        let validAdminCount = 0
        let latestAdminMs: number | undefined
        const adminParams = new URLSearchParams({
          _count: '50',
          request: `MedicationRequest/${parsed.data.id}`,
        })
        for (;;) {
          const adminPage = this.#fhir.search(context, 'MedicationAdministration', adminParams)
          for (const rawAdmin of adminPage.resources) {
            const admin = medicationAdministrationResourceSchema.safeParse(rawAdmin)
            const adminStatus = admin.success ? (admin.data.status ?? '') : ''
            if (!admin.success || ['entered-in-error', 'not-done', 'unknown', ''].includes(adminStatus)) continue
            const adminStartIso =
              admin.data.occurencePeriod?.start
              ?? admin.data.occurrencePeriod?.start
              ?? admin.data.effectivePeriod?.start
              ?? admin.data.occurenceDateTime
              ?? admin.data.occurrenceDateTime
              ?? admin.data.effectiveDateTime
              ?? admin.data.recorded
            const adminEndIso =
              admin.data.occurencePeriod?.end
              ?? admin.data.occurrencePeriod?.end
              ?? admin.data.effectivePeriod?.end
              ?? adminStartIso
            const adminStartMs = parseResourceTimestampMs(adminStartIso)
            const adminEndMs = parseResourceTimestampMs(adminEndIso)
            if (adminStartMs !== undefined && (earliestAnyAdminMs === undefined || adminStartMs < earliestAnyAdminMs)) {
              earliestAnyAdminMs = adminStartMs
            }
            if (Number.isFinite(nowMs)) {
              if (adminStartMs === undefined ? isArchivedCutoff : adminStartMs > nowMs) continue
            }
            validAdminCount += 1
            const effectiveLatest = adminEndMs ?? adminStartMs
            if (effectiveLatest !== undefined && (latestAdminMs === undefined || effectiveLatest > latestAdminMs)) {
              latestAdminMs = effectiveLatest
            }
          }
          if (adminPage.nextCursor === undefined) break
          adminParams.set('_cursor', adminPage.nextCursor)
        }

        if (
          localPrescription !== undefined
          && validDispenseCount === 0
          && validAdminCount === 0
          && (earliestAnyDispenseMs !== undefined || earliestAnyAdminMs !== undefined || localPrescription.prescriptionStatus !== 'dispensed')
        ) {
          continue
        }
        const actualDeliveryStartMs =
          earliestAnyDispenseMs !== undefined && earliestAnyAdminMs !== undefined
            ? Math.min(earliestAnyDispenseMs, earliestAnyAdminMs)
            : (earliestAnyDispenseMs ?? earliestAnyAdminMs)
        const explicitStartMs = parseResourceTimestampMs(
          parsed.data.effectiveDosePeriod?.start
          ?? parsed.data.dosageInstruction?.[0]?.timing?.repeat?.boundsPeriod?.start,
        )
        const startMs =
          actualDeliveryStartMs
          ?? explicitStartMs
          ?? parseResourceTimestampMs(parsed.data.authoredOn)
          ?? this.#resolveExternalEncounterStartMs(context, parsed.data.encounter?.reference, encounterTimeCache)
        if (
          !isCurrentEncounter
          && Number.isFinite(nowMs)
          && (startMs === undefined ? isArchivedCutoff : startMs > nowMs)
        ) {
          continue
        }
        const rawBoundsMs = resolveMedicationBoundsDurationMs(
          parsed.data.dosageInstruction?.[0]?.timing?.repeat?.boundsDuration
          ?? parsed.data.dispenseRequest?.expectedSupplyDuration,
        )
        const boundsMs = rawBoundsMs === undefined ? localPrescription?.courseDurationMs : rawBoundsMs
        const explicitPeriodEndIso =
          parsed.data.effectiveDosePeriod?.end
          ?? parsed.data.dosageInstruction?.[0]?.timing?.repeat?.boundsPeriod?.end
        const parsedExplicitEnd = parseIsoTimestampMs(explicitPeriodEndIso) ?? Number.NaN
        const source: ClinicalScoreSourceReference = {
          label: `降脂处方 ${display || parsed.data.id}`,
          reference: `MedicationRequest/${parsed.data.id}`,
          versionId: parsed.data.meta?.versionId ?? '1',
        }

        for (const w of dispenseWindows) {
          exposures.push({ endMs: w.endMs, source, startMs: w.startMs })
        }

        const allDeliveriesCoveredBySupplyWindows =
          validDispenseCount > 0
          && unsuppliedDispenseStarts.length === 0
          && !hasUntimedDispense
          && validAdminCount === 0

        if (Number.isFinite(parsedExplicitEnd)) {
          exposures.push({ endMs: parsedExplicitEnd + LIPID_WASHOUT_MS, source, startMs })
        } else if (typeof boundsMs === 'number' && startMs !== undefined) {
          exposures.push({ endMs: startMs + boundsMs + LIPID_WASHOUT_MS, source, startMs })
        } else if (!allDeliveriesCoveredBySupplyWindows) {
          let fallbackEndMs = Number.POSITIVE_INFINITY
          if (status === 'completed' || status === 'stopped') {
            let completionEvidenceMs = parseIsoTimestampMs(parsed.data.statusChanged) ?? Number.NaN
            if (!Number.isFinite(completionEvidenceMs) && latestAdminMs !== undefined) {
              completionEvidenceMs = latestAdminMs
            }
            if (Number.isFinite(completionEvidenceMs)) {
              fallbackEndMs = completionEvidenceMs + LIPID_WASHOUT_MS
            }
          }
          if (unsuppliedDispenseStarts.length > 0 && !hasUntimedDispense && validAdminCount === 0) {
            for (const uStart of unsuppliedDispenseStarts) {
              exposures.push({ endMs: fallbackEndMs, source, startMs: uStart })
            }
          } else {
            exposures.push({ endMs: fallbackEndMs, source, startMs })
          }
        }
      }
      if (page.nextCursor === undefined) break
      medParams.set('_cursor', page.nextCursor)
    }

    if (exposures.length === 0) {
      return {}
    }

    const hasUndatedExposure = exposures.some(exp => exp.startMs === undefined)
    const activeNowExposure = exposures.find(exp =>
      exp.startMs === undefined
      || ((!Number.isFinite(nowMs) || nowMs >= exp.startMs) && (!Number.isFinite(nowMs) || nowMs <= exp.endMs)),
    )
    const latestCaseTreatedExposure =
      latestCurrentCaseLipidMs === undefined
        ? undefined
        : exposures.find(exp =>
            exp.startMs === undefined
            || (latestCurrentCaseLipidMs > exp.startMs && latestCurrentCaseLipidMs <= exp.endMs),
          )
    const relevantExposure = activeNowExposure ?? latestCaseTreatedExposure
    if (relevantExposure === undefined) {
      return {}
    }

    const isTreatedTimestamp = (tsMs: number | undefined): boolean => {
      if (hasUndatedExposure || tsMs === undefined) return true
      return exposures.some(exp => exp.startMs !== undefined && tsMs > exp.startMs && tsMs <= exp.endMs)
    }

    const revisionIndex = this.#buildReportRevisionIndex(context)
    const excludedObsIds = new Set<string>()
    const reportMetaByObsId = new Map<string, {
      fallbackIso: string | undefined
      reportId: string
      resultIndex: number
      rootReportId: string
    }>()
    const reportParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'DiagnosticReport', reportParams)
      for (const raw of page.resources) {
        const parsed = diagnosticReportResourceSchema.safeParse(raw)
        if (!parsed.success) continue
        const isSupersededOrInvalid =
          revisionIndex.supersededReports.has(parsed.data.id)
          || !['final', 'amended', 'corrected'].includes(parsed.data.status ?? '')
        const rootReportId = revisionIndex.resolveRootMeta(parsed.data.id)?.rootReportId ?? parsed.data.id
        for (const [resultIndex, ref] of (parsed.data.result ?? []).entries()) {
          const obsId = ref.reference?.startsWith('Observation/') ? ref.reference.slice('Observation/'.length) : undefined
          if (!obsId) continue
          if (isSupersededOrInvalid) {
            excludedObsIds.add(obsId)
          } else {
            reportMetaByObsId.set(obsId, {
              fallbackIso: parsed.data.effectiveDateTime ?? parsed.data.issued,
              reportId: parsed.data.id,
              resultIndex,
              rootReportId,
            })
          }
        }
      }
      if (page.nextCursor === undefined) break
      reportParams.set('_cursor', page.nextCursor)
    }

    const untreatedTc: Array<{
      seq: number
      source: ClinicalScoreSourceReference
      specimenKey: string
      timestampMs: number
      value: { unit: string; value: number }
    }> = []
    const untreatedHdl: Array<{
      seq: number
      source: ClinicalScoreSourceReference
      specimenKey: string
      timestampMs: number
      value: { unit: string; value: number }
    }> = []
    const untreatedLdl: Array<{
      seq: number
      source: ClinicalScoreSourceReference
      timestampMs: number
      value: { unit: string; value: number }
    }> = []
    let seq = 0
    const obsParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = this.#fhir.search(context, 'Observation', obsParams)
      for (const raw of page.resources) {
        const obs = observationResourceSchema.safeParse(raw)
        if (!obs.success || excludedObsIds.has(obs.data.id) || ineligibleObservationIds?.has(obs.data.id)) continue
        if (!['final', 'amended', 'corrected'].includes(obs.data.status ?? '')) continue
        const unit = obs.data.valueQuantity?.code ?? obs.data.valueQuantity?.unit
        const quantity = obs.data.valueQuantity?.value
        if (quantity === undefined || unit === undefined) continue
        const reportMeta = reportMetaByObsId.get(obs.data.id)
        const rawTs = revisionIndex.resolveObservationOriginalIso(
          reportMeta?.reportId,
          reportMeta?.resultIndex,
          obs.data,
          reportMeta?.fallbackIso,
        )
        const timestampMs = parseResourceTimestampMs(rawTs)
        if (obs.data.encounter?.reference !== `Encounter/${encounterId}` && Number.isFinite(nowMs) && timestampMs !== undefined && timestampMs > nowMs) {
          continue
        }
        if (isTreatedTimestamp(timestampMs) || timestampMs === undefined) continue
        const codes = new Set(
          (obs.data.code?.coding ?? [])
            .map(item => item.code?.trim())
            .filter((item): item is string => Boolean(item)),
        )
        const display = [
          obs.data.code?.text,
          ...(obs.data.code?.coding ?? []).map(item => item.display),
        ].filter((item): item is string => Boolean(item)).join(' ')
        const source: ClinicalScoreSourceReference = {
          label: `治疗前基线 ${obs.data.code?.coding?.[0]?.display ?? obs.data.code?.text ?? `检验 ${obs.data.id}`}`,
          reference: `Observation/${obs.data.id}`,
          versionId: obs.data.meta?.versionId ?? '1',
        }
        const specimenKey =
          obs.data.specimen?.reference
          ?? (reportMeta === undefined ? `Observation/${obs.data.id}` : `DiagnosticReport/${reportMeta.rootReportId}`)
        if (clinicalScoreLabCode([...codes], display) === '2093-3') {
          untreatedTc.push({ seq: seq++, source, specimenKey, timestampMs, value: { unit, value: quantity } })
        }
        if (clinicalScoreLabCode([...codes], display) === '2085-9') {
          untreatedHdl.push({ seq: seq++, source, specimenKey, timestampMs, value: { unit, value: quantity } })
        }
        if (clinicalScoreLabCode([...codes], display) === '13457-7') {
          untreatedLdl.push({ seq: seq++, source, timestampMs, value: { unit, value: quantity } })
        }
      }
      if (page.nextCursor === undefined) break
      obsParams.set('_cursor', page.nextCursor)
    }

    const sortAsc = <T extends { seq: number; timestampMs: number }>(arr: T[]) =>
      [...arr].sort((a, b) => (a.timestampMs !== b.timestampMs ? a.timestampMs - b.timestampMs : a.seq - b.seq))
    const untreatedTcAsc = sortAsc(untreatedTc)
    const untreatedHdlAsc = sortAsc(untreatedHdl)
    const preTc = untreatedTcAsc.at(-1)
    const preHdl = untreatedHdlAsc.at(-1)
    const preLdl = sortAsc(untreatedLdl).at(-1)
    const preSameSpecimenPair = findLatestSameSpecimenTcHdlPair(untreatedTcAsc, untreatedHdlAsc)
    const pretreatmentSameSpecimenTcHdl =
      preTc !== undefined && preHdl !== undefined ? preTc.specimenKey === preHdl.specimenKey : undefined

    return {
      lipidLoweringMedicationActive: { source: relevantExposure.source, value: true },
      ...(preHdl === undefined ? {} : { pretreatmentHdlCholesterol: { source: preHdl.source, value: preHdl.value } }),
      ...(preLdl === undefined ? {} : { pretreatmentLdlCholesterol: { source: preLdl.source, value: preLdl.value } }),
      ...(preSameSpecimenPair === undefined
        ? {}
        : {
            pretreatmentNonHdlPairedHdlCholesterol: {
              source: preSameSpecimenPair.hdl.source,
              value: preSameSpecimenPair.hdl.value,
            },
            pretreatmentNonHdlPairedTcCholesterol: {
              source: preSameSpecimenPair.tc.source,
              value: preSameSpecimenPair.tc.value,
            },
          }),
      ...(pretreatmentSameSpecimenTcHdl === undefined ? {} : { pretreatmentSameSpecimenTcHdl }),
      ...(preTc === undefined ? {} : { pretreatmentTotalCholesterol: { source: preTc.source, value: preTc.value } }),
    }
  }

  #isLipidLoweringMedication(
    context: RepositoryContext,
    catalogItemId: string | undefined,
    display: string,
  ): boolean {
    if (catalogItemId !== undefined) {
      const safety = this.#medicationCatalog.standardMedicationSafety(catalogItemId)
      if (safety !== undefined) {
        return resolvePharmacologyClassesFromVocabulary(safety.pharmacologyClasses, PUBLIC_CONCEPT_VOCABULARY).includes('lipid-lowering')
      }
      const catalogEntry = this.#medicationCatalog.readMedication(context, catalogItemId)
      if (catalogEntry !== undefined) {
        const parsed = z.object({
          safety: z.object({
            pharmacologyClasses: z.array(z.string()).optional(),
          }).loose().optional(),
        }).loose().safeParse(JSON.parse(catalogEntry.configJson))
        if (parsed.success && parsed.data.safety?.pharmacologyClasses !== undefined) {
          return resolvePharmacologyClassesFromVocabulary(parsed.data.safety.pharmacologyClasses, PUBLIC_CONCEPT_VOCABULARY).includes('lipid-lowering')
        }
      }
    }
    return LIPID_LOWERING_TEXT_PATTERN.test(display)
  }

  #resolveStoredBedsideLabelZh(code: string): string {
    const normalized = normalizeBedsideItemCode(code)
    for (const effective of this.#diseasePacks?.registry.listEffective() ?? []) {
      const qItem = (effective.pack.questionnaireItems ?? []).find(
        item => normalizeBedsideItemCode(item.code) === normalized,
      )
      if (qItem !== undefined) return qItem.labelZh
      const packNode = effective.pack.conceptVocabulary?.nodes.find(
        node => normalizeBedsideItemCode(node.code) === normalized,
      )
      if (packNode !== undefined) return packNode.displayZh
      const overlayNode = effective.hospitalOverlay?.conceptVocabulary?.nodes.find(
        node => normalizeBedsideItemCode(node.code) === normalized,
      )
      if (overlayNode !== undefined) return overlayNode.displayZh
    }
    const publicNode = PUBLIC_CONCEPT_VOCABULARY.nodes.find(
      node => normalizeBedsideItemCode(node.code) === normalized,
    )
    if (publicNode !== undefined) return publicNode.displayZh
    return '未命名床旁问诊项'
  }
}
