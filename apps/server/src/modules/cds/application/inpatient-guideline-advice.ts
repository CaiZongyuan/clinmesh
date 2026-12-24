import type { GuidelineTopicBundle, GuidelineTopicId } from '@clinmesh/contracts/guideline-topics'
import { z } from 'zod'
import type { ActorContext, CommandExecutor, FhirRepository } from '../../../kernel/index.ts'
import type { CdsRepository } from '../infra/cds-repository.ts'
import type {
  CdsClinicalDataPort,
  CdsDiseasePackRuntimePort,
  CdsGuidelineCorpusPort,
  CdsGuidelinePdfStorePort,
  CdsInpatientDataPort,
} from '../ports.ts'
import type { ClinicalScoreService } from './clinical-score-service.ts'
import { buildSynchronousTopicBundle } from './guideline-topic-service.ts'

export interface InpatientGuidelineAdviceOptions {
  readonly clinicalData: CdsClinicalDataPort
  readonly commands: CommandExecutor
  readonly diseasePacks?: CdsDiseasePackRuntimePort | undefined
  readonly fhir: FhirRepository
  readonly guidelinePdfStore?: CdsGuidelinePdfStorePort | undefined
  readonly guidelines?: CdsGuidelineCorpusPort | undefined
  readonly inpatientData: CdsInpatientDataPort
  readonly repository?: CdsRepository | undefined
  readonly scores: ClinicalScoreService
}

/** Deterministic synchronous guideline topic evidence & objective indicator evaluation (zero LLM). */
export class InpatientGuidelineAdvice {
  readonly #clinicalData: CdsClinicalDataPort
  readonly #commands: CommandExecutor
  #diseasePacks: CdsDiseasePackRuntimePort | undefined
  readonly #fhir: FhirRepository
  readonly #guidelinePdfStore: CdsGuidelinePdfStorePort | undefined
  readonly #guidelines: CdsGuidelineCorpusPort | undefined
  readonly #inpatientData: CdsInpatientDataPort
  readonly #repository: CdsRepository | undefined
  readonly #scores: ClinicalScoreService

  constructor(options: InpatientGuidelineAdviceOptions) {
    this.#clinicalData = options.clinicalData
    this.#commands = options.commands
    this.#diseasePacks = options.diseasePacks
    this.#fhir = options.fhir
    this.#guidelinePdfStore = options.guidelinePdfStore
    this.#guidelines = options.guidelines
    this.#inpatientData = options.inpatientData
    this.#repository = options.repository
    this.#scores = options.scores
  }

  setDiseasePacks(diseasePacks: CdsDiseasePackRuntimePort): void {
    this.#diseasePacks = diseasePacks
  }

  get repository(): CdsRepository | undefined {
    return this.#repository
  }

  #population(context: ActorContext, admissionId: string) {
    const binding = this.#inpatientData.readAdmissionBinding(context, admissionId)
    const patient = z.object({ birthDate: z.string().optional() }).parse(this.#fhir.read(context, 'Patient', binding.patientId))
    const departedAt = this.#inpatientData.readActiveDepartureTime(context, admissionId)
    const isArchivedCutoff = departedAt !== undefined || binding.status === 'departed' || binding.status === 'cleared'
    return {
      binding,
      isArchivedCutoff,
      patientBirthDate: patient.birthDate,
      referenceIso: departedAt ?? this.#inpatientData.virtualTime(context),
    }
  }

  readTopics(context: ActorContext, admissionId: string, topicId?: GuidelineTopicId): GuidelineTopicBundle {
    const commands = this.#inpatientData.commands ?? this.#commands
    try {
      this.#inpatientData.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      const { binding, isArchivedCutoff, patientBirthDate, referenceIso } = this.#population(context, admissionId)
      const scores = this.#scores.inpatientSnapshot(
        this.#inpatientData,
        context,
        admissionId,
        referenceIso,
        isArchivedCutoff,
      )
      const activeRuntime = this.#diseasePacks?.activeRuntimeSummaryForSubject(
        context,
        { id: admissionId, kind: 'inpatient', patientId: binding.patientId },
        referenceIso,
      )
      const bundle = buildSynchronousTopicBundle({
        activeRuntime,
        caseId: admissionId,
        clinicalData: this.#clinicalData,
        context,
        corpus: this.#guidelines,
        encounterId: admissionId,
        evaluatedAt: this.#inpatientData.virtualTime(context),
        fhir: this.#fhir,
        inpatient: { actor: context, data: this.#inpatientData },
        isArchivedCutoff,
        patientBirthDate,
        patientId: binding.patientId,
        pdfStore: this.#guidelinePdfStore,
        populationReferenceIso: referenceIso,
        referenceCutoffIso: referenceIso,
        registry: activeRuntime?.registry,
        scores,
        topicId,
      })
      commands.auditRead(
        context,
        'inpatient.guideline-topics.read',
        topicId === undefined ? { admissionId } : { admissionId, topicId },
        'success',
      )
      return bundle
    } catch (error) {
      try {
        commands.auditRead(
          context,
          'inpatient.guideline-topics.read',
          topicId === undefined ? { admissionId } : { admissionId, topicId },
          'failed',
        )
      } catch { /* Preserve the original error. */ }
      throw error
    }
  }
}
