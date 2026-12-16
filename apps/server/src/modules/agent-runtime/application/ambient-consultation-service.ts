import { defineDoc } from '@earendil-works/pi-durable'
import type {
  AmbientClinicalDocumentFieldKey,
  AmbientClinicalMilestoneKind,
  AmbientConsultationState,
  AmbientFieldProvenance,
  AmbientSuggestedAction,
} from '@clinmesh/contracts/agent-sessions'
import { z } from 'zod'
import { diseasePackPreloadSchema } from '@clinmesh/contracts/disease-pack-preload'
import {
  AMBIENT_FIELD_LABELS_ZH,
  ambientCaseProjectionSchema,
  applyAmbientClinicalDocumentPatch,
  buildBaselineClinicalDocumentFromCase,
} from '../domain/ambient-consultation.ts'

export type StoredAmbientTurnMeta = {
  submissionId: number
  caseId: string
  encounterId: string
  triggerKind?: 'ambient-consultation' | 'ambient-milestone'
  milestoneKind?: AmbientClinicalMilestoneKind
  milestoneEventKey?: string
  allowRevisionDraft?: boolean
  turnSequenceFrom: number
  turnSequenceTo: number
  clueTurnSequenceTo?: number | null
  clueOnly?: boolean
  roundNumber: number
  latestPatientTurnId: string
  humanEditedFields: AmbientClinicalDocumentFieldKey[]
  baselineDraftVersion?: number
  baselineDocumentSnapshot?: Partial<Record<AmbientClinicalDocumentFieldKey, string>>
  recordLockedAfterSign: boolean
}

export type StoredAmbientSuggestedAction =
  | {
      id: string
      kind: 'ask-patient'
      label: string
      question: string
      reason: string | null
    }
  | {
      id: string
      kind: 'assistant-action'
      label: string
      prompt: string
      requiresConfirmationHint: boolean | null
    }
  | {
      id: string
      kind: 'inspect-record'
      label: string
      target: Extract<AmbientSuggestedAction, { kind: 'inspect-record' }>['target']
      field: AmbientClinicalDocumentFieldKey | null
    }

export function toStoredAmbientSuggestedAction(action: AmbientSuggestedAction): StoredAmbientSuggestedAction {
  switch (action.kind) {
    case 'ask-patient':
      return {
        id: action.id,
        kind: 'ask-patient',
        label: action.label,
        question: action.question,
        reason: action.reason ?? null,
      }
    case 'assistant-action':
      return {
        id: action.id,
        kind: 'assistant-action',
        label: action.label,
        prompt: action.prompt,
        requiresConfirmationHint: action.requiresConfirmationHint ?? null,
      }
    case 'inspect-record':
      return {
        id: action.id,
        kind: 'inspect-record',
        label: action.label,
        target: action.target,
        field: action.field ?? null,
      }
  }
}

function toPublicAmbientSuggestedAction(action: StoredAmbientSuggestedAction): AmbientSuggestedAction {
  switch (action.kind) {
    case 'ask-patient':
      return {
        id: action.id,
        kind: 'ask-patient',
        label: action.label,
        question: action.question,
        ...(action.reason === null ? {} : { reason: action.reason }),
      }
    case 'assistant-action':
      return {
        id: action.id,
        kind: 'assistant-action',
        label: action.label,
        prompt: action.prompt,
        ...(action.requiresConfirmationHint === null ? {} : { requiresConfirmationHint: action.requiresConfirmationHint }),
      }
    case 'inspect-record':
      return {
        id: action.id,
        kind: 'inspect-record',
        label: action.label,
        target: action.target,
        ...(action.field === null ? {} : { field: action.field }),
      }
  }
}

export type StoredAmbientStateDoc = {
  lastProcessedTurnSequence: number
  pendingTurnSequence: number | null
  processedMilestoneKeys?: string[]
  lastSyncedAt: string | null
  recordLockedAfterSign: boolean
  fieldProvenance: Record<string, AmbientFieldProvenance>
  latestSuggestedActions: StoredAmbientSuggestedAction[]
  activeRuns: StoredAmbientTurnMeta[]
}

export const ClinMeshAmbientStateDoc = defineDoc<StoredAmbientStateDoc>({
  kind: 'clinmesh.ambient_state',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({
    lastProcessedTurnSequence: 0,
    pendingTurnSequence: null,
    processedMilestoneKeys: [],
    lastSyncedAt: null,
    recordLockedAfterSign: false,
    fieldProvenance: {},
    latestSuggestedActions: [],
    activeRuns: [],
  }),
  checkpointWhen: () => true,
})

export function toPublicAmbientConsultationState(
  doc: StoredAmbientStateDoc | undefined,
  isRunningAmbient: boolean,
): AmbientConsultationState {
  const processedMilestoneKeys = (doc?.processedMilestoneKeys ?? []).slice(-64)
  const pendingMilestoneKeys = (doc?.activeRuns ?? [])
    .map(run => run.milestoneEventKey)
    .filter((key): key is string => typeof key === 'string' && key.length > 0)
    .slice(-32)
  return {
    active: isRunningAmbient
      || (doc?.pendingTurnSequence !== null && doc?.pendingTurnSequence !== undefined)
      || pendingMilestoneKeys.length > 0,
    lastProcessedTurnSequence: doc?.lastProcessedTurnSequence ?? 0,
    pendingTurnSequence: doc?.pendingTurnSequence ?? null,
    ...(processedMilestoneKeys.length > 0 ? { processedMilestoneKeys } : {}),
    ...(pendingMilestoneKeys.length > 0 ? { pendingMilestoneKeys } : {}),
    lastSyncedAt: doc?.lastSyncedAt ?? null,
    recordLockedAfterSign: doc?.recordLockedAfterSign ?? false,
    fieldProvenance: doc?.fieldProvenance ?? {},
    latestSuggestedActions: (doc?.latestSuggestedActions ?? []).map(toPublicAmbientSuggestedAction),
  }
}

/**
 * Tracks whether the currently executing `pi-durable` turn on a conversation is an
 * ambient consultation turn so HIS/UI tools enforce the Ambient Safety Fence synchronously.
 */
export class AmbientTurnRuntimeTracker {
  readonly #activeMetaByConversation = new Map<number, StoredAmbientTurnMeta>()

  setActiveTurn(conversationId: number, meta: StoredAmbientTurnMeta | null): void {
    if (meta === null) {
      this.#activeMetaByConversation.delete(conversationId)
    } else {
      this.#activeMetaByConversation.set(conversationId, meta)
    }
  }

  isAmbientTurn(conversationId: number): boolean {
    return this.#activeMetaByConversation.has(conversationId)
  }

  getActiveMeta(conversationId: number): StoredAmbientTurnMeta | null {
    return this.#activeMetaByConversation.get(conversationId) ?? null
  }

  clearConversation(conversationId: number): void {
    this.#activeMetaByConversation.delete(conversationId)
  }
}

export type AmbientHisOperationExecutor = (
  conversationId: number,
  operationId: string,
  rawArgs: unknown,
  opts?: { idempotencyKey?: string; internalSubCall?: boolean },
) => Promise<unknown>

export interface PatchClinicalDocumentAdapterInput {
  readonly conversationId: number
  readonly taskId: number
  readonly callId: string
  readonly caseId: string
  readonly encounterId?: string | undefined
  readonly patch: Partial<Record<AmbientClinicalDocumentFieldKey, string | undefined>>
  readonly mode?: 'merge' | 'replace' | undefined
  readonly sourceTurnId?: string | undefined
  readonly sourceTurnSequence?: number | undefined
  readonly roundNumber?: number | undefined
  readonly humanEditedFields?: readonly AmbientClinicalDocumentFieldKey[] | undefined
  readonly baselineDraftVersion?: number | undefined
  readonly baselineDocumentSnapshot?: Readonly<Partial<Record<AmbientClinicalDocumentFieldKey, string>>> | undefined
  readonly allowAfterSign?: boolean | undefined
  readonly executeHisOperation: AmbientHisOperationExecutor
  readonly deriveIdempotencyKey: (input: {
    readonly encounterId: string
    readonly expectedDraftVersion: number
    readonly document: unknown
  }) => string
  readonly recordFieldProvenance?: ((entries: readonly AmbientFieldProvenance[]) => Promise<void>) | undefined
  readonly nowIso?: string | undefined
}

export interface PatchClinicalDocumentAdapterResult {
  readonly ok: boolean
  readonly code?: string
  readonly message: string
  readonly draftVersion?: number
  readonly appliedFields: readonly AmbientClinicalDocumentFieldKey[]
  readonly appliedLabelsZh: readonly string[]
  readonly skippedHumanEditedFields: readonly AmbientClinicalDocumentFieldKey[]
  readonly blockedFields: ReadonlyArray<{
    readonly field: AmbientClinicalDocumentFieldKey
    readonly code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED'
    readonly message: string
  }>
}

const draftSaveResponseSchema = z.object({
  data: z.object({
    draftVersion: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
}).passthrough()

/**
 * Single swappable clinical-document draft write adapter.
 *
 * Current implementation persists via shared command `encounter.clinical-document.draft.set`
 * (keeping full RBAC, CAS versioning, audit trail, and mutationVersion refresh).
 * Future W3 `Clinical Changeset` migration only needs to swap this single adapter to `propose`.
 */
export async function patchClinicalDocumentDraftViaAdapter(
  input: PatchClinicalDocumentAdapterInput,
): Promise<PatchClinicalDocumentAdapterResult> {
  const rawCasePayload = await input.executeHisOperation(
    input.conversationId,
    'doctor.case.get',
    { caseId: input.caseId },
  )
  const parsedCase = ambientCaseProjectionSchema.safeParse(rawCasePayload)
  if (!parsedCase.success) {
    return {
      ok: false,
      code: 'CASE_SNAPSHOT_INVALID',
      message: '读取当前门诊病例快照失败，无法更新病历草稿。',
      appliedFields: [],
      appliedLabelsZh: [],
      skippedHumanEditedFields: [],
      blockedFields: [],
    }
  }
  const rawCase = parsedCase.data

  const encounterId = input.encounterId ?? rawCase.encounter?.id
  const encounterVersion = rawCase.encounter?.versionId
  if (!encounterId || !encounterVersion) {
    return {
      ok: false,
      code: 'ENCOUNTER_UNAVAILABLE',
      message: '当前病例缺少有效接诊上下文，无法更新病历草稿。',
      appliedFields: [],
      appliedLabelsZh: [],
      skippedHumanEditedFields: [],
      blockedFields: [],
    }
  }
  if (rawCase.encounter?.status !== 'in-progress') {
    return {
      ok: false,
      code: 'ENCOUNTER_NOT_IN_PROGRESS',
      message: '当前就诊非进行中状态，已跳过病历草稿更新。',
      appliedFields: [],
      appliedLabelsZh: [],
      skippedHumanEditedFields: [],
      blockedFields: [],
    }
  }
  const hasSignedRoot = (rawCase.clinicalDocument?.signed?.length ?? 0) > 0
  if (hasSignedRoot && input.allowAfterSign !== true) {
    return {
      ok: false,
      code: 'CLINICAL_DOCUMENT_ALREADY_SIGNED',
      message: '首版病历已正式电子签名，伴随模式不修改已签正文，仅提供临床提醒与建议。',
      appliedFields: [],
      appliedLabelsZh: [],
      skippedHumanEditedFields: [],
      blockedFields: [],
    }
  }

  const baseDocument = buildBaselineClinicalDocumentFromCase(rawCase)
  const expectedDraftVersion = rawCase.clinicalDocument?.draft?.version ?? 0
  const effectiveHumanEditedFields = new Set<AmbientClinicalDocumentFieldKey>(input.humanEditedFields ?? [])
  if (input.baselineDraftVersion !== undefined && expectedDraftVersion > input.baselineDraftVersion) {
    for (const rawField of Object.keys(input.patch)) {
      const field = rawField as AmbientClinicalDocumentFieldKey
      const currentVal = (baseDocument[field] ?? '').trim()
      if (input.baselineDocumentSnapshot !== undefined) {
        const baselineVal = (input.baselineDocumentSnapshot[field] ?? '').trim()
        if (currentVal !== baselineVal) {
          effectiveHumanEditedFields.add(field)
        }
      } else if (currentVal.length > 0) {
        effectiveHumanEditedFields.add(field)
      }
    }
  }
  const applied = applyAmbientClinicalDocumentPatch({
    baseDocument,
    patch: input.patch,
    mode: input.mode,
    humanEditedFields: [...effectiveHumanEditedFields],
  })

  if (applied.appliedFields.length === 0) {
    const reasonParts: string[] = []
    if (applied.blockedFields.length > 0) {
      reasonParts.push('已拦截体格检查臆测写入（PHYSICAL_EXAM_SOURCE_NOT_ALLOWED）')
    }
    if (applied.skippedHumanEditedFields.length > 0) {
      reasonParts.push(
        `已跳过医生手改字段：${applied.skippedHumanEditedFields.map(f => AMBIENT_FIELD_LABELS_ZH[f]).join('、')}`,
      )
    }
    if (reasonParts.length === 0) {
      reasonParts.push('本轮无新增可合并的病历字段内容')
    }
    return {
      ok: applied.blockedFields.length === 0 || applied.skippedHumanEditedFields.length > 0,
      ...(applied.blockedFields.length > 0 ? { code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED' } : {}),
      message: reasonParts.join('；'),
      appliedFields: [],
      appliedLabelsZh: [],
      skippedHumanEditedFields: applied.skippedHumanEditedFields,
      blockedFields: applied.blockedFields,
    }
  }

  const idempotencyKey = input.deriveIdempotencyKey({
    encounterId,
    expectedDraftVersion,
    document: applied.nextDocument,
  })

  const rawSaveResult = await input.executeHisOperation(
    input.conversationId,
    'encounter.clinical-document.draft.set',
    {
      encounterId,
      encounterVersion,
      expectedDraftVersion,
      document: applied.nextDocument,
    },
    { idempotencyKey },
  )
  const parsedSave = draftSaveResponseSchema.safeParse(rawSaveResult)
  const draftVersion = parsedSave.success ? parsedSave.data.data?.draftVersion : undefined

  const latestPatientTurn = [...(rawCase.consultation?.turns ?? [])]
    .reverse()
    .find(turn => turn.speaker === 'patient' && turn.kind === 'text')
  const resolvedTurnId = input.sourceTurnId ?? latestPatientTurn?.id ?? 'turn-latest'
  const resolvedTurnSequence = input.sourceTurnSequence ?? latestPatientTurn?.sequence ?? 1
  const resolvedRoundNumber = input.roundNumber
    ?? Math.max(1, (rawCase.consultation?.turns ?? []).filter(t => t.speaker === 'patient' && t.kind === 'text').length)
  const updatedAt = input.nowIso ?? new Date().toISOString()

  if (input.recordFieldProvenance !== undefined) {
    const entries: AmbientFieldProvenance[] = applied.appliedFields.map(field => ({
      field,
      sourceTurnId: resolvedTurnId,
      sourceTurnSequence: resolvedTurnSequence,
      roundNumber: resolvedRoundNumber,
      previousValue: applied.previousValues[field] ?? '',
      appliedValue: applied.appliedValues[field] ?? '',
      updatedAt,
      status: 'active',
    }))
    await input.recordFieldProvenance(entries)
  }

  const appliedLabelsZh = applied.appliedFields.map(f => AMBIENT_FIELD_LABELS_ZH[f])
  return {
    ok: true,
    message: `已增量更新 ${applied.appliedFields.length} 项病历草稿：${appliedLabelsZh.join('、')}`,
    ...(draftVersion !== undefined ? { draftVersion } : {}),
    appliedFields: applied.appliedFields,
    appliedLabelsZh,
    skippedHumanEditedFields: applied.skippedHumanEditedFields,
    blockedFields: applied.blockedFields,
  }
}

const ambientDiseasePackProjectionSchema = z.object({
  preloadConceptCodes: z.array(z.string().min(1)).default([]),
  preloadSourceRevision: z.number().int().nonnegative().default(0),
  preloads: z.array(diseasePackPreloadSchema).default([]),
  packs: z.array(z.object({
    titleZh: z.string().min(1),
    activationStatus: z.string(),
    currentStageId: z.string().nullable().optional(),
    exited: z.boolean().optional(),
    manualOverride: z.enum(['enabled', 'disabled']).nullable().optional(),
    stages: z.array(z.object({
      id: z.string(),
      titleZh: z.string(),
    }).passthrough()).default([]),
  }).passthrough()),
}).passthrough()

const ambientClinicalScoreProjectionSchema = z.object({
  scores: z.array(z.object({
    status: z.string(),
    titleZh: z.string().optional(),
    value: z.number().optional(),
    unit: z.string().optional(),
    tierLabelZh: z.string().optional(),
  }).passthrough()),
}).passthrough()

const ambientClinicalPromptProjectionSchema = z.object({
  cards: z.array(z.object({
    status: z.string(),
    summary: z.string().min(1),
    ruleOutItems: z.array(z.object({
      labelZh: z.string().min(1),
      status: z.string(),
      catalogItemId: z.string().min(1).nullable().optional(),
      catalogItemKind: z.string().min(1).nullable().optional(),
      reviewedService: z.unknown().nullable().optional(),
    }).passthrough()).default([]),
    suggestions: z.array(z.object({
      actionKind: z.string().optional(),
      labelZh: z.string().min(1),
      catalogItemId: z.string().min(1).optional(),
      catalogItemKind: z.string().min(1).optional(),
      reviewedService: z.unknown().nullable().optional(),
    }).passthrough()).default([]),
  }).passthrough()),
}).passthrough()

/**
 * Best-effort zero-LLM read of active specialty packs, prompt cards, and deterministic scores.
 * Validates each payload with narrow canonical projections matching `@clinmesh/contracts`
 * (`diseasePackRuntimeBundleSchema`, `clinicalScoreBundleSchema`, `clinicalPromptBundleSchema`)
 * and degrades gracefully if any optional module/endpoint is unavailable (W2 slice-safe).
 */
export async function fetchAmbientSpecialtyContext(
  conversationId: number,
  caseId: string,
  executeHisOperation: AmbientHisOperationExecutor,
): Promise<{ lines: string[]; preloadConceptCodes: string[]; preloadSourceRevision: number | null }> {
  const lines: string[] = []
  let preloadConceptCodes: string[] = []
  let preloadSourceRevision: number | null = null
  const [packsRes, promptsRes, scoresRes] = await Promise.allSettled([
    executeHisOperation(conversationId, 'doctor.case.disease-packs.read', { caseId }),
    executeHisOperation(conversationId, 'doctor.case.clinical-prompts.read', { caseId, timing: 'encounter-open' }),
    executeHisOperation(conversationId, 'doctor.case.clinical-scores.read', { caseId }),
  ])

  if (packsRes.status === 'fulfilled') {
    const parsedPacks = ambientDiseasePackProjectionSchema.safeParse(packsRes.value)
    if (parsedPacks.success) {
      preloadConceptCodes = parsedPacks.data.preloadConceptCodes
      preloadSourceRevision = parsedPacks.data.preloadSourceRevision
      if (parsedPacks.data.preloadConceptCodes.length > 0) {
        lines.push(`- 可用于预加载的线索概念：${parsedPacks.data.preloadConceptCodes.join('、')}`)
      }
      for (const preload of parsedPacks.data.preloads.slice(0, 3)) {
        lines.push(`- 候选预加载：${preload.titleZh}；依据：${preload.reasonZh}。仅供追问、指南核对和排查建议，不代表已确认诊断。`)
      }
      const activePacks = parsedPacks.data.packs.filter(
        entry => entry.activationStatus === 'active'
          && entry.exited !== true
          && entry.manualOverride !== 'disabled',
      )
      if (activePacks.length > 0) {
        const labels = activePacks.map(entry => {
          const stage = entry.stages.find(s => s.id === entry.currentStageId)
          return stage ? `${entry.titleZh}（${stage.titleZh}）` : entry.titleZh
        })
        lines.push(`- 活跃专病包：${labels.join('、')}`)
      }
    }
  }

  if (scoresRes.status === 'fulfilled') {
    const parsedScores = ambientClinicalScoreProjectionSchema.safeParse(scoresRes.value)
    if (parsedScores.success) {
      const completeScores = parsedScores.data.scores.filter(
        item => item.status === 'complete'
          && typeof item.titleZh === 'string'
          && typeof item.value === 'number',
      ).slice(0, 4)
      for (const score of completeScores) {
        const rounded = Number.isInteger(score.value!) ? String(score.value!) : score.value!.toFixed(1)
        const valueText = `${rounded} ${score.unit ?? ''}`.trim()
        const tierSuffix = score.tierLabelZh ? `（${score.tierLabelZh}）` : ''
        lines.push(`- 确定性评分：${score.titleZh} ${valueText}${tierSuffix}`)
      }
    }
  }

  if (promptsRes.status === 'fulfilled') {
    const parsedPrompts = ambientClinicalPromptProjectionSchema.safeParse(promptsRes.value)
    if (parsedPrompts.success) {
      const activeCards = parsedPrompts.data.cards
        .filter(card => card.status === 'active')
        .slice(0, 3)
      const seenVerifiedCatalogIds = new Set<string>()
      const extraVerifiedSuggestions: string[] = []
      for (const card of activeCards) {
        const pendingRuleOuts = card.ruleOutItems
          .filter(item => item.status === 'not-ordered')
          .map((item) => {
            const hasVerifiedService = item.catalogItemId !== undefined
              && item.catalogItemId !== null
              && item.reviewedService !== undefined
              && item.reviewedService !== null
            if (hasVerifiedService) {
              seenVerifiedCatalogIds.add(item.catalogItemId!)
              return `${item.labelZh}[${item.catalogItemKind ?? 'investigation'}:catalogItemId=${item.catalogItemId},可开]`
            }
            if (item.catalogItemId) {
              return `${item.labelZh}[当前目录暂不可开]`
            }
            return item.labelZh
          })
        if (pendingRuleOuts.length > 0) {
          lines.push(`- 专病排雷未开项（${card.summary}）：${pendingRuleOuts.join('、')}`)
        } else {
          lines.push(`- 专病提示：${card.summary}`)
        }
        for (const sug of card.suggestions) {
          if (
            sug.catalogItemId
            && sug.reviewedService !== undefined
            && sug.reviewedService !== null
            && !seenVerifiedCatalogIds.has(sug.catalogItemId)
            && extraVerifiedSuggestions.length < 6
          ) {
            seenVerifiedCatalogIds.add(sug.catalogItemId)
            extraVerifiedSuggestions.push(
              `${sug.labelZh}[${sug.catalogItemKind ?? sug.actionKind ?? 'order'}:catalogItemId=${sug.catalogItemId},可开]`,
            )
          }
        }
      }
      if (extraVerifiedSuggestions.length > 0) {
        lines.push(`- 专病预解析可开目录项（可直接复用 catalogItemId）：${extraVerifiedSuggestions.join('、')}`)
      }
    }
  }

  return { lines, preloadConceptCodes, preloadSourceRevision }
}

export async function fetchAmbientSpecialtySummaryLines(
  conversationId: number,
  caseId: string,
  executeHisOperation: AmbientHisOperationExecutor,
): Promise<string[]> {
  return (await fetchAmbientSpecialtyContext(conversationId, caseId, executeHisOperation)).lines
}
