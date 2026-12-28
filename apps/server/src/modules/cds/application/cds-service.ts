import type { AdviceHost } from '../ports.ts'
import type {
  ClinicalPromptBundle,
  ClinicalPromptCard,
  clinicalPromptDismissReplayBodySchema,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  ClinicalOverrideInput,
  ClinicalQualityCheck,
  ClinicalQualityGate,
  ClinicalQualityPendingIndication,
  ClinicalQualityReceipt,
} from '@clinmesh/contracts/clinical-quality'
import type {
  BedsideQuestionnaireState,
  ClinicalRiskAssessmentRecord,
  ClinicalScoreBundle,
  InpatientBedsideQuestionnaireRecordInput,
  InpatientRiskAssessmentInput,
  InpatientVitalSignsInput,
  InpatientVitalSignsRecord,
  OutpatientBedsideQuestionnaireRecordInput,
  OutpatientRiskAssessmentInput,
} from '@clinmesh/contracts/clinical-scores'
import type { GuidelineTopicBundle, GuidelineTopicId } from '@clinmesh/contracts/guideline-topics'
import type { MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import type { OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import type { z } from 'zod'
import type {
  ActorContext,
  CommandEffect,
  CommandResponse,
  FhirRepository,
  RepositoryContext,
} from '../../../kernel/index.ts'
import {
  CdsDomainError,
  type CdsClinicalDataPort,
  type CdsDiseasePackRegistryPort,
  type CdsDiseasePackRuntimePort,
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
import type { ClinicalPromptCardService } from './clinical-prompt-card-service.ts'
import type { ClinicalQualityService } from './clinical-quality-service.ts'
import type { ClinicalScoreService } from './clinical-score-service.ts'
import {
  collectActivePackGuidelineTopicIds,
  extractSupplementaryIndicators,
  getGuidelineTopicDefinition,
  listGuidelineTopicDefinitions,
  readGuidelineTopicSource,
} from './guideline-topic-service.ts'
import type { InpatientGuidelineAdvice } from './inpatient-guideline-advice.ts'

export function createCdsGuidelineTopicPort(options: {
  readonly clinicalData: CdsClinicalDataPort
  readonly defaultRegistry?: (() => CdsDiseasePackRegistryPort | undefined) | undefined
  readonly fhir: FhirRepository
  readonly guidelines?: CdsGuidelineCorpusPort | undefined
}): CdsGuidelineTopicPort {
  const resolveRegistry = (registry?: CdsDiseasePackRegistryPort): CdsDiseasePackRegistryPort | undefined => (
    registry ?? options.defaultRegistry?.()
  )
  return {
    listTopicDefinitions: registry => listGuidelineTopicDefinitions(resolveRegistry(registry)),
    getTopicDefinition: (topicId, registry) => getGuidelineTopicDefinition(topicId, resolveRegistry(registry)),
    collectActivePackTopicIds: (activeRuntime, registry) => (
      collectActivePackGuidelineTopicIds(activeRuntime, resolveRegistry(registry))
    ),
    readTopicSource: (topicId, readOptions) => readGuidelineTopicSource(topicId, options.guidelines, {
      ...readOptions,
      registry: resolveRegistry(readOptions?.registry),
    }),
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
  readonly diseasePacks?: CdsDiseasePackRuntimePort | undefined
  readonly fhir: FhirRepository
  readonly guidelineAdvice?: InpatientGuidelineAdvice | undefined
  readonly guidelines?: CdsGuidelineCorpusPort | undefined
  readonly inpatientData?: CdsInpatientDataPort | undefined
  readonly promptCards?: ClinicalPromptCardService | undefined
}

export class CdsService implements CdsPort {
  readonly guidelineTopics: CdsGuidelineTopicPort
  readonly #clinicalQuality: ClinicalQualityService
  readonly #clinicalScores: ClinicalScoreService
  #diseasePacks: CdsDiseasePackRuntimePort | undefined
  readonly #guidelineAdvice: InpatientGuidelineAdvice | undefined
  readonly #inpatientData: CdsInpatientDataPort | undefined
  #promptCards: ClinicalPromptCardService | undefined

  constructor(options: CdsServiceOptions) {
    this.#clinicalQuality = options.clinicalQuality
    this.#clinicalScores = options.clinicalScores
    this.#diseasePacks = options.diseasePacks
    this.#guidelineAdvice = options.guidelineAdvice
    this.#inpatientData = options.inpatientData
    this.#promptCards = options.promptCards
    this.guidelineTopics = createCdsGuidelineTopicPort({
      clinicalData: options.clinicalData,
      defaultRegistry: () => this.#diseasePacks?.registry,
      fhir: options.fhir,
      guidelines: options.guidelines,
    })
  }

  get clinicalQuality(): ClinicalQualityService {
    return this.#clinicalQuality
  }

  get clinicalScores(): ClinicalScoreService {
    return this.#clinicalScores
  }

  get promptCards(): ClinicalPromptCardService | undefined {
    return this.#promptCards
  }

  attachPromptCards(promptCards: ClinicalPromptCardService | undefined): void {
    this.#promptCards = promptCards
  }

  #requirePromptCards(): ClinicalPromptCardService {
    if (this.#promptCards === undefined) {
      throw new CdsDomainError('CDS_PROMPT_CARDS_UNAVAILABLE', 'Clinical prompt card service is not wired into CDS', 503)
    }
    return this.#promptCards
  }

  #requireInpatientData(): CdsInpatientDataPort {
    if (this.#inpatientData === undefined) {
      throw new CdsDomainError('CDS_INPATIENT_UNAVAILABLE', 'Inpatient data port is not wired into CDS', 503)
    }
    return this.#inpatientData
  }

  setDiseasePacks(diseasePacks: CdsDiseasePackRuntimePort): void {
    this.#diseasePacks = diseasePacks
    this.#clinicalQuality.setDiseasePacks(diseasePacks)
    this.#clinicalScores.setDiseasePacks(diseasePacks)
    this.#guidelineAdvice?.setDiseasePacks(diseasePacks)
  }

  readOutpatientClinicalScores(context: ActorContext, caseId: string): ClinicalScoreBundle {
    return this.#clinicalScores.readOutpatientClinicalScores(context, caseId)
  }

  readOutpatientGuidelineTopics(
    context: ActorContext,
    caseId: string,
    topicId?: GuidelineTopicId,
  ): Promise<GuidelineTopicBundle> {
    return this.#clinicalScores.readOutpatientGuidelineTopics(context, caseId, topicId)
  }

  readOutpatientGuidelineSourcePdf(
    context: ActorContext,
    caseId: string,
    sourceId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly sourceId: string; readonly title: string }> {
    return this.#clinicalScores.readOutpatientGuidelineSourcePdf(context, caseId, sourceId)
  }

  readOutpatientBedsideQuestionnaire(context: ActorContext, caseId: string): BedsideQuestionnaireState {
    return this.#clinicalScores.readOutpatientBedsideQuestionnaire(context, caseId)
  }

  recordOutpatientBedsideQuestionnaire(
    context: ActorContext,
    input: OutpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ): CommandResponse<BedsideQuestionnaireState> {
    return this.#clinicalScores.recordOutpatientBedsideQuestionnaire(context, input, idempotencyKey)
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

  previewOutpatientClinicalQuality(context: ActorContext, input: CdsReadOutpatientQualityInput): ClinicalQualityCheck {
    return this.#clinicalQuality.previewOutpatient(context, input)
  }

  readOutpatientClinicalQuality(context: ActorContext, input: CdsReadOutpatientQualityInput): ClinicalQualityCheck {
    return this.#clinicalQuality.readOutpatient(context, input)
  }

  outpatientClinicalScoreSnapshot(
    context: ActorContext,
    caseId: string,
    referenceCutoffIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle {
    return this.#clinicalScores.outpatientSnapshot(context, caseId, referenceCutoffIso, enforceAsOfCutoff)
  }

  inpatientClinicalScoreSnapshot(
    context: ActorContext,
    admissionId: string,
    referenceTimeIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle {
    return this.#clinicalScores.inpatientSnapshot(
      this.#requireInpatientData(),
      context,
      admissionId,
      referenceTimeIso,
      enforceAsOfCutoff,
    )
  }

  evaluateOutpatientPrescriptionQuality(
    context: ActorContext,
    input: {
      readonly caseId?: string | undefined
      readonly patientId?: string | undefined
      readonly diagnosisCodes?: readonly string[] | undefined
      readonly activeMedications?: readonly QualityMedication[] | undefined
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

  hasUndismissedHighRiskBlockingPrompts(context: ActorContext, caseId: string): boolean {
    return this.#promptCards?.hasUndismissedHighRiskBlockingOutpatientPrompts(context, caseId) ?? false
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
    const check = this.#clinicalQuality.inpatientPciPlan(
      this.#requireInpatientData(),
      context,
      input.admissionId,
      {
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.reportReferences === undefined ? {} : { reportReferences: input.reportReferences }),
      },
    )
    const promptCards = this.#requirePromptCards()
    const inpatientHost = promptCards.inpatientHost
    if (inpatientHost === undefined) {
      throw new CdsDomainError('CDS_INPATIENT_UNAVAILABLE', 'Inpatient host is not wired into CDS prompt cards', 503)
    }
    promptCards.evaluateInpatientActionPrompts(inpatientHost, context, input.admissionId, {
      actionId: 'inpatient.pci-selection.confirm',
      contextKey: 'pci-plan',
    }, check)
    return check
  }

  checkOrderIndication(input: {
    readonly asOf: string
    readonly candidateCodes?: readonly string[] | undefined
    readonly catalogItemId?: string | undefined
    readonly context: ActorContext
    readonly gate: ClinicalQualityGate
    readonly itemCode: string
    readonly orderDisplay?: string | undefined
    readonly orderKind: OrderIndicationOrderKind
    readonly subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string }
  }): ClinicalQualityCheck {
    return this.#clinicalQuality.checkOrderIndication(input)
  }

  mergeChecks(base: ClinicalQualityCheck, extra: ClinicalQualityCheck): ClinicalQualityCheck {
    return this.#clinicalQuality.mergeChecks(base, extra)
  }

  enforceOrderIndication(
    context: ActorContext,
    input: {
      readonly asOf: string
      readonly candidateCodes?: readonly string[] | undefined
      readonly catalogItemId?: string | undefined
      readonly clinicalOverride?: ClinicalOverrideInput | undefined
      readonly gate: ClinicalQualityGate
      readonly itemCode: string
      readonly operation: string
      readonly orderDisplay?: string | undefined
      readonly orderKind: OrderIndicationOrderKind
      readonly subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string }
      readonly subjectReference: string
    },
  ): {
    effects: CommandEffect[]
    pendingIndications?: ClinicalQualityPendingIndication[]
    receipt?: ClinicalQualityReceipt
  } {
    return this.#clinicalQuality.enforceOrderIndication(context, input)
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

  readInpatientBedsideQuestionnaire(context: ActorContext, admissionId: string): BedsideQuestionnaireState {
    return this.#clinicalScores.readInpatientBedsideQuestionnaire(this.#requireInpatientData(), context, admissionId)
  }

  recordInpatientBedsideQuestionnaire(
    context: ActorContext,
    input: InpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ): CommandResponse<BedsideQuestionnaireState> {
    return this.#clinicalScores.recordInpatientBedsideQuestionnaire(this.#requireInpatientData(), context, input, idempotencyKey)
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

  previewInpatientClinicalQuality(context: ActorContext, input: CdsReadInpatientQualityInput): ClinicalQualityCheck {
    return this.#clinicalQuality.previewInpatient(this.#requireInpatientData(), context, input)
  }

  readInpatientClinicalQuality(context: ActorContext, input: CdsReadInpatientQualityInput): ClinicalQualityCheck {
    return this.#clinicalQuality.readInpatient(this.#requireInpatientData(), context, input)
  }

  satisfiedBedsideCodes(context: RepositoryContext, subjectId: string, cutoffIso?: string): string[] {
    return this.#clinicalScores.satisfiedBedsideCodes(context, subjectId, cutoffIso)
  }

  latestRiskAssessment(context: RepositoryContext, caseId: string, cutoffIso?: string): ClinicalRiskAssessmentRecord {
    return this.#clinicalScores.latestRiskAssessment(context, caseId, cutoffIso)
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
  ): {
    effects: CommandEffect[]
    pendingIndications?: ClinicalQualityPendingIndication[]
    receipt?: ClinicalQualityReceipt
  } {
    return this.#clinicalQuality.enforce(context, input)
  }

  attachAdviceHost(host: AdviceHost) {
    this.#requirePromptCards().adviceHost = host
  }

  readAdviceHistory(context: ActorContext, caseId: string) {
    return this.#requirePromptCards().readAdviceHistory(context, caseId)
  }

  readOutpatientClinicalPrompts(
    context: ActorContext,
    caseId: string,
    query: Record<string, string>,
  ): Promise<ClinicalPromptBundle> {
    return this.#requirePromptCards().readOutpatientPrompts(context, caseId, query)
  }

  dismissOutpatientClinicalPrompt(
    context: ActorContext,
    input: z.infer<typeof clinicalPromptDismissReplayBodySchema> & { cardId: string; caseId: string },
    idempotencyKey: string,
  ): CommandResponse<ClinicalPromptCard> {
    return this.#requirePromptCards().dismissOutpatientPrompt(context, input, idempotencyKey)
  }

  readInpatientClinicalPrompts(
    context: ActorContext,
    admissionId: string,
    query: Record<string, string>,
  ): Promise<ClinicalPromptBundle> {
    const promptCards = this.#requirePromptCards()
    const inpatientHost = promptCards.inpatientHost
    if (inpatientHost === undefined) {
      throw new CdsDomainError('CDS_INPATIENT_UNAVAILABLE', 'Inpatient host is not wired into CDS prompt cards', 503)
    }
    return promptCards.readInpatientPrompts(inpatientHost, context, admissionId, query)
  }

  dismissInpatientClinicalPrompt(
    context: ActorContext,
    input: z.infer<typeof clinicalPromptDismissReplayBodySchema> & { admissionId: string; cardId: string },
    idempotencyKey: string,
  ): CommandResponse<ClinicalPromptCard> {
    const promptCards = this.#requirePromptCards()
    const inpatientHost = promptCards.inpatientHost
    if (inpatientHost === undefined) {
      throw new CdsDomainError('CDS_INPATIENT_UNAVAILABLE', 'Inpatient host is not wired into CDS prompt cards', 503)
    }
    return promptCards.dismissInpatientPrompt(inpatientHost, context, input, idempotencyKey)
  }
}
