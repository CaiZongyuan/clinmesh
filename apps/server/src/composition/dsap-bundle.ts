import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import type { OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import { createEphemeralExamHarness } from '../dsap-exam-harness.ts'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import type { GuidelineCorpus } from '../infrastructure/sqlite/guideline-corpus.ts'
import type { ActorContext, CommandExecutor } from '../kernel/index.ts'
import { AgentOutputScorerService } from '../modules/agent-runtime/index.ts'
import {
  ClinicalPromptCardService,
  createCdsExamScorerPort,
  type ClinicalQualityService,
  type ClinicalScoreService,
} from '../modules/cds/index.ts'
import {
  ClinicalFactLedgerService,
  DiseasePackExamService,
  DiseasePackRegistry,
  DiseasePackRuntimeService,
  KnowledgePipelineService,
  KnowledgeSemanticService,
  LocalSourceIngestionService,
  type DiseasePackGoldenBaselineProvider,
} from '../modules/clinical-evidence/index.ts'
import {
  inpatientRequestOwnerFromPort,
  type DiagnosticsContextPort,
} from '../modules/diagnostics/index.ts'
import type { ReferenceDataService } from '../modules/hospital-catalog/index.ts'
import type { OutpatientWorkflowContext } from '../modules/outpatient/index.ts'
import { createDsapReadAdapters, type DsapReadAdapters } from './dsap-read-adapter.ts'

export interface DsapWorkflowOptions {
  readonly baselineProvider?: DiseasePackGoldenBaselineProvider
  readonly deferExamScorerToModuleHost?: boolean
  readonly diseasePacks?: readonly unknown[]
  readonly diseasePackDirs?: readonly string[]
  readonly diseasePackDirRoot?: string
  readonly diseasePackVerifyFingerprint?: boolean
  readonly guidelines?: GuidelineCorpus
  readonly hospitalOverlays?: readonly unknown[]
  readonly includeBuiltinDraftDiseasePacks?: boolean
  readonly now: () => Date
  readonly referenceData?: ReferenceDataService
  readonly registeredClinicianReviewers?: readonly ClinicalReviewerRecord[]
  readonly skipStartupExamVerification?: boolean
  readonly tokenSecret: string
}

export interface DsapCoreServices {
  readonly clinicalFactLedger: ClinicalFactLedgerService
  readonly localIngestion: LocalSourceIngestionService
  readonly readAdapters: DsapReadAdapters
}

export interface DsapRuntimeServices {
  readonly agentOutputScorer: AgentOutputScorerService
  readonly diseasePackExam: DiseasePackExamService
  readonly diseasePacks: DiseasePackRuntimeService
  readonly knowledgePipeline: KnowledgePipelineService
  readonly knowledgeSemantics: KnowledgeSemanticService
  readonly promptCards: ClinicalPromptCardService
}

export function createDsapCoreServices(deps: {
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly outpatientContext: OutpatientWorkflowContext
}): DsapCoreServices {
  const readAdapters = createDsapReadAdapters(deps.database)
  const clinicalFactLedger = new ClinicalFactLedgerService({
    commands: deps.commands,
    database: deps.database,
    fhir: deps.fhir,
    outpatientContext: deps.outpatientContext,
    readPort: readAdapters.clinicalFactLedger,
  })
  const localIngestion = new LocalSourceIngestionService({
    commands: deps.commands,
    database: deps.database,
    fhir: deps.fhir,
    outpatientContext: deps.outpatientContext,
    readPort: readAdapters.localSourceIngestion,
  })
  return { clinicalFactLedger, localIngestion, readAdapters }
}

export function createDsapRuntimeServices(deps: {
  readonly clinicalFactLedger: ClinicalFactLedgerService
  readonly clinicalQuality: ClinicalQualityService
  readonly clinicalScores: ClinicalScoreService
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly options: DsapWorkflowOptions
  readonly outpatientContext: OutpatientWorkflowContext
  readonly readAdapters: DsapReadAdapters
}): DsapRuntimeServices {
  const { options, readAdapters } = deps
  const diseasePacks = new DiseasePackRuntimeService({
    commands: deps.commands,
    database: deps.database,
    factLedger: deps.clinicalFactLedger,
    fhir: deps.fhir,
    outpatientContext: deps.outpatientContext,
    readPort: readAdapters.diseasePackRuntime,
    registry: new DiseasePackRegistry({
      ...(options.includeBuiltinDraftDiseasePacks === undefined ? {} : { includeBuiltinDraftPacks: options.includeBuiltinDraftDiseasePacks }),
      ...(options.hospitalOverlays === undefined ? {} : { overlays: options.hospitalOverlays }),
      ...(options.diseasePackDirs === undefined ? {} : { packDirs: options.diseasePackDirs }),
      ...(options.diseasePacks === undefined ? {} : { packs: options.diseasePacks }),
      ...(options.diseasePackVerifyFingerprint === undefined ? {} : { verifyFingerprint: options.diseasePackVerifyFingerprint }),
      ...(options.registeredClinicianReviewers === undefined ? {} : { registeredClinicianReviewers: options.registeredClinicianReviewers }),
    }),
  })
  const diseasePackExam = new DiseasePackExamService({
    commands: deps.commands,
    ...(options.baselineProvider === undefined ? {} : { baselineProvider: options.baselineProvider }),
    createExamHarness: createEphemeralExamHarness,
    database: deps.database,
    diseasePacks,
    ...(options.deferExamScorerToModuleHost === true
      ? {}
      : {
          examScorer: createCdsExamScorerPort({
            outpatientClinicalScoreSnapshot: (actor, caseId, referenceCutoffIso, enforceAsOfCutoff) => (
              deps.clinicalScores.outpatientSnapshot(actor, caseId, referenceCutoffIso, enforceAsOfCutoff)
            ),
          }),
        }),
    now: options.now,
    ...(options.diseasePackDirRoot === undefined ? {} : { packDirRoot: options.diseasePackDirRoot }),
    readPort: readAdapters.diseasePackExam,
    ...(options.referenceData === undefined ? {} : { referenceData: options.referenceData }),
    tokenSecret: options.tokenSecret,
  })
  deps.clinicalScores.setDiseasePacks(diseasePacks)
  deps.clinicalQuality.setDiseasePacks(diseasePacks)
  deps.clinicalFactLedger.setActivePromptsResolver((context, subject, baseLedger, asOf) => (
    diseasePacks
      .activeRuntimeSummaryForSubject(context, subject, asOf, baseLedger)
      .activeQuestionnaireItems
      .map(item => ({
        code: item.code,
        labelZh: item.labelZh,
        ...(item.unit === undefined ? {} : { unit: item.unit }),
      }))
  ))
  const knowledgeSemantics = new KnowledgeSemanticService({
    commands: deps.commands,
    database: deps.database,
    diseasePacks,
    factLedger: deps.clinicalFactLedger,
    fhir: deps.fhir,
    ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
    outpatientContext: deps.outpatientContext,
  })
  const knowledgePipeline = new KnowledgePipelineService({
    commands: deps.commands,
    database: deps.database,
    diseasePacks,
    factLedger: deps.clinicalFactLedger,
    ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
    outpatientContext: deps.outpatientContext,
    readPort: readAdapters.knowledgePipeline,
    ...(options.registeredClinicianReviewers === undefined ? {} : { registeredReviewers: options.registeredClinicianReviewers }),
  })
  const agentOutputScorer = new AgentOutputScorerService({
    commands: deps.commands,
    database: deps.database,
    factLedger: deps.clinicalFactLedger,
    outpatientContext: deps.outpatientContext,
    readPort: readAdapters.agentOutputScorer,
  })
  const promptCards = new ClinicalPromptCardService({
    clinicalQuality: deps.clinicalQuality,
    clinicalScores: deps.clinicalScores,
    commands: deps.commands,
    database: deps.database,
    diseasePacks,
    factLedger: deps.clinicalFactLedger,
    fhir: deps.fhir,
    ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
    outpatientContext: deps.outpatientContext,
    readPort: readAdapters.clinicalPromptCard,
  })
  return {
    agentOutputScorer,
    diseasePackExam,
    diseasePacks,
    knowledgePipeline,
    knowledgeSemantics,
    promptCards,
  }
}

export function createOrderIndicationEnforcer(
  diagnosticsContextPort: DiagnosticsContextPort,
  clinicalQuality: ClinicalQualityService,
) {
  return (indicationInput: {
    asOf: string
    candidateCodes?: readonly string[] | undefined
    catalogItemId?: string | undefined
    caseId: string
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    itemCode: string
    operation: string
    orderDisplay?: string | undefined
    orderKind: OrderIndicationOrderKind
    patientId: string
    subjectReference: string
  }) => {
    const inpatientOwner = inpatientRequestOwnerFromPort(
      diagnosticsContextPort,
      indicationInput.context,
      indicationInput.caseId,
    )
    const subject = inpatientOwner === undefined
      ? { id: indicationInput.caseId, kind: 'outpatient' as const, patientId: indicationInput.patientId }
      : { id: inpatientOwner.admission_id, kind: 'inpatient' as const, patientId: inpatientOwner.patient_id }
    const gate = inpatientOwner === undefined ? 'outpatient-prescription' as const : 'inpatient-order' as const
    return clinicalQuality.enforceOrderIndication(indicationInput.context, {
      asOf: indicationInput.asOf,
      candidateCodes: indicationInput.candidateCodes,
      catalogItemId: indicationInput.catalogItemId,
      clinicalOverride: indicationInput.clinicalOverride,
      gate,
      itemCode: indicationInput.itemCode,
      operation: indicationInput.operation,
      orderDisplay: indicationInput.orderDisplay,
      orderKind: indicationInput.orderKind,
      subject,
      subjectReference: indicationInput.subjectReference,
    })
  }
}
