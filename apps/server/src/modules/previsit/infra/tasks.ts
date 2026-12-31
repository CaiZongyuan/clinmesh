import { randomUUID } from 'node:crypto'
import { emptyProcessing, processingSchema, rejectSchema } from '../diagnostics.ts'
import { isDeepStrictEqual } from 'node:util'
import { fallbackReasonSchema } from '../fallback.ts'
import { previsitRecordSchema } from '@clinmesh/contracts/patient-channel'
import { knowledge } from '../knowledge.ts'
import { previsitIntakeSchema, type PrevisitIntake } from '../intake.ts'
import { buildPrevisitForbiddenTerms } from '../output-guard.ts'
import { openingReply, rawTurn, suggest, type Suggestion, type TurnContext } from '../turn.ts'
import { visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { z } from 'zod'
import {
  previsitAcceptedUtteranceSchema,
  previsitHandoffSchema,
  previsitOrganizationSchema,
  previsitReceiptSchema,
  previsitSimulationSchema,
  previsitSupplementSchema,
  previsitSuspectedRiskSchema,
  previsitTaskViewSchema,
  type PrevisitAcceptedUtterance,
  type PrevisitSupplement,
  type PrevisitTaskView,
} from '@clinmesh/contracts/previsit-task'
import { CommandConflictError, type ActorContext, type KernelModelExecutionPort, type PrevisitMultiStepProgressEvent, type UnitOfWork } from '../../../kernel/index.ts'
import { summarizePrevisit } from '../quick-summary.ts'
import { suggestMultiStep } from '../multi-step.ts'
import { previsitTopicTrackingSchema } from '../skills.ts'
import type { ClinicalEvidencePort, DiseasePackDeclarationReadPort, VisitFactsPort } from '../../clinical-evidence/ports.ts'
import type { PatientChannelSession, PatientChannelTarget } from '../../identity/ports.ts'
import type { PrevisitTaskPort, RecordTurnOptions, TaskScope } from '../ports.ts'

const contentSchema = previsitTaskViewSchema.pick({ opening: true, messages: true, registration: true, turns: true }).extend({
  organized: z.boolean().optional(),
  simulation: previsitSimulationSchema.optional(),
  processing: z.array(z.strictObject({ turn: z.int().nonnegative(), stats: processingSchema })).optional(),
  fallbacks: z.array(z.strictObject({ turn: z.int().nonnegative(), reason: fallbackReasonSchema })).optional(),
  collections: z.array(z.string()).optional(),
  tracking: previsitTopicTrackingSchema.optional(),
  suspectedRisks: z.array(previsitSuspectedRiskSchema).max(32).optional(),
  records: z.array(previsitRecordSchema).max(256).optional(),
  organization: previsitOrganizationSchema.extend({ chiefComplaint: previsitHandoffSchema.shape.chiefComplaint }).optional(),
  intake: previsitIntakeSchema.optional(),
})
function recordProcessing(content: z.infer<typeof contentSchema>, turn: number, suggestion?: Suggestion) {
  const stats = suggestion?.processing ? processingSchema.parse(suggestion.processing) : emptyProcessing()
  if (turn === 0 && suggestion?.output?.changes.length) stats.rejected.push('opening')
  content.processing ??= []
  content.processing.push({ turn, stats })
  return stats
}

function recordFallback(content: z.infer<typeof contentSchema>, turn: number, suggestion?: Suggestion) {
  const reason = fallbackReasonSchema.parse(suggestion?.fallbackReason ?? { category: 'unconfigured' })
  content.fallbacks ??= []
  content.fallbacks.push({ turn, reason })
  console.warn('[previsit] 原话降级 ' + JSON.stringify({ turn, ...reason }))
}

const receiptSchema = previsitReceiptSchema.safeExtend({ factsVersion: z.int().nonnegative() })
const utteranceRowSchema = z.object({
  utteranceId: z.string(),
  sessionId: z.string(),
  turn: z.int().positive(),
  baseRevision: z.int().nonnegative(),
  text: z.string(),
  source: z.literal('guide').nullable(),
  acceptedAt: z.string(),
  status: z.enum(['pending', 'committed', 'unorganized']),
})
const supplementRowSchema = z.object({
  supplementId: z.string(),
  sessionId: z.string(),
  author: z.enum(['patient', 'family']),
  source: z.enum(['patient-text', 'patient-voice']),
  text: z.string(),
  at: z.string(),
})
const taskSchema = z.object({
  revision: z.int().nonnegative(), patientId: z.string().min(1), visitDate: z.iso.date(),
  content: z.string().transform(value => readContent(value)),
  receipt: z.string().transform(value => receiptSchema.parse(JSON.parse(value))).nullable(),
})

function readContent(value: string) {
  const content = contentSchema.parse(JSON.parse(value))
  if (content.organized === undefined) {
    // 旧版只在逐轮记录中保存主诉，还曾将代填对象写成代述人。
    const last = content.turns.at(-1)
    content.organized = last?.mode === 'model' && !content.organization?.degraded
    const organization = content.organization
    if (organization && last?.mode === 'model') {
      organization.chiefComplaint ??= last.chiefComplaint
      organization.summary ??= last.summary
    }
    if (organization && content.turns.some(turn => turn.speakingFor)) delete organization.proxy
  }
  return content
}

function organizationState(content: z.infer<typeof contentSchema>) {
  const speakingFor = content.turns.findLast(turn => turn.speakingFor)?.speakingFor
  return { organized: content.organized ?? false, ...(speakingFor && { speakingFor }) }
}

function intakeContext(intake: PrevisitIntake): TurnContext {
  const { hidden, visible, visit, doctor } = intake
  return {
    visit, doctor, visible,
    forbiddenTerms: buildPrevisitForbiddenTerms({
      visiblePriorConditions: hidden?.diagnoses ?? [],
      matchedPacks: (hidden?.packs ?? []).map(name => ({
        packId: name, displayNameZh: name, questionHints: [], ruleOutChecklist: [],
      })),
      visiblePriorMedications: [], visibleAllergies: [], priorVisitCount: visit === 'return' ? 1 : 0,
    }, { verified: false }),
  }
}

export class PrevisitTasks implements Omit<PrevisitTaskPort, 'prepareAction'> {
  constructor(private unit: UnitOfWork, private evidence: ClinicalEvidencePort,
    private declarations: DiseasePackDeclarationReadPort, private facts: VisitFactsPort,
    private runtime: () => KernelModelExecutionPort | undefined) {}

  patientTurn?: Parameters<PrevisitTaskPort['bindPatientTurn']>[0]
  patientSubmitted?: Parameters<PrevisitTaskPort['bindPatientTurn']>[1]
  bindPatientTurn: PrevisitTaskPort['bindPatientTurn'] = (record, submitted) => {
    this.patientTurn = record
    this.patientSubmitted = submitted
  }
  private hospitalRecords?: Parameters<PrevisitTaskPort['bindHospitalRecords']>[0]
  bindHospitalRecords: PrevisitTaskPort['bindHospitalRecords'] = read => { this.hospitalRecords = read }
  private waitingRoom?: Parameters<PrevisitTaskPort['bindWaitingRoom']>[0]
  bindWaitingRoom: PrevisitTaskPort['bindWaitingRoom'] = read => { this.waitingRoom = read }

  private auditRejections(actor: ActorContext, sessionId: string, turn: number, suggestion?: Suggestion) {
    const reject = (reason: string) => this.unit.commands.auditRead(actor, 'previsit.reject.' + reason, { sessionId, turn }, 'failed')
    for (const reason of new Set(suggestion?.rejected)) reject(reason)
    return reject
  }

  private listUtterances(
    actor: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    scope: TaskScope,
    status: 'pending' | 'committed' | 'unorganized',
  ): PrevisitAcceptedUtterance[] {
    const rows = z.array(utteranceRowSchema).parse(this.unit.database.driver.prepare(`
      SELECT utterance_id AS utteranceId, session_id AS sessionId, turn, base_revision AS baseRevision,
             text, source, accepted_at AS acceptedAt, status
      FROM previsit_task_utterance
      WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND status=?
      ORDER BY accepted_at ASC, utterance_id ASC
    `).all(actor.workspaceId, actor.epoch, scope.visitId, scope.patientId, status))
    return rows.map(row => previsitAcceptedUtteranceSchema.parse({
      utteranceId: row.utteranceId,
      sessionId: row.sessionId,
      turn: row.turn,
      text: row.text,
      at: row.acceptedAt,
      ...(row.source && { source: row.source }),
    }))
  }

  private listSupplements(
    actor: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    scope: TaskScope,
  ): PrevisitSupplement[] {
    const rows = z.array(supplementRowSchema).parse(this.unit.database.driver.prepare(`
      SELECT supplement_id AS supplementId, session_id AS sessionId, author, source, text, created_at AS at
      FROM previsit_task_supplement
      WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=?
      ORDER BY created_at ASC, supplement_id ASC
    `).all(actor.workspaceId, actor.epoch, scope.visitId, scope.patientId))
    return rows.map(row => previsitSupplementSchema.parse(row))
  }

  open(actor: ActorContext, session: PatientChannelSession, revision: number, suggestion?: Suggestion, expectedFactsVersion?: number) {
    this.update(session, { visitId: session.scopeId, patientId: session.patientId }, content => {
      if (content.opening || content.messages.length) throw new CommandConflictError('已开场')
      if (expectedFactsVersion !== undefined) {
        const currentFacts = this.facts.read(actor, { visitId: session.scopeId, patientId: session.patientId })!
        if (currentFacts.version !== expectedFactsVersion) throw new CommandConflictError('就诊事实版本已变化')
      }
      this.auditRejections(actor, session.sessionId, 0, suggestion)
      recordProcessing(content, 0, suggestion)
      if (!suggestion?.output) recordFallback(content, 0, suggestion)
      content.opening = {
        mode: !suggestion?.output ? 'degraded' : suggestion.rejected.includes('reply') ? 'fixed' : 'model',
        reply: suggestion?.output?.reply ?? openingReply(content.intake?.respondent),
        guides: suggestion?.output?.guides ?? [], card: suggestion?.presentation ?? null,
      }
    }, revision)
  }

  create: PrevisitTaskPort['create'] = (actor, input) => {
    const { workspaceId, epoch } = actor
    const { visitId, patientId, visitDate, registration } = input
    const content = contentSchema.parse({ organized: false, registration, records: input.records, messages: [], intake: input.intake })
    if (registration && registration.visitDate !== visitDate) throw new CommandConflictError('挂号日期不符')
    this.unit.database.driver.prepare(`INSERT INTO previsit_task
      (workspace_id,epoch,visit_id,patient_id,visit_date,content) VALUES (?,?,?,?,?,?)`)
      .run(workspaceId, epoch, visitId, patientId, z.iso.date().parse(visitDate), JSON.stringify(content))
  }

  find({ workspaceId, epoch, scopeId }: Pick<PatientChannelTarget, 'workspaceId' | 'epoch' | 'scopeId'>) {
    return taskSchema.optional().parse(this.unit.database.driver.prepare(`
      SELECT patient_id AS patientId,visit_date AS visitDate,revision,content,receipt FROM previsit_task
      WHERE workspace_id=? AND epoch=? AND visit_id=?`).get(workspaceId, epoch, scopeId))
  }

  view(session: PatientChannelSession, task = this.find(session)): PrevisitTaskView {
    if (!task || task.patientId !== session.patientId) throw new CommandConflictError('预问诊任务不存在')
    const { factsVersion, ...receipt } = task.receipt ?? {}
    const snapshot = this.facts.read(session, { patientId: session.patientId, visitId: session.scopeId }, factsVersion)!
    const visible = (source: { kind: string; sessionId?: string; turn?: number; quote: string }) =>
      source.kind === 'patient' && task.content.messages.some(item => item.sessionId === source.sessionId &&
        item.turn === source.turn && item.text.includes(source.quote))
    // 换发入口不会继承上一会话的核验。历史卡片也须按当前会话投影。
    const { opening, turns } = task.content
    if (session.revisit && !session.verified) {
      const restricted = (card: NonNullable<PrevisitTaskView['opening']>['card']) => card?.type === 'metric'
        || card?.type === 'prescription' || (card?.type === 'document' && card.items.some(item => item.origin === 'hospital'))
      if (opening && restricted(opening.card)) opening.card = null
      for (const turn of turns) {
        if (!restricted(turn.presentation ?? null)) continue
        delete turn.presentation
        turn.card = null
      }
    }
    const last = turns.at(-1)
    const display = this.waitingRoom?.(session)
    const scope = { patientId: session.patientId, visitId: session.scopeId }
    const pendingMessages = this.listUtterances(session, scope, 'pending')
    const unorganizedMessages = this.listUtterances(session, scope, 'unorganized')
    const supplements = this.listSupplements(session, scope)
    return previsitTaskViewSchema.parse({
      ...organizationState(task.content),
      ...(last && { latestTurn: {
        reply: last.reply, guides: last.guides, nextTarget: last.gap, intents: last.intents, questions: last.questions,
        urgentInPerson: last.needsOnsite, wrapUp: last.closure !== null, wrapUpReason: last.closure,
        modelUnavailable: last.mode === 'raw',
        card: last.presentation ?? null,
        ...(last.widget !== undefined ? { widget: last.widget } : {}),
      } }),
      ...(task.content.opening && { opened: true }),
      waiting: display?.waiting,
      opening: task.content.opening ?? { reply: openingReply(task.content.intake?.respondent), guides: [], card: null },
      visitFacts: {
        version: snapshot.version,
        facts: snapshot.facts.filter(item => item.sources.every(visible) && item.revisions.every(revision => visible(revision.source))),
        clues: this.facts.pendingClues(session, scope, snapshot.clues.filter(item => visible(item.source))),
      },
      revision: task.revision, turns: task.content.turns, messages: task.content.messages,
      ...(pendingMessages.length > 0 && { pendingMessages }),
      ...(unorganizedMessages.length > 0 && { unorganizedMessages }),
      ...(supplements.length > 0 && { supplements }),
      registration: display?.registration ?? task.content.registration, ...(factsVersion === undefined ? {} : { receipt }),
    })
  }

  private update(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, scope: TaskScope,
    modify: (content: z.infer<typeof contentSchema>) => void, expectedRevision?: number) {
    const { workspaceId, epoch } = actor
    const { visitId: scopeId, patientId } = scope
    const task = this.find({ workspaceId, epoch, scopeId })
    if (!task || task.patientId !== patientId || task.receipt) throw new CommandConflictError('预问诊任务已关闭')
    modify(task.content)
    const content = contentSchema.parse(task.content)
    const revision = expectedRevision ?? task.revision
    const result = this.unit.database.driver.prepare(`UPDATE previsit_task SET revision=revision+1,content=?
      WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND revision=? AND receipt IS NULL`)
      .run(JSON.stringify(content), workspaceId, epoch, scopeId, patientId, revision)
    if (!result.changes) throw new CommandConflictError('预问诊已更新或交出')
  }

  authorizeRecords: PrevisitTaskPort['authorizeRecords'] = (actor, scope, records) => {
    this.update(actor, scope, content => { content.records = [...records] })
  }

  private readonly pending = new Map<string, {
    workspaceId: string
    epoch: string
    visitId: string
    patientId: string
    revision: number
    text: string
    sessionId: string
    verified: boolean
    opening: boolean
    controller: AbortController
    progressListeners: Set<(event: PrevisitMultiStepProgressEvent) => void>
    previewListeners: Set<(text: string) => void>
    result: Promise<Suggestion>
  }>()

  acceptUtterance: PrevisitTaskPort['acceptUtterance'] = (session, input) => {
    return this.unit.runInTransaction(() => {
      const { workspaceId, epoch, scopeId: visitId, patientId, sessionId } = session
      const scope = { visitId, patientId }
      const task = this.find(session)
      if (!task || task.patientId !== patientId || task.receipt) {
        throw new CommandConflictError('预问诊任务已关闭')
      }
      if (task.revision !== input.revision) {
        throw new CommandConflictError('预问诊已更新或交出')
      }
      if (input.expectedFactsVersion !== undefined) {
        const currentFacts = this.facts.read(session, scope)!
        if (currentFacts.version !== input.expectedFactsVersion) {
          throw new CommandConflictError('就诊事实版本已变化')
        }
      }
      const existingRows = z.array(utteranceRowSchema).parse(this.unit.database.driver.prepare(`
        SELECT utterance_id AS utteranceId, session_id AS sessionId, turn, base_revision AS baseRevision,
               text, source, accepted_at AS acceptedAt, status
        FROM previsit_task_utterance
        WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=?
          AND status='pending' AND base_revision=?
        ORDER BY accepted_at ASC, utterance_id ASC
      `).all(workspaceId, epoch, visitId, patientId, input.revision))
      const expectedSource = input.source ?? null
      const same = existingRows.find(row =>
        row.sessionId === sessionId && row.text === input.text && row.source === expectedSource,
      )
      if (same) {
        return previsitAcceptedUtteranceSchema.parse({
          utteranceId: same.utteranceId,
          sessionId: same.sessionId,
          turn: same.turn,
          text: same.text,
          at: same.acceptedAt,
          ...(same.source && { source: same.source }),
        })
      }
      const key = JSON.stringify([workspaceId, epoch, visitId, patientId, input.revision])
      const active = this.pending.get(key)
      if (existingRows.length > 0 && active && !active.opening) {
        throw new CommandConflictError('本轮正在处理其他原话')
      }
      const committedCount = task.content.messages.filter(item => item.sessionId === sessionId).length
      const maxRow = z.object({ maxTurn: z.int().nonnegative().nullable() }).parse(this.unit.database.driver.prepare(`
        SELECT MAX(turn) AS maxTurn
        FROM previsit_task_utterance
        WHERE workspace_id=? AND epoch=? AND visit_id=? AND session_id=?
      `).get(workspaceId, epoch, visitId, sessionId))
      const turn = 1 + Math.max(committedCount, maxRow.maxTurn ?? 0)
      const scenarioRunId = this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch)
      const nowMs = this.unit.businessClock.now({ workspaceId, epoch, ...(scenarioRunId && { scenarioRunId }) })
      const acceptedAt = new Date(nowMs).toISOString()
      const utteranceId = randomUUID()
      this.unit.database.driver.prepare(`
        INSERT INTO previsit_task_utterance
          (workspace_id, epoch, visit_id, patient_id, utterance_id, session_id, turn, base_revision, text, source, accepted_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(workspaceId, epoch, visitId, patientId, utteranceId, sessionId, turn, input.revision, input.text, expectedSource, acceptedAt)
      return previsitAcceptedUtteranceSchema.parse({
        utteranceId,
        sessionId,
        turn,
        text: input.text,
        at: acceptedAt,
        ...(input.source && { source: input.source }),
      })
    })
  }

  abortActive: PrevisitTaskPort['abortActive'] = (actor, scope) => {
    let aborted = false
    for (const [key, entry] of this.pending) {
      if (
        entry.workspaceId === actor.workspaceId
        && entry.epoch === actor.epoch
        && entry.visitId === scope.visitId
        && entry.patientId === scope.patientId
      ) {
        this.pending.delete(key)
        entry.controller.abort(new CommandConflictError('预问诊任务已交接'))
        aborted = true
      }
    }
    return aborted
  }

  suggest: PrevisitTaskPort['suggest'] = async (session, text, respondent, context) => {
    const task = this.find(session)
    if (!task) throw new CommandConflictError('预问诊任务不存在')
    const view = this.view(session, task)
    if (view.receipt) throw new CommandConflictError('预问诊任务已关闭')
    const key = JSON.stringify([session.workspaceId, session.epoch, session.scopeId, session.patientId, view.revision])
    const current = this.pending.get(key)
    if (current?.opening && text) {
      current.controller.abort()
    } else if (current) {
      // 只允许相同核验权限的开场跨入口合并。原话的出处必须绑定提交会话。
      if (current.text !== text || current.verified !== session.verified || (text && current.sessionId !== session.sessionId)) {
        throw new CommandConflictError('本轮正在处理其他原话')
      }
      if (context?.onProgress) current.progressListeners.add(context.onProgress)
      if (context?.onPreview) current.previewListeners.add(context.onPreview)
      try {
        return await current.result
      } finally {
        if (context?.onProgress) current.progressListeners.delete(context.onProgress)
        if (context?.onPreview) current.previewListeners.delete(context.onPreview)
      }
    }
    const { records = [], collections = [], intake, tracking } = task.content
    const waiting = this.waitingRoom?.(session, text)
    const resolvedContext = context ? { ...waiting, ...context } : waiting
    const registration = resolvedContext?.registration ?? view.registration
    const revisit = resolvedContext?.revisit ?? intake?.visit === 'return'
    const { layers, terms } = knowledge(this.declarations, session, { ...resolvedContext, registration, revisit }, collections)
    const trusted = intake && intakeContext(intake)
    const controller = new AbortController()
    const signal = resolvedContext?.signal ? AbortSignal.any([controller.signal, resolvedContext.signal]) : controller.signal
    const progressListeners = new Set<(event: PrevisitMultiStepProgressEvent) => void>()
    const previewListeners = new Set<(text: string) => void>()
    if (resolvedContext?.onProgress) progressListeners.add(resolvedContext.onProgress)
    if (resolvedContext?.onPreview) previewListeners.add(resolvedContext.onPreview)
    const emitProgress = (event: PrevisitMultiStepProgressEvent) => {
      for (const listener of progressListeners) listener(event)
    }
    const emitPreview = (preview: string) => {
      for (const listener of previewListeners) listener(preview)
    }
    const runtime = this.runtime()
    const mergedRecords = [...records, ...this.hospitalRecords?.(session) ?? [], ...this.evidence.submittedMaterials?.(session) ?? []]
    const mergedForbidden = [...terms, ...trusted?.forbiddenTerms ?? [], ...resolvedContext?.forbiddenTerms ?? []]
    const effectiveRespondent = intake?.respondent ?? respondent
    const multiStepReady = Boolean(
      runtime?.previsitMultiStepProvider
      && runtime.executePrevisitMultiStepTurn
      && (runtime.previsitMultiStepProvider.isAvailable?.(session.workspaceId) ?? true),
    )
    const result = (multiStepReady
      ? (text
          ? suggestMultiStep(runtime!, this.declarations, session, view, text, effectiveRespondent, {
              ...trusted,
              simulationPhase: resolvedContext?.simulationPhase,
              signal,
              registration,
              departmentCode: resolvedContext?.departmentCode,
              clinicCode: resolvedContext?.clinicCode,
              revisit,
              layers,
              visitDate: task.visitDate,
              records: mergedRecords,
              forbiddenTerms: mergedForbidden,
              previousTracking: tracking,
              onProgress: emitProgress,
              onPreview: emitPreview,
            })
          : Promise.resolve<Suggestion>({
              rejected: [],
              revision: view.revision,
              expectedVersion: view.visitFacts.version,
              output: {
                reply: openingReply(effectiveRespondent),
                gap: null,
                guides: [],
                card: null,
                intents: [],
                changes: [],
                needsOnsite: false,
                closure: null,
              },
            }))
      : suggest(runtime, session, view, text, effectiveRespondent, {
          ...trusted,
          simulationPhase: resolvedContext?.simulationPhase,
          signal,
          registration,
          visit: revisit ? 'return' : 'first',
          layers,
          visitDate: task.visitDate,
          records: mergedRecords,
          forbiddenTerms: mergedForbidden,
        })
    ).then(suggestion => {
      if (controller.signal.aborted) {
        throw new CommandConflictError(text ? '预问诊任务已交接' : '患者已开始填写')
      }
      return suggestion
    })
    this.pending.set(key, {
      workspaceId: session.workspaceId,
      epoch: session.epoch,
      visitId: session.scopeId,
      patientId: session.patientId,
      revision: view.revision,
      text,
      result,
      sessionId: session.sessionId,
      verified: session.verified,
      opening: !text,
      controller,
      progressListeners,
      previewListeners,
    })
    try {
      return await result
    } finally {
      if (this.pending.get(key)?.result === result) this.pending.delete(key)
    }
  }

  summarize(session: PatientChannelSession, view: PrevisitTaskView, text: string, signal: AbortSignal) {
    const records = [
      ...this.find(session)?.content.records ?? [],
      ...this.hospitalRecords?.(session) ?? [],
      ...this.evidence.submittedMaterials?.(session) ?? [],
    ]
    // 仅提供可见资料的目录，不传结果、正文、处方明细或内部标识。
    const materials = records.flatMap(item => {
      if (item.type !== 'document' || item.category === 'irrelevant' || item.category === 'unrecognized') return []
      if (item.origin === 'hospital' && !session.verified) return []
      return [{ name: item.name, date: item.date, origin: item.origin }]
    })
    return summarizePrevisit(this.runtime(), session, view, text, materials, signal)
  }

  begin(session: PatientChannelSession, simulated: boolean, brief?: { chiefComplaint: string; summary: string }) {
    this.update(session, { visitId: session.scopeId, patientId: session.patientId }, content => {
      if (simulated) content.simulation = []
      if (brief) content.organization = { ...brief, questions: [] }
    })
  }

  record(actor: ActorContext, session: PatientChannelSession, at: string, text: string, suggestion?: Suggestion, revision?: number, sourceKind?: 'guide', options?: RecordTurnOptions) {
    const { sessionId, scopeId: visitId, patientId } = session
    const scope = { visitId, patientId }
    let result = rawTurn()
    this.update(session, scope, content => {
      const current = this.facts.read(actor, scope)!
      if (options?.expectedFactsVersion !== undefined && current.version !== options.expectedFactsVersion) {
        throw new CommandConflictError('就诊事实版本已变化')
      }
      const { messages, turns } = content
      const accepted = options?.acceptedUtterance
      if (accepted && (accepted.sessionId !== sessionId || accepted.text !== text || accepted.source !== sourceKind)) {
        throw new CommandConflictError('已受理原话不匹配')
      }
      const turn = accepted?.turn ?? (1 + messages.filter(item => item.sessionId === sessionId).length)
      const messageAt = accepted?.at ?? at
      messages.push({ text, at: messageAt, sessionId, turn, ...(sourceKind && { source: sourceKind }) })
      if (accepted) {
        const committed = this.unit.database.driver.prepare(`
          UPDATE previsit_task_utterance SET status='committed'
          WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND utterance_id=? AND status='pending'
        `).run(session.workspaceId, session.epoch, visitId, patientId, accepted.utteranceId)
        if (!committed.changes) throw new CommandConflictError('已受理原话状态已变化')
        const baseRevision = revision ?? suggestion?.revision
        if (baseRevision !== undefined) {
          this.unit.database.driver.prepare(`
            DELETE FROM previsit_task_utterance
            WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=?
              AND status='pending' AND base_revision<=? AND utterance_id<>?
          `).run(session.workspaceId, session.epoch, visitId, patientId, baseRevision, accepted.utteranceId)
        } else {
          this.unit.database.driver.prepare(`
            DELETE FROM previsit_task_utterance
            WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=?
              AND status='pending' AND utterance_id<>?
              AND base_revision<=(SELECT revision FROM previsit_task WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=?)
          `).run(
            session.workspaceId, session.epoch, visitId, patientId, accepted.utteranceId,
            session.workspaceId, session.epoch, visitId, patientId,
          )
        }
      }
      const reject = this.auditRejections(actor, sessionId, turn, suggestion)
      const stats = recordProcessing(content, turns.length + 1, suggestion)
      const resolveSource = (ref: { kind: string; sessionId?: string; turn?: number }) =>
        ref.kind === 'patient' ? messages.find(item => item.sessionId === ref.sessionId && item.turn === ref.turn)?.text : undefined
      const candidateWrite = options?.candidateWrite ?? suggestion?.candidateWrite
      const output = suggestion?.output
      if (output && suggestion) {
        const { changes, clues, collections, ...reply } = output
        content.collections = collections ?? []
        const { questions, departmentMismatch, chiefComplaint, summary } = reply
        const previousSubject = organizationState(content).speakingFor
        const subject = reply.speakingFor ?? previousSubject
        const source = (quote: string) => ({ kind: 'patient' as const, sessionId, turn, quote })
        let snapshot = current
        const updated = new Set<string>()
        if (candidateWrite) {
          for (const change of candidateWrite.changes) {
            if (change.factId) updated.add(change.factId)
          }
          snapshot = this.facts.writeInCurrentTransaction(actor, scope, candidateWrite, resolveSource)
        } else {
          const batch = changes.flatMap(({ quote, ...fact }) => {
            const old = current.facts.find(item => item.factId === fact.factId)
            const value = visitFactWriteSchema.shape.changes.element.safeParse({
              ...fact, subject: fact.subject ?? subject, sources: [...(old?.sources ?? []), source(quote)],
            })
            if (!value.success || (fact.factId && (!old || updated.has(fact.factId)))) {
              if (value.success) stats.rejected.push('fact-id')
              else rejectSchema(stats, 'write-schema', fact, value.error.issues)
              reject('change')
              return []
            }
            // 模型可能复述旧事实。没有实际修订时，不能把本轮无关的原话追加为新出处。
            if (old && old.subject === value.data.subject && old.concept === value.data.concept
              && old.conceptName === value.data.conceptName && old.status === value.data.status
              && old.unknownReason === value.data.unknownReason
              && old.time === value.data.time && isDeepStrictEqual(old.q, value.data.q)) {
              stats.rejected.push('unchanged')
              return []
            }
            if (fact.factId) updated.add(fact.factId)
            return [value.data]
          })
          const acceptedClues = clues?.slice(0, 64 - current.clues.length)
          if (acceptedClues?.length !== clues?.length) reject('limit')
          if (batch.length || acceptedClues?.length) {
            snapshot = this.facts.writeInCurrentTransaction(actor, scope, {
              expectedVersion: suggestion.expectedVersion, changes: batch,
              ...(acceptedClues?.length && { clues: [...current.clues, ...acceptedClues.map(({ title, quote }) =>
                ({ clueId: randomUUID(), title, status: 'not-uploaded' as const, source: source(quote) }))] }),
            }, resolveSource)
          }
        }
        result = {
          ...reply,
          ...(content.simulation && !turns.length && content.organization?.summary && !reply.summary
            ? { summary: content.organization.summary.slice(0, 2000), chiefComplaint: content.organization.chiefComplaint } : {}),
          ...(suggestion.presentation && { presentation: suggestion.presentation }),
          ...(suggestion.widget !== undefined ? { widget: suggestion.widget } : {}),
          mode: 'model',
          changes: snapshot.facts.filter(item => item.version > current.version),
        }
        stats.accepted = result.changes.length
        // 更正或切换代填对象后，不能沿用旧主体的主诉和摘要。
        const reset = updated.size > 0 || subject !== previousSubject
        content.organization = {
          ...(output.needsOnsite && { priority: { sessionId, turn } }),
          ...content.organization, questions: [...new Set([...(content.organization?.questions ?? []), ...(questions ?? [])])].slice(0, 64),
          chiefComplaint: chiefComplaint ?? (reset ? undefined : content.organization?.chiefComplaint),
          summary: summary ?? (reset ? undefined : content.organization?.summary),
          ...(departmentMismatch && { departmentMismatch }),
        }
        delete content.organization.degraded
      } else if (candidateWrite) {
        const snapshot = this.facts.writeInCurrentTransaction(actor, scope, candidateWrite, resolveSource)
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
        content.tracking = suggestion.trackingPatch
      }
      if (suggestion?.suspectedRisks?.length) {
        content.suspectedRisks = [
          ...(content.suspectedRisks ?? []),
          ...suggestion.suspectedRisks.map(risk => ({
            sessionId,
            turn,
            at: messageAt,
            quote: risk.quote,
            label: risk.label,
          })),
        ].slice(0, 32)
      }
      if (content.organization?.priority) {
        delete result.presentation
        result = { ...result, needsOnsite: true, gap: null, card: null, guides: [], closure: null,
          reply: '请马上告诉身边的工作人员，或去分诊台求助。' }
      } else if (result.closure) {
        result = { ...result, gap: null, guides: [] }
      }
      if (result.mode === 'raw') recordFallback(content, turns.length + 1, suggestion)
      content.organized = result.mode === 'model'
      turns.push(result)
      content.simulation?.push({
        turn, source: turn === 1 ? 'preset' : 'model', status: result.mode === 'raw' ? 'degraded' : 'success',
      })
    }, revision ?? suggestion?.revision)
    return result
  }

  organize: PrevisitTaskPort['organize'] = (actor, scope, input, expectedRevision) => {
    this.update(actor, scope, content => {
      const organization = previsitOrganizationSchema.parse(input)
      const ref = organization.priority
      if (ref && !content.messages.some(item => item.sessionId === ref.sessionId && item.turn === ref.turn)) {
        throw new CommandConflictError('优先风险缺少原话')
      }
      if (organization.degraded && (this.facts.read(actor, scope)?.facts.length ?? 0) > 0) {
        throw new CommandConflictError('存在就诊事实时不能标记未经智能整理')
      }
      content.organization = { ...organization, chiefComplaint: content.organization?.chiefComplaint }
      content.organized = !organization.degraded && !!content.messages.length
    }, expectedRevision)
  }

  submit: PrevisitTaskPort['submit'] = (actor, scope, handedAt, options) => {
    this.freeze(actor, scope, handedAt, 'patient', options?.revision, options?.patientFailed, options?.expectedFactsVersion)
  }

  receive(actor: ActorContext, scope: TaskScope, now: string) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task) return
    if (!task.receipt) this.freeze(actor, scope, now, 'reception', task.revision)
    return this.handoff(actor, scope)
  }

  supplements: PrevisitTaskPort['supplements'] = (actor, scope) => {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task || task.patientId !== scope.patientId) throw new CommandConflictError('预问诊任务不存在')
    return this.listSupplements(actor, scope)
  }

  supplement: PrevisitTaskPort['supplement'] = (actor, session, at, input) => {
    const { workspaceId, epoch, scopeId: visitId, patientId, sessionId } = session
    if (actor.workspaceId !== workspaceId || actor.epoch !== epoch) {
      throw new CommandConflictError('预问诊任务不存在')
    }
    const task = this.find(session)
    if (!task || task.patientId !== patientId) throw new CommandConflictError('预问诊任务不存在')
    if (!task.receipt) throw new CommandConflictError('预问诊尚未交接，请直接发送消息')
    const speakingFor = organizationState(task.content).speakingFor
    const author = input.author ?? (speakingFor && speakingFor !== 'self' ? 'family' : 'patient')
    const source = input.source ?? 'patient-text'
    const record = previsitSupplementSchema.parse({
      supplementId: randomUUID(),
      sessionId,
      author,
      source,
      text: input.text,
      at,
    })
    this.unit.database.driver.prepare(`
      INSERT INTO previsit_task_supplement
        (workspace_id, epoch, visit_id, patient_id, supplement_id, session_id, author, source, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      workspaceId,
      epoch,
      visitId,
      patientId,
      record.supplementId,
      record.sessionId,
      record.author,
      record.source,
      record.text,
      record.at,
    )
    return record
  }

  private freeze(
    actor: ActorContext,
    scope: TaskScope,
    handedAt: string,
    method: 'patient' | 'reception',
    revision?: number,
    patientFailed = false,
    expectedFactsVersion?: number,
  ) {
    this.unit.runInTransaction(() => {
      const task = this.find({ ...actor, scopeId: scope.visitId })
      if (!task || task.patientId !== scope.patientId || task.receipt) throw new CommandConflictError('预问诊任务已关闭')
      if (revision !== undefined && task.revision !== revision) throw new CommandConflictError('预问诊已更新或交出')
      const currentFacts = this.facts.read(actor, scope)!
      if (expectedFactsVersion !== undefined && currentFacts.version !== expectedFactsVersion) {
        throw new CommandConflictError('就诊事实版本已变化')
      }
      if (task.content.organization?.degraded && currentFacts.facts.length > 0) {
        throw new CommandConflictError('存在就诊事实时不能标记未经智能整理')
      }
      this.abortActive(actor, scope)
      const pendingUtterances = this.listUtterances(actor, scope, 'pending')
      if (pendingUtterances.length > 0) {
        this.unit.database.driver.prepare(`
          UPDATE previsit_task_utterance SET status='unorganized'
          WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND status='pending'
        `).run(actor.workspaceId, actor.epoch, scope.visitId, scope.patientId)
        task.content.organized = false
      }
      // 未提交的尝试只有状态，不产生患者原话或事实。与交接回执一次冻结。
      const simulation = task.content.simulation
      // 自动确认前也使用患者页的核对控件，交接后不再提示重复提交。
      const last = task.content.turns.at(-1)
      if (simulation && method === 'patient' && last && !last.needsOnsite && (last.closure || last.mode === 'raw')) {
        delete last.presentation
        last.reply = last.mode === 'raw' ? '本轮未能完成整理，已保留您的原话。' : '已记录您提供的情况，将交给接诊医生。'
        last.gap = null
        last.guides = []
        last.card = null
        last.widget = null
      }
      if (simulation && (method === 'reception' || patientFailed)) {
        const turn = task.content.messages.length + 1
        simulation.push({ turn, source: turn === 1 ? 'preset' : 'model', status: patientFailed ? 'degraded' : 'aborted' })
      }
      const factsVersion = currentFacts.version
      const receipt = receiptSchema.parse({ factsVersion, method, reviewed: method === 'patient', handedAt, version: 1 })
      const result = this.unit.database.driver.prepare(`UPDATE previsit_task SET revision=revision+1,receipt=?,content=?
        WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND revision=? AND receipt IS NULL`)
        .run(JSON.stringify(receipt), JSON.stringify(task.content), actor.workspaceId, actor.epoch, scope.visitId, scope.patientId, revision ?? task.revision)
      if (!result.changes) throw new CommandConflictError('预问诊已更新或交出')
    })
  }

  turnDiagnostics(actor: ActorContext, scope: TaskScope) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task?.receipt || task.patientId !== scope.patientId) throw new CommandConflictError('预问诊未交出')
    return {
      fallbacks: new Map(task.content.fallbacks?.map(({ turn, reason }) => [turn, reason] as const)),
      processing: new Map(task.content.processing?.map(({ turn, stats }) => [turn, stats] as const)),
    }
  }

  progressByVisit(actor: ActorContext, scopes: TaskScope[]) {
    const progress = new Map<string, { rounds: number; handedOff: boolean }>()
    if (!scopes.length) return progress
    const patients = new Map(scopes.map(scope => [scope.visitId, scope.patientId]))
    const rows = z.array(z.object({
      visitId: z.string(), patientId: z.string(), rounds: z.int().nonnegative(), handedOff: z.union([z.literal(0), z.literal(1)]),
    })).parse(this.unit.database.driver.prepare(`
      SELECT visit_id AS visitId, patient_id AS patientId, json_array_length(content, '$.messages') AS rounds,
        receipt IS NOT NULL AS handedOff
      FROM previsit_task WHERE workspace_id=? AND epoch=? AND visit_id IN (SELECT value FROM json_each(?))
    `).all(actor.workspaceId, actor.epoch, JSON.stringify([...patients.keys()])))
    for (const row of rows) {
      if (patients.get(row.visitId) === row.patientId) progress.set(row.visitId, { rounds: row.rounds, handedOff: row.handedOff === 1 })
    }
    return progress
  }

  simulationTurns(actor: ActorContext, scope: TaskScope) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task?.receipt || task.patientId !== scope.patientId || !task.content.simulation) {
      throw new CommandConflictError('自动预问诊未交出')
    }
    return task.content.turns
  }

  liveLinkedClueIds: PrevisitTaskPort['liveLinkedClueIds'] = (actor, scope, clues) => {
    const pending = new Set(this.facts.pendingClues(actor, scope, clues).map(item => item.clueId))
    return clues.flatMap(({ clueId }) => clueId && !pending.has(clueId) ? [clueId] : [])
  }

  handoff(actor: ActorContext, scope: TaskScope) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task?.receipt || task.patientId !== scope.patientId) return
    const { factsVersion, ...receipt } = task.receipt
    const visitFacts = this.facts.read(actor, scope, factsVersion)
    if (!visitFacts) throw new CommandConflictError('交接引用的事实版本不存在')
    const { organization, messages, suspectedRisks } = task.content
    const unorganizedMessages = this.listUtterances(actor, scope, 'unorganized')
    const ref = organization?.priority
    const risk = ref && messages.find(item => item.sessionId === ref.sessionId && item.turn === ref.turn)
    return previsitHandoffSchema.parse({
      ...receipt, messages, visitFacts, ...(task.content.simulation && { simulation: task.content.simulation }),
      ...organizationState(task.content),
      ...(unorganizedMessages.length > 0 && { organized: false, unorganizedMessages }),
      ...(suspectedRisks?.length ? { suspectedRisks } : {}),
      ...(task.content.turns.some(turn => turn.intents.length) && {
        intents: task.content.turns.findLast(turn => turn.mode === 'model')?.intents,
      }),
      unasked: visitFacts.facts.filter(item => item.status === 'not-asked').map(item => item.factId),
      questions: organization?.questions ?? [],
      ...(organization?.departmentMismatch && { departmentMismatch: organization.departmentMismatch }),
      ...(risk && { priority: { quote: risk.text, at: risk.at } }),
      ...(organization?.chiefComplaint && { chiefComplaint: organization.chiefComplaint }),
      ...(organization?.summary && { summary: organization.summary }),
      ...(organization?.proxy && { proxy: organization.proxy }),
      ...(organization?.degraded && { degraded: organization.degraded }),
    })
  }
}
