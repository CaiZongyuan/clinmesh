import type { AdviceHost } from '../ports.ts'
import { buildAdviceCandidates, proposeAdviceCandidates } from './outpatient-advice-candidates.ts'
import type { VisitFacts } from '@clinmesh/contracts/visit-facts'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { DiseasePackComparisonResult } from '@clinmesh/contracts/disease-pack-operators'
import type { ClinicalFact, ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  CLINICAL_PROMPT_ACTIONS,
  LEGACY_CLINICAL_PROMPT_CONTEXT,
  clinicalPromptActionContextSchema,
  sameClinicalPromptActionContext,
  type ClinicalPromptActionContext,
} from '@clinmesh/contracts/clinical-prompt-context'
import {
  ASYNC_CLINICAL_PROMPT_TIMINGS,
  SYNC_CLINICAL_PROMPT_TIMINGS,
  type ClinicalPromptBundle,
  type OutpatientAdvice,
  type ClinicalPromptCard,
  type ClinicalPromptHistoricalReplay,
  type ClinicalPromptOrderCatalogKind,
  type ClinicalPromptReadQuery,
  type ClinicalPromptReevaluateDiff,
  type ClinicalPromptRiskTag,
  type ClinicalPromptRuleOutItem,
  type ClinicalPromptSafetyBlock,
  type ClinicalPromptTiming,
  clinicalPromptBundleSchema,
  clinicalPromptCardSchema,
  clinicalPromptReadQuerySchema,
  inpatientClinicalPromptDismissInputSchema,
  outpatientClinicalPromptDismissInputSchema,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  ClinicalQualityCheck,
  ClinicalQualityPendingIndication,
} from '@clinmesh/contracts/clinical-quality'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import type { EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import {
  outpatientInvestigationPriceSchema,
  type ReviewedInvestigationService,
} from '@clinmesh/contracts/investigation-billing'
import type {
  KnowledgeVersionComparison,
} from '@clinmesh/contracts/knowledge-claims'
import { medicationSafetyRuleSchema } from '@clinmesh/contracts/medication-safety'
import type {
  MedicationListItem,
  MedicationListPort,
} from '@clinmesh/contracts/narrow-ports'
import {
  type AsOfEvaluationContext,
  isAfterCutoff,
  isAtOrBeforeCutoff,
  isBeforeCutoff,
} from '@clinmesh/core/as-of-cutoff'
import { resolveCanonicalItemCode } from '@clinmesh/core/clinical-fact-ledger'
import {
  attachRiskTagsAndSideBySide,
  buildTimingPromptCards,
  compareKnowledgeEvaluations,
  computePromptCardKnowledgeDiff,
  enrichPromptSuggestionCatalog,
  filterPromptCardsBeforeDisplay,
  markStalePromptCardsForLedger,
  mergePhenotypeIntoRecognitionCard,
  resolvePackCardKnowledgeStatus,
  type EvaluatedPackForPromptBuild,
  type OrderCatalogLookupResult,
  type PromptMedicationDescriptor,
} from '@clinmesh/core/clinical-prompt-cards'
import type { QualityMedication, RenalFunctionFact } from '@clinmesh/core/clinical-quality'
import {
  PUBLIC_CONCEPT_VOCABULARY,
  resolvePharmacologyClassesFromVocabulary,
} from '@clinmesh/core/concept-vocabulary'
import { evaluatePackTrigger } from '@clinmesh/core/disease-pack'
import type { OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import {
  evaluateKnowledgeSnapshotForPatient,
  type PackKnowledgePassageVerifier,
} from '@clinmesh/core/knowledge-claims'
import { SYNTHETIC_PHENOTYPE_KB, matchPhenotypeCandidates } from '@clinmesh/core/phenotype-matcher'
import type { GuidelineCorpus } from '../../../infrastructure/sqlite/guideline-corpus.ts'
import {
  canonicalJsonHash,
  resolvePatientGuidelinePopulation,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type KernelModelExecutionPort,
} from '../../../kernel/index.ts'
import {
  createRequestScopedPassageVerifier,
  type ClinicalEvidenceDiseasePackRuntimePort,
  type ClinicalEvidenceFactLedgerPort,
  type ClinicalEvidenceOutpatientContext,
  type GuidelineAnchorFingerprintIndex,
  type RequestGuidelineReadCache,
} from '../../clinical-evidence/ports.ts'
import {
  loadHospitalBaselineConfig,
  publishedLaboratoryOutpatientPrice,
  serviceOutpatientPrice,
  standardMedicationCatalog,
  standardMedicationSafety,
} from '../../hospital-catalog/index.ts'
import {
  ClinicalPromptCardRepository,
  type PromptCardDismissalRow,
} from '../infra/clinical-prompt-card-repository.ts'
import {
  ClinicalPromptCardError,
  type CdsInpatientDataPort,
  type ClinicalPromptCardInpatientHost,
  type ClinicalPromptCardReadPort,
} from '../ports.ts'
import type { ClinicalQualityService } from './clinical-quality-service.ts'
import type { ClinicalScoreService } from './clinical-score-service.ts'
import { adviceContext } from './outpatient-advice-context.ts'
import { generateOutpatientAdviceRevision } from './outpatient-advice-generator.ts'

export { ClinicalPromptCardError, type ClinicalPromptCardReadPort }

type AdviceBasis = {
  readonly assessment: Omit<OutpatientAdvice, 'guidance' | 'evidence'>
  readonly visitFacts: VisitFacts
  readonly availablePacks: { packId: string; packVersion: string; title: string }[]
  readonly matchedPack: EvaluatedPackForPromptBuild | undefined
  readonly facts: readonly ClinicalFact[]
  readonly asOf: string
}

export interface ClinicalPromptCardServiceOptions {
  clinicalQuality: ClinicalQualityService
  clinicalScores: ClinicalScoreService
  commands: CommandExecutor
  database: ClinMeshDatabase
  diseasePacks: ClinicalEvidenceDiseasePackRuntimePort
  factLedger: ClinicalEvidenceFactLedgerPort
  fhir: FhirRepository
  guidelines?: GuidelineCorpus
  guidelineAnchorFingerprints?: GuidelineAnchorFingerprintIndex | undefined
  medicationListPort?: MedicationListPort | undefined
  outpatientContext: ClinicalEvidenceOutpatientContext
  readPort: ClinicalPromptCardReadPort
}

export type OutpatientActiveMedicationResolution =
  | {
      readonly medications: readonly QualityMedication[]
      readonly provider: 'internal' | 'external-adapter'
      readonly status: 'connected-with-meds'
    }
  | {
      readonly medications: readonly []
      readonly provider: 'internal' | 'external-adapter'
      readonly status: 'connected-empty'
    }
  | {
      readonly medications: readonly []
      readonly provider: 'unconnected'
      readonly reason: string
      readonly status: 'unconnected'
    }
  | {
      readonly errorCode: string
      readonly medications: readonly []
      readonly provider: 'internal' | 'external-adapter' | 'unconnected'
      readonly reason: string
      readonly status: 'unknown'
    }

function medicationListUnavailableCardId(timing: ClinicalPromptTiming): string {
  return `${timing}:medication-list-unavailable`
}

function buildMedicationListUnavailableCard(
  timing: ClinicalPromptTiming,
  resolution: Extract<OutpatientActiveMedicationResolution, { readonly status: 'unconnected' | 'unknown' }>,
): ClinicalPromptCard {
  const isUnconnected = resolution.status === 'unconnected'
  const summary = isUnconnected
    ? '在用药物清单未接入（不可假定无在用药物）'
    : '在用药物清单状态未知（不可假定无在用药物）'
  const statusDetail = isUnconnected
    ? `medication-list 窄端口当前处于未连接状态（status=unconnected，provider=${resolution.provider}）：${resolution.reason}。`
    : `medication-list 窄端口查询返回未知/降级状态（status=unknown，provider=${resolution.provider}，errorCode=${resolution.errorCode}）：${resolution.reason}。`
  return clinicalPromptCardSchema.parse({
    basedOnFactVersions: [],
    blockingTier: 'none',
    cardId: medicationListUnavailableCardId(timing),
    category: 'missing-fact',
    deliveryMode: 'display',
    detail: `${statusDetail}当前不能假定患者无在用药物；开具抗凝、抗血小板、降压或高危联合用药前请医生人工核对院内外在用药物清单。`,
    factSummaryZh: isUnconnected
      ? '在用药物端口状态：未连接（unconnected）'
      : `在用药物端口状态：未知/降级（unknown · ${resolution.errorCode}）`,
    indicator: 'warning',
    knowledgeSnapshotVersion: null,
    knowledgeStatus: 'published',
    overrideReasons: [],
    packId: null,
    packVersion: null,
    riskTags: [],
    ruleId: `medication-list:${resolution.status}`,
    sideBySideGroupKey: null,
    source: {
      conclusionKind: `medication-list-${resolution.status}`,
      label: '在用药物清单窄端口（medication-list）',
    },
    suggestions: [],
    summary,
    timing,
    trialBadgeZh: null,
    trialDisclaimerZh: null,
  })
}

function toCdsInpatientPort(inpatient: ClinicalPromptCardInpatientHost): CdsInpatientDataPort {
  return inpatient.cdsInpatientPort ?? (inpatient as unknown as CdsInpatientDataPort)
}

const orderCatalogServiceConfigSchema = z.object({
  allowedIndicationCodes: z.array(z.string().min(1)).optional(),
  category: z.object({ code: z.string() }).optional(),
  examinationService: z.object({
    code: z.string().optional(),
    examCode: z.string().optional(),
    id: z.string().optional(),
    outpatientBilling: outpatientInvestigationPriceSchema.nullable().optional(),
    version: z.number().int().positive().optional(),
  }).loose().optional(),
  imagingService: z.object({
    code: z.string().optional(),
    examCode: z.string().optional(),
    id: z.string().optional(),
    outpatientBilling: outpatientInvestigationPriceSchema.nullable().optional(),
    version: z.number().int().positive().optional(),
  }).loose().optional(),
  laboratoryService: z.object({
    allowedIndicationCodes: z.array(z.string().min(1)).optional(),
    componentServiceIds: z.array(z.string()).optional(),
    doctorOrderable: z.boolean().optional(),
    id: z.string().optional(),
    localCode: z.string().optional(),
    outpatientBilling: outpatientInvestigationPriceSchema.nullable().optional(),
    priceFen: z.number().int().nonnegative().optional(),
    referenceConcept: z.object({ code: z.string().optional(), kind: z.string().optional() }).loose().optional(),
    reportDefinition: z.object({
      results: z.array(z.object({
        alternateCodings: z.array(z.object({ code: z.string().optional() }).loose()).optional(),
        referenceConcept: z.object({ code: z.string().optional() }).loose().optional(),
      }).loose()).optional(),
    }).loose().optional(),
    version: z.number().int().positive().optional(),
  }).loose().optional(),
  nationalService: z.object({ code: z.string().optional() }).loose().optional(),
  pathologyService: z.object({
    code: z.string().optional(),
    examCode: z.string().optional(),
    id: z.string().optional(),
    outpatientBilling: outpatientInvestigationPriceSchema.nullable().optional(),
    version: z.number().int().positive().optional(),
  }).loose().optional(),
  referenceConcept: z.object({ code: z.string().optional(), kind: z.string().optional() }).loose().optional(),
}).loose()

const catalogSafetyWrapperSchema = z.object({
  safety: medicationSafetyRuleSchema.optional(),
}).loose()

function ruleOutItemDismissalKey(cardId: string, ruleOutItemId: string): string {
  return `${cardId}::rule-out-item::${ruleOutItemId}`
}

const optionalBooleanOrFlag = z.custom<boolean | 'true' | 'false'>(
  value => typeof value === 'boolean' || value === 'true' || value === 'false',
  { message: 'Expected boolean or "true"/"false" string' },
).optional()

const rawQueryInputSchema = z.object({
  actionContext: z.union([
    clinicalPromptActionContextSchema,
    z.string().max(512).transform((value, ctx) => {
      try { return JSON.parse(value) as unknown } catch {
        ctx.addIssue({ code: 'custom', message: 'actionContext must be JSON' })
        return z.NEVER
      }
    }).pipe(clinicalPromptActionContextSchema),
  ]).optional(),
  asOf: z.string().optional(),
  candidateMedicationClasses: z.string().optional(),
  catalogItemId: z.string().optional(),
  includeDismissed: optionalBooleanOrFlag,
  retryAdvice: optionalBooleanOrFlag,
  reevaluateWithLatestKnowledge: optionalBooleanOrFlag,
  selectedTemplateId: z.string().optional(),
  timing: z.string().optional(),
}).strict()

function parseQueryBoolean(value: boolean | 'true' | 'false' | undefined): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

export function parsePromptReadQuery(raw: unknown): ClinicalPromptReadQuery {
  const checked = rawQueryInputSchema.parse(raw ?? {})
  return clinicalPromptReadQuerySchema.parse({
    ...(checked.actionContext === undefined ? {} : { actionContext: checked.actionContext }),
    ...(checked.asOf === undefined ? {} : { asOf: checked.asOf }),
    ...(checked.candidateMedicationClasses === undefined
      ? {}
      : { candidateMedicationClasses: checked.candidateMedicationClasses }),
    ...(checked.catalogItemId === undefined ? {} : { catalogItemId: checked.catalogItemId }),
    ...(parseQueryBoolean(checked.retryAdvice) === true ? { retryAdvice: true } : {}),
    ...(parseQueryBoolean(checked.includeDismissed) === undefined
      ? {}
      : { includeDismissed: parseQueryBoolean(checked.includeDismissed) }),
    ...(parseQueryBoolean(checked.reevaluateWithLatestKnowledge) === undefined
      ? {}
      : { reevaluateWithLatestKnowledge: parseQueryBoolean(checked.reevaluateWithLatestKnowledge) }),
    ...(checked.selectedTemplateId === undefined ? {} : { selectedTemplateId: checked.selectedTemplateId }),
    ...(checked.timing === undefined ? {} : { timing: checked.timing }),
  })
}

function renalFactFromScores(bundle: ClinicalScoreBundle): RenalFunctionFact {
  const egfr = bundle.scores.find(s => s.id === 'ckd-epi-2021-egfr')
  if (egfr?.status === 'complete') {
    return {
      egfr: egfr.value,
      evidence: egfr.sourceReferences.map(r => ({
        label: r.label.slice(0, 240),
        reference: r.reference,
        versionId: r.versionId,
      })),
      status: 'measured',
    }
  }
  return egfr?.missingInputs.includes('serumCreatinine')
    ? { status: 'creatinine-missing' }
    : { status: 'not-computable' }
}

interface PromptSubject {
  encounterId: string
  id: string
  kind: 'outpatient' | 'inpatient'
  patientId: string
}

type PreparedPromptComparison = {
  comparisonsByPack: ReadonlyMap<string, readonly DiseasePackComparisonResult[]>
  ledger: ClinicalFactLedger
  runtimeSummary: ReturnType<ClinicalEvidenceDiseasePackRuntimePort['activeRuntimeSummaryForSubject']>
}
type PreparedComparisonResults = ReadonlyMap<string, PreparedPromptComparison>

export class ClinicalPromptCardService {
  readonly #clinicalQuality: ClinicalQualityService
  readonly #clinicalScores: ClinicalScoreService
  readonly #commands: CommandExecutor
  readonly #diseasePacks: ClinicalEvidenceDiseasePackRuntimePort
  readonly #promptCards: ClinicalPromptCardRepository
  readonly #factLedger: ClinicalEvidenceFactLedgerPort
  readonly #fhir: FhirRepository
  readonly #guidelines: GuidelineCorpus | undefined
  readonly #guidelineAnchorFingerprints: GuidelineAnchorFingerprintIndex | undefined
  readonly #outpatient: ClinicalEvidenceOutpatientContext
  readonly #readPort: ClinicalPromptCardReadPort
  #inpatient: ClinicalPromptCardInpatientHost | undefined
  #medicationListPort: MedicationListPort | undefined
  #modelExecution: KernelModelExecutionPort | undefined

  constructor(options: ClinicalPromptCardServiceOptions) {
    this.#clinicalQuality = options.clinicalQuality
    this.#clinicalScores = options.clinicalScores
    this.#commands = options.commands
    this.#diseasePacks = options.diseasePacks
    this.#promptCards = new ClinicalPromptCardRepository(options.database)
    this.#factLedger = options.factLedger
    this.#fhir = options.fhir
    this.#guidelines = options.guidelines
    this.#guidelineAnchorFingerprints = options.guidelineAnchorFingerprints
    this.#medicationListPort = options.medicationListPort
    this.#outpatient = options.outpatientContext
    this.#readPort = options.readPort

    this.#commands.subscribe((context, effects) => {
      const reportRefs = effects
        .filter(effect => effect.reference.startsWith('DiagnosticReport/'))
        .map(effect => effect.reference)
      if (reportRefs.length === 0) return
      void this.#handleReportEffectsPostCommit(context, reportRefs).catch(() => {
        // Post-commit refresh must never disrupt committed report writes.
      })
    })
  }

  setInpatient(inpatient: ClinicalPromptCardInpatientHost | undefined): void {
    this.#inpatient = inpatient
  }

  setMedicationListPort(port: MedicationListPort | undefined): void {
    this.#medicationListPort = port
  }

  adviceHost?: AdviceHost

  setModelExecution(port: KernelModelExecutionPort | undefined): void {
    this.#modelExecution = port
  }

  get inpatientHost(): ClinicalPromptCardInpatientHost | undefined {
    return this.#inpatient
  }

  /**
   * 极窄只读查询：判断门诊病例当前是否存在已激活且未忽略的高危／阻断专病提示卡（严格 0 写库、0 审计、0 LLM 调用）。
   */
  hasUndismissedHighRiskBlockingOutpatientPrompts(context: ActorContext, caseId: string): boolean {
    const caseRow = this.#readPort.findOutpatientCaseById(context, caseId)
    if (caseRow === undefined) return false
    const subject: PromptSubject = {
      encounterId: caseRow.encounter_id,
      id: caseId,
      kind: 'outpatient',
      patientId: caseRow.patient_id,
    }
    const virtualNow = this.#outpatient.virtualTime(context)
    const isHighRiskOrBlocking = (card: ClinicalPromptCard): boolean => (
      card.status === 'active'
      && card.stale !== true
      && (
        card.blockingTier === 'red-line'
        || card.blockingTier === 'alert'
        || card.indicator === 'critical'
        || card.riskTags.some(tag => tag.severity === 'critical')
      )
    )
    const openBundle = this.#evaluatePromptsForSubject(
      context,
      subject,
      { timing: 'encounter-open' },
      virtualNow,
      false,
      undefined,
      undefined,
      true,
    )
    if (openBundle.cards.some(isHighRiskOrBlocking)) return true
    const reportBundle = this.#evaluatePromptsForSubject(
      context,
      subject,
      { timing: 'report-arrived' },
      virtualNow,
      false,
      undefined,
      undefined,
      true,
    )
    if (reportBundle.cards.some(isHighRiskOrBlocking)) return true
    const liveEvaluatedCardIds = new Set([
      ...openBundle.cards.map(card => card.cardId),
      ...reportBundle.cards.map(card => card.cardId),
    ])
    const persistedRows = this.#promptCards.listPromptCardSnapshotsBySubject(context, 'outpatient', caseId)
    if (persistedRows.length === 0) return false
    const runtimeSummary = this.#diseasePacks.activeRuntimeSummaryForSubject(context, subject, virtualNow)
    const inactivePackIds = new Set(
      runtimeSummary.entries
        .filter(entry => (
          entry.exited === true
          || entry.activationReason === 'pack-exited'
          || entry.activationReason === 'manual-disabled'
          || entry.activationReason === 'pack-draft'
          || entry.activationReason === 'pack-retired'
          || entry.activationStatus === 'inapplicable'
          || entry.status !== 'active'
        ))
        .map(entry => entry.packId),
    )
    const persistedCandidates = persistedRows.flatMap(row => {
      const parsed = clinicalPromptCardSchema.safeParse(JSON.parse(row.card_json) as unknown)
      if (!parsed.success) return []
      const card = parsed.data
      if (card.stale === true) return []
      if (card.cardId.startsWith('rec:') || card.cardId.startsWith('cons:') || card.category === 'guideline-advice') {
        return []
      }
      // 仅保留诊次级持久时机；排除草稿选择（order-draft-select）与签批/完诊瞬时卡片
      if (card.timing !== 'encounter-open' && card.timing !== 'report-arrived') {
        return []
      }
      if (card.packId !== null) {
        if (inactivePackIds.has(card.packId)) return []
        // 专病包卡片已在上方 live 重算，若当前事实不再命中则忽略历史陈旧快照
        if (!liveEvaluatedCardIds.has(card.cardId)) return []
      }
      return [card]
    })
    if (persistedCandidates.length === 0) return false
    const fullLedger = this.#factLedger.buildInternalLedger(context, subject, {
      asOf: virtualNow,
      includeSuperseded: true,
    })
    const freshPersisted = markStalePromptCardsForLedger(persistedCandidates, fullLedger)
      .filter(card => card.stale !== true)
    if (freshPersisted.length === 0) return false
    return this.applyDismissalsToCards(context, subject, freshPersisted).some(isHighRiskOrBlocking)
  }

  readAdviceHistory(context: ActorContext, caseId: string) {
    this.#outpatient.assertRole(context, ['outpatient-doctor'])
    if (this.#outpatient.assertCaseReadable) this.#outpatient.assertCaseReadable(context, caseId)
    else this.#outpatient.assertCaseResponsibility(context, caseId)
    const subject = this.#resolveOutpatientSubject(context, caseId)
    return {
      adviceHistory: this.#promptCards.listAdviceRevisions(context, caseId, subject.encounterId, subject.patientId, -1).revisions,
      adviceRuns: this.#promptCards.listAdviceRuns(context, caseId),
    }
  }

  async readOutpatientPrompts(context: ActorContext, caseId: string, rawQuery: unknown): Promise<ClinicalPromptBundle> {
    try {
      this.#outpatient.assertRole(context, ['outpatient-doctor'])
      const query = parsePromptReadQuery(rawQuery)
      const subject = this.#resolveOutpatientSubject(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const virtualNow = this.#outpatient.virtualTime(context)
      const baselineAsOf = query.asOf ?? virtualNow
      const isHistorical = query.asOf !== undefined
      const medicationCatalog = this.#buildMedicationCatalog(context)
      const baselineMedicationResolution = await this.#resolveOutpatientActiveMedications(
        context,
        subject,
        { asOf: baselineAsOf, isHistorical },
        medicationCatalog,
      )
      const latestMedicationResolution = query.reevaluateWithLatestKnowledge === true
        ? await this.#resolveOutpatientActiveMedications(
            context,
            subject,
            { asOf: virtualNow, isHistorical: false },
            medicationCatalog,
          )
        : undefined
      const comparisons = await this.#prepareComparisonResults(context, subject, query, virtualNow)
      let adviceInput: AdviceBasis | undefined
      let bundle = this.#evaluatePromptsForSubject(
        context,
        subject,
        query,
        virtualNow,
        true,
        undefined,
        undefined,
        false,
        {
          baseline: baselineMedicationResolution,
          latest: latestMedicationResolution,
          medicationCatalog,
          captureOutpatientAdvice: captured => {
            adviceInput = captured
          },
        },
        comparisons,
      )
      if (adviceInput !== undefined) {
        const host = this.adviceHost
        const pack = adviceInput.matchedPack
        const catalog = pack && host ? buildAdviceCandidates(pack, host.diagnoses(context), this.#buildOrderCatalogLookup(context)) : undefined
        const { visitFacts } = adviceInput
        const detail = host?.readContext(context, caseId)
        const chiefComplaint = detail?.chiefComplaint ?? ''
        const adviceResult = await generateOutpatientAdviceRevision({
          clinicalContext: detail && adviceContext(detail, adviceInput.asOf),
          availablePacks: adviceInput.availablePacks,
          visitFacts, chiefComplaint, retry: query.retryAdvice === true,
          commands: this.#commands,
          candidates: catalog?.candidates ?? [],
          propose: (selected, previous, watermark, ignoredCandidateSources) => host ? proposeAdviceCandidates({
            context, caseId, proposal: host.proposal, catalog, previous, watermark, ignoredCandidateSources,
            selected,
          }) : [],
          context,
          caseId,
          asOf: adviceInput.asOf,
          assessment: adviceInput.assessment,
          matchedPack: adviceInput.matchedPack,
          facts: adviceInput.facts,
          guidelines: this.#guidelines,
          modelExecution: this.#modelExecution,
          repository: this.#promptCards,
        })
        bundle = clinicalPromptBundleSchema.parse({
          ...bundle,
          adviceRun: adviceResult.adviceRun,
          adviceHistory: adviceResult.adviceHistory,
          llmInvocationCount: bundle.llmInvocationCount + adviceResult.llmInvocationCount,
        })
      }
      this.#commands.auditRead(
        context,
        'doctor.case.clinical-prompts.read',
        { caseId, ...query, medicationListStatus: baselineMedicationResolution.status },
        'success',
      )
      return bundle
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'doctor.case.clinical-prompts.read', { caseId }, 'failed')
      } catch {
        // preserve original error
      }
      throw error
    }
  }

  async readInpatientPrompts(
    inpatient: ClinicalPromptCardInpatientHost,
    context: ActorContext,
    admissionId: string,
    rawQuery: unknown,
  ): Promise<ClinicalPromptBundle> {
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      const query = parsePromptReadQuery(rawQuery)
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const subject: PromptSubject = {
        encounterId: admissionId,
        id: admissionId,
        kind: 'inpatient',
        patientId: binding.patientId,
      }
      const virtualNow = inpatient.virtualTime(context)
      const comparisons = await this.#prepareComparisonResults(context, subject, query, virtualNow)
      const bundle = this.#evaluatePromptsForSubject(context, subject, query, virtualNow, true, inpatient, undefined, undefined, undefined, comparisons)
      inpatient.commands.auditRead(context, 'inpatient.clinical-prompts.read', { admissionId, ...query }, 'success')
      return bundle
    } catch (error) {
      try {
        inpatient.commands.auditRead(context, 'inpatient.clinical-prompts.read', { admissionId }, 'failed')
      } catch {
        // preserve original error
      }
      throw error
    }
  }

  evaluateInpatientActionPrompts(
    inpatient: ClinicalPromptCardInpatientHost,
    context: ActorContext,
    admissionId: string,
    actionContext: ClinicalPromptActionContext,
    qualityCheck: ClinicalQualityCheck,
  ): ClinicalPromptBundle {
    const binding = inpatient.readAdmissionBinding(context, admissionId)
    return this.#evaluatePromptsForSubject(
      context,
      { encounterId: admissionId, id: admissionId, kind: 'inpatient', patientId: binding.patientId },
      { timing: 'action', actionContext },
      inpatient.virtualTime(context),
      true,
      inpatient,
      undefined,
      undefined,
      { actionQualityCheck: qualityCheck },
    )
  }

  dismissOutpatientPrompt(context: ActorContext, rawInput: unknown, idempotencyKey: string) {
    const replay = this.#replayLegacyDismiss(context, rawInput, idempotencyKey, 'doctor.case.clinical-prompts.dismiss')
    if (replay !== null) return replay
    const input = outpatientClinicalPromptDismissInputSchema.parse(rawInput)
    return this.#commands.execute(
      {
        authorize: () => {
          this.#outpatient.assertRole(context, ['outpatient-doctor'])
          this.#outpatient.assertCaseResponsibility(context, input.caseId)
        },
        context,
        contextRequirement: 'current',
        dataSchema: clinicalPromptCardSchema,
        expectedVersions: {},
        idempotencyKey,
        input,
        operation: 'doctor.case.clinical-prompts.dismiss',
      },
      () => {
        const subject = this.#resolveOutpatientSubject(context, input.caseId)
        const now = this.#outpatient.virtualTime(context)
        return this.#executeDismiss(context, subject, input, now)
      },
    )
  }

  dismissInpatientPrompt(
    inpatient: ClinicalPromptCardInpatientHost,
    context: ActorContext,
    rawInput: unknown,
    idempotencyKey: string,
  ) {
    const replay = this.#replayLegacyDismiss(context, rawInput, idempotencyKey, 'inpatient.clinical-prompts.dismiss')
    if (replay !== null) return replay
    const input = inpatientClinicalPromptDismissInputSchema.parse(rawInput)
    return inpatient.commands.execute(
      {
        authorize: () => {
          inpatient.assertReadRole(context, ['inpatient-doctor'])
          inpatient.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
        },
        context,
        contextRequirement: 'current',
        dataSchema: clinicalPromptCardSchema,
        expectedVersions: {},
        idempotencyKey,
        input,
        operation: 'inpatient.clinical-prompts.dismiss',
      },
      () => {
        const binding = inpatient.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
        const subject: PromptSubject = {
          encounterId: input.admissionId,
          id: input.admissionId,
          kind: 'inpatient',
          patientId: binding.patientId,
        }
        return this.#executeDismiss(context, subject, input, inpatient.virtualTime(context), inpatient)
      },
    )
  }

  /**
   * 供门急诊智能推荐与住院指南意见在结果发布前执行确定性展示前安全过滤（严格 0 LLM 调用）。
   * 自动向 `clinical_prompt_safety_block_audit` 写入审计，永不泄露拦截条目。
   */
  filterCandidateCardsForSubject(input: {
    asOf?: string | undefined
    cards: readonly ClinicalPromptCard[]
    context: ActorContext
    inpatient?: ClinicalPromptCardInpatientHost | undefined
    ledger?: ClinicalFactLedger | undefined
    medicationCandidatesByCardId?: ReadonlyMap<string, readonly PromptMedicationDescriptor[]> | undefined
    recordAudit?: boolean | undefined
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string }
    timing: ClinicalPromptTiming
  }): {
    blockedAuditCount: number
    primaryPack: { knowledgeSnapshotVersion: string | null; packId: string; packVersion: string } | undefined
    visibleCards: ClinicalPromptCard[]
  } {
    const virtualNow = this.#outpatient.virtualTime(input.context)
    const asOf = input.asOf ?? virtualNow
    const historicalAsOf = input.asOf !== undefined && isBeforeCutoff(input.asOf, virtualNow)
    const asOfCtx: AsOfEvaluationContext = { asOf, isHistorical: historicalAsOf }
    const ledger = input.ledger ?? this.#factLedger.buildInternalLedger(input.context, input.subject, {
      asOf,
      includeSuperseded: false,
    })
    const verificationCache: RequestGuidelineReadCache = new Map()
    const { evaluatedPacks, riskTagsByPackId, retiredClaimIds, snapshotVersionsByPackId } =
      this.#evaluatePacksForSubject(input.context, input.subject, ledger, asOf, verificationCache)
    const effectiveInpatient = input.inpatient ?? this.#inpatient
    const needsMedicationContext = (
      input.medicationCandidatesByCardId !== undefined && input.medicationCandidatesByCardId.size > 0
    ) || input.cards.some(card => card.suggestions.length > 0)
    const enforceAsOfCutoff = historicalAsOf ? true : undefined
    const scores: ClinicalScoreBundle | undefined = !needsMedicationContext
      ? undefined
      : input.subject.kind === 'outpatient'
        ? this.#clinicalScores.outpatientSnapshot(input.context, input.subject.id, input.asOf, enforceAsOfCutoff)
        : effectiveInpatient
          ? this.#clinicalScores.inpatientSnapshot(toCdsInpatientPort(effectiveInpatient), input.context, input.subject.id, input.asOf, enforceAsOfCutoff)
          : undefined
    const activeMedications: QualityMedication[] = needsMedicationContext
      ? this.#activeMedications(input.context, input.subject, effectiveInpatient, asOfCtx)
      : []
    const allergyCodes: ReadonlySet<string> = needsMedicationContext
      ? this.#allergyCodesAt(input.context, input.subject.patientId, asOfCtx)
      : new Set<string>()
    const medicationCatalog = needsMedicationContext
      ? this.#buildMedicationCatalog(input.context)
      : new Map<string, PromptMedicationDescriptor>()

    const filterResult = filterPromptCardsBeforeDisplay({
      activeMedications,
      allergyCodes,
      cards: input.cards,
      effectivePacks: evaluatedPacks.map(item => item.effective),
      evaluatedEntries: evaluatedPacks.map(item => item.entry),
      ledger,
      ...(input.medicationCandidatesByCardId ? { medicationCandidatesByCardId: input.medicationCandidatesByCardId } : {}),
      medicationCatalog,
      ...(scores === undefined ? {} : { renal: renalFactFromScores(scores) }),
      retiredOrInactiveClaimIds: retiredClaimIds,
      verifySourcePassage: this.#sourceVerifier(input.context, input.subject.patientId, asOf, verificationCache),
    })

    const auditedBlocks = input.recordAudit === false
      ? filterResult.blockedRecords
      : this.#recordSafetyBlocks(
          input.context,
          input.subject,
          filterResult.blockedRecords,
          asOf,
        )
    const attached = attachRiskTagsAndSideBySide(filterResult.visibleCards, riskTagsByPackId)
    const firstActive = evaluatedPacks.find(item => item.entry.activationStatus === 'active')
    return {
      blockedAuditCount: auditedBlocks.length,
      primaryPack: firstActive === undefined
        ? undefined
        : {
            knowledgeSnapshotVersion: snapshotVersionsByPackId.get(firstActive.effective.pack.manifest.id) ?? null,
            packId: firstActive.effective.pack.manifest.id,
            packVersion: firstActive.effective.pack.manifest.version,
          },
      visibleCards: attached.cards,
    }
  }

  /** 对外暴露患者激活专病包、主专病包及当前生效知识快照版本供推荐/建议模块附着元数据。 */
  activePackMetadata(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    asOfInput?: string,
  ): {
    activePacks: Array<{
      effective: EffectiveDiseasePack
      knowledgeSnapshotVersion: string | null
      knowledgeStatus: ClinicalPromptCard['knowledgeStatus']
    }>
    ledger: ClinicalFactLedger
    primaryPack: { knowledgeSnapshotVersion: string | null; packId: string; packVersion: string } | undefined
    snapshotVersionsByPackId: Map<string, string>
  } {
    const asOf = asOfInput ?? this.#outpatient.virtualTime(context)
    const ledger = this.#factLedger.buildInternalLedger(context, subject, {
      asOf,
      includeSuperseded: false,
    })
    const { evaluatedPacks, snapshotVersionsByPackId } =
      this.#evaluatePacksForSubject(context, subject, ledger, asOf)
    const activePacks = evaluatedPacks
      .filter(item => item.entry.activationStatus === 'active')
      .map(item => ({
        effective: item.effective,
        knowledgeSnapshotVersion: snapshotVersionsByPackId.get(item.effective.pack.manifest.id) ?? null,
        knowledgeStatus: resolvePackCardKnowledgeStatus(item.effective),
      }))
    const firstActive = activePacks[0]
    return {
      activePacks,
      ledger,
      primaryPack: firstActive === undefined
        ? undefined
        : {
            knowledgeSnapshotVersion: firstActive.knowledgeSnapshotVersion,
            packId: firstActive.effective.pack.manifest.id,
            packVersion: firstActive.effective.pack.manifest.version,
          },
      snapshotVersionsByPackId,
    }
  }

  /** 将已生成的门诊推荐或住院指南意见候选项卡片持久化至快照表，以支持受审计不采纳（dismiss）。 */
  persistCandidateCardSnapshots(
    context: ActorContext,
    subject: PromptSubject,
    cards: readonly ClinicalPromptCard[],
    asOf: string,
  ): void {
    if (cards.length === 0) return
    this.#persistSnapshots(context, subject, cards, asOf, asOf)
  }

  /** 将已记录的医生不采纳状态叠加到候选项提示卡列表中（含排雷清单逐项忽略）。 */
  applyDismissalsToCards(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    subject: { id: string; kind: 'outpatient' | 'inpatient' },
    cards: readonly ClinicalPromptCard[],
    asOf?: string,
    options?: { includeDismissedItems?: boolean | undefined },
  ): ClinicalPromptCard[] {
    if (cards.length === 0) return []
    const dismissals = this.#loadDismissals(context, subject, asOf)
    if (dismissals.size === 0) return [...cards]
    const includeDismissedItems = options?.includeDismissedItems === true
    return cards.map(card => {
      const cardDismissal = dismissals.get(card.cardId)
      let ruleOutChanged = false
      const updatedRuleOutItems: ClinicalPromptRuleOutItem[] = []
      for (const item of card.ruleOutItems) {
        const itemDismissal = dismissals.get(ruleOutItemDismissalKey(card.cardId, item.id))
        if (!itemDismissal) {
          updatedRuleOutItems.push(item)
          continue
        }
        ruleOutChanged = true
        if (includeDismissedItems) {
          updatedRuleOutItems.push({
            ...item,
            dismissal: {
              auditId: itemDismissal.audit_id,
              dismissedAt: itemDismissal.dismissed_at,
              dismissedByActorId: itemDismissal.actor_id,
              note: itemDismissal.note,
              reasonCode: itemDismissal.reason_code,
            },
          })
        }
      }
      if (!cardDismissal && !ruleOutChanged) return card
      return clinicalPromptCardSchema.parse({
        ...card,
        ...(cardDismissal
          ? {
              dismissal: {
                auditId: cardDismissal.audit_id,
                dismissedAt: cardDismissal.dismissed_at,
                dismissedByActorId: cardDismissal.actor_id,
                note: cardDismissal.note,
                reasonCode: cardDismissal.reason_code,
              },
              status: 'dismissed' as const,
            }
          : {}),
        ruleOutItems: updatedRuleOutItems,
      })
    })
  }

  /**
   * 检验/检查/影像/病理/造影报告完成或更正后非阻塞刷新（严格 0 LLM 调用）：
   * 1. 将引用了已更正/已替代事实版本的持久化卡片标记为 `stale: true`
   * 2. 重新评估 `report-arrived` 触发卡片并保留已标陈旧的卡片状态
   * 3. 刷新住院已有待解锁 `inpatient_guideline_advice` 任务就绪状态
   */
  async handleReportArrived(
    context: ActorContext,
    subject: PromptSubject,
  ): Promise<void> {
    const asOf = this.#outpatient.virtualTime(context)
    const fullLedger = this.#factLedger.buildInternalLedger(context, subject, {
      asOf,
      includeSuperseded: true,
    })

    // 1. Mark any existing persisted prompt cards stale if referenced facts were superseded or amended
    const existingRows = this.#promptCards.listPromptCardSnapshotsBySubject(context, subject.kind, subject.id)

    const existingCards = existingRows.map(row => clinicalPromptCardSchema.parse(JSON.parse(row.card_json)))
    const staleEvaluated = markStalePromptCardsForLedger(existingCards, fullLedger)
    const staleCardIds = new Set<string>()
    for (let index = 0; index < existingRows.length; index++) {
      const row = existingRows[index]!
      const prev = existingCards[index]!
      const next = staleEvaluated[index]!
      if (next.stale) staleCardIds.add(next.cardId)
      if (!prev.stale && next.stale) {
        this.#promptCards.updatePromptCardSnapshotJson(context, {
          cardId: row.card_id,
          cardJson: JSON.stringify(next),
          encounterId: row.encounter_id,
          subjectId: subject.id,
          subjectKind: subject.kind,
        })
      }
    }

    // 2. Refresh deterministic clinical score snapshot & report-arrived cards (0 LLM calls)
    if (subject.kind === 'outpatient') {
      try {
        this.#clinicalScores.outpatientSnapshot(context, subject.id)
      } catch {
        // Ignore score snapshot error during partial visits or non-clinical system actors
      }
    } else if (this.#inpatient !== undefined) {
      try {
        this.#clinicalScores.inpatientSnapshot(toCdsInpatientPort(this.#inpatient), context, subject.id)
      } catch {
        // Ignore score snapshot error during partial stays or non-clinical system actors
      }
    }

    const comparisons = await this.#prepareComparisonResults(context, subject, { timing: 'report-arrived' }, asOf)
    const evaluated = this.#evaluatePromptsForSubject(
      context,
      subject,
      { timing: 'report-arrived' },
      asOf,
      false,
      this.#inpatient,
      staleCardIds,
      true,
      undefined,
      comparisons,
    )
    this.#persistSnapshots(context, subject, evaluated.cards, asOf, asOf, staleCardIds)
  }

  async #handleReportEffectsPostCommit(context: ActorContext, reportRefs: readonly string[]): Promise<void> {
    const seenSubjects = new Set<string>()
    for (const ref of reportRefs) {
      const reportId = ref.replace(/^DiagnosticReport\//, '').split('/_history/')[0]!
      let reportRaw: unknown
      try {
        reportRaw = this.#fhir.read(context, 'DiagnosticReport', reportId)
      } catch {
        continue
      }
      const parsed = z.object({
        encounter: z.object({ reference: z.string() }).optional(),
      }).loose().safeParse(reportRaw)
      const encRef = parsed.success ? parsed.data.encounter?.reference : undefined
      if (!encRef?.startsWith('Encounter/')) continue
      const encounterId = encRef.slice('Encounter/'.length)

      const outpatientRow = this.#readPort.findOutpatientCaseByEncounter(context, encounterId)
      if (outpatientRow !== undefined) {
        const key = `outpatient:${outpatientRow.case_id}`
        if (seenSubjects.has(key)) continue
        seenSubjects.add(key)
        await this.handleReportArrived(context, {
          encounterId: outpatientRow.encounter_id,
          id: outpatientRow.case_id,
          kind: 'outpatient',
          patientId: outpatientRow.patient_id,
        })
        continue
      }

      const inpatientRow = this.#readPort.findInpatientAdmissionBasic(context, encounterId)
      if (inpatientRow !== undefined) {
        const key = `inpatient:${inpatientRow.admission_id}`
        if (seenSubjects.has(key)) continue
        seenSubjects.add(key)
        await this.handleReportArrived(context, {
          encounterId: inpatientRow.admission_id,
          id: inpatientRow.admission_id,
          kind: 'inpatient',
          patientId: inpatientRow.patient_id,
        })
      }
    }
  }

  #resolveOutpatientSubject(context: ActorContext, caseId: string): PromptSubject {
    const row = this.#readPort.findOutpatientCaseById(context, caseId)
    if (row === undefined) {
      throw new ClinicalPromptCardError('OUTPATIENT_CASE_NOT_FOUND', `未找到门诊病例 ${caseId}`, 404)
    }
    return {
      encounterId: row.encounter_id,
      id: caseId,
      kind: 'outpatient',
      patientId: row.patient_id,
    }
  }

  #sourceVerifier(
    context: ActorContext,
    patientId: string,
    asOf: string,
    cache?: RequestGuidelineReadCache,
  ): PackKnowledgePassageVerifier {
    const patient = this.#fhir.read(context, 'Patient', patientId)
    const birthDate = patient.resourceType === 'Patient' && typeof patient.birthDate === 'string'
      ? patient.birthDate
      : undefined
    const population = resolvePatientGuidelinePopulation(birthDate, asOf)
    return createRequestScopedPassageVerifier({
      cache,
      guidelines: this.#guidelines,
      fingerprints: this.#guidelineAnchorFingerprints,
      population,
    })
  }

  #buildMedicationCatalog(context: Pick<ActorContext, 'workspaceId' | 'epoch'>): Map<string, PromptMedicationDescriptor> {
    const rows = this.#readPort.listActiveMedicationCatalogItems(context)
    const map = new Map<string, PromptMedicationDescriptor>()
    for (const row of rows) {
      const parsed = catalogSafetyWrapperSchema.safeParse(JSON.parse(row.config_json))
      const safety = (parsed.success ? parsed.data.safety : undefined) ?? standardMedicationSafety(row.item_id)
      const descriptor: PromptMedicationDescriptor = {
        allergenCodes: [row.code, row.item_id],
        catalogItemId: row.item_id,
        code: row.code,
        display: row.name_zh,
        doseLimits: safety?.doseLimits,
        pharmacologyClasses: [...(safety?.pharmacologyClasses ?? [])],
      }
      map.set(row.item_id, descriptor)
      map.set(row.code, descriptor)
      const standardKey = row.item_id.replace(/^med-/, '').replace(/^medication-/, '')
      if (standardKey.length > 0 && !map.has(standardKey)) {
        map.set(standardKey, descriptor)
      }
    }
    return map
  }

  #buildOrderCatalogLookup(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
  ): (codes: readonly string[]) => OrderCatalogLookupResult {
    type CatalogEntry = {
      allowedIndicationCodes?: readonly string[] | undefined
      catalogItemId: string
      catalogItemKind: ClinicalPromptOrderCatalogKind
      reviewedService: ReviewedInvestigationService
    }
    const preferredByCode = new Map<string, CatalogEntry>()
    const panelFallbackByCode = new Map<string, CatalogEntry>()

    const registerCode = (targetMap: Map<string, CatalogEntry>, rawCode: string | undefined, entry: CatalogEntry) => {
      if (typeof rawCode !== 'string') return
      const trimmed = rawCode.trim()
      if (trimmed.length === 0) return
      const canonical = resolveCanonicalItemCode(trimmed)
      for (const token of [trimmed, trimmed.toLowerCase(), canonical, canonical.toLowerCase()]) {
        if (!targetMap.has(token)) targetMap.set(token, entry)
      }
    }

    const categoryToKind = (categoryCode: string | undefined): ClinicalPromptOrderCatalogKind => {
      const map: Record<string, ClinicalPromptOrderCatalogKind> = {
        EXAMINATION: 'examination',
        IMAGING: 'imaging',
        LABORATORY: 'laboratory',
        PATHOLOGY: 'pathology',
      }
      return categoryCode !== undefined ? (map[categoryCode] ?? 'procedure') : 'procedure'
    }

    const hospitalRows = this.#readPort.listActiveHospitalServiceCatalogItems(context)
    for (const row of hospitalRows) {
      const parsed = orderCatalogServiceConfigSchema.safeParse(JSON.parse(row.config_json) as unknown)
      const config = parsed.success ? parsed.data : undefined
      if (config?.laboratoryService !== undefined) {
        const lab = config.laboratoryService
        if (lab.doctorOrderable === false) continue
        const isPanel = (lab.componentServiceIds?.length ?? 0) > 0
          || (lab.reportDefinition?.results?.length ?? 0) > 1
          || lab.referenceConcept?.kind === 'laboratory-cn-panel'
        const targetMap = isPanel ? panelFallbackByCode : preferredByCode
        const id = lab.id ?? row.service_id
        const entry: CatalogEntry = {
          ...(lab.allowedIndicationCodes === undefined ? {} : { allowedIndicationCodes: lab.allowedIndicationCodes }),
          catalogItemId: id,
          catalogItemKind: 'laboratory',
          reviewedService: {
            id,
            outpatientBilling: lab.outpatientBilling ?? null,
            version: lab.version ?? row.version,
          },
        }
        for (const candidateCode of [
          row.service_id,
          row.code,
          lab.id,
          lab.localCode,
          lab.referenceConcept?.code,
          config.nationalService?.code,
          ...(lab.reportDefinition?.results ?? []).flatMap(result => [
            result.referenceConcept?.code,
            ...(result.alternateCodings ?? []).map(alt => alt.code),
          ]),
        ]) {
          registerCode(targetMap, candidateCode, entry)
        }
        continue
      }
      if (config?.imagingService !== undefined) {
        const img = config.imagingService
        const id = img.id ?? row.service_id
        const entry: CatalogEntry = {
          catalogItemId: row.service_id,
          catalogItemKind: 'imaging',
          reviewedService: {
            id,
            outpatientBilling: img.outpatientBilling ?? null,
            version: img.version ?? row.version,
          },
        }
        for (const candidateCode of [row.service_id, row.code, img.id, img.code, img.examCode, config.nationalService?.code]) {
          registerCode(preferredByCode, candidateCode, entry)
        }
        continue
      }
      if (config?.examinationService !== undefined) {
        const exam = config.examinationService
        const id = exam.id ?? row.service_id
        const entry: CatalogEntry = {
          catalogItemId: row.service_id,
          catalogItemKind: 'examination',
          reviewedService: {
            id,
            outpatientBilling: exam.outpatientBilling ?? null,
            version: exam.version ?? row.version,
          },
        }
        for (const candidateCode of [row.service_id, row.code, exam.id, exam.code, exam.examCode, config.nationalService?.code]) {
          registerCode(preferredByCode, candidateCode, entry)
        }
        continue
      }
      if (config?.pathologyService !== undefined) {
        const path = config.pathologyService
        const id = path.id ?? row.service_id
        const entry: CatalogEntry = {
          catalogItemId: row.service_id,
          catalogItemKind: 'pathology',
          reviewedService: {
            id,
            outpatientBilling: path.outpatientBilling ?? null,
            version: path.version ?? row.version,
          },
        }
        for (const candidateCode of [row.service_id, row.code, path.id, path.code, path.examCode, config.nationalService?.code]) {
          registerCode(preferredByCode, candidateCode, entry)
        }
        continue
      }
      const fallbackKind = categoryToKind(config?.category?.code)
      const fallbackEntry: CatalogEntry = {
        catalogItemId: row.service_id,
        catalogItemKind: fallbackKind,
        reviewedService: {
          id: row.service_id,
          outpatientBilling: null,
          version: row.version,
        },
      }
      for (const candidateCode of [row.service_id, row.code, config?.nationalService?.code]) {
        registerCode(preferredByCode, candidateCode, fallbackEntry)
      }
    }

    const outpatientRows = this.#readPort.listActiveOutpatientOrderCatalogItems(context)
    for (const row of outpatientRows) {
      const kindMap: Record<string, ClinicalPromptOrderCatalogKind> = {
        examination: 'examination',
        imaging: 'imaging',
        laboratory: 'laboratory',
        pathology: 'pathology',
        procedure: 'procedure',
      }
      const catalogItemKind = kindMap[row.kind] ?? 'procedure'
      const parsed = orderCatalogServiceConfigSchema.safeParse(JSON.parse(row.config_json) as unknown)
      const config = parsed.success ? parsed.data : undefined
      const lab = config?.laboratoryService
      const isPanel = lab !== undefined && (
        (lab.componentServiceIds?.length ?? 0) > 0
        || (lab.reportDefinition?.results?.length ?? 0) > 1
        || lab.referenceConcept?.kind === 'laboratory-cn-panel'
      )
      const targetMap = isPanel ? panelFallbackByCode : preferredByCode
      const outpatientBilling = catalogItemKind === 'laboratory'
        ? publishedLaboratoryOutpatientPrice({ id: row.item_id, priceFen: row.price_fen, version: row.version }) ?? null
        : catalogItemKind === 'procedure'
          ? null
          : serviceOutpatientPrice(catalogItemKind, row.item_id) ?? null
      const allowedIndicationCodes = catalogItemKind === 'laboratory'
        ? (config?.allowedIndicationCodes ?? lab?.allowedIndicationCodes)
        : config?.allowedIndicationCodes
      const entry: CatalogEntry = {
        ...(allowedIndicationCodes === undefined ? {} : { allowedIndicationCodes }),
        catalogItemId: row.item_id,
        catalogItemKind,
        reviewedService: {
          id: row.item_id,
          outpatientBilling,
          version: row.version,
        },
      }
      for (const candidateCode of [
        row.item_id,
        row.code,
        lab?.localCode,
        lab?.referenceConcept?.code,
        config?.referenceConcept?.code,
      ]) {
        registerCode(targetMap, candidateCode, entry)
      }
    }

    return (codes: readonly string[]): OrderCatalogLookupResult => {
      for (const raw of codes) {
        const trimmed = raw.trim()
        if (trimmed.length === 0) continue
        const canonical = resolveCanonicalItemCode(trimmed)
        for (const token of [trimmed, trimmed.toLowerCase(), canonical, canonical.toLowerCase()]) {
          const hit = preferredByCode.get(token)
          if (hit !== undefined) return hit
        }
      }
      for (const raw of codes) {
        const trimmed = raw.trim()
        if (trimmed.length === 0) continue
        const canonical = resolveCanonicalItemCode(trimmed)
        for (const token of [trimmed, trimmed.toLowerCase(), canonical, canonical.toLowerCase()]) {
          const hit = panelFallbackByCode.get(token)
          if (hit !== undefined) return hit
        }
      }
      return { unavailableReasonZh: '本院当前目录暂无对应可开立检查/检验项，请医生手动检索目录或转诊处理' }
    }
  }

  #resolveTemplateMedicationMaps(
    medicationCatalog: ReadonlyMap<string, PromptMedicationDescriptor>,
    effectivePacks: readonly EffectiveDiseasePack[],
  ): {
    classesByTemplateId: Map<string, string[]>
    itemsByTemplateId: Map<string, { catalogItemId: string; classes: string[] }[]>
  } {
    const classesByTemplateId = new Map<string, string[]>()
    const itemsByTemplateId = new Map<string, { catalogItemId: string; classes: string[] }[]>()
    const seenTemplateIds = new Set<string>()
    const rawOrderSets = [
      ...effectivePacks.flatMap(effective => effective.pack.orderSets ?? []),
      ...loadHospitalBaselineConfig().orderSets,
    ]
    for (const rawOrderSet of rawOrderSets) {
      if (
        seenTemplateIds.has(rawOrderSet.id)
        || rawOrderSet.descriptionZh === undefined
        || rawOrderSet.version === undefined
        || rawOrderSet.scopes === undefined
        || rawOrderSet.scopes.length === 0
        || rawOrderSet.items.some(item => (
          item.options === undefined
          || item.rationaleZh === undefined
          || item.rules === undefined
          || item.scopes === undefined
          || item.titleEn === undefined
        ))
      ) {
        continue
      }
      seenTemplateIds.add(rawOrderSet.id)
      const classes = new Set<string>()
      const items: { catalogItemId: string; classes: string[] }[] = []
      for (const item of rawOrderSet.items) {
        if (item.kind !== 'medication' || item.options === undefined) continue
        for (const opt of item.options) {
          if (opt.kind !== 'medication') continue
          const safety = standardMedicationSafety(opt.medicationKey)
            ?? standardMedicationSafety(`med-${opt.medicationKey}`)
            ?? standardMedicationSafety(`medication-${opt.medicationKey}`)
          const desc = medicationCatalog.get(opt.medicationKey)
            ?? medicationCatalog.get(`med-${opt.medicationKey}`)
            ?? medicationCatalog.get(`medication-${opt.medicationKey}`)
            ?? medicationCatalog.get(`pci-${opt.medicationKey}`)
          const optionClasses = [...(safety?.pharmacologyClasses ?? desc?.pharmacologyClasses ?? [])]
          for (const cls of optionClasses) classes.add(cls)
          if (desc !== undefined) items.push({ catalogItemId: desc.catalogItemId, classes: optionClasses })
        }
      }
      classesByTemplateId.set(rawOrderSet.id, [...classes])
      itemsByTemplateId.set(rawOrderSet.id, items)
    }
    return { classesByTemplateId, itemsByTemplateId }
  }

  #findMedicationRequestCompletedAt(
    context: ActorContext,
    orderId: string,
  ): string | null | undefined {
    return this.#readPort.findMedicationRequestCompletedAt(context, orderId)
  }

  #activeMedications(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient' },
    inpatient?: ClinicalPromptCardInpatientHost,
    asOfCtx?: AsOfEvaluationContext,
  ): QualityMedication[] {
    if (subject.kind === 'inpatient' && inpatient !== undefined) {
      return inpatient.orders.facts(context, subject.id).orders
        .filter(order => {
          if (order.kind !== 'medication') return false
          if (asOfCtx !== undefined && !isAtOrBeforeCutoff(order.signedAt, asOfCtx.asOf)) {
            return false
          }
          if (order.state === 'signed' || order.state === 'verified') {
            return true
          }
          if (!asOfCtx?.isHistorical) {
            return false
          }
          if (order.state === 'stop-requested' || order.state === 'stopped') {
            return isAfterCutoff(order.stoppedAt ?? null, asOfCtx.asOf)
          }
          if (order.state === 'completed') {
            const completedAt = this.#findMedicationRequestCompletedAt(context, order.id)
            return isAfterCutoff(completedAt, asOfCtx.asOf)
          }
          return false
        })
        .map(order => ({
          catalogItemId: order.catalogItemId,
          display: order.display,
          pharmacologyClasses: this.#clinicalQuality.medicationClasses(context, order.catalogItemId),
        }))
    }
    // 门急诊在用药物经 `medication-list` 窄端口在异步入口 `#resolveOutpatientActiveMedications` 解析，
    // 同步路径仅用于住院医嘱或后台刷新兜底，严禁把未签发草稿当作在用药物。
    return []
  }

  async #resolveOutpatientActiveMedications(
    context: ActorContext,
    subject: PromptSubject,
    asOfCtx: AsOfEvaluationContext,
    medicationCatalog: ReadonlyMap<string, PromptMedicationDescriptor>,
  ): Promise<OutpatientActiveMedicationResolution> {
    if (this.#medicationListPort === undefined) {
      return {
        medications: [],
        provider: 'unconnected',
        reason: '未注入 medication-list 在用药物查询端口，无法确认患者当前在用药物',
        status: 'unconnected',
      }
    }

    let result
    const patientId = subject.patientId
    try {
      result = await this.#medicationListPort.queryActiveMedications({
        epoch: context.epoch,
        includePatientSupplied: true,
        includeStopped: false,
        patientId,
        workspaceId: context.workspaceId,
        ...(asOfCtx.isHistorical ? { asOf: asOfCtx.asOf } : {}),
      })
    } catch (error) {
      return {
        errorCode: 'adapter-exception',
        medications: [],
        provider: this.#medicationListPort.provider,
        reason: error instanceof Error ? error.message : '在用药物查询端口抛出未知异常',
        status: 'unknown',
      }
    }

    if (result.status === 'unconnected') {
      return {
        medications: [],
        provider: 'unconnected',
        reason: result.reason,
        status: 'unconnected',
      }
    }

    if (result.status === 'unknown') {
      return {
        errorCode: result.errorCode ?? 'unknown',
        medications: [],
        provider: result.provider,
        reason: result.reason,
        status: 'unknown',
      }
    }

    const activeItems = result.data.medications.filter(item => item.status === 'active')
    if (activeItems.length === 0) {
      return {
        medications: [],
        provider: result.provider,
        status: 'connected-empty',
      }
    }

    const vocabularies: ConceptVocabulary[] = [
      PUBLIC_CONCEPT_VOCABULARY,
      ...(this.#diseasePacks.registryForSubject?.(context, subject) ?? this.#diseasePacks.registry).listEffective().map(effective => (
        this.#diseasePacks.resolvePackVocabularyForContext?.(context, effective)
        ?? this.#diseasePacks.registry.resolvePackVocabulary(effective)
      )),
    ]
    const medications = activeItems.map(item => (
      this.#mapMedicationListItemToQualityMedication(context, item, medicationCatalog, vocabularies, asOfCtx.asOf)
    ))
    return {
      medications,
      provider: result.provider,
      status: 'connected-with-meds',
    }
  }

  #mapMedicationListItemToQualityMedication(
    context: ActorContext,
    item: MedicationListItem,
    medicationCatalog: ReadonlyMap<string, PromptMedicationDescriptor>,
    vocabularies: readonly ConceptVocabulary[],
    asOf: string,
  ): QualityMedication {
    const rawCode = item.medicationCode.trim()
    const stripped = rawCode.replace(/^(?:medication-pci-|medication-|med-|pci-)/i, '')
    const lowerRaw = rawCode.toLowerCase()
    const lowerStripped = stripped.toLowerCase()
    const candidateKeys = [...new Set([
      rawCode,
      lowerRaw,
      stripped,
      lowerStripped,
      `medication-${lowerStripped}`,
      `medication-pci-${lowerStripped}`,
      `med-${lowerStripped}`,
      `pci-${lowerStripped}`,
    ].filter(key => key.length > 0))]

    let descriptor: PromptMedicationDescriptor | undefined
    for (const key of candidateKeys) {
      descriptor = medicationCatalog.get(key)
      if (descriptor !== undefined) break
    }
    if (descriptor === undefined) {
      // 外部药房使用院方本地编码时，仅在药品名称唯一匹配本院目录项时回退映射，歧义时 fail-closed。
      const normalizedDisplay = item.medicationDisplay.trim().toLowerCase()
      if (normalizedDisplay.length >= 2) {
        const seenIds = new Set<string>()
        const displayMatches: PromptMedicationDescriptor[] = []
        for (const entry of medicationCatalog.values()) {
          if (seenIds.has(entry.catalogItemId)) continue
          seenIds.add(entry.catalogItemId)
          const entryDisplay = entry.display.trim().toLowerCase()
          if (
            entryDisplay.length >= 2
            && (
              entryDisplay === normalizedDisplay
              || normalizedDisplay.includes(entryDisplay)
              || entryDisplay.includes(normalizedDisplay)
            )
          ) {
            displayMatches.push(entry)
          }
        }
        const distinctClassSignatures = new Set(
          displayMatches.map(entry => [...entry.pharmacologyClasses].toSorted().join(',')),
        )
        if (displayMatches.length > 0 && distinctClassSignatures.size === 1) {
          descriptor = displayMatches[0]
        }
      }
    }

    const classes = new Set<string>()
    if (descriptor !== undefined) {
      for (const cls of descriptor.pharmacologyClasses) classes.add(cls)
      for (const cls of this.#clinicalQuality.medicationClasses(context, descriptor.catalogItemId)) classes.add(cls)
    }
    for (const key of candidateKeys) {
      const safety = standardMedicationSafety(key)
      if (safety !== undefined) {
        for (const cls of safety.pharmacologyClasses) classes.add(cls)
      }
      for (const cls of this.#clinicalQuality.medicationClasses(context, key)) classes.add(cls)
    }
    for (const vocab of vocabularies) {
      for (const cls of resolvePharmacologyClassesFromVocabulary(candidateKeys, vocab, asOf)) {
        classes.add(cls)
      }
    }
    if (classes.size === 0) {
      const normalizedDisplay = item.medicationDisplay.trim().toLowerCase()
      const standardEntries = standardMedicationCatalog()
      const exactStandard = standardEntries.find(entry => {
        const entryCodes = [entry.id, entry.code, entry.product?.code].filter(
          (value): value is string => typeof value === 'string' && value.trim().length > 0,
        )
        return entryCodes.some(code => candidateKeys.includes(code) || candidateKeys.includes(code.toLowerCase()))
      })
      if (exactStandard !== undefined) {
        for (const cls of standardMedicationSafety(exactStandard.id)?.pharmacologyClasses ?? []) {
          classes.add(cls)
        }
      } else if (normalizedDisplay.length >= 2) {
        const matchedClassLists: string[][] = []
        for (const entry of standardEntries) {
          const names = [entry.name, entry.product?.genericName]
            .filter((value): value is string => typeof value === 'string' && value.trim().length >= 2)
            .map(value => value.trim().toLowerCase())
          if (names.some(name => name === normalizedDisplay || normalizedDisplay.includes(name) || name.includes(normalizedDisplay))) {
            const entryClasses = [...(standardMedicationSafety(entry.id)?.pharmacologyClasses ?? [])]
            if (entryClasses.length > 0) matchedClassLists.push(entryClasses)
          }
        }
        const distinctSignatures = new Set(matchedClassLists.map(list => [...list].toSorted().join(',')))
        if (distinctSignatures.size === 1) {
          for (const cls of matchedClassLists[0]!) classes.add(cls)
        }
      }
    }

    return {
      catalogItemId: descriptor?.catalogItemId ?? rawCode,
      display: item.medicationDisplay,
      ...(descriptor?.doseLimits === undefined ? {} : { doseLimits: descriptor.doseLimits }),
      ...(item.doseText === undefined ? {} : { doseText: item.doseText }),
      ...(item.frequencyText === undefined ? {} : { frequencyCode: item.frequencyText }),
      pharmacologyClasses: [...classes],
    }
  }

  #allergyCodesAt(
    context: ActorContext,
    patientId: string,
    asOfCtx: AsOfEvaluationContext,
  ): Set<string> {
    if (!asOfCtx.isHistorical) {
      return this.#outpatient.patientAllergyCodes(context, patientId)
    }
    return this.#factLedger.activeMedicationAllergyCodesAt(context, patientId, asOfCtx.asOf)
  }

  #evaluatePacksForSubject(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    ledger: ClinicalFactLedger,
    asOf: string,
    verificationCache?: RequestGuidelineReadCache,
    runtimeSummary?: PreparedPromptComparison['runtimeSummary'],
  ): {
    evaluatedPacks: EvaluatedPackForPromptBuild[]
    retiredClaimIds: Set<string>
    riskTagsByPackId: Map<string, ClinicalPromptRiskTag[]>
    snapshotVersionsByPackId: Map<string, string>
  } {
    const encounterMap = this.#diseasePacks.resolvePatientEncounterMap(context, subject.patientId)
    const runtimeBundle = runtimeSummary ?? this.#diseasePacks.activeRuntimeSummaryForSubject(context, subject, asOf, ledger)
    const evaluatedPacks: EvaluatedPackForPromptBuild[] = []
    const snapshotVersionsByPackId = new Map<string, string>()
    const retiredClaimIds = new Set<string>()
    const riskTagsByPackId = new Map<string, ClinicalPromptRiskTag[]>()
    const verifySourcePassage = this.#sourceVerifier(context, subject.patientId, asOf, verificationCache)

    for (const entry of runtimeBundle.entries) {
      const effective = this.#diseasePacks.registry.getEffective(entry.packId, entry.version)
      const packId = effective.pack.manifest.id
      const vocabulary: ConceptVocabulary =
        this.#diseasePacks.resolvePackVocabularyForContext?.(context, effective)
        ?? this.#diseasePacks.registry.resolvePackVocabulary(effective)
      evaluatedPacks.push({ effective, entry, vocabulary })

      const snapshots = effective.pack.knowledgeSnapshots ?? []
      if (snapshots.some(s => isAtOrBeforeCutoff(s.effectiveFrom, asOf))) {
        const evalRes = evaluateKnowledgeSnapshotForPatient({
          asOf,
          encounterIdByRecordId: encounterMap,
          includeRetired: true,
          ledger,
          packId,
          packVersion: effective.pack.manifest.version,
          snapshots,
          verifySourcePassage: anchor => verifySourcePassage(anchor, effective),
          vocabulary,
        })
        snapshotVersionsByPackId.set(packId, evalRes.snapshotVersion)
        for (const claim of evalRes.claims) {
          if (claim.status === 'superseded' || claim.status === 'retracted' || claim.status === 'rejected'
            || claim.status === 'draft' || claim.status === 'imported' || !claim.anchorValid) {
            retiredClaimIds.add(claim.id)
          }
        }
        for (const retiredId of Object.keys(evalRes.retiredClaimStatuses ?? {})) {
          retiredClaimIds.add(retiredId)
        }
      }

      if (entry.activationStatus === 'active') {
        const tags: ClinicalPromptRiskTag[] = []
        for (const tag of effective.pack.riskTags ?? []) {
          if (tag.candidateMedicationClasses !== undefined || tag.timing === 'order-draft-select' || tag.actionContext !== undefined) continue
          if (evaluatePackTrigger(tag.condition, ledger, { asOf, encounterIdByRecordId: encounterMap, vocabulary }).matched) {
            tags.push({ id: tag.id, labelZh: tag.labelZh, severity: tag.severity })
          }
        }
        if (tags.length > 0) riskTagsByPackId.set(packId, tags)
      }
    }

    return { evaluatedPacks, retiredClaimIds, riskTagsByPackId, snapshotVersionsByPackId }
  }

  #resolveOrderIndicationTarget(
    context: ActorContext,
    catalogItemId: string,
  ): {
    candidateCodes: string[]
    isInpatientMedication: boolean
    itemCode: string
    orderDisplay: string
    orderKind: OrderIndicationOrderKind
  } | undefined {
    const hospitalRow = this.#readPort.findActiveHospitalServiceCatalogItem(context, catalogItemId)
    if (hospitalRow !== undefined) {
      const parsedConfig = z.object({
        category: z.object({ code: z.string() }).optional(),
        examinationService: z.object({ code: z.string(), examCode: z.string(), name: z.string() }).optional(),
        imagingService: z.object({ code: z.string(), examCode: z.string(), name: z.string() }).optional(),
        nationalService: z.object({ code: z.string() }).optional(),
      }).safeParse(JSON.parse(hospitalRow.config_json) as unknown)
      const config = parsedConfig.success ? parsedConfig.data : undefined
      if (config?.imagingService !== undefined) {
        return {
          candidateCodes: [...new Set([config.imagingService.code, config.imagingService.examCode, hospitalRow.service_id])],
          isInpatientMedication: false,
          itemCode: config.imagingService.code,
          orderDisplay: config.imagingService.name,
          orderKind: 'imaging',
        }
      }
      if (config?.examinationService !== undefined) {
        return {
          candidateCodes: [...new Set([config.examinationService.code, config.examinationService.examCode, hospitalRow.service_id])],
          isInpatientMedication: false,
          itemCode: config.examinationService.code,
          orderDisplay: config.examinationService.name,
          orderKind: 'examination',
        }
      }
      const categoryCode = config?.category?.code
      const orderKind: OrderIndicationOrderKind = ({
        EXAMINATION: 'examination',
        IMAGING: 'imaging',
        LABORATORY: 'laboratory',
      } as const)[categoryCode as 'EXAMINATION' | 'IMAGING' | 'LABORATORY'] ?? 'procedure'
      return {
        candidateCodes: [...new Set([
          hospitalRow.code,
          ...(config?.nationalService?.code === undefined ? [] : [config.nationalService.code]),
          hospitalRow.service_id,
        ])],
        isInpatientMedication: false,
        itemCode: hospitalRow.code,
        orderDisplay: hospitalRow.name_zh,
        orderKind,
      }
    }

    const outpatientRow = this.#readPort.findActiveOutpatientCatalogItem(context, catalogItemId)
    if (outpatientRow === undefined) return undefined
    if (outpatientRow.kind === 'medication') {
      return {
        candidateCodes: [...new Set([outpatientRow.item_id, outpatientRow.code])],
        isInpatientMedication: true,
        itemCode: outpatientRow.code,
        orderDisplay: outpatientRow.name_zh,
        orderKind: 'medication',
      }
    }
    if (outpatientRow.kind === 'laboratory') {
      const parsedLab = z.object({
        laboratoryService: z.object({
          localCode: z.string().optional(),
          referenceConcept: z.object({ code: z.string() }).optional(),
        }).optional(),
        referenceConcept: z.object({ code: z.string() }).optional(),
      }).safeParse(JSON.parse(outpatientRow.config_json) as unknown)
      const labConfig = parsedLab.success ? parsedLab.data : undefined
      const refCode = labConfig?.referenceConcept?.code ?? labConfig?.laboratoryService?.referenceConcept?.code
      return {
        candidateCodes: [...new Set([
          ...(refCode === undefined ? [] : [refCode]),
          outpatientRow.code,
          outpatientRow.item_id,
          ...(labConfig?.laboratoryService?.localCode === undefined ? [] : [labConfig.laboratoryService.localCode]),
        ])],
        isInpatientMedication: false,
        itemCode: refCode ?? outpatientRow.code,
        orderDisplay: outpatientRow.name_zh,
        orderKind: 'laboratory',
      }
    }
    return {
      candidateCodes: [...new Set([outpatientRow.code, outpatientRow.item_id])],
      isInpatientMedication: false,
      itemCode: outpatientRow.code,
      orderDisplay: outpatientRow.name_zh,
      orderKind: 'procedure',
    }
  }

  #qualityCheckForTiming(
    context: ActorContext,
    subject: PromptSubject,
    timing: ClinicalPromptTiming,
    query: ClinicalPromptReadQuery,
    asOf: string,
    inpatient?: ClinicalPromptCardInpatientHost,
  ): ClinicalQualityCheck | undefined {
    const orderIndicationCheck = (gate: 'outpatient-prescription' | 'inpatient-order') => {
      if (query.catalogItemId === undefined) return undefined
      const target = this.#resolveOrderIndicationTarget(context, query.catalogItemId)
      if (target === undefined) return undefined
      return {
        check: this.#clinicalQuality.checkOrderIndication({
          asOf,
          candidateCodes: target.candidateCodes,
          catalogItemId: query.catalogItemId,
          context,
          gate,
          itemCode: target.itemCode,
          orderDisplay: target.orderDisplay,
          orderKind: target.orderKind,
          subject: { id: subject.id, kind: subject.kind, patientId: subject.patientId },
        }),
        target,
      }
    }

    if (subject.kind === 'outpatient') {
      if (timing === 'order-sign') {
        const base = this.#clinicalQuality.previewOutpatient(context, {
          encounterId: subject.encounterId,
          gate: 'outpatient-prescription',
        })
        const indication = orderIndicationCheck('outpatient-prescription')
        return indication === undefined ? base : this.#clinicalQuality.mergeChecks(base, indication.check)
      }
      if (timing === 'encounter-complete') {
        return this.#clinicalQuality.previewOutpatient(context, {
          encounterId: subject.encounterId,
          gate: 'outpatient-completion',
        })
      }
      return undefined
    }

    if (!inpatient || context.roleCode !== 'inpatient-doctor') return undefined
    if (timing === 'order-sign') {
      const indication = orderIndicationCheck('inpatient-order')
      if (indication !== undefined && !indication.target.isInpatientMedication) {
        return indication.check
      }
      const base = this.#clinicalQuality.previewInpatient(toCdsInpatientPort(inpatient), context, {
        admissionId: subject.id,
        ...(query.catalogItemId === undefined ? {} : { catalogItemId: query.catalogItemId }),
        gate: 'inpatient-order',
      })
      return indication === undefined ? base : this.#clinicalQuality.mergeChecks(base, indication.check)
    }
    if (timing === 'action' && query.actionContext !== undefined) {
      return this.#clinicalQuality.previewInpatient(toCdsInpatientPort(inpatient), context, {
        admissionId: subject.id,
        gate: CLINICAL_PROMPT_ACTIONS[query.actionContext.actionId].qualityGate,
      })
    }
    if (timing === 'discharge') {
      return this.#clinicalQuality.previewInpatient(toCdsInpatientPort(inpatient), context, {
        admissionId: subject.id,
        gate: 'inpatient-discharge',
      })
    }
    return undefined
  }

  #appendPhenotypeCandidateCards(input: {
    asOf: string
    cards: readonly ClinicalPromptCard[]
    context: ActorContext
    encounterMap: Readonly<Record<string, string>>
    evaluatedPacks: readonly EvaluatedPackForPromptBuild[]
    ledger: ClinicalFactLedger
    patientId: string
    resolveCatalogItemForCodes?: ((codes: readonly string[]) => OrderCatalogLookupResult | undefined) | undefined
    timing: ClinicalPromptTiming
  }): ClinicalPromptCard[] {
    if (input.timing !== 'encounter-open' && input.timing !== 'report-arrived') {
      return [...input.cards]
    }
    const patient = this.#fhir.read(input.context, 'Patient', input.patientId)
    const patientBirthDate = patient.resourceType === 'Patient' && typeof patient.birthDate === 'string'
      ? patient.birthDate
      : undefined
    const patientSex = patient.resourceType === 'Patient' && (
      patient.gender === 'male'
      || patient.gender === 'female'
      || patient.gender === 'other'
      || patient.gender === 'unknown'
    )
      ? patient.gender
      : undefined

    const nodeByCode = new Map<string, ConceptVocabulary['nodes'][number]>()
    const mappingByKey = new Map<string, ConceptVocabulary['mappings'][number]>()
    for (const vocab of [PUBLIC_CONCEPT_VOCABULARY, ...input.evaluatedPacks.map(item => item.vocabulary)]) {
      for (const node of vocab.nodes) nodeByCode.set(node.code, node)
      for (const mapping of vocab.mappings) {
        mappingByKey.set(`${mapping.sourceSystem}|${mapping.sourceCode}|${mapping.targetConceptCode}`, mapping)
      }
    }
    const mergedVocabulary: ConceptVocabulary = {
      mappings: [...mappingByKey.values()],
      nodes: [...nodeByCode.values()],
      version: PUBLIC_CONCEPT_VOCABULARY.version,
    }

    const matchResult = matchPhenotypeCandidates({
      asOf: input.asOf,
      encounterIdByRecordId: input.encounterMap,
      knowledgeBase: SYNTHETIC_PHENOTYPE_KB,
      ledger: input.ledger,
      ...(patientBirthDate === undefined ? {} : { patientBirthDate }),
      ...(patientSex === undefined ? {} : { patientSex }),
      timing: input.timing,
      vocabulary: mergedVocabulary,
    })

    const combined = [...input.cards]
    const mergePhenotypeIntoRecognition = (candidateCard: ClinicalPromptCard): boolean => {
      const index = combined.findIndex(card => (
        card.category === 'recognition' && card.packId === candidateCard.packId && card.timing === candidateCard.timing
      ))
      if (index < 0) return false
      combined[index] = mergePhenotypeIntoRecognitionCard(combined[index]!, candidateCard)
      return true
    }
    const seenCardIds = new Set(combined.map(card => card.cardId))
    const packEntryById = new Map(input.evaluatedPacks.map(item => [item.effective.pack.manifest.id, item]))
    for (const rawCandidateCard of matchResult.promptCards) {
      let candidateCard = input.resolveCatalogItemForCodes === undefined
        ? rawCandidateCard
        : clinicalPromptCardSchema.parse({
            ...rawCandidateCard,
            suggestions: rawCandidateCard.suggestions.map(s =>
              enrichPromptSuggestionCatalog(s, input.resolveCatalogItemForCodes),
            ),
          })
      if (seenCardIds.has(candidateCard.cardId)) continue
      const targetPack = candidateCard.packId ? packEntryById.get(candidateCard.packId) : undefined
      if (candidateCard.packId !== null && targetPack === undefined) continue
      if (targetPack) {
        const entry = targetPack.entry
        if (
          entry.exited === true
          || entry.activationStatus === 'inapplicable'
          || entry.activationReason === 'manual-disabled'
          || entry.activationReason === 'pack-draft'
          || entry.activationReason === 'pack-retired'
          || entry.status !== 'active'
        ) {
          continue
        }
        candidateCard = {
          ...candidateCard,
          packVersion: targetPack.effective.pack.manifest.version,
          source: { ...candidateCard.source, label: `${targetPack.effective.pack.manifest.titleZh} · 跨时间表型识别` },
        }
      }
      seenCardIds.add(candidateCard.cardId)
      if (candidateCard.packId !== null && mergePhenotypeIntoRecognition(candidateCard)) continue
      combined.push(candidateCard)
    }
    return combined
  }

  async #prepareComparisonResults(context: ActorContext, subject: PromptSubject, query: ClinicalPromptReadQuery, virtualNow: string): Promise<PreparedComparisonResults> {
    const results = new Map<string, PreparedPromptComparison>()
    if (query.timing !== undefined && query.timing !== 'encounter-open' && query.timing !== 'report-arrived') return results
    const times = new Set([query.asOf ?? virtualNow, ...(query.reevaluateWithLatestKnowledge === true ? [virtualNow] : [])])
    for (const asOf of times) {
      const ledger = this.#factLedger.buildInternalLedger(context, subject, { asOf, includeSuperseded: false })
      const summary = this.#diseasePacks.activeRuntimeSummaryForSubject(
        context, subject, asOf, ledger, subject.kind === 'outpatient' && query.asOf === undefined,
      )
      results.set(asOf, {
        comparisonsByPack: await this.#diseasePacks.evaluateComparisonResults(context, subject, asOf, summary.entries, ledger),
        ledger,
        runtimeSummary: summary,
      })
    }
    return results
  }

  #evaluateSingleSnapshotPass(input: {
    preparedComparison?: PreparedPromptComparison | undefined
    asOf: string
    context: ActorContext
    historicalAsOf?: boolean | undefined
    inpatient?: ClinicalPromptCardInpatientHost | undefined
    medicationCatalog?: ReadonlyMap<string, PromptMedicationDescriptor> | undefined
    outpatientMedicationResolution?: OutpatientActiveMedicationResolution | undefined
    query: ClinicalPromptReadQuery
    qualityCheck?: ClinicalQualityCheck | undefined
    recordAudit: boolean
    subject: PromptSubject
    systemBackgroundRefresh?: boolean | undefined
    timing: ClinicalPromptTiming
    verificationCache?: RequestGuidelineReadCache | undefined
  }): {
    blockedRecords: ClinicalPromptSafetyBlock[]
    cards: ClinicalPromptCard[]
    evaluatedPacks: EvaluatedPackForPromptBuild[]
    ledger: ClinicalFactLedger
    pendingIndications: ClinicalQualityPendingIndication[]
    snapshotVersionsByPackId: Map<string, string>
  } {
    const verificationCache = input.verificationCache ?? new Map()
    const ledger = input.preparedComparison?.ledger ?? this.#factLedger.buildInternalLedger(input.context, input.subject, {
      asOf: input.asOf,
      includeSuperseded: false,
    })
    const encounterMap = this.#diseasePacks.resolvePatientEncounterMap(input.context, input.subject.patientId)
    const { evaluatedPacks } = this.#evaluatePacksForSubject(input.context, input.subject, ledger, input.asOf, verificationCache, input.preparedComparison?.runtimeSummary)
    for (const pack of evaluatedPacks) {
      const comparisons = input.preparedComparison?.comparisonsByPack.get(pack.entry.packId)
      if (comparisons !== undefined) pack.entry = { ...pack.entry, comparisons: [...comparisons] }
    }
    const medicationCatalog = input.medicationCatalog ?? this.#buildMedicationCatalog(input.context)
    const { classesByTemplateId: templateClassesByTemplateId, itemsByTemplateId: templateMedicationItemsByTemplateId } =
      this.#resolveTemplateMedicationMaps(medicationCatalog, evaluatedPacks.map(pack => pack.effective))
    const asOfCtx: AsOfEvaluationContext = {
      asOf: input.asOf,
      isHistorical: Boolean(input.historicalAsOf),
    }
    const activeMedications: QualityMedication[] = input.subject.kind === 'outpatient'
      ? [...(input.outpatientMedicationResolution?.medications ?? [])]
      : this.#activeMedications(
          input.context,
          input.subject,
          input.inpatient,
          asOfCtx,
        )
    const activeMedicationClasses = [...new Set(activeMedications.flatMap(m => [...m.pharmacologyClasses]))]
    const candidateMedicationClasses = input.query.candidateMedicationClasses
      ?.split(',')
      .map(s => s.trim())
      .filter(Boolean)

    const qualityCheck = input.qualityCheck ?? this.#qualityCheckForTiming(
      input.context,
      input.subject,
      input.timing,
      input.query,
      input.asOf,
      input.inpatient,
    )
    const verifySourcePassage = this.#sourceVerifier(input.context, input.subject.patientId, input.asOf, verificationCache)
    const resolveCatalogItemForCodes = this.#buildOrderCatalogLookup(input.context)

    const built = buildTimingPromptCards({
      actionContext: input.query.actionContext,
      activeMedicationClasses,
      asOf: input.asOf,
      ...(candidateMedicationClasses === undefined ? {} : { candidateMedicationClasses }),
      encounterIdByRecordId: encounterMap,
      evaluatedPacks,
      ledger,
      resolveCatalogItemForCodes,
      subjectKind: input.subject.kind,
      ...(qualityCheck === undefined ? {} : { qualityCheck }),
      satisfiedBedsideCodes: input.subject.kind === 'inpatient'
        ? this.#clinicalScores.satisfiedBedsideCodes(
            input.context,
            input.subject.id,
            input.historicalAsOf ? input.asOf : undefined,
          )
        : [],
      ...(input.query.selectedTemplateId === undefined ? {} : { selectedTemplateId: input.query.selectedTemplateId }),
      templateClassesByTemplateId,
      templateMedicationItemsByTemplateId,
      timing: input.timing,
      verifySourcePassage,
    })

    const cardsToFilter = this.#appendPhenotypeCandidateCards({
      asOf: input.asOf,
      cards: built.cards,
      context: input.context,
      encounterMap,
      evaluatedPacks,
      ledger,
      patientId: input.subject.patientId,
      resolveCatalogItemForCodes,
      timing: input.timing,
    })
    if (
      input.subject.kind === 'outpatient'
      && !input.systemBackgroundRefresh
      && input.outpatientMedicationResolution !== undefined
      && (
        input.outpatientMedicationResolution.status === 'unconnected'
        || input.outpatientMedicationResolution.status === 'unknown'
      )
    ) {
      cardsToFilter.push(buildMedicationListUnavailableCard(input.timing, input.outpatientMedicationResolution))
    }

    const allergyCodes = this.#allergyCodesAt(
      input.context,
      input.subject.patientId,
      asOfCtx,
    )
    let scores: ClinicalScoreBundle | undefined
    try {
      const enforceAsOfCutoff = input.historicalAsOf ? true : undefined
      scores = input.subject.kind === 'outpatient'
        ? this.#clinicalScores.outpatientSnapshot(
            input.context,
            input.subject.id,
            input.asOf,
            enforceAsOfCutoff,
          )
        : input.inpatient
          ? this.#clinicalScores.inpatientSnapshot(
              toCdsInpatientPort(input.inpatient),
              input.context,
              input.subject.id,
              input.asOf,
              enforceAsOfCutoff,
            )
          : undefined
    } catch (error) {
      if (!input.systemBackgroundRefresh) throw error
      scores = undefined
    }

    const filtered = filterPromptCardsBeforeDisplay({
      activeMedications,
      allergyCodes,
      cards: cardsToFilter,
      effectivePacks: evaluatedPacks.map(item => item.effective),
      evaluatedEntries: evaluatedPacks.map(item => item.entry),
      ledger,
      medicationCatalog,
      ...(scores === undefined ? {} : { renal: renalFactFromScores(scores) }),
      retiredOrInactiveClaimIds: built.retiredOrInactiveClaimIds,
      verifySourcePassage,
    })

    const blockedRecords = input.recordAudit
      ? this.#recordSafetyBlocks(input.context, input.subject, filtered.blockedRecords, input.asOf)
      : filtered.blockedRecords

    const attached = attachRiskTagsAndSideBySide(filtered.visibleCards, built.riskTagsByPackId)
    return {
      blockedRecords,
      cards: attached.cards,
      evaluatedPacks,
      ledger,
      pendingIndications: qualityCheck?.pendingIndications ?? [],
      snapshotVersionsByPackId: built.snapshotVersionsByPackId,
    }
  }

  #evaluatePromptsForSubject(
    context: ActorContext,
    subject: PromptSubject,
    query: ClinicalPromptReadQuery,
    virtualNow: string,
    persistSnapshot: boolean,
    inpatient?: ClinicalPromptCardInpatientHost,
    preserveStaleCardIds?: ReadonlySet<string>,
    systemBackgroundRefresh?: boolean,
    evaluationContext?: {
      readonly actionQualityCheck?: ClinicalQualityCheck | undefined
      readonly baseline?: OutpatientActiveMedicationResolution | undefined
      readonly latest?: OutpatientActiveMedicationResolution | undefined
      readonly medicationCatalog?: ReadonlyMap<string, PromptMedicationDescriptor> | undefined
      readonly captureOutpatientAdvice?: ((input: AdviceBasis) => void) | undefined
    },
    comparisons?: PreparedComparisonResults,
  ): ClinicalPromptBundle {
    const timing: ClinicalPromptTiming = query.timing ?? 'encounter-open'
    if (query.actionContext !== undefined) {
      const actionContext = query.actionContext
      const declared = this.#diseasePacks.declaresActionContext?.(context, subject, actionContext)
        ?? (this.#diseasePacks.registryForSubject?.(context, subject) ?? this.#diseasePacks.registry).listEffective().some(effective =>
          effective.pack.actionContexts?.some(item => sameClinicalPromptActionContext(item, actionContext)),
        )
      if (
        CLINICAL_PROMPT_ACTIONS[actionContext.actionId].subjectKind !== subject.kind
        || (evaluationContext?.actionQualityCheck === undefined && !declared)
        || (evaluationContext?.actionQualityCheck !== undefined
          && evaluationContext.actionQualityCheck.gate !== CLINICAL_PROMPT_ACTIONS[actionContext.actionId].qualityGate)
      ) {
        throw new ClinicalPromptCardError('INVALID_INPUT', '动作上下文未由当前包声明或不适用于当前主体', 400)
      }
    }
    const baselineAsOf = query.asOf ?? virtualNow

    const isHistoricalReadOnly = query.asOf !== undefined
    const verificationCache: RequestGuidelineReadCache = new Map()
    const baseline = this.#evaluateSingleSnapshotPass({
      preparedComparison: comparisons?.get(baselineAsOf),
      asOf: baselineAsOf,
      context,
      historicalAsOf: isHistoricalReadOnly,
      inpatient,
      medicationCatalog: evaluationContext?.medicationCatalog,
      outpatientMedicationResolution: evaluationContext?.baseline,
      qualityCheck: evaluationContext?.actionQualityCheck,
      query,
      recordAudit: persistSnapshot && !isHistoricalReadOnly,
      subject,
      systemBackgroundRefresh,
      timing,
      verificationCache,
    })

    let workingCards = baseline.cards
    let blockedRecords = baseline.blockedRecords
    let pendingIndications = baseline.pendingIndications
    let activeEvaluatedPacks = baseline.evaluatedPacks
    let reevaluateDiffs: ClinicalPromptReevaluateDiff[] | undefined
    let historicalReplay: ClinicalPromptHistoricalReplay | null = null

    if (query.reevaluateWithLatestKnowledge === true) {
      const latest = this.#evaluateSingleSnapshotPass({
        preparedComparison: comparisons?.get(virtualNow),
        asOf: virtualNow,
        context,
        inpatient,
        medicationCatalog: evaluationContext?.medicationCatalog,
        outpatientMedicationResolution: evaluationContext?.latest,
        query,
        recordAudit: persistSnapshot && !isHistoricalReadOnly,
        subject,
        timing,
        verificationCache,
      })
      activeEvaluatedPacks = latest.evaluatedPacks
      blockedRecords = [...baseline.blockedRecords, ...latest.blockedRecords]
      pendingIndications = latest.pendingIndications

      const comparisonsByPack = new Map<string, KnowledgeVersionComparison>()
      const verifyLatest = this.#sourceVerifier(context, subject.patientId, virtualNow, verificationCache)
      const verifyBaseline = this.#sourceVerifier(context, subject.patientId, baselineAsOf, verificationCache)
      const baselineEncounterMap = this.#diseasePacks.resolvePatientEncounterMap(context, subject.patientId)

      for (const item of latest.evaluatedPacks) {
        const snapshots = item.effective.pack.knowledgeSnapshots ?? []
        if (snapshots.length === 0) continue
        if (!snapshots.some(s => isAtOrBeforeCutoff(s.effectiveFrom, baselineAsOf))) continue
        const evalBase = evaluateKnowledgeSnapshotForPatient({
          asOf: baselineAsOf,
          encounterIdByRecordId: baselineEncounterMap,
          ledger: baseline.ledger,
          packId: item.effective.pack.manifest.id,
          packVersion: item.effective.pack.manifest.version,
          snapshots,
          verifySourcePassage: anchor => verifyBaseline(anchor, item.effective),
          vocabulary: item.vocabulary,
        })
        const evalLatest = evaluateKnowledgeSnapshotForPatient({
          asOf: virtualNow,
          encounterIdByRecordId: baselineEncounterMap,
          ledger: latest.ledger,
          packId: item.effective.pack.manifest.id,
          packVersion: item.effective.pack.manifest.version,
          snapshots,
          verifySourcePassage: anchor => verifyLatest(anchor, item.effective),
          vocabulary: item.vocabulary,
        })
        comparisonsByPack.set(
          item.effective.pack.manifest.id,
          compareKnowledgeEvaluations(evalBase, evalLatest),
        )
      }

      const unavailableCardId = medicationListUnavailableCardId(timing)
      const baselineKnowledgeCards = baseline.cards.filter(card => card.cardId !== unavailableCardId)
      const latestKnowledgeCards = latest.cards.filter(card => card.cardId !== unavailableCardId)
      const latestUnavailableCards = latest.cards.filter(card => card.cardId === unavailableCardId)
      const diffResult = computePromptCardKnowledgeDiff(
        baselineKnowledgeCards,
        latestKnowledgeCards,
        comparisonsByPack,
      )
      workingCards = [...diffResult.cards, ...latestUnavailableCards]
      reevaluateDiffs = diffResult.diffs
      historicalReplay = {
        asOf: baselineAsOf,
        baselineSnapshotVersions: Object.fromEntries(baseline.snapshotVersionsByPackId.entries()),
        latestAsOf: virtualNow,
        latestSnapshotVersions: Object.fromEntries(latest.snapshotVersionsByPackId.entries()),
        reevaluated: true,
        retiredHiddenClaimIds: diffResult.retiredHiddenClaimIds,
      }
    } else if (query.asOf !== undefined) {
      const latestSnapshotVersions = new Map<string, string>()
      const verifyLatest = this.#sourceVerifier(context, subject.patientId, virtualNow, verificationCache)
      for (const item of baseline.evaluatedPacks) {
        const snapshots = item.effective.pack.knowledgeSnapshots ?? []
        if (!snapshots.some(s => isAtOrBeforeCutoff(s.effectiveFrom, virtualNow))) continue
        const latestVer = evaluateKnowledgeSnapshotForPatient({
          asOf: virtualNow,
          ledger: baseline.ledger,
          packId: item.effective.pack.manifest.id,
          packVersion: item.effective.pack.manifest.version,
          snapshots,
          verifySourcePassage: anchor => verifyLatest(anchor, item.effective),
          vocabulary: item.vocabulary,
        }).snapshotVersion
        latestSnapshotVersions.set(item.effective.pack.manifest.id, latestVer)
      }
      historicalReplay = {
        asOf: baselineAsOf,
        baselineSnapshotVersions: Object.fromEntries(baseline.snapshotVersionsByPackId.entries()),
        latestAsOf: virtualNow,
        latestSnapshotVersions: Object.fromEntries(latestSnapshotVersions.entries()),
        reevaluated: false,
        retiredHiddenClaimIds: [],
      }
    }

    // Merge stale state from persisted snapshots when reading current view after report amendment
    if (query.asOf === undefined && query.reevaluateWithLatestKnowledge !== true) {
      workingCards = this.#mergePersistedStaleSnapshots(context, subject, timing, workingCards, activeEvaluatedPacks, query.actionContext)
    }

    // Never re-surface stale snapshots from packs that are currently exited
    const exitedPackIds = new Set(
      activeEvaluatedPacks
        .filter(item => item.entry.exited === true || item.entry.activationReason === 'pack-exited')
        .map(item => item.entry.packId),
    )
    if (exitedPackIds.size > 0) {
      workingCards = workingCards.filter(
        card => card.packId === null || !exitedPackIds.has(card.packId) || card.category === 'exit-summary',
      )
    }

    if (persistSnapshot && query.asOf === undefined) {
      const skipIds = new Set<string>(preserveStaleCardIds ?? [])
      skipIds.add(medicationListUnavailableCardId(timing))
      for (const c of workingCards) {
        if (c.stale) skipIds.add(c.cardId)
      }
      this.#persistSnapshots(context, subject, workingCards, virtualNow, baselineAsOf, skipIds)
    }

    // Apply clinician dismissals effective at the evaluated timestamp
    const effectiveAsOf = query.reevaluateWithLatestKnowledge ? virtualNow : baselineAsOf
    const withDismissals = this.applyDismissalsToCards(
      context,
      subject,
      workingCards,
      query.asOf !== undefined && query.reevaluateWithLatestKnowledge !== true ? effectiveAsOf : undefined,
      { includeDismissedItems: query.includeDismissed === true },
    )

    const filteredVisibility = withDismissals.filter(card => {
      if (card.status === 'dismissed' && query.includeDismissed !== true) return false
      return true
    })

    // 诊前一次可提交多条自述，各包会逐条生成核实卡。只并排比较同一事实的不同包。
    const groupedCards = filteredVisibility.map(card => {
      if (card.timing !== 'report-arrived' || card.category !== 'missing-fact' || card.basedOnFactVersions.length !== 1) return card
      return { ...card, sideBySideGroupKey: `report-arrived:missing-fact:${canonicalJsonHash(card.basedOnFactVersions[0])}` }
    })
    const finalizedGroups = attachRiskTagsAndSideBySide(groupedCards, new Map())
    // 合同对并排索引限量，超出时仍独立展示完整的卡片和来源。
    const sideBySideGroups = finalizedGroups.sideBySideGroups
      .filter(group => group.cardIds.length <= 32 && group.packIds.length <= 16)
      .slice(0, 32)
    const omittedKeys = new Set(finalizedGroups.sideBySideGroups.filter(group => !sideBySideGroups.includes(group)).map(group => group.groupKey))
    const persistedBlockCount = this.#promptCards.countPromptSafetyBlockAudits(
      context,
      subject.kind,
      subject.id,
      query.asOf !== undefined && query.reevaluateWithLatestKnowledge !== true ? effectiveAsOf : undefined,
    )

    const visitFacts = context.agentGrantId === undefined && subject.kind === 'outpatient' && timing === 'encounter-open'
      && query.asOf === undefined && !systemBackgroundRefresh && persistSnapshot
      ? this.#readPort.adviceFacts?.(context, subject.id) : undefined
    const pack = visitFacts && activeEvaluatedPacks.find(({ entry }) => entry.outpatientSelection?.forAdvice)
    const assessment = {
      patientId: subject.patientId, encounterId: subject.encounterId,
      ...(pack && { packId: pack.entry.packId, packVersion: pack.entry.version,
        packSource: pack.entry.bindingSource === 'specialist-visit' && pack.entry.manualOverride !== 'enabled'
          ? 'specialist-visit' as const : 'manual' as const }),
    }
    // 旧版胸痛证据仅供已发布的读取合同，不参与生成准入和模型输入。
    const legacy = pack && visitFacts?.facts.some(fact => fact.concept === 'symptom.chest-discomfort')
      ? this.#readPort.readBoundComplaint?.(context, subject.id, 'symptom.chest-discomfort') : undefined
    if (visitFacts) evaluationContext?.captureOutpatientAdvice?.({
      assessment, visitFacts, matchedPack: pack, facts: baseline.ledger.facts, asOf: effectiveAsOf,
      availablePacks: pack ? [] : activeEvaluatedPacks.flatMap(({ entry }) =>
        entry.outpatientSelection?.actions.includes('ignore')
          ? [{ packId: entry.packId, packVersion: entry.version, title: entry.titleZh }] : []),
    })
    return clinicalPromptBundleSchema.parse({
      ...(legacy && { chestPainAssessment: { patientId: subject.patientId, encounterId: subject.encounterId, packId: assessment.packId, packVersion: assessment.packVersion, ...legacy } }),
      blockedAuditCount: Math.max(blockedRecords.length, persistedBlockCount),
      cards: finalizedGroups.cards.map(card => card.sideBySideGroupKey && omittedKeys.has(card.sideBySideGroupKey)
        ? { ...card, sideBySideGroupKey: null }
        : card),
      evaluatedAt: effectiveAsOf,
      historicalReplay,
      llmInvocationCount: 0,
      ...(pendingIndications.length === 0 ? {} : { pendingIndications }),
      ...(reevaluateDiffs === undefined ? {} : { reevaluateDiffs }),
      sideBySideGroups,
      subjectId: subject.id,
      subjectKind: subject.kind,
    })
  }

  #mergePersistedStaleSnapshots(
    context: ActorContext,
    subject: PromptSubject,
    timing: ClinicalPromptTiming,
    freshCards: readonly ClinicalPromptCard[],
    evaluatedPacks: readonly EvaluatedPackForPromptBuild[],
    actionContext?: ClinicalPromptActionContext,
  ): ClinicalPromptCard[] {
    const persistedRows = this.#promptCards.listPromptCardSnapshotsBySubject(context, subject.kind, subject.id)
    if (persistedRows.length === 0) return [...freshCards]

    const enabledVersions = new Map(evaluatedPacks.map(item => [item.entry.packId, item.entry.version]))
    const staleById = new Map<string, ClinicalPromptCard>()
    for (const row of persistedRows) {
      const card = clinicalPromptCardSchema.parse(JSON.parse(row.card_json))
      if (card.packId !== null && card.packVersion !== enabledVersions.get(card.packId)) continue
      if (card.timing !== timing || !sameClinicalPromptActionContext(card.actionContext, actionContext)) continue
      // Candidate cards owned by recommendation / guideline-advice views are persisted solely for dismiss tracking
      // and must never re-enter GET /clinical-prompts even when marked stale.
      if (card.cardId.startsWith('rec:') || card.cardId.startsWith('cons:') || card.category === 'guideline-advice') {
        continue
      }
      if (card.category === 'longitudinal-comparison' && card.longitudinalComparison?.operatorResult === undefined) continue
      if (card.stale) staleById.set(card.cardId, card)
    }
    if (staleById.size === 0) return [...freshCards]

    const merged = freshCards.map(card => card.category === 'longitudinal-comparison' ? card : staleById.get(card.cardId) ?? card)
    const seen = new Set(merged.map(c => c.cardId))
    for (const staleCard of staleById.values()) {
      if (!seen.has(staleCard.cardId)) merged.push(staleCard)
    }
    return merged
  }

  #persistSnapshots(
    context: ActorContext,
    subject: PromptSubject,
    cards: readonly ClinicalPromptCard[],
    createdAt: string,
    createdAsOf: string,
    skipCardIds?: ReadonlySet<string>,
  ): void {
    const entries = cards
      .filter(card => !skipCardIds?.has(card.cardId))
      .map(card => ({
        basedOnFactVersionsJson: JSON.stringify(card.basedOnFactVersions),
        cardId: card.cardId,
        cardJson: JSON.stringify(card),
        createdAsOf,
        createdAt,
        deliveryMode: card.deliveryMode,
        encounterId: subject.encounterId,
        knowledgeSnapshotVersion: card.knowledgeSnapshotVersion,
        packId: card.packId,
        packVersion: card.packVersion,
        subjectId: subject.id,
        subjectKind: subject.kind,
        timing: card.timing,
      }))
    this.#promptCards.upsertPromptCardSnapshots(context, entries)
  }

  #recordSafetyBlocks(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient' },
    blocks: readonly ClinicalPromptSafetyBlock[],
    blockedAt: string,
  ): ClinicalPromptSafetyBlock[] {
    if (blocks.length === 0) return []

    return blocks.map(block => {
      const detailJson = JSON.stringify({
        cardId: block.cardId,
        detailHash: canonicalJsonHash(block),
        detailZh: block.detailZh,
        ...(block.actionContext === undefined ? {} : { actionContext: block.actionContext }),
        ruleId: block.ruleId,
        suggestionIds: block.suggestionIds,
      })
      const existingAuditId = this.#promptCards.findPromptSafetyBlockAuditId(context, {
        blockReason: block.blockedReason,
        cardSummary: block.cardSummary,
        detailJson,
        subjectId: subject.id,
        subjectKind: subject.kind,
        timing: block.timing,
      })
      const auditId = existingAuditId ?? uuidv7()
      if (existingAuditId === undefined) {
        this.#promptCards.insertPromptSafetyBlockAudit(context, {
          actorId: context.actorId,
          auditId,
          blockedAt,
          blockReason: block.blockedReason,
          cardSummary: block.cardSummary,
          detailJson,
          packId: block.packId,
          subjectId: subject.id,
          subjectKind: subject.kind,
          timing: block.timing,
        })
      }
      return { ...block, auditId, blockedAt }
    })
  }

  #loadDismissals(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    subject: { id: string; kind: 'outpatient' | 'inpatient' },
    asOf?: string,
  ) {
    const rows = this.#promptCards.listPromptCardDismissals(context, subject.kind, subject.id)
    const filteredRows = asOf !== undefined
      ? rows.filter(row => isAtOrBeforeCutoff(row.dismissed_at, asOf))
      : rows
    return new Map(filteredRows.map(row => [row.card_id, row]))
  }

  #replayLegacyDismiss(
    context: ActorContext,
    input: unknown,
    idempotencyKey: string,
    operation: 'doctor.case.clinical-prompts.dismiss' | 'inpatient.clinical-prompts.dismiss',
  ) {
    if (!z.object({ timing: z.literal(LEGACY_CLINICAL_PROMPT_CONTEXT.timing) }).loose().safeParse(input).success) return null
    return this.#commands.replayIfExists({ context, dataSchema: clinicalPromptCardSchema, expectedVersions: {}, idempotencyKey, input, operation })
  }

  #executeDismiss(
    context: ActorContext,
    subject: PromptSubject,
    input: {
      actionContext?: ClinicalPromptActionContext | undefined
      cardId: string
      expectedAuditId?: string | undefined
      note?: string | undefined
      packId?: string | undefined
      reasonCode?: PromptCardDismissalRow['reason_code'] | undefined
      ruleOutItemId?: string | undefined
      timing?: ClinicalPromptTiming | undefined
    },
    now: string,
    inpatient?: ClinicalPromptCardInpatientHost,
  ) {
    // Check persisted snapshots first across any timing, or evaluate target timing to verify card exists
    const persisted = this.#promptCards.findLatestPromptCardSnapshotByCardId(
      context,
      subject.kind,
      subject.id,
      input.cardId,
    )

    let targetCard: ClinicalPromptCard | undefined = persisted
      ? clinicalPromptCardSchema.parse(JSON.parse(persisted.card_json))
      : undefined
    if (!targetCard) {
      const candidateQueries: ClinicalPromptReadQuery[] = input.timing
        ? [{ timing: input.timing, ...(input.actionContext === undefined ? {} : { actionContext: input.actionContext }) }]
        : [...SYNC_CLINICAL_PROMPT_TIMINGS, ...ASYNC_CLINICAL_PROMPT_TIMINGS].map(timing => ({ timing }))
      for (const query of candidateQueries) {
        const bundle = this.#evaluatePromptsForSubject(
          context,
          subject,
          { includeDismissed: true, ...query },
          now,
          false,
          inpatient,
        )
        const found = bundle.cards.find(c => c.cardId === input.cardId)
        if (found) {
          targetCard = found
          break
        }
      }
    }

    if (!targetCard) {
      throw new ClinicalPromptCardError('CLINICAL_PROMPT_CARD_NOT_FOUND', `未找到临床提示卡 ${input.cardId}`, 404)
    }

    if (
      (targetCard.timing === 'action' && input.timing !== 'action')
      || !sameClinicalPromptActionContext(input.actionContext, targetCard.actionContext)
    ) {
      throw new ClinicalPromptCardError('INVALID_INPUT', '忽略请求的动作上下文与提示卡不匹配', 400)
    }

    if (input.ruleOutItemId !== undefined) {
      const targetItem = targetCard.ruleOutItems.find(item => item.id === input.ruleOutItemId)
      if (!targetItem) {
        throw new ClinicalPromptCardError(
          'CLINICAL_PROMPT_RULE_OUT_ITEM_NOT_FOUND',
          `提示卡 ${input.cardId} 中未找到排雷项 ${input.ruleOutItemId}`,
          404,
        )
      }
    }

    const isLightweightRecognition = targetCard.category === 'recognition'
      && targetCard.blockingTier === 'none'
      && input.ruleOutItemId === undefined
    if (!isLightweightRecognition && (input.reasonCode === undefined || input.note === undefined)) {
      throw new ClinicalPromptCardError(
        'INVALID_INPUT',
        '非识别类临床提示卡忽略须提供原因编码与至少 4 字医学说明',
        400,
      )
    }
    const effectiveReasonCode: PromptCardDismissalRow['reason_code'] = input.reasonCode ?? 'clinical-judgement'
    const effectiveNote = input.note ?? '已阅识别提示，本次暂不处理'

    const auditId = uuidv7()
    const effectivePackId = input.packId ?? targetCard.packId ?? null
    const dismissalCardId = input.ruleOutItemId === undefined
      ? input.cardId
      : ruleOutItemDismissalKey(input.cardId, input.ruleOutItemId)
    const existingDismissalAuditId = this.#promptCards.findPromptCardDismissalAuditId(
      context,
      subject.kind,
      subject.id,
      dismissalCardId,
    )

    if (existingDismissalAuditId === undefined && input.expectedAuditId !== undefined) {
      throw new ClinicalPromptCardError(
        'CLINICAL_PROMPT_ALREADY_DISMISSED',
        '该临床提示卡当前未被忽略，不应传入 expectedAuditId',
        409,
      )
    }

    if (existingDismissalAuditId !== undefined && input.expectedAuditId !== existingDismissalAuditId) {
      throw new ClinicalPromptCardError(
        'CLINICAL_PROMPT_ALREADY_DISMISSED',
        '该临床提示卡已忽略，如需覆盖请传入当前 expectedAuditId',
        409,
      )
    }

    if (input.expectedAuditId === undefined) {
      const inserted = this.#promptCards.insertPromptCardDismissalIfAbsent(context, {
        actorId: context.actorId,
        auditId,
        cardId: dismissalCardId,
        dismissedAt: now,
        note: effectiveNote,
        packId: effectivePackId,
        reasonCode: effectiveReasonCode,
        subjectId: subject.id,
        subjectKind: subject.kind,
      })
      if (!inserted) {
        throw new ClinicalPromptCardError(
          'CLINICAL_PROMPT_ALREADY_DISMISSED',
          '该临床提示卡已忽略，如需覆盖请传入当前 expectedAuditId',
          409,
        )
      }
    } else {
      const updated = this.#promptCards.updatePromptCardDismissalOptimistic(context, {
        actorId: context.actorId,
        auditId,
        cardId: dismissalCardId,
        dismissedAt: now,
        expectedAuditId: input.expectedAuditId,
        note: effectiveNote,
        packId: effectivePackId,
        reasonCode: effectiveReasonCode,
        subjectId: subject.id,
        subjectKind: subject.kind,
      })
      if (!updated) {
        throw new ClinicalPromptCardError(
          'CLINICAL_PROMPT_ALREADY_DISMISSED',
          '该临床提示卡忽略记录已变更，请刷新后重试',
          409,
        )
      }
    }

    if (input.ruleOutItemId !== undefined) {
      const updatedCard = this.applyDismissalsToCards(
        context,
        subject,
        [targetCard],
        undefined,
        { includeDismissedItems: true },
      )[0]!
      return {
        data: updatedCard,
        effects: [
          {
            kind: (existingDismissalAuditId === undefined ? 'created' : 'updated') as 'created' | 'updated',
            reference: `ClinicalPromptCardDismissal/${subject.kind}:${subject.id}:${dismissalCardId}`,
            versionId: '1',
          },
        ],
      }
    }

    const dismissedCard = clinicalPromptCardSchema.parse({
      ...targetCard,
      dismissal: {
        auditId,
        dismissedAt: now,
        dismissedByActorId: context.actorId,
        note: effectiveNote,
        reasonCode: effectiveReasonCode,
      },
      status: 'dismissed',
    })

    this.#persistSnapshots(context, subject, [dismissedCard], now, now)

    return {
      data: dismissedCard,
      effects: [
        {
          kind: (existingDismissalAuditId === undefined ? 'created' : 'updated') as 'created' | 'updated',
          reference: `ClinicalPromptCardDismissal/${subject.kind}:${subject.id}:${dismissalCardId}`,
          versionId: '1',
        },
      ],
    }
  }
}
