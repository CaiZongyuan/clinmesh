import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  documentReceiptSchema,
  documentRecognitionResponseSchema,
  patientDocumentsSchema,
  recognitionSchema,
  type DocumentRecognition,
  type PrevisitRecord,
  type PrevisitRegistrationContext,
  type PrevisitTrialProfile,
} from '@clinmesh/contracts/patient-channel'
import {
  previsitAcceptedUtteranceSchema,
  previsitOrganizationSchema,
  previsitReceiptSchema,
  previsitSupplementSchema,
  previsitSuspectedRiskSchema,
  previsitTaskViewSchema,
  type PrevisitAcceptedUtterance,
  type PrevisitSupplement,
  type PrevisitSuspectedRisk,
  type PrevisitTaskView,
} from '@clinmesh/contracts/previsit-task'
import { maxPatientDocumentBytes } from '@clinmesh/contracts/runtime-assembly'
import {
  latestVisitFacts,
  visitFactsSchema,
  visitFactWriteSchema,
  type VisitFacts,
  type VisitFactWrite,
} from '@clinmesh/contracts/visit-facts'
import {
  CommandConflictError,
  createPortToken,
  type KernelModelExecutionPort,
  type PrevisitMultiStepProgressEvent,
} from '../../../kernel/index.ts'
import {
  InvalidVisitFactSource,
  type DiseasePackDeclarationReadPort,
  type DocumentRecognizer,
} from '../../clinical-evidence/ports.ts'
import {
  IdentityError,
  type PatientChannelPort,
  type PatientChannelSession,
  type TrialDocumentRequest,
} from '../../identity/ports.ts'
import { emptyProcessing, processingSchema, rejectSchema, type TurnProcessing } from '../diagnostics.ts'
import { fallbackReasonSchema, type FallbackReason } from '../fallback.ts'
import { knowledge } from '../knowledge.ts'
import { suggestMultiStep } from '../multi-step.ts'
import type { PrevisitTopicTracking } from '../skills.ts'
import { openingReply, rawTurn, suggest, type Suggestion, type TurnContext } from '../turn.ts'

const ALLOWED_TRIAL_MEDIA_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
])

const trialContentSchema = previsitTaskViewSchema.pick({
  opening: true,
  messages: true,
  registration: true,
  turns: true,
}).extend({
  organized: z.boolean().optional(),
  processing: z.array(z.strictObject({ turn: z.int().nonnegative(), stats: processingSchema })).optional(),
  fallbacks: z.array(z.strictObject({ turn: z.int().nonnegative(), reason: fallbackReasonSchema })).optional(),
  collections: z.array(z.string()).optional(),
  tracking: z.unknown().optional(),
  suspectedRisks: z.array(previsitSuspectedRiskSchema).max(32).optional(),
  organization: previsitOrganizationSchema.extend({
    chiefComplaint: z.string().min(1).max(240).optional(),
  }).optional(),
})

type TrialContent = z.infer<typeof trialContentSchema>

interface EphemeralAttachmentRecord {
  readonly documentId: string
  version: number
  status: 'pending' | 'archived'
  readonly mediaType: string
  readonly sizeBytes: number
  readonly bytesHash: string
  bytes: Uint8Array
  readonly uploadedAt: string
  readonly clueId?: string | undefined
  recognition?: DocumentRecognition | undefined
}

interface IdempotencyReceiptEntry {
  readonly inputHash: string
  readonly view: PrevisitTaskView
}

interface PendingSuggestEntry {
  readonly revision: number
  readonly text: string
  readonly sessionId: string
  readonly opening: boolean
  readonly controller: AbortController
  readonly progressListeners: Set<(event: PrevisitMultiStepProgressEvent) => void>
  readonly previewListeners: Set<(text: string) => void>
  readonly result: Promise<Suggestion>
}

interface EphemeralTaskRecord {
  readonly sessionId: string
  readonly scopeId: string
  readonly patientId: string
  readonly slotNumber: number
  readonly maxSlots: number
  readonly profile: PrevisitTrialProfile
  readonly departmentId: string
  readonly departmentCode: string
  readonly departmentNameZh: string
  readonly visitDate: string
  readonly createdAt: string
  updatedAt: string
  revision: number
  content: TrialContent
  visitFacts: VisitFacts
  receipt?: (z.infer<typeof previsitReceiptSchema> & { factsVersion: number }) | undefined
  tracking?: PrevisitTopicTracking | undefined
  pendingUtterances: PrevisitAcceptedUtterance[]
  unorganizedUtterances: PrevisitAcceptedUtterance[]
  supplements: PrevisitSupplement[]
  readonly attachments: Map<string, EphemeralAttachmentRecord>
  readonly attachmentByKey: Map<string, { readonly bytesHash: string; readonly documentId: string }>
  readonly idempotencyReceipts: Map<string, IdempotencyReceiptEntry>
  readonly waiters: Set<() => void>
  activeSuggest?: PendingSuggestEntry | undefined
}

export interface EphemeralTrialAttachmentSummary {
  readonly documentId: string
  readonly version: number
  readonly status: 'pending' | 'archived'
  readonly mediaType: string
  readonly sizeBytes: number
  readonly uploadedAt: string
  readonly clueId?: string | undefined
}

export interface PrevisitTrialMonitorSnapshot {
  readonly sessionId: string
  readonly scopeId: string
  readonly patientId: string
  readonly slotNumber: number
  readonly maxSlots: number
  readonly profile: PrevisitTrialProfile
  readonly departmentId: string
  readonly departmentNameZh: string
  readonly visitDate: string
  readonly status: 'active' | 'submitted'
  readonly revision: number
  readonly rounds: number
  readonly organized: boolean
  readonly factsVersion: number
  readonly factCount: number
  readonly clueCount: number
  readonly attachmentCount: number
  readonly attachments: readonly EphemeralTrialAttachmentSummary[]
  readonly pendingMessageCount: number
  readonly supplementCount: number
  readonly lastReply?: string | undefined
  readonly chiefComplaint?: string | undefined
  readonly summary?: string | undefined
  readonly suspectedRisks: readonly PrevisitSuspectedRisk[]
  readonly fallbacks?: readonly { readonly turn: number; readonly reason: FallbackReason }[] | undefined
  readonly processing?: readonly { readonly turn: number; readonly stats: TurnProcessing }[] | undefined
  readonly recognizedRecordLabels?: readonly string[] | undefined
  readonly createdAt: string
  readonly updatedAt: string
  readonly view: PrevisitTaskView
}

export interface PrevisitTrialMonitorPort {
  listMonitorSnapshots(): readonly PrevisitTrialMonitorSnapshot[]
  getMonitorSnapshot(sessionId: string): PrevisitTrialMonitorSnapshot | undefined
  listAttachments(sessionId: string): readonly EphemeralTrialAttachmentSummary[]
  hasSession(sessionId: string): boolean
  attachDocumentRecognizer?(recognizer: DocumentRecognizer | undefined): void
}

export const PREVISIT_TRIAL_MONITOR_PORT = createPortToken<PrevisitTrialMonitorPort>(
  'previsit.trial-monitor',
  {
    owner: 'previsit',
    description: 'Read-only in-memory monitor snapshot access for isolated trial previsit sessions',
  },
)

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function jsonNoStore(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

function trialErrorJson(code: string, message: string, status: number): Response {
  return jsonNoStore({
    error: {
      code,
      correlationId: randomUUID(),
      message,
    },
  }, status)
}

function recordProcessing(content: TrialContent, turn: number, suggestion?: Suggestion): TurnProcessing {
  const stats = suggestion?.processing ? processingSchema.parse(suggestion.processing) : emptyProcessing()
  if (turn === 0 && suggestion?.output?.changes.length) stats.rejected.push('opening')
  content.processing ??= []
  content.processing.push({ turn, stats })
  return stats
}

function recordFallback(content: TrialContent, turn: number, suggestion?: Suggestion): void {
  const reason: FallbackReason = fallbackReasonSchema.parse(
    suggestion?.fallbackReason ?? { category: 'unconfigured' },
  )
  content.fallbacks ??= []
  content.fallbacks.push({ turn, reason })
}

function organizationState(content: TrialContent) {
  const speakingFor = content.turns.findLast(turn => turn.speakingFor)?.speakingFor
  return { organized: content.organized ?? false, ...(speakingFor ? { speakingFor } : {}) }
}

function applyVisitFactWrite(
  record: EphemeralTaskRecord,
  write: VisitFactWrite,
): VisitFacts {
  const current = record.visitFacts
  if (write.expectedVersion !== current.version) {
    throw new CommandConflictError('就诊事实版本已变化')
  }
  const resolveMessageText = (source: VisitFactWrite['changes'][number]['sources'][number]) => {
    if (source.kind !== 'patient') return undefined
    const matched = record.content.messages.find(
      item => item.sessionId === source.sessionId && item.turn === source.turn,
    )
    return matched?.text
  }
  const nextVersion = current.version + 1
  const existingById = new Map(current.facts.map(fact => [fact.factId, fact]))
  const updatedFacts = write.changes.map(change => {
    for (const source of change.sources) {
      const text = resolveMessageText(source)
      if (!text || !text.includes(source.quote)) {
        throw new InvalidVisitFactSource('就诊事实出处不符')
      }
    }
    const previous = change.factId ? existingById.get(change.factId) : undefined
    const factId = previous?.factId ?? change.factId ?? randomUUID()
    const revisions = previous
      ? [
          ...previous.revisions,
          {
            previousVersion: previous.version,
            version: nextVersion,
            source: change.sources.at(-1)!,
          },
        ]
      : []
    return {
      ...change,
      factId,
      version: nextVersion,
      revisions,
    }
  })
  const nextClues = write.clues
    ? write.clues.map(clue => {
        const text = resolveMessageText(clue.source)
        if (!text || !text.includes(clue.source.quote)) {
          throw new InvalidVisitFactSource('资料线索出处不符')
        }
        return {
          ...clue,
          clueId: clue.clueId ?? randomUUID(),
        }
      })
    : current.clues
  return visitFactsSchema.parse({
    version: nextVersion,
    facts: latestVisitFacts([...current.facts, ...updatedFacts]),
    clues: nextClues,
  })
}

async function readLimitedBytes(request: Request, limit: number): Promise<Uint8Array | 'too-large'> {
  const lengthHeader = request.headers.get('content-length')
  if (lengthHeader !== null && Number(lengthHeader) > limit) return 'too-large'
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    total += chunk.value.byteLength
    if (total > limit) {
      await reader.cancel()
      return 'too-large'
    }
    chunks.push(chunk.value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export class EphemeralPrevisitTaskStore implements PrevisitTrialMonitorPort {
  readonly #tasks = new Map<string, EphemeralTaskRecord>()
  readonly #voiceAllowed: () => boolean
  #recognizer?: DocumentRecognizer | undefined

  constructor(
    private readonly declarations: DiseasePackDeclarationReadPort,
    private readonly runtime: () => KernelModelExecutionPort | undefined,
    private readonly channel: PatientChannelPort,
    options?: { readonly voiceAllowed?: (() => boolean) | undefined },
  ) {
    this.#voiceAllowed = options?.voiceAllowed ?? (() => true)
  }

  attachDocumentRecognizer(recognizer: DocumentRecognizer | undefined): void {
    this.#recognizer = recognizer
  }

  #findEarlierDuplicateId(record: EphemeralTaskRecord, bytesHash: string, beforeDocumentId: string): string | undefined {
    for (const item of record.attachments.values()) {
      if (item.documentId === beforeDocumentId) break
      if (item.status === 'pending' && item.version === 1 && item.bytesHash === bytesHash) {
        return item.documentId
      }
    }
    return undefined
  }

  #recognizedRecords(record: EphemeralTaskRecord): PrevisitRecord[] {
    const out: PrevisitRecord[] = []
    for (const item of record.attachments.values()) {
      if (item.status !== 'pending' || item.version !== 1 || !item.recognition) continue
      const stored = item.recognition
      if (stored.relevant === false || stored.category === 'irrelevant' || stored.category === 'unrecognized') continue
      out.push({
        type: 'document',
        id: item.documentId,
        origin: 'external',
        name: stored.name,
        date: stored.date,
        source: stored.source,
        ...(stored.category ? { category: stored.category } : {}),
        ...(stored.summary ? { summary: stored.summary } : {}),
        recognitionJson: JSON.stringify(stored),
      })
    }
    return out
  }

  #requireTrial(session: PatientChannelSession) {
    if (session.trial === undefined) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '仅限独立试诊会话')
    }
    return session.trial
  }

  #ensureRecord(session: PatientChannelSession): EphemeralTaskRecord {
    const trial = this.#requireTrial(session)
    if (!this.channel.isTrialSession(session.sessionId)) {
      throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
    }
    const existing = this.#tasks.get(session.sessionId)
    if (existing !== undefined) return existing
    const registration: PrevisitRegistrationContext = {
      hospital: 'ClinMesh 体验诊室',
      department: trial.departmentNameZh,
      visitDate: trial.visitDate,
      slotLabel: '独立试诊',
    }
    const created: EphemeralTaskRecord = {
      sessionId: session.sessionId,
      scopeId: session.scopeId,
      patientId: session.patientId,
      slotNumber: trial.slotNumber,
      maxSlots: trial.maxSlots,
      profile: trial.profile,
      departmentId: trial.departmentId,
      departmentCode: trial.departmentCode,
      departmentNameZh: trial.departmentNameZh,
      visitDate: trial.visitDate,
      createdAt: trial.createdAt,
      updatedAt: trial.lastActiveAt,
      revision: 0,
      content: {
        organized: false,
        registration,
        messages: [],
        turns: [],
      },
      visitFacts: { version: 0, facts: [], clues: [] },
      pendingUtterances: [],
      unorganizedUtterances: [],
      supplements: [],
      attachments: new Map(),
      attachmentByKey: new Map(),
      idempotencyReceipts: new Map(),
      waiters: new Set(),
    }
    this.#tasks.set(session.sessionId, created)
    return created
  }

  #requireActiveRecord(session: PatientChannelSession): EphemeralTaskRecord {
    this.#requireTrial(session)
    const record = this.#tasks.get(session.sessionId)
    if (!record || !this.channel.isTrialSession(session.sessionId)) {
      throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
    }
    return record
  }

  #wake(record: EphemeralTaskRecord): void {
    const listeners = Array.from(record.waiters)
    record.waiters.clear()
    for (const wake of listeners) wake()
  }

  #buildView(record: EphemeralTaskRecord): PrevisitTaskView {
    const { opening, turns } = record.content
    const last = turns.at(-1)
    const receipt = record.receipt
      ? {
          method: record.receipt.method,
          reviewed: record.receipt.reviewed,
          handedAt: record.receipt.handedAt,
          version: record.receipt.version,
        }
      : undefined
    return previsitTaskViewSchema.parse({
      ...organizationState(record.content),
      ...(last ? {
        latestTurn: {
          reply: last.reply,
          guides: last.guides,
          nextTarget: last.gap,
          intents: last.intents,
          questions: last.questions,
          urgentInPerson: last.needsOnsite,
          wrapUp: last.closure !== null,
          wrapUpReason: last.closure,
          modelUnavailable: last.mode === 'raw',
          card: last.presentation ?? null,
          ...(last.widget !== undefined ? { widget: last.widget } : {}),
        },
      } : {}),
      ...(opening ? { opened: true } : {}),
      opening: opening ?? { reply: openingReply('self'), guides: [], card: null },
      visitFacts: structuredClone(record.visitFacts),
      revision: record.revision,
      turns: structuredClone(turns),
      messages: structuredClone(record.content.messages),
      ...(record.pendingUtterances.length > 0 ? { pendingMessages: structuredClone(record.pendingUtterances) } : {}),
      ...(record.unorganizedUtterances.length > 0 ? { unorganizedMessages: structuredClone(record.unorganizedUtterances) } : {}),
      ...(record.supplements.length > 0 ? { supplements: structuredClone(record.supplements) } : {}),
      ...(record.content.registration ? { registration: structuredClone(record.content.registration) } : {}),
      waiting: {
        phase: record.receipt ? 'received' : 'waiting',
        voiceAllowed: this.#voiceAllowed(),
      },
      ...(receipt ? { receipt } : {}),
    })
  }

  #attachmentSummaries(record: EphemeralTaskRecord): EphemeralTrialAttachmentSummary[] {
    return Array.from(record.attachments.values()).map(item => ({
      documentId: item.documentId,
      version: item.version,
      status: item.status,
      mediaType: item.mediaType,
      sizeBytes: item.sizeBytes,
      uploadedAt: item.uploadedAt,
      ...(item.clueId !== undefined ? { clueId: item.clueId } : {}),
    }))
  }

  #buildMonitorSnapshot(record: EphemeralTaskRecord): PrevisitTrialMonitorSnapshot {
    const view = this.#buildView(record)
    const attachments = this.#attachmentSummaries(record)
    const lastTurn = record.content.turns.at(-1)
    return {
      sessionId: record.sessionId,
      scopeId: record.scopeId,
      patientId: record.patientId,
      slotNumber: record.slotNumber,
      maxSlots: record.maxSlots,
      profile: record.profile,
      departmentId: record.departmentId,
      departmentNameZh: record.departmentNameZh,
      visitDate: record.visitDate,
      status: record.receipt ? 'submitted' : 'active',
      revision: record.revision,
      rounds: record.content.messages.length,
      organized: record.content.organized ?? false,
      factsVersion: record.visitFacts.version,
      factCount: record.visitFacts.facts.length,
      clueCount: record.visitFacts.clues.length,
      attachmentCount: attachments.filter(item => item.status === 'pending').length,
      attachments,
      pendingMessageCount: record.pendingUtterances.length,
      supplementCount: record.supplements.length,
      ...(lastTurn?.reply !== undefined ? { lastReply: lastTurn.reply } : {}),
      ...(record.content.organization?.chiefComplaint !== undefined
        ? { chiefComplaint: record.content.organization.chiefComplaint }
        : {}),
      ...(record.content.organization?.summary !== undefined
        ? { summary: record.content.organization.summary }
        : {}),
      suspectedRisks: structuredClone(record.content.suspectedRisks ?? []),
      ...(record.content.fallbacks && record.content.fallbacks.length > 0
        ? { fallbacks: structuredClone(record.content.fallbacks) }
        : {}),
      ...(record.content.processing && record.content.processing.length > 0
        ? { processing: structuredClone(record.content.processing) }
        : {}),
      recognizedRecordLabels: this.#recognizedRecords(record).map(item => (
        item.type === 'document'
          ? [item.name, item.source, item.date].filter(Boolean).join(' · ')
          : item.name
      )),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      view,
    }
  }

  view(session: PatientChannelSession): PrevisitTaskView {
    return this.#buildView(this.#ensureRecord(session))
  }

  lookupIdempotency(session: PatientChannelSession, key: string, input: unknown): PrevisitTaskView | undefined {
    const record = this.#ensureRecord(session)
    const existing = record.idempotencyReceipts.get(key)
    if (!existing) return undefined
    const inputHash = hashJson(input)
    if (existing.inputHash !== inputHash) {
      throw new CommandConflictError('IDEMPOTENCY_KEY_REUSED')
    }
    return structuredClone(existing.view)
  }

  #storeIdempotency(record: EphemeralTaskRecord, key: string | undefined, input: unknown, view: PrevisitTaskView): void {
    if (!key) return
    record.idempotencyReceipts.set(key, {
      inputHash: hashJson(input),
      view: structuredClone(view),
    })
  }

  acceptUtterance(
    session: PatientChannelSession,
    input: {
      readonly revision: number
      readonly text: string
      readonly source?: 'guide' | undefined
      readonly expectedFactsVersion?: number | undefined
    },
  ): PrevisitAcceptedUtterance {
    const record = this.#ensureRecord(session)
    if (record.receipt) throw new CommandConflictError('预问诊任务已关闭')
    if (record.revision !== input.revision) throw new CommandConflictError('预问诊已更新或交出')
    if (input.expectedFactsVersion !== undefined && record.visitFacts.version !== input.expectedFactsVersion) {
      throw new CommandConflictError('就诊事实版本已变化')
    }
    const same = record.pendingUtterances.find(
      item => item.sessionId === session.sessionId && item.text === input.text && item.source === input.source,
    )
    if (same) return structuredClone(same)
    if (record.pendingUtterances.length > 0 && record.activeSuggest && !record.activeSuggest.opening) {
      throw new CommandConflictError('本轮正在处理其他原话')
    }
    const maxCommitted = record.content.messages
      .filter(item => item.sessionId === session.sessionId)
      .reduce((max, item) => Math.max(max, item.turn), 0)
    const maxPending = record.pendingUtterances
      .filter(item => item.sessionId === session.sessionId)
      .reduce((max, item) => Math.max(max, item.turn), 0)
    const accepted = previsitAcceptedUtteranceSchema.parse({
      utteranceId: randomUUID(),
      sessionId: session.sessionId,
      turn: 1 + Math.max(maxCommitted, maxPending),
      text: input.text,
      at: new Date().toISOString(),
      ...(input.source ? { source: input.source } : {}),
    })
    record.pendingUtterances.push(accepted)
    record.updatedAt = accepted.at
    this.#wake(record)
    return structuredClone(accepted)
  }

  async suggest(
    session: PatientChannelSession,
    text: string,
    respondent: 'self' | 'family',
    options?: Pick<TurnContext, 'signal' | 'onProgress' | 'onPreview'>,
  ): Promise<Suggestion> {
    const record = this.#ensureRecord(session)
    if (record.receipt) throw new CommandConflictError('预问诊任务已关闭')
    const current = record.activeSuggest
    if (current?.opening && text) {
      current.controller.abort()
    } else if (current && current.revision === record.revision) {
      if (current.text !== text || (text && current.sessionId !== session.sessionId)) {
        throw new CommandConflictError('本轮正在处理其他原话')
      }
      if (options?.onProgress) current.progressListeners.add(options.onProgress)
      if (options?.onPreview) current.previewListeners.add(options.onPreview)
      try {
        return await current.result
      } finally {
        if (options?.onProgress) current.progressListeners.delete(options.onProgress)
        if (options?.onPreview) current.previewListeners.delete(options.onPreview)
      }
    }
    const view = this.#buildView(record)
    const registration = view.registration
    const { layers, terms } = knowledge(
      this.declarations,
      session,
      { registration, departmentCode: record.departmentCode, revisit: false },
      record.content.collections ?? [],
    )
    const controller = new AbortController()
    const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
    const progressListeners = new Set<(event: PrevisitMultiStepProgressEvent) => void>()
    const previewListeners = new Set<(text: string) => void>()
    if (options?.onProgress) progressListeners.add(options.onProgress)
    if (options?.onPreview) previewListeners.add(options.onPreview)
    const emitProgress = (event: PrevisitMultiStepProgressEvent) => {
      for (const listener of progressListeners) listener(event)
    }
    const emitPreview = (preview: string) => {
      for (const listener of previewListeners) listener(preview)
    }
    const runtime = this.runtime()
    const multiStepReady = Boolean(
      runtime?.previsitMultiStepProvider
      && runtime.executePrevisitMultiStepTurn
      && (runtime.previsitMultiStepProvider.isAvailable?.(session.workspaceId) ?? true),
    )
    const recognizedRecords = this.#recognizedRecords(record)
    const result = (multiStepReady
      ? (text
          ? suggestMultiStep(runtime!, this.declarations, session, view, text, respondent, {
              signal,
              registration,
              departmentCode: record.departmentCode,
              revisit: false,
              layers,
              visitDate: record.visitDate,
              records: recognizedRecords,
              forbiddenTerms: terms,
              previousTracking: record.tracking,
              onProgress: emitProgress,
              onPreview: emitPreview,
            })
          : Promise.resolve<Suggestion>({
              rejected: [],
              revision: view.revision,
              expectedVersion: view.visitFacts.version,
              output: {
                reply: openingReply(respondent),
                gap: null,
                guides: [],
                card: null,
                intents: [],
                changes: [],
                needsOnsite: false,
                closure: null,
              },
            }))
      : suggest(runtime, session, view, text, respondent, {
          signal,
          registration,
          visit: 'first',
          layers,
          visitDate: record.visitDate,
          records: recognizedRecords,
          forbiddenTerms: terms,
        })
    ).then(suggestion => {
      if (controller.signal.aborted) {
        if (!this.channel.isTrialSession(session.sessionId)) {
          throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
        }
        throw new CommandConflictError(text ? '预问诊任务已交接' : '患者已开始填写')
      }
      return suggestion
    })
    const entry: PendingSuggestEntry = {
      revision: view.revision,
      text,
      sessionId: session.sessionId,
      opening: !text,
      controller,
      progressListeners,
      previewListeners,
      result,
    }
    record.activeSuggest = entry
    try {
      return await result
    } finally {
      if (record.activeSuggest === entry) record.activeSuggest = undefined
    }
  }

  commitOpen(
    session: PatientChannelSession,
    input: {
      readonly revision: number
      readonly expectedFactsVersion?: number | undefined
      readonly idempotencyKey?: string | undefined
      readonly rawInput: unknown
      readonly suggestion?: Suggestion | undefined
    },
  ): PrevisitTaskView {
    const record = this.#requireActiveRecord(session)
    if (input.idempotencyKey) {
      const replay = this.lookupIdempotency(session, input.idempotencyKey, input.rawInput)
      if (replay) return replay
    }
    if (record.receipt) throw new CommandConflictError('预问诊任务已关闭')
    if (record.revision !== input.revision) throw new CommandConflictError('预问诊已更新或交出')
    if (record.content.opening || record.content.messages.length) throw new CommandConflictError('已开场')
    if (input.expectedFactsVersion !== undefined && record.visitFacts.version !== input.expectedFactsVersion) {
      throw new CommandConflictError('就诊事实版本已变化')
    }
    const { suggestion } = input
    recordProcessing(record.content, 0, suggestion)
    if (!suggestion?.output) recordFallback(record.content, 0, suggestion)
    record.content.opening = {
      mode: !suggestion?.output ? 'degraded' : suggestion.rejected.includes('reply') ? 'fixed' : 'model',
      reply: suggestion?.output?.reply ?? openingReply('self'),
      guides: suggestion?.output?.guides ?? [],
      card: suggestion?.presentation ?? null,
    }
    record.revision += 1
    record.updatedAt = new Date().toISOString()
    const view = this.#buildView(record)
    this.#storeIdempotency(record, input.idempotencyKey, input.rawInput, view)
    this.#wake(record)
    return view
  }

  commitMessage(
    session: PatientChannelSession,
    input: {
      readonly revision: number
      readonly text: string
      readonly source?: 'guide' | undefined
      readonly expectedFactsVersion?: number | undefined
      readonly acceptedUtterance?: PrevisitAcceptedUtterance | undefined
      readonly idempotencyKey?: string | undefined
      readonly rawInput: unknown
      readonly suggestion?: Suggestion | undefined
    },
  ): PrevisitTaskView {
    const record = this.#requireActiveRecord(session)
    if (input.idempotencyKey) {
      const replay = this.lookupIdempotency(session, input.idempotencyKey, input.rawInput)
      if (replay) return replay
    }
    if (record.receipt) throw new CommandConflictError('预问诊任务已关闭')
    if (record.revision !== input.revision) throw new CommandConflictError('预问诊已更新或交出')
    if (input.expectedFactsVersion !== undefined && record.visitFacts.version !== input.expectedFactsVersion) {
      throw new CommandConflictError('就诊事实版本已变化')
    }
    const now = new Date().toISOString()
    const accepted = input.acceptedUtterance
    if (accepted && (accepted.sessionId !== session.sessionId || accepted.text !== input.text || accepted.source !== input.source)) {
      throw new CommandConflictError('已受理原话不匹配')
    }
    const turnNumber = accepted?.turn ?? (
      1 + record.content.messages.filter(item => item.sessionId === session.sessionId).length
    )
    const messageAt = accepted?.at ?? now
    record.content.messages.push({
      text: input.text,
      at: messageAt,
      sessionId: session.sessionId,
      turn: turnNumber,
      ...(input.source ? { source: input.source } : {}),
    })
    if (accepted) {
      record.pendingUtterances = record.pendingUtterances.filter(item => item.utteranceId !== accepted.utteranceId)
    }
    const current = record.visitFacts
    const suggestion = input.suggestion
    const stats = recordProcessing(record.content, record.content.turns.length + 1, suggestion)
    let result = rawTurn()
    const candidateWrite = suggestion?.candidateWrite
    const output = suggestion?.output
    if (output && suggestion) {
      const { changes, clues, collections, ...reply } = output
      record.content.collections = collections ?? []
      const previousSubject = organizationState(record.content).speakingFor
      const subject = reply.speakingFor ?? previousSubject
      const sourceRef = (quote: string) => ({
        kind: 'patient' as const,
        sessionId: session.sessionId,
        turn: turnNumber,
        quote,
      })
      let snapshot = current
      const updated = new Set<string>()
      if (candidateWrite) {
        for (const change of candidateWrite.changes) {
          if (change.factId) updated.add(change.factId)
        }
        snapshot = applyVisitFactWrite(record, candidateWrite)
      } else {
        const batch = changes.flatMap(({ quote, ...fact }) => {
          const old = current.facts.find(item => item.factId === fact.factId)
          const value = visitFactWriteSchema.shape.changes.element.safeParse({
            ...fact,
            subject: fact.subject ?? subject,
            sources: [...(old?.sources ?? []), sourceRef(quote)],
          })
          if (!value.success || (fact.factId && (!old || updated.has(fact.factId)))) {
            if (value.success) stats.rejected.push('fact-id')
            else rejectSchema(stats, 'write-schema', fact, value.error.issues)
            return []
          }
          if (
            old
            && old.subject === value.data.subject
            && old.concept === value.data.concept
            && old.conceptName === value.data.conceptName
            && old.status === value.data.status
            && old.unknownReason === value.data.unknownReason
            && old.time === value.data.time
            && isDeepStrictEqual(old.q, value.data.q)
          ) {
            stats.rejected.push('unchanged')
            return []
          }
          if (fact.factId) updated.add(fact.factId)
          return [value.data]
        })
        const acceptedClues = clues?.slice(0, 64 - current.clues.length)
        if (batch.length > 0 || acceptedClues?.length) {
          snapshot = applyVisitFactWrite(record, {
            expectedVersion: suggestion.expectedVersion,
            changes: batch,
            ...(acceptedClues?.length ? {
              clues: [
                ...current.clues,
                ...acceptedClues.map(({ title, quote }) => ({
                  clueId: randomUUID(),
                  title,
                  status: 'not-uploaded' as const,
                  source: sourceRef(quote),
                })),
              ],
            } : {}),
          })
        }
      }
      record.visitFacts = snapshot
      result = {
        ...reply,
        ...(suggestion.presentation ? { presentation: suggestion.presentation } : {}),
        ...(suggestion.widget !== undefined ? { widget: suggestion.widget } : {}),
        mode: 'model',
        changes: snapshot.facts.filter(item => item.version > current.version),
      }
      stats.accepted = result.changes.length
      const reset = updated.size > 0 || subject !== previousSubject
      record.content.organization = {
        ...(output.needsOnsite ? { priority: { sessionId: session.sessionId, turn: turnNumber } } : {}),
        ...record.content.organization,
        questions: [...new Set([...(record.content.organization?.questions ?? []), ...(reply.questions ?? [])])].slice(0, 64),
        chiefComplaint: reply.chiefComplaint ?? (reset ? undefined : record.content.organization?.chiefComplaint),
        summary: reply.summary ?? (reset ? undefined : record.content.organization?.summary),
        ...(reply.departmentMismatch ? { departmentMismatch: reply.departmentMismatch } : {}),
      }
      delete record.content.organization.degraded
    } else if (candidateWrite) {
      const snapshot = applyVisitFactWrite(record, candidateWrite)
      record.visitFacts = snapshot
      result = { ...result, changes: snapshot.facts.filter(item => item.version > current.version) }
      stats.accepted = result.changes.length
    } else if (suggestion?.fallbackTurn) {
      result = {
        ...result,
        reply: suggestion.fallbackTurn.reply,
        gap: suggestion.fallbackTurn.gap,
        widget: suggestion.fallbackTurn.widget,
      }
    }
    if (suggestion?.trackingPatch) {
      record.tracking = suggestion.trackingPatch
    }
    if (suggestion?.suspectedRisks?.length) {
      record.content.suspectedRisks = [
        ...(record.content.suspectedRisks ?? []),
        ...suggestion.suspectedRisks.map(risk => ({
          sessionId: session.sessionId,
          turn: turnNumber,
          at: messageAt,
          quote: risk.quote,
          label: risk.label,
        })),
      ].slice(0, 32)
    }
    if (record.content.organization?.priority) {
      delete result.presentation
      result = {
        ...result,
        needsOnsite: true,
        gap: null,
        card: null,
        guides: [],
        closure: null,
        reply: '请马上告诉身边的工作人员，或去分诊台求助。',
      }
    } else if (result.closure) {
      result = { ...result, gap: null, guides: [] }
    }
    if (result.mode === 'raw') recordFallback(record.content, record.content.turns.length + 1, suggestion)
    record.content.organized = result.mode === 'model'
    record.content.turns.push(result)
    record.revision += 1
    record.updatedAt = now
    const view = this.#buildView(record)
    this.#storeIdempotency(record, input.idempotencyKey, input.rawInput, view)
    this.#wake(record)
    return view
  }

  commitSubmit(
    session: PatientChannelSession,
    input: {
      readonly revision: number
      readonly expectedFactsVersion?: number | undefined
      readonly idempotencyKey?: string | undefined
      readonly rawInput: unknown
    },
  ): PrevisitTaskView {
    const record = this.#requireActiveRecord(session)
    if (input.idempotencyKey) {
      const replay = this.lookupIdempotency(session, input.idempotencyKey, input.rawInput)
      if (replay) return replay
    }
    if (record.receipt) throw new CommandConflictError('预问诊任务已关闭')
    if (record.revision !== input.revision) throw new CommandConflictError('预问诊已更新或交出')
    if (input.expectedFactsVersion !== undefined && record.visitFacts.version !== input.expectedFactsVersion) {
      throw new CommandConflictError('就诊事实版本已变化')
    }
    record.activeSuggest?.controller.abort()
    record.activeSuggest = undefined
    if (record.pendingUtterances.length > 0) {
      record.unorganizedUtterances.push(...record.pendingUtterances)
      record.pendingUtterances = []
      record.content.organized = false
    }
    const now = new Date().toISOString()
    record.receipt = {
      ...previsitReceiptSchema.parse({
        method: 'patient',
        reviewed: true,
        handedAt: now,
        version: 1,
      }),
      factsVersion: record.visitFacts.version,
    }
    record.revision += 1
    record.updatedAt = now
    const view = this.#buildView(record)
    this.#storeIdempotency(record, input.idempotencyKey, input.rawInput, view)
    this.#wake(record)
    return view
  }

  commitSupplement(
    session: PatientChannelSession,
    input: {
      readonly text: string
      readonly author?: 'patient' | 'family' | undefined
      readonly source?: 'patient-text' | 'patient-voice' | undefined
      readonly idempotencyKey: string
      readonly rawInput: unknown
    },
  ): PrevisitTaskView {
    const record = this.#requireActiveRecord(session)
    const replay = this.lookupIdempotency(session, input.idempotencyKey, input.rawInput)
    if (replay) return replay
    if (!record.receipt) throw new CommandConflictError('预问诊尚未交接，请直接发送消息')
    const speakingFor = organizationState(record.content).speakingFor
    const author = input.author ?? (speakingFor && speakingFor !== 'self' ? 'family' : 'patient')
    const source = input.source ?? 'patient-text'
    const now = new Date().toISOString()
    const supplement = previsitSupplementSchema.parse({
      supplementId: randomUUID(),
      sessionId: session.sessionId,
      author,
      source,
      text: input.text,
      at: now,
    })
    record.supplements.push(supplement)
    record.updatedAt = now
    const view = this.#buildView(record)
    this.#storeIdempotency(record, input.idempotencyKey, input.rawInput, view)
    this.#wake(record)
    return view
  }

  async waitForChange(sessionId: string, currentRevision: number, signal: AbortSignal): Promise<void> {
    const record = this.#tasks.get(sessionId)
    if (!record || record.revision !== currentRevision || signal.aborted) return
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(deadline)
        record.waiters.delete(finish)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const deadline = setTimeout(finish, 25_000)
      record.waiters.add(finish)
      if (signal.aborted) finish()
      else signal.addEventListener('abort', finish, { once: true })
    })
  }

  async handleDocumentRequest(req: TrialDocumentRequest): Promise<Response> {
    const { method, pathname, request, session } = req
    const record = this.#ensureRecord(session)

    if (method === 'GET' && pathname === '/api/patient-channel/documents') {
      const documents = Array.from(record.attachments.values()).map(item => {
        const isActive = item.status === 'pending' && item.version === 1
        const duplicateOf = isActive
          ? item.recognition?.duplicateOf ?? this.#findEarlierDuplicateId(record, item.bytesHash, item.documentId)
          : undefined
        return {
          documentId: item.documentId,
          version: item.version,
          uploadedAt: item.uploadedAt,
          status: item.status,
          supplements: null,
          ...(isActive && item.recognition ? { recognition: item.recognition } : {}),
          ...(duplicateOf ? { duplicateOf } : {}),
        }
      })
      return jsonNoStore(patientDocumentsSchema.parse({
        verified: false,
        canVerify: false,
        fileBytes: maxPatientDocumentBytes,
        documents,
      }))
    }

    if (method === 'POST' && pathname === '/api/patient-channel/documents/material') {
      return trialErrorJson('PATIENT_CHANNEL_SCOPE_DENIED', '试诊模式不包含院内随身资料', 403)
    }

    const recognizeMatch = pathname.match(/^\/api\/patient-channel\/documents\/([^/]+)\/recognize$/)
    if (method === 'POST' && recognizeMatch) {
      const idParsed = z.uuid().safeParse(recognizeMatch[1])
      if (!idParsed.success) return trialErrorJson('INVALID_INPUT', '上传参数无效', 400)
      const documentId = idParsed.data
      let force = false
      try {
        const rawText = await request.text()
        const body = z.strictObject({ force: z.boolean().optional() }).parse(rawText ? JSON.parse(rawText) : {})
        force = Boolean(body.force)
      } catch {
        return trialErrorJson('INVALID_INPUT', '上传参数无效', 400)
      }
      const existing = record.attachments.get(documentId)
      if (!existing) return trialErrorJson('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项', 403)
      if (existing.status !== 'pending' || existing.version !== 1) {
        return jsonNoStore(documentRecognitionResponseSchema.parse({
          documentId,
          version: existing.version,
          status: 'withdrawn',
        }), 409)
      }
      const duplicateOf = existing.recognition?.duplicateOf
        ?? this.#findEarlierDuplicateId(record, existing.bytesHash, documentId)
      if (!force && existing.recognition) {
        return jsonNoStore(documentRecognitionResponseSchema.parse({
          documentId,
          version: 1,
          status: existing.recognition.category === 'unrecognized' ? 'unrecognized' : 'recognized',
          recognition: existing.recognition,
          ...(duplicateOf ? { duplicateOf } : {}),
        }))
      }
      const cookieHeader = request.headers.get('cookie') ?? ''
      const recognizableMediaType = existing.mediaType === 'image/jpeg'
        || existing.mediaType === 'application/pdf'
        || existing.mediaType === 'application/json'
        ? existing.mediaType
        : undefined
      let raw: DocumentRecognition | undefined
      try {
        raw = this.#recognizer && recognizableMediaType
          ? await this.#recognizer({
              documentId,
              digest: existing.bytesHash,
              mediaType: recognizableMediaType,
              size: existing.sizeBytes,
              uploadedAt: existing.uploadedAt,
              force,
              workspaceId: session.workspaceId,
              epoch: session.epoch,
              sessionId: session.sessionId,
              bytes: Buffer.from(existing.bytes),
              assertCurrent: () => {
                if (!this.channel.isTrialSession(session.sessionId)) {
                  throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
                }
                this.channel.authenticateCookieHeader(cookieHeader, session.sessionId)
                const latest = record.attachments.get(documentId)
                if (!latest || latest.status !== 'pending' || latest.version !== 1) {
                  throw new CommandConflictError('Document withdrawn')
                }
              },
              signal: request.signal,
            })
          : undefined
      } catch (error) {
        if (error instanceof IdentityError) {
          return trialErrorJson(error.code, error.message, error.status)
        }
        if (error instanceof CommandConflictError) {
          const latest = record.attachments.get(documentId)
          if (!latest || latest.status !== 'pending') {
            return jsonNoStore(documentRecognitionResponseSchema.parse({
              documentId,
              version: latest?.version ?? 2,
              status: 'withdrawn',
            }), 409)
          }
          return trialErrorJson('DOCUMENT_CONFLICT', '请重新核对资料版本', 409)
        }
        throw error
      }
      if (!this.channel.isTrialSession(session.sessionId)) {
        return trialErrorJson('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期', 401)
      }
      const after = record.attachments.get(documentId)
      if (!after || after.status !== 'pending' || after.version !== 1) {
        return jsonNoStore(documentRecognitionResponseSchema.parse({
          documentId,
          version: after?.version ?? 2,
          status: 'withdrawn',
        }), 409)
      }
      if (request.signal.aborted) {
        return trialErrorJson('DOCUMENT_CONFLICT', '请重新核对资料版本', 409)
      }
      const latestDuplicate = this.#findEarlierDuplicateId(record, after.bytesHash, documentId)
      if (raw === undefined) {
        if (force && after.recognition) {
          return jsonNoStore(documentRecognitionResponseSchema.parse({
            documentId,
            version: 1,
            status: after.recognition.category === 'unrecognized' ? 'unrecognized' : 'recognized',
            recognition: after.recognition,
            ...(latestDuplicate ? { duplicateOf: latestDuplicate } : {}),
          }))
        }
        return jsonNoStore(documentRecognitionResponseSchema.parse({
          documentId,
          version: 1,
          status: 'unrecognized',
          ...(latestDuplicate ? { duplicateOf: latestDuplicate } : {}),
        }))
      }
      const recognizedAt = raw.recognizedAt ?? new Date().toISOString()
      const normalized = recognitionSchema.parse({
        ...raw,
        recognizedAt,
        ...(latestDuplicate && !raw.duplicateOf ? { duplicateOf: latestDuplicate } : {}),
      })
      after.recognition = normalized
      record.updatedAt = recognizedAt
      return jsonNoStore(documentRecognitionResponseSchema.parse({
        documentId,
        version: 1,
        status: normalized.category === 'unrecognized' ? 'unrecognized' : 'recognized',
        recognition: normalized,
        ...(latestDuplicate ? { duplicateOf: latestDuplicate } : {}),
      }))
    }

    const withdrawMatch = pathname.match(/^\/api\/patient-channel\/documents\/([^/]+)\/withdraw$/)
    if (method === 'POST' && withdrawMatch) {
      const idParsed = z.uuid().safeParse(withdrawMatch[1])
      if (!idParsed.success) return trialErrorJson('INVALID_INPUT', '上传参数无效', 400)
      const existing = record.attachments.get(idParsed.data)
      if (!existing || existing.status !== 'pending') {
        return trialErrorJson('DOCUMENT_CONFLICT', '请重新核对资料版本', 409)
      }
      existing.bytes.fill(0)
      existing.bytes = new Uint8Array(0)
      existing.recognition = undefined
      existing.status = 'archived'
      existing.version = 2
      record.updatedAt = new Date().toISOString()
      return jsonNoStore(documentReceiptSchema.parse({
        documentId: existing.documentId,
        version: 2,
      }))
    }

    if (method === 'POST' && pathname === '/api/patient-channel/documents') {
      const keyParsed = z.uuid().safeParse(request.headers.get('idempotency-key'))
      if (!keyParsed.success) return trialErrorJson('INVALID_INPUT', '上传参数无效', 400)
      const clueHeader = request.headers.get('x-previsit-clue')
      const clueParsed = clueHeader === null ? { success: true as const, data: undefined } : z.uuid().safeParse(clueHeader)
      if (!clueParsed.success) return trialErrorJson('INVALID_INPUT', '上传参数无效', 400)
      const rawType = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
      if (!ALLOWED_TRIAL_MEDIA_TYPES.has(rawType)) {
        return trialErrorJson('DOCUMENT_TYPE_INVALID', '请上传有效图片或 PDF', 415)
      }
      const bytes = await readLimitedBytes(request, maxPatientDocumentBytes)
      if (bytes === 'too-large') {
        return trialErrorJson('DOCUMENT_TOO_LARGE', '超过文件或会话大小限制', 413)
      }
      const bytesHash = createHash('sha256').update(bytes).digest('hex')
      const existingKey = record.attachmentByKey.get(keyParsed.data)
      if (existingKey) {
        if (existingKey.bytesHash !== bytesHash) {
          return trialErrorJson('DOCUMENT_CONFLICT', '请重新核对资料版本', 409)
        }
        return jsonNoStore(documentReceiptSchema.parse({
          documentId: existingKey.documentId,
          version: 1,
        }))
      }
      if (!this.channel.isTrialSession(session.sessionId)) {
        return trialErrorJson('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期', 401)
      }
      try {
        this.channel.authenticateCookieHeader(request.headers.get('cookie') ?? '', session.sessionId, 'upload')
      } catch (error) {
        if (error instanceof IdentityError) {
          return trialErrorJson(error.code, error.message, error.status)
        }
        throw error
      }
      const documentId = randomUUID()
      const uploadedAt = new Date().toISOString()
      record.attachments.set(documentId, {
        documentId,
        version: 1,
        status: 'pending',
        mediaType: rawType,
        sizeBytes: bytes.byteLength,
        bytesHash,
        bytes,
        uploadedAt,
        ...(clueParsed.data !== undefined ? { clueId: clueParsed.data } : {}),
      })
      record.attachmentByKey.set(keyParsed.data, { bytesHash, documentId })
      record.updatedAt = uploadedAt
      const duplicateOf = this.#findEarlierDuplicateId(record, bytesHash, documentId)
      return jsonNoStore(documentReceiptSchema.parse({
        documentId,
        version: 1,
        ...(duplicateOf ? { duplicateOf } : {}),
      }))
    }

    return trialErrorJson('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项', 403)
  }

  evict(sessionId: string): void {
    const record = this.#tasks.get(sessionId)
    if (!record) return
    this.#tasks.delete(sessionId)
    record.activeSuggest?.controller.abort(new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期'))
    record.activeSuggest = undefined
    this.#wake(record)
    for (const attachment of record.attachments.values()) {
      attachment.bytes.fill(0)
      attachment.bytes = new Uint8Array(0)
      attachment.recognition = undefined
    }
    record.attachments.clear()
    record.attachmentByKey.clear()
    record.idempotencyReceipts.clear()
    record.pendingUtterances.length = 0
    record.unorganizedUtterances.length = 0
    record.supplements.length = 0
    record.content.messages.length = 0
    record.content.turns.length = 0
  }

  clearAll(): void {
    for (const sessionId of Array.from(this.#tasks.keys())) {
      this.evict(sessionId)
    }
  }

  listMonitorSnapshots(): readonly PrevisitTrialMonitorSnapshot[] {
    return Array.from(this.#tasks.values())
      .filter(record => this.channel.isTrialSession(record.sessionId))
      .sort((left, right) => left.slotNumber - right.slotNumber)
      .map(record => this.#buildMonitorSnapshot(record))
  }

  getMonitorSnapshot(sessionId: string): PrevisitTrialMonitorSnapshot | undefined {
    if (!this.channel.isTrialSession(sessionId)) return undefined
    const record = this.#tasks.get(sessionId)
    return record ? this.#buildMonitorSnapshot(record) : undefined
  }

  listAttachments(sessionId: string): readonly EphemeralTrialAttachmentSummary[] {
    if (!this.channel.isTrialSession(sessionId)) return []
    const record = this.#tasks.get(sessionId)
    return record ? this.#attachmentSummaries(record) : []
  }

  hasSession(sessionId: string): boolean {
    return this.channel.isTrialSession(sessionId) && this.#tasks.has(sessionId)
  }
}
