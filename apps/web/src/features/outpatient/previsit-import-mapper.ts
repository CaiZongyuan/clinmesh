import { create } from 'zustand'
import { z } from 'zod'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import { formatFactSubject, formatVisitFactLabel } from './previsit-handoff-format.ts'

export const PREVISIT_IMPORTABLE_FIELDS = [
  'chiefComplaint',
  'historyOfPresentIllness',
  'priorMedicalHistory',
  'allergyHistory',
  'familyHistory',
  'menstrualHistory',
  'obstetricHistory',
] as const

export type PrevisitImportableField = (typeof PREVISIT_IMPORTABLE_FIELDS)[number]

export const DEFAULT_EMPTY_PRIOR_HISTORY = '系统未记录既往病史。'

export const PREVISIT_FIELD_LABELS_ZH: Readonly<Record<PrevisitImportableField, string>> = {
  chiefComplaint: '主诉',
  historyOfPresentIllness: '现病史',
  priorMedicalHistory: '既往史',
  allergyHistory: '过敏史',
  familyHistory: '家族史',
  menstrualHistory: '月经史',
  obstetricHistory: '孕产史',
}

export const PREVISIT_FIELD_LABELS_EN: Readonly<Record<PrevisitImportableField, string>> = {
  chiefComplaint: 'Chief complaint',
  historyOfPresentIllness: 'Present illness',
  priorMedicalHistory: 'Prior medical history',
  allergyHistory: 'Allergy history',
  familyHistory: 'Family history',
  menstrualHistory: 'Menstrual history',
  obstetricHistory: 'Obstetric history',
}

export interface PrevisitFieldCitation {
  readonly kind: 'message' | 'fact'
  readonly quote: string
  readonly turn?: number | undefined
  readonly at?: string | undefined
  readonly label?: string | undefined
}

export interface PrevisitImportFieldDraft {
  readonly field: PrevisitImportableField
  readonly label: string
  readonly value: string
  readonly citations: readonly PrevisitFieldCitation[]
  readonly factIds: readonly string[]
}

export interface PrevisitFieldCurrentState {
  readonly currentValue: string
  readonly protectedByDefault: boolean
  readonly reasonLabel?: string | undefined
}

export interface PrevisitImportedFieldRecord {
  readonly field: PrevisitImportableField
  readonly previousValue: string
  readonly hadServerValue: boolean
  readonly importedValue: string
  readonly citations: readonly PrevisitFieldCitation[]
}

export interface PrevisitImportBatch {
  readonly batchId: string
  readonly caseId: string
  readonly scopeKey: string
  readonly handoffKey: string
  readonly importedAt: string
  readonly fields: Readonly<Partial<Record<PrevisitImportableField, PrevisitImportedFieldRecord>>>
  readonly importedFields: readonly PrevisitImportableField[]
  readonly skippedFields: readonly PrevisitImportableField[]
  readonly revertedAt?: string | undefined
}

export interface PrevisitImportActionFeedback {
  readonly kind: 'imported' | 'reverted'
  readonly batchId: string
  readonly scopeKey?: string | undefined
  readonly importedFields?: readonly PrevisitImportableField[] | undefined
  readonly skippedFields?: readonly PrevisitImportableField[] | undefined
  readonly revertedFields?: readonly PrevisitImportableField[] | undefined
  readonly preservedEditedFields?: readonly PrevisitImportableField[] | undefined
}

export interface PrevisitRecordEditorBridge {
  readonly caseId: string
  readonly canImport: boolean
  readonly isSigned: boolean
  readonly signedRevisionNumber?: number | undefined
  readonly hasDoctorNoteContent: boolean
  readonly currentValues: Readonly<Record<PrevisitImportableField, string>>
  readonly fieldStates: Readonly<Record<PrevisitImportableField, PrevisitFieldCurrentState>>
  readonly applyImport: (input: {
    readonly drafts: readonly PrevisitImportFieldDraft[]
    readonly selectedFields: readonly PrevisitImportableField[]
    readonly handoffKey: string
    readonly scopeKey: string
  }) => Promise<PrevisitImportBatch>
  readonly revertImport: (batchId?: string) => Promise<PrevisitImportActionFeedback>
}

export function isMenstrualConcept(fact: Pick<VisitFact, 'concept' | 'conceptName'>): boolean {
  return /(?:menstru|menses|menopause)/i.test(fact.concept)
    || /(?:月经|经期|绝经|闭经)/.test(fact.conceptName ?? '')
}

export function isObstetricConcept(fact: Pick<VisitFact, 'concept' | 'conceptName'>): boolean {
  return /(?:obstetric|pregnan|gestation|parity)/i.test(fact.concept)
    || /(?:孕产|妊娠|怀孕|分娩|流产|哺乳)/.test(fact.conceptName ?? '')
}

function collectFactCitations(
  facts: readonly VisitFact[],
  messages: PrevisitHandoff['messages'],
): PrevisitFieldCitation[] {
  const byKey = new Map<string, PrevisitFieldCitation>()
  for (const fact of facts) {
    for (const source of fact.sources) {
      if (source.kind !== 'patient') continue
      const quote = source.quote.trim()
      if (!quote) continue
      const matchedMessage = messages.find(
        msg => msg.sessionId === source.sessionId && msg.turn === source.turn,
      )
      const key = `${source.sessionId}:${source.turn}:${quote}`
      if (!byKey.has(key)) {
        byKey.set(key, {
          kind: 'fact',
          quote,
          turn: source.turn,
          ...(matchedMessage?.at ? { at: matchedMessage.at } : {}),
          ...(fact.conceptName ? { label: fact.conceptName } : {}),
        })
      }
    }
  }
  return [...byKey.values()]
}

function collectMessageCitations(
  messages: PrevisitHandoff['messages'],
  targetQuote?: string,
): PrevisitFieldCitation[] {
  if (targetQuote) {
    const matched = messages.find(msg => msg.text.includes(targetQuote))
    if (matched) {
      return [{ kind: 'message', quote: targetQuote, turn: matched.turn, at: matched.at }]
    }
  }
  return messages.slice(0, 3).map(msg => ({
    kind: 'message' as const,
    quote: msg.text,
    turn: msg.turn,
    at: msg.at,
  }))
}

function joinPresentAndAbsent(
  presentLabels: readonly string[],
  absentLabels: readonly string[],
  zh: boolean,
): string {
  const parts: string[] = []
  if (presentLabels.length > 0) {
    parts.push(zh ? `患者自述：${presentLabels.join('、')}` : `Reported: ${presentLabels.join(', ')}`)
  }
  if (absentLabels.length > 0) {
    parts.push(zh ? `否认：${absentLabels.join('、')}` : `Denied: ${absentLabels.join(', ')}`)
  }
  return parts.join(zh ? '；' : '; ')
}

/**
 * 将诊前交接事实与摘要映射为严格 7 项白名单导入草稿。
 * - 仅允许主诉、现病史、既往史、过敏史、家族史、月经史、孕产史；
 * - 每项必须附带可追溯患者原话出处，缺证据留空；
 * - 绝不把 unknown（含 declined 拒答）/ not-asked 编造为阴性症状；
 * - 不自动混入 unorganizedMessages 与交接后 supplements。
 */
export function buildPrevisitImportDrafts(input: {
  readonly handoff: PrevisitHandoff | undefined
  readonly liveFacts?: readonly VisitFact[] | undefined
  readonly zh: boolean
}): PrevisitImportFieldDraft[] {
  const { handoff, liveFacts, zh } = input
  if (!handoff || handoff.degraded === true) return []
  if (!handoff.organized && !(handoff.unorganizedMessages?.length)) return []

  const labels = zh ? PREVISIT_FIELD_LABELS_ZH : PREVISIT_FIELD_LABELS_EN
  const patientSubject: VisitFact['subject'] = handoff.speakingFor ?? 'self'
  const sourceFacts = (liveFacts && liveFacts.length > 0 ? liveFacts : handoff.visitFacts.facts)
    .filter(fact => fact.sources.some(src => src.kind === 'patient' && src.quote.trim().length > 0))
  const previsitMessages = handoff.messages
  const isEvidenceCertain = (fact: VisitFact) => fact.status === 'present' || fact.status === 'absent'
  const isPatientFact = (fact: VisitFact) => fact.subject === patientSubject
  const isRelativeFact = (fact: VisitFact) => fact.subject !== patientSubject

  const drafts: PrevisitImportFieldDraft[] = []
  const pushDraft = (
    field: PrevisitImportableField,
    value: string,
    citations: readonly PrevisitFieldCitation[],
    factIds: readonly string[],
  ) => {
    const trimmed = value.trim()
    if (!trimmed || citations.length === 0) return
    drafts.push({
      field,
      label: labels[field],
      value: trimmed,
      citations,
      factIds,
    })
  }

  // 1. chiefComplaint
  const chiefComplaint = handoff.chiefComplaint?.trim()
  if (chiefComplaint) {
    const symptomFacts = sourceFacts.filter(
      fact => isPatientFact(fact) && fact.status === 'present' && fact.concept.startsWith('symptom.'),
    )
    const citations = symptomFacts.length > 0
      ? collectFactCitations(symptomFacts, previsitMessages)
      : collectMessageCitations(previsitMessages)
    pushDraft('chiefComplaint', chiefComplaint, citations, symptomFacts.map(f => f.factId))
  }

  // 2. historyOfPresentIllness
  const symptomFactsCertain = sourceFacts.filter(
    fact => isPatientFact(fact) && isEvidenceCertain(fact) && fact.concept.startsWith('symptom.'),
  )
  const summaryText = handoff.summary?.trim()
  if (summaryText) {
    const citations = symptomFactsCertain.length > 0
      ? collectFactCitations(symptomFactsCertain, previsitMessages)
      : collectMessageCitations(previsitMessages)
    pushDraft('historyOfPresentIllness', summaryText, citations, symptomFactsCertain.map(f => f.factId))
  } else if (symptomFactsCertain.length > 0) {
    const presentLabels = symptomFactsCertain.filter(f => f.status === 'present').map(f => formatVisitFactLabel(f, zh))
    const absentLabels = symptomFactsCertain.filter(f => f.status === 'absent').map(f => formatVisitFactLabel(f, zh))
    pushDraft(
      'historyOfPresentIllness',
      joinPresentAndAbsent(presentLabels, absentLabels, zh),
      collectFactCitations(symptomFactsCertain, previsitMessages),
      symptomFactsCertain.map(f => f.factId),
    )
  }

  // 3. priorMedicalHistory (excludes menstrual & obstetric)
  const priorFacts = sourceFacts.filter(fact => {
    if (!isPatientFact(fact) || !isEvidenceCertain(fact)) return false
    if (isMenstrualConcept(fact) || isObstetricConcept(fact)) return false
    return (
      fact.concept.startsWith('history.')
      || fact.concept.startsWith('procedure.')
      || fact.concept.startsWith('med.')
      || fact.concept.startsWith('behavior.')
    )
  })
  if (priorFacts.length > 0) {
    const presentLabels = priorFacts.filter(f => f.status === 'present').map(f => formatVisitFactLabel(f, zh))
    const absentLabels = priorFacts.filter(f => f.status === 'absent').map(f => formatVisitFactLabel(f, zh))
    pushDraft(
      'priorMedicalHistory',
      joinPresentAndAbsent(presentLabels, absentLabels, zh),
      collectFactCitations(priorFacts, previsitMessages),
      priorFacts.map(f => f.factId),
    )
  }

  // 4. allergyHistory (unknown/declined strictly omitted)
  const allergyFacts = sourceFacts.filter(
    fact => isPatientFact(fact) && isEvidenceCertain(fact) && fact.concept.startsWith('allergy.'),
  )
  if (allergyFacts.length > 0) {
    const presentLabels = allergyFacts.filter(f => f.status === 'present').map(f => formatVisitFactLabel(f, zh))
    const absentLabels = allergyFacts.filter(f => f.status === 'absent').map(f => formatVisitFactLabel(f, zh))
    pushDraft(
      'allergyHistory',
      joinPresentAndAbsent(presentLabels, absentLabels, zh),
      collectFactCitations(allergyFacts, previsitMessages),
      allergyFacts.map(f => f.factId),
    )
  }

  // 5. familyHistory
  const familyFacts = sourceFacts.filter(
    fact => isRelativeFact(fact) && isEvidenceCertain(fact),
  )
  if (familyFacts.length > 0) {
    const familyText = familyFacts.map(fact => {
      const subjectLabel = formatFactSubject(fact.subject, zh)
      const factLabel = formatVisitFactLabel(fact, zh)
      if (fact.status === 'absent') {
        return zh ? `${subjectLabel}否认${factLabel}` : `${subjectLabel} denies ${factLabel}`
      }
      return zh ? `${subjectLabel}${factLabel}` : `${subjectLabel}: ${factLabel}`
    }).join(zh ? '；' : '; ')
    pushDraft(
      'familyHistory',
      familyText,
      collectFactCitations(familyFacts, previsitMessages),
      familyFacts.map(f => f.factId),
    )
  }

  // 6. menstrualHistory
  const menstrualFacts = sourceFacts.filter(
    fact => isPatientFact(fact) && isEvidenceCertain(fact) && isMenstrualConcept(fact),
  )
  if (menstrualFacts.length > 0) {
    const presentLabels = menstrualFacts.filter(f => f.status === 'present').map(f => formatVisitFactLabel(f, zh))
    const absentLabels = menstrualFacts.filter(f => f.status === 'absent').map(f => formatVisitFactLabel(f, zh))
    pushDraft(
      'menstrualHistory',
      joinPresentAndAbsent(presentLabels, absentLabels, zh),
      collectFactCitations(menstrualFacts, previsitMessages),
      menstrualFacts.map(f => f.factId),
    )
  }

  // 7. obstetricHistory
  const obstetricFacts = sourceFacts.filter(
    fact => isPatientFact(fact) && isEvidenceCertain(fact) && isObstetricConcept(fact),
  )
  if (obstetricFacts.length > 0) {
    const presentLabels = obstetricFacts.filter(f => f.status === 'present').map(f => formatVisitFactLabel(f, zh))
    const absentLabels = obstetricFacts.filter(f => f.status === 'absent').map(f => formatVisitFactLabel(f, zh))
    pushDraft(
      'obstetricHistory',
      joinPresentAndAbsent(presentLabels, absentLabels, zh),
      collectFactCitations(obstetricFacts, previsitMessages),
      obstetricFacts.map(f => f.factId),
    )
  }

  return drafts
}

export interface ComputedRevertOperation {
  readonly field: PrevisitImportableField
  readonly kind: 'set' | 'clear'
  readonly restoreValue: string
}

export interface PrevisitImportRevertComputation {
  readonly revertedFields: readonly PrevisitImportableField[]
  readonly preservedEditedFields: readonly PrevisitImportableField[]
  readonly operations: readonly ComputedRevertOperation[]
  readonly restoredValues: Partial<Record<PrevisitImportableField, string>>
}

/**
 * 撤回导入批次：仅恢复当前值仍与导入值完全一致的字段；
 * 凡医生后续手工修改过的字段全部保留医生修改。
 */
export function computePrevisitImportRevert(input: {
  readonly batch: PrevisitImportBatch
  readonly currentValues: Readonly<Partial<Record<PrevisitImportableField, string | undefined>>>
  readonly baseValues: Readonly<Partial<Record<PrevisitImportableField, string | undefined>>>
}): PrevisitImportRevertComputation {
  const revertedFields: PrevisitImportableField[] = []
  const preservedEditedFields: PrevisitImportableField[] = []
  const operations: ComputedRevertOperation[] = []
  const restoredValues: Partial<Record<PrevisitImportableField, string>> = {}

  for (const field of PREVISIT_IMPORTABLE_FIELDS) {
    const record = input.batch.fields[field]
    if (!record) continue
    const currentValue = input.currentValues[field] ?? ''
    if (currentValue !== record.importedValue) {
      preservedEditedFields.push(field)
      continue
    }
    const baseValue = input.baseValues[field] ?? ''
    const shouldClear = (!record.hadServerValue && record.previousValue === baseValue)
      || record.previousValue.trim() === ''
    revertedFields.push(field)
    restoredValues[field] = record.previousValue
    operations.push({
      field,
      kind: shouldClear ? 'clear' : 'set',
      restoreValue: record.previousValue,
    })
  }

  return {
    revertedFields,
    preservedEditedFields,
    operations,
    restoredValues,
  }
}

export function computeImportedFieldWriteValue(
  field: PrevisitImportableField,
  currentValue: string,
  incomingValue: string,
): string {
  const incoming = incomingValue.trim()
  const existing = currentValue.trim()
  if (
    field === 'priorMedicalHistory'
    && existing.length > 0
    && existing !== DEFAULT_EMPTY_PRIOR_HISTORY
    && !existing.includes(incoming)
  ) {
    return `${existing}\n${incoming}`
  }
  return incoming
}

// ── Client View / Session Coordination Store (Non-Server State) ─────────────

const AUTO_PROMPT_STORAGE_KEY = 'clinmesh.previsit-import-auto-prompt:v1'
const BATCHES_STORAGE_KEY = 'clinmesh.previsit-import-batches:v1'
let storageSyncDisabled = false

const previsitImportableFieldSchema = z.enum(PREVISIT_IMPORTABLE_FIELDS)
const previsitFieldCitationSchema = z.object({
  kind: z.enum(['message', 'fact']),
  quote: z.string(),
  turn: z.number().optional(),
  at: z.string().optional(),
  label: z.string().optional(),
})
const previsitImportedFieldRecordSchema = z.object({
  field: previsitImportableFieldSchema,
  previousValue: z.string(),
  hadServerValue: z.boolean(),
  importedValue: z.string(),
  citations: z.array(previsitFieldCitationSchema),
})
const previsitImportBatchSchema = z.object({
  batchId: z.string(),
  caseId: z.string(),
  scopeKey: z.string(),
  handoffKey: z.string(),
  importedAt: z.string(),
  fields: z.record(z.string(), previsitImportedFieldRecordSchema).transform(record => {
    const out: Partial<Record<PrevisitImportableField, PrevisitImportedFieldRecord>> = {}
    for (const field of PREVISIT_IMPORTABLE_FIELDS) {
      const entry = record[field]
      if (entry) out[field] = entry
    }
    return out
  }),
  importedFields: z.array(previsitImportableFieldSchema),
  skippedFields: z.array(previsitImportableFieldSchema),
  revertedAt: z.string().optional(),
})
const autoPromptedStorageSchema = z.record(z.string(), z.unknown())
const batchesStorageSchema = z.record(z.string(), z.unknown())

function readStorageJson<T>(key: string, schema: z.ZodType<T>, fallback: T): T {
  if (storageSyncDisabled || typeof window === 'undefined') return fallback
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return fallback
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : fallback
  } catch {
    storageSyncDisabled = true
    return fallback
  }
}

function writeStorageJson(key: string, value: unknown): void {
  if (storageSyncDisabled || typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    storageSyncDisabled = true
  }
}

function removeStorageKey(key: string): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(key)
  } catch {
    // Storage failures must not interrupt sign-out cleanup.
  }
}

function loadAutoPrompted(): Record<string, true> {
  const data = readStorageJson(AUTO_PROMPT_STORAGE_KEY, autoPromptedStorageSchema, {})
  const next: Record<string, true> = {}
  for (const [k, v] of Object.entries(data)) {
    if (v === true) next[k] = true
  }
  return next
}

function loadBatches(): Record<string, PrevisitImportBatch[]> {
  const data = readStorageJson(BATCHES_STORAGE_KEY, batchesStorageSchema, {})
  const next: Record<string, PrevisitImportBatch[]> = {}
  for (const [k, v] of Object.entries(data)) {
    const parsedList = z.array(previsitImportBatchSchema).safeParse(v)
    if (parsedList.success) next[k] = parsedList.data
  }
  return next
}

interface PrevisitImportStoreState {
  readonly bridges: Readonly<Record<string, PrevisitRecordEditorBridge>>
  readonly autoPrompted: Readonly<Record<string, true>>
  readonly batchesByCase: Readonly<Record<string, readonly PrevisitImportBatch[]>>
  readonly feedbackByCase: Readonly<Record<string, PrevisitImportActionFeedback>>
  readonly registerEditorBridge: (caseId: string, bridge: PrevisitRecordEditorBridge) => void
  readonly unregisterEditorBridge: (caseId: string, bridge: PrevisitRecordEditorBridge) => void
  readonly hasAutoPrompted: (promptKey: string) => boolean
  readonly markAutoPrompted: (promptKey: string) => void
  readonly recordImportBatch: (
    caseId: string,
    batch: PrevisitImportBatch,
    feedback: PrevisitImportActionFeedback,
  ) => void
  readonly markBatchReverted: (
    caseId: string,
    batchId: string,
    feedback: PrevisitImportActionFeedback,
  ) => void
  readonly setFeedback: (caseId: string, feedback: PrevisitImportActionFeedback | undefined) => void
  readonly resetAll: () => void
}

export const usePrevisitImportStore = create<PrevisitImportStoreState>((set, get) => ({
  bridges: {},
  autoPrompted: loadAutoPrompted(),
  batchesByCase: loadBatches(),
  feedbackByCase: {},

  registerEditorBridge: (caseId, bridge) => {
    set(state => (state.bridges[caseId] === bridge ? state : {
      bridges: { ...state.bridges, [caseId]: bridge },
    }))
  },

  unregisterEditorBridge: (caseId, bridge) => {
    set(state => {
      if (state.bridges[caseId] !== bridge) return state
      const next = { ...state.bridges }
      delete next[caseId]
      return { bridges: next }
    })
  },

  hasAutoPrompted: (promptKey) => Boolean(get().autoPrompted[promptKey]),

  markAutoPrompted: (promptKey) => {
    set(state => {
      if (state.autoPrompted[promptKey]) return state
      const next: Record<string, true> = { ...state.autoPrompted, [promptKey]: true }
      writeStorageJson(AUTO_PROMPT_STORAGE_KEY, next)
      return { autoPrompted: next }
    })
  },

  recordImportBatch: (caseId, batch, feedback) => {
    set(state => {
      const existing = state.batchesByCase[caseId] ?? []
      const nextBatches = {
        ...state.batchesByCase,
        [caseId]: [...existing, batch],
      }
      writeStorageJson(BATCHES_STORAGE_KEY, nextBatches)
      return {
        batchesByCase: nextBatches,
        feedbackByCase: { ...state.feedbackByCase, [caseId]: feedback },
      }
    })
  },

  markBatchReverted: (caseId, batchId, feedback) => {
    set(state => {
      const existing = state.batchesByCase[caseId] ?? []
      const revertedAt = new Date().toISOString()
      const nextBatches = {
        ...state.batchesByCase,
        [caseId]: existing.map(item => (item.batchId === batchId ? { ...item, revertedAt } : item)),
      }
      writeStorageJson(BATCHES_STORAGE_KEY, nextBatches)
      return {
        batchesByCase: nextBatches,
        feedbackByCase: { ...state.feedbackByCase, [caseId]: feedback },
      }
    })
  },

  setFeedback: (caseId, feedback) => {
    set(state => {
      const next = { ...state.feedbackByCase }
      if (feedback === undefined) delete next[caseId]
      else next[caseId] = feedback
      return { feedbackByCase: next }
    })
  },

  resetAll: () => {
    storageSyncDisabled = false
    removeStorageKey(AUTO_PROMPT_STORAGE_KEY)
    removeStorageKey(BATCHES_STORAGE_KEY)
    set({
      bridges: {},
      autoPrompted: {},
      batchesByCase: {},
      feedbackByCase: {},
    })
  },
}))

registerSignOutCleanup(() => {
  usePrevisitImportStore.getState().resetAll()
})

export function filterImportBatchesByScope(
  batches: readonly PrevisitImportBatch[] | undefined,
  scopeKey?: string | undefined,
): readonly PrevisitImportBatch[] | undefined {
  if (!batches?.length || !scopeKey) return batches
  return batches.filter(item => item.scopeKey === scopeKey)
}

export function getLatestActiveImportBatch(
  batches: readonly PrevisitImportBatch[] | undefined,
  scopeKey?: string | undefined,
): PrevisitImportBatch | undefined {
  const scoped = filterImportBatchesByScope(batches, scopeKey)
  if (!scoped?.length) return undefined
  return scoped.findLast(item => !item.revertedAt && item.importedFields.length > 0)
}

export function getLatestSignedImportFields(
  batches: readonly PrevisitImportBatch[] | undefined,
  scopeKey?: string | undefined,
): Set<PrevisitImportableField> {
  const fields = new Set<PrevisitImportableField>()
  for (const batch of filterImportBatchesByScope(batches, scopeKey) ?? []) {
    if (batch.revertedAt) continue
    for (const field of batch.importedFields) {
      fields.add(field)
    }
  }
  return fields
}

export function resetPrevisitImportStoreForTest(): void {
  usePrevisitImportStore.getState().resetAll()
}
