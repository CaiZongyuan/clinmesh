import type {
  ClinicalOverrideInput,
  ClinicalQualityCheck,
  ClinicalQualityReceipt,
} from '@clinmesh/contracts/clinical-quality'
import type {
  ClinicalRiskAssessmentRecord,
  ClinicalScoreBundle,
  InpatientRiskAssessmentInput,
  InpatientVitalSignsInput,
  InpatientVitalSignsRecord,
  OutpatientRiskAssessmentInput,
} from '@clinmesh/contracts/clinical-scores'
import type { GuidelineTopicBundle, GuidelineTopicId } from '@clinmesh/contracts/guideline-topics'
import type { MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import type {
  ActorContext,
  CommandEffect,
  CommandResponse,
  FhirRepository,
  RepositoryContext,
} from '../../../kernel/index.ts'
import {
  getGuidelineTopicDefinition,
  listGuidelineTopicDefinitions,
  matchApplicableGuidelineTopicIds,
} from '../domain/guideline-topic-rules.ts'
import {
  CdsDomainError,
  type CdsClinicalDataPort,
  type CdsGuidelineCorpusPort,
  type CdsGuidelineTopicPort,
  type CdsInpatientDataPort,
  type CdsPort,
  type CdsReadInpatientQualityInput,
  type CdsReadOutpatientQualityInput,
  type InpatientFullClinicalData,
  type OutpatientRiskAssessmentData,
  type QualityMedication,
  type QualityMedicationCandidate,
} from '../ports.ts'
import type { ClinicalQualityService } from './clinical-quality-service.ts'
import type { ClinicalScoreService } from './clinical-score-service.ts'
import {
  extractSupplementaryIndicators,
  readGuidelineTopicSource,
} from './guideline-topic-service.ts'
import type { InpatientGuidelineAdvice } from './inpatient-guideline-advice.ts'

export function createCdsGuidelineTopicPort(options: {
  readonly clinicalData: CdsClinicalDataPort
  readonly fhir: FhirRepository
  readonly guidelines?: CdsGuidelineCorpusPort | undefined
}): CdsGuidelineTopicPort {
  return {
    listTopicDefinitions: () => listGuidelineTopicDefinitions(),
    getTopicDefinition: topicId => getGuidelineTopicDefinition(topicId),
    matchApplicableTopicIds: textCorpus => matchApplicableGuidelineTopicIds(textCorpus),
    readTopicSource: (topicId, readOptions) => readGuidelineTopicSource(topicId, options.guidelines, readOptions),
    extractSupplementaryIndicators: extractOptions => extractSupplementaryIndicators({
      ...extractOptions,
      clinicalData: options.clinicalData,
      fhir: options.fhir,
    }),
  }
}

export interface CdsServiceOptions {
  readonly clinicalData: CdsClinicalDataPort
  readonly clinicalQuality: ClinicalQualityService
  readonly clinicalScores: ClinicalScoreService
  readonly fhir: FhirRepository
  readonly guidelineAdvice?: InpatientGuidelineAdvice | undefined
  readonly guidelines?: CdsGuidelineCorpusPort | undefined
  readonly inpatientData?: CdsInpatientDataPort | undefined
}

export class CdsService implements CdsPort {
  readonly guidelineTopics: CdsGuidelineTopicPort
  readonly #clinicalQuality: ClinicalQualityService
  readonly #clinicalScores: ClinicalScoreService
  readonly #guidelineAdvice: InpatientGuidelineAdvice | undefined
  readonly #inpatientData: CdsInpatientDataPort | undefined

  constructor(options: CdsServiceOptions) {
    this.#clinicalQuality = options.clinicalQuality
    this.#clinicalScores = options.clinicalScores
    this.#guidelineAdvice = options.guidelineAdvice
    this.#inpatientData = options.inpatientData
    this.guidelineTopics = createCdsGuidelineTopicPort({
      clinicalData: options.clinicalData,
      fhir: options.fhir,
      guidelines: options.guidelines,
    })
  }

  #requireInpatientData(): CdsInpatientDataPort {
    if (this.#inpatientData === undefined) {
      throw new CdsDomainError('CDS_INPATIENT_UNAVAILABLE', 'Inpatient data port is not wired into CDS', 503)
    }
    return this.#inpatientData
  }

  readOutpatientClinicalScores(context: ActorContext, caseId: string): ClinicalScoreBundle {
    return this.#clinicalScores.readOutpatientClinicalScores(context, caseId)
  }

  readOutpatientGuidelineTopics(
    context: ActorContext,
    caseId: string,
    topicId?: GuidelineTopicId,
  ): GuidelineTopicBundle {
    return this.#clinicalScores.readOutpatientGuidelineTopics(context, caseId, topicId)
  }

  recordOutpatientRiskAssessment(input: {
    readonly context: ActorContext
    readonly encounterId: string
    readonly expectedVersions: Record<string, string>
    readonly idempotencyKey: string
    readonly payload: OutpatientRiskAssessmentInput
  }): CommandResponse<OutpatientRiskAssessmentData> {
    return this.#clinicalScores.recordOutpatientRiskAssessment(input)
  }

  readOutpatientClinicalQuality(context: ActorContext, input: CdsReadOutpatientQualityInput): ClinicalQualityCheck {
    return this.#clinicalQuality.readOutpatient(context, input)
  }

  outpatientClinicalScoreSnapshot(context: ActorContext, caseId: string): ClinicalScoreBundle {
    return this.#clinicalScores.outpatientSnapshot(context, caseId)
  }

  inpatientClinicalScoreSnapshot(context: ActorContext, admissionId: string): ClinicalScoreBundle {
    return this.#clinicalScores.inpatientSnapshot(this.#requireInpatientData(), context, admissionId)
  }

  evaluateOutpatientPrescriptionQuality(
    context: ActorContext,
    input: {
      readonly caseId?: string | undefined
      readonly patientId?: string | undefined
      readonly diagnosisCodes?: readonly string[] | undefined
      readonly medications: readonly QualityMedicationCandidate[]
    },
  ): ClinicalQualityCheck {
    return this.#clinicalQuality.outpatientPrescription(context, input)
  }

  evaluateOutpatientCompletionQuality(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly encounterId: string
    },
  ): ClinicalQualityCheck {
    return this.#clinicalQuality.outpatientCompletion(context, input)
  }

  evaluateInpatientOrderQuality(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly patientId: string
      readonly medication: QualityMedicationCandidate
      readonly active: readonly QualityMedication[]
      readonly skipRenal?: boolean | undefined
    },
  ): ClinicalQualityCheck {
    return this.#clinicalQuality.inpatientOrder(
      this.#requireInpatientData(),
      context,
      input.admissionId,
      input.patientId,
      input.medication,
      input.active,
      input.skipRenal === undefined ? undefined : { skipRenal: input.skipRenal },
    )
  }

  evaluateInpatientDischargeQuality(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly patientId: string
      readonly cutoff: string
      readonly issueEventId?: string | undefined
    },
  ): ClinicalQualityCheck {
    return this.#clinicalQuality.inpatientDischarge(
      this.#requireInpatientData(),
      context,
      input.admissionId,
      input.patientId,
      input.cutoff,
      input.issueEventId,
    )
  }

  evaluateInpatientPciPlanQuality(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly requestId?: string | undefined
      readonly reportReferences?: readonly string[] | undefined
    },
  ): ClinicalQualityCheck {
    return this.#clinicalQuality.inpatientPciPlan(
      this.#requireInpatientData(),
      context,
      input.admissionId,
      {
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.reportReferences === undefined ? {} : { reportReferences: input.reportReferences }),
      },
    )
  }

  readInpatientClinicalScores(context: ActorContext, admissionId: string): ClinicalScoreBundle {
    return this.#clinicalScores.readInpatientClinicalScores(this.#requireInpatientData(), context, admissionId)
  }

  readInpatientGuidelineTopics(
    context: ActorContext,
    admissionId: string,
    topicId?: GuidelineTopicId,
  ): GuidelineTopicBundle {
    if (this.#guidelineAdvice === undefined) {
      throw new CdsDomainError('CDS_INPATIENT_UNAVAILABLE', 'Inpatient guideline advice is not wired into CDS', 503)
    }
    return this.#guidelineAdvice.readTopics(context, admissionId, topicId)
  }

  recordInpatientVitalSigns(
    context: ActorContext,
    input: InpatientVitalSignsInput,
    idempotencyKey: string,
  ): CommandResponse<InpatientFullClinicalData> {
    return this.#clinicalScores.recordInpatientVitalSigns(this.#requireInpatientData(), context, input, idempotencyKey)
  }

  recordInpatientRiskAssessment(
    context: ActorContext,
    input: InpatientRiskAssessmentInput,
    idempotencyKey: string,
  ): CommandResponse<InpatientFullClinicalData> {
    return this.#clinicalScores.recordInpatientRiskAssessment(this.#requireInpatientData(), context, input, idempotencyKey)
  }

  readInpatientClinicalQuality(context: ActorContext, input: CdsReadInpatientQualityInput): ClinicalQualityCheck {
    return this.#clinicalQuality.readInpatient(this.#requireInpatientData(), context, input)
  }

  latestRiskAssessment(context: RepositoryContext, caseId: string): ClinicalRiskAssessmentRecord {
    return this.#clinicalScores.latestRiskAssessment(context, caseId)
  }

  latestInpatientVitalSigns(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#clinicalScores.latestInpatientVitalSigns(context, admissionId)
  }

  latestInpatientVitalSignsWithWeight(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined {
    return this.#clinicalScores.latestInpatientVitalSignsWithWeight(context, admissionId)
  }

  medicationSafety(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    catalogItemId: string,
  ): MedicationSafetyRule | undefined {
    return this.#clinicalQuality.medicationSafety(context, catalogItemId)
  }

  medicationClasses(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    catalogItemId: string,
  ): string[] {
    return this.#clinicalQuality.medicationClasses(context, catalogItemId)
  }

  inpatientSafetyDose(configJson: string, doseText: string | undefined, doseQuantity?: number): string | undefined {
    return this.#clinicalQuality.inpatientSafetyDose(configJson, doseText, doseQuantity)
  }

  enforceClinicalQuality(
    context: ActorContext,
    input: {
      readonly check: ClinicalQualityCheck
      readonly operation: string
      readonly override?: ClinicalOverrideInput | undefined
      readonly patientId: string
      readonly subjectReference: string
    },
  ): { effects: CommandEffect[]; receipt?: ClinicalQualityReceipt } {
    return this.#clinicalQuality.enforce(context, input)
  }
}
