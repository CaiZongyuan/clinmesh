import { isDeepStrictEqual } from 'node:util'
import { fallbackReasonSchema } from '../fallback.ts'
import { previsitRecordSchema } from '@clinmesh/contracts/patient-channel'
import { knowledge } from '../knowledge.ts'
import { previsitIntakeSchema, type PrevisitIntake } from '../intake.ts'
import { buildPrevisitForbiddenTerms } from '../output-guard.ts'
import { openingReply, rawTurn, suggest, type Suggestion, type TurnContext } from '../turn.ts'
import { visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { z } from 'zod'
import { previsitSimulationSchema, previsitOrganizationSchema, previsitHandoffSchema, previsitReceiptSchema, previsitTaskViewSchema, type PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import { CommandConflictError, type ActorContext, type KernelModelExecutionPort, type UnitOfWork } from '../../../kernel/index.ts'
import type { ClinicalEvidencePort, DiseasePackDeclarationReadPort, VisitFactsPort } from '../../clinical-evidence/ports.ts'
import type { PatientChannelSession, PatientChannelTarget } from '../../identity/ports.ts'
import type { PrevisitTaskPort, TaskScope } from '../ports.ts'

const contentSchema = previsitTaskViewSchema.pick({ opening: true, messages: true, registration: true, turns: true }).extend({
  simulation: previsitSimulationSchema.optional(),
  fallbacks: z.array(z.strictObject({ turn: z.int().positive(), reason: fallbackReasonSchema })).optional(),
  collections: z.array(z.string()).optional(),
  records: z.array(previsitRecordSchema).max(256).optional(),
  organization: previsitOrganizationSchema.optional(), intake: previsitIntakeSchema.optional(),
})
const receiptSchema = previsitReceiptSchema.safeExtend({ factsVersion: z.int().nonnegative() })
const taskSchema = z.object({
  revision: z.int().nonnegative(), patientId: z.string().min(1), visitDate: z.iso.date(),
  content: z.string().transform(value => contentSchema.parse(JSON.parse(value))),
  receipt: z.string().transform(value => receiptSchema.parse(JSON.parse(value))).nullable(),
})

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

export class PrevisitTasks implements PrevisitTaskPort {
  constructor(private unit: UnitOfWork, private evidence: ClinicalEvidencePort,
    private declarations: DiseasePackDeclarationReadPort, private facts: VisitFactsPort,
    private runtime: () => KernelModelExecutionPort | undefined) {}

  patientTurn?: Parameters<PrevisitTaskPort['bindPatientTurn']>[0]
  bindPatientTurn: PrevisitTaskPort['bindPatientTurn'] = record => { this.patientTurn = record }
  private waitingRoom?: Parameters<PrevisitTaskPort['bindWaitingRoom']>[0]
  bindWaitingRoom: PrevisitTaskPort['bindWaitingRoom'] = read => { this.waitingRoom = read }

  open(session: PatientChannelSession, revision: number, suggestion?: Suggestion) {
    this.update(session, { visitId: session.scopeId, patientId: session.patientId }, content => {
      if (content.opening || content.messages.length) throw new CommandConflictError('已开场')
      content.opening = {
        reply: suggestion?.output?.reply ?? openingReply(content.intake?.respondent),
        guides: suggestion?.output?.guides ?? [], card: suggestion?.presentation ?? null,
      }
    }, revision)
  }

  create: PrevisitTaskPort['create'] = (actor, input) => {
    const { workspaceId, epoch } = actor
    const { visitId, patientId, visitDate, registration } = input
    const content = contentSchema.parse({ registration, records: input.records, messages: [], intake: input.intake })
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
    const last = task.content.turns.at(-1)
    const display = this.waitingRoom?.(session)
    const speakingFor = task.content.turns.findLast(turn => turn.speakingFor)?.speakingFor
    return previsitTaskViewSchema.parse({
      ...(speakingFor && { speakingFor }),
      ...(last && { latestTurn: {
        reply: last.reply, guides: last.guides, nextTarget: last.gap, intents: last.intents, questions: last.questions,
        urgentInPerson: last.needsOnsite, wrapUp: last.closure !== null, wrapUpReason: last.closure,
        modelUnavailable: last.mode === 'raw',
        card: last.presentation ?? null,
      } }),
      ...(task.content.opening && { opened: true }),
      waiting: display?.waiting,
      opening: task.content.opening ?? { reply: openingReply(task.content.intake?.respondent), guides: [], card: null },
      visitFacts: {
        version: snapshot.version,
        facts: snapshot.facts.filter(item => item.sources.every(visible) && item.revisions.every(revision => visible(revision.source))),
        clues: snapshot.clues.filter(item => visible(item.source)),
      },
      revision: task.revision, turns: task.content.turns, messages: task.content.messages, registration: display?.registration ?? task.content.registration, ...(factsVersion === undefined ? {} : { receipt }),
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

  private readonly pending = new Map<string, { text: string; result: Promise<Suggestion> }>()

  suggest: PrevisitTaskPort['suggest'] = async (session, text, respondent, context) => {
    const task = this.find(session)
    if (!task) throw new CommandConflictError('预问诊任务不存在')
    const view = this.view(session, task)
    if (view.receipt) throw new CommandConflictError('预问诊任务已关闭')
    const key = JSON.stringify([session.workspaceId, session.epoch, session.scopeId, view.revision])
    const current = this.pending.get(key)
    if (current) {
      if (current.text !== text) throw new CommandConflictError('本轮正在处理其他原话')
      return current.result
    }
    const { records = [], collections = [], intake } = task.content
    context ??= this.waitingRoom?.(session)
    const registration = context?.registration ?? view.registration
    const revisit = context?.revisit ?? intake?.visit === 'return'
    const { layers, terms } = knowledge(this.declarations, session, { ...context, registration, revisit }, collections)
    const trusted = intake && intakeContext(intake)
    const result = suggest(this.runtime(), session, view, text, intake?.respondent ?? respondent, {
      ...trusted, signal: context?.signal, registration, visit: revisit ? 'return' : 'first', layers, visitDate: task.visitDate,
      records: [...records, ...this.evidence.submittedMaterials?.(session) ?? []],
      forbiddenTerms: [...terms, ...trusted?.forbiddenTerms ?? [], ...context?.forbiddenTerms ?? []],
    })
    this.pending.set(key, { text, result })
    try {
      return await result
    } finally {
      this.pending.delete(key)
    }
  }

  begin(session: PatientChannelSession, simulated: boolean) {
    this.update(session, { visitId: session.scopeId, patientId: session.patientId }, content => {
      if (simulated) content.simulation = []
    })
  }

  record(actor: ActorContext, session: PatientChannelSession, at: string, text: string, suggestion?: Suggestion, revision?: number, sourceKind?: 'guide') {
    const { sessionId, scopeId: visitId, patientId } = session
    const scope = { visitId, patientId }
    let result = rawTurn()
    this.update(session, scope, content => {
      const { messages, turns } = content
      const turn = 1 + messages.filter(item => item.sessionId === sessionId).length
      messages.push({ text, at, sessionId, turn, ...(sourceKind && { source: sourceKind }) })
      const reject = (reason: string) => this.unit.commands.auditRead(actor, 'previsit.reject.' + reason, { sessionId, turn }, 'failed')
      for (const reason of new Set(suggestion?.rejected)) reject(reason)
      const output = suggestion?.output
      if (output && suggestion) {
        const { changes, clues, collections, ...reply } = output
        content.collections = collections ?? []
        const { questions, departmentMismatch } = reply
        const subject = reply.speakingFor ?? turns.findLast(turn => turn.speakingFor)?.speakingFor
        const current = this.facts.read(actor, scope)!
        const source = (quote: string) => ({ kind: 'patient' as const, sessionId, turn, quote })
        const updated = new Set<string>()
        const batch = changes.flatMap(({ quote, ...fact }) => {
          const old = current.facts.find(item => item.factId === fact.factId)
          const value = visitFactWriteSchema.shape.changes.element.safeParse({
            ...fact, subject: fact.subject ?? subject, sources: [...(old?.sources ?? []), source(quote)],
          })
          if (!value.success || (fact.factId && (!old || updated.has(fact.factId)))) {
            console.info('[previsit] 候选未采纳 ' + (value.success ? 'fact-id' : 'write-schema'))
            reject('change')
            return []
          }
          // 模型可能复述旧事实。没有实际修订时，不能把本轮无关的原话追加为新出处。
          if (old && old.subject === value.data.subject && old.concept === value.data.concept
            && old.conceptName === value.data.conceptName && old.status === value.data.status
            && old.time === value.data.time && isDeepStrictEqual(old.q, value.data.q)) return []
          if (fact.factId) updated.add(fact.factId)
          return [value.data]
        })
        const acceptedClues = clues?.slice(0, 64 - current.clues.length)
        if (acceptedClues?.length !== clues?.length) reject('limit')
        const snapshot = batch.length || acceptedClues?.length ? this.facts.writeInCurrentTransaction(actor, scope, {
          expectedVersion: suggestion.expectedVersion, changes: batch,
          ...(acceptedClues?.length && { clues: [...current.clues, ...acceptedClues.map(({ title, quote }) =>
            ({ title, status: 'not-uploaded' as const, source: source(quote) }))] }),
        }, ref => ref.kind === 'patient' ? messages.find(item => item.sessionId === ref.sessionId && item.turn === ref.turn)?.text : undefined) : current
        result = { ...reply, ...(suggestion.presentation && { presentation: suggestion.presentation }), mode: 'model', changes: snapshot.facts.filter(item => item.version > current.version) }
        content.organization = {
          ...(output.needsOnsite && { priority: { sessionId, turn } }),
          ...content.organization, questions: [...new Set([...(content.organization?.questions ?? []), ...(questions ?? [])])].slice(0, 64),
          ...(departmentMismatch && { departmentMismatch }),
        }
        if (reply.speakingFor === 'self') delete content.organization.proxy
        else if (reply.speakingFor) content.organization.proxy = ({
          mother: '母亲', father: '父亲', brother: '兄弟', sister: '姐妹', spouse: '配偶', child: '子女', relative: '其他亲属',
        })[reply.speakingFor]
      }
      if (content.organization?.priority) {
        delete result.presentation
        result = { ...result, needsOnsite: true, gap: null, card: null, guides: [], closure: null,
          reply: '请马上告诉身边的工作人员，或去分诊台求助。' }
      } else if (result.closure) {
        result = { ...result, gap: null, guides: [] }
      }
      if (result.mode === 'raw') {
        const reason = suggestion?.fallbackReason ?? { category: 'unconfigured' as const }
        content.fallbacks ??= []
        content.fallbacks.push({ turn: turns.length + 1, reason })
        console.warn('[previsit] 原话降级 ' + JSON.stringify({ turn: turns.length + 1, ...reason }))
      }
      turns.push(result)
      content.simulation?.push({
        turn, source: turn === 1 ? 'preset' : 'model', status: result.mode === 'raw' ? 'degraded' : 'success',
      })
    }, revision ?? suggestion?.revision)
    return result
  }

  organize: PrevisitTaskPort['organize'] = (actor, scope, input) => {
    this.update(actor, scope, content => {
      const organization = previsitOrganizationSchema.parse(input)
      const ref = organization.priority
      if (ref && !content.messages.some(item => item.sessionId === ref.sessionId && item.turn === ref.turn)) {
        throw new CommandConflictError('优先风险缺少原话')
      }
      if (organization.degraded && (this.facts.read(actor, scope)?.facts.length ?? 0) > 0) {
        throw new CommandConflictError('存在就诊事实时不能标记未经智能整理')
      }
      content.organization = organization
    })
  }

  submit: PrevisitTaskPort['submit'] = (actor, scope, handedAt, options) => {
    this.freeze(actor, scope, handedAt, 'patient', options?.revision, options?.patientFailed)
  }

  receive(actor: ActorContext, scope: TaskScope, now: string) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task) return
    if (!task.receipt) this.freeze(actor, scope, now, 'reception', task.revision)
    return this.handoff(actor, scope)
  }

  private freeze(actor: ActorContext, scope: TaskScope, handedAt: string, method: 'patient' | 'reception',
    revision?: number, patientFailed = false) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task || task.patientId !== scope.patientId || task.receipt) throw new CommandConflictError('预问诊任务已关闭')
    // 未提交的尝试只有状态，不产生患者原话或事实。与交接回执一次冻结。
    const simulation = task.content.simulation
    if (simulation && (method === 'reception' || patientFailed)) {
      const turn = task.content.messages.length + 1
      simulation.push({ turn, source: turn === 1 ? 'preset' : 'model', status: patientFailed ? 'degraded' : 'aborted' })
    }
    const currentFacts = this.facts.read(actor, scope)!
    if (task.content.organization?.degraded && currentFacts.facts.length > 0) {
      throw new CommandConflictError('存在就诊事实时不能标记未经智能整理')
    }
    const factsVersion = currentFacts.version
    const receipt = receiptSchema.parse({ factsVersion, method, reviewed: method === 'patient', handedAt, version: 1 })
    const result = this.unit.database.driver.prepare(`UPDATE previsit_task SET revision=revision+1,receipt=?,content=?
      WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND revision=? AND receipt IS NULL`)
      .run(JSON.stringify(receipt), JSON.stringify(task.content), actor.workspaceId, actor.epoch, scope.visitId, scope.patientId, revision ?? task.revision)
    if (!result.changes) throw new CommandConflictError('预问诊已更新或交出')
  }

  fallbackReasons(actor: ActorContext, scope: TaskScope) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task?.receipt || task.patientId !== scope.patientId) throw new CommandConflictError('预问诊未交出')
    return new Map(task.content.fallbacks?.map(({ turn, reason }) => [turn, reason]))
  }

  simulationTurns(actor: ActorContext, scope: TaskScope) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task?.receipt || task.patientId !== scope.patientId || !task.content.simulation) {
      throw new CommandConflictError('自动预问诊未交出')
    }
    return task.content.turns
  }

  handoff(actor: ActorContext, scope: TaskScope) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task?.receipt || task.patientId !== scope.patientId) return
    const { factsVersion, ...receipt } = task.receipt
    const visitFacts = this.facts.read(actor, scope, factsVersion)
    if (!visitFacts) throw new CommandConflictError('交接引用的事实版本不存在')
    const { organization, messages } = task.content
    const ref = organization?.priority
    const risk = ref && messages.find(item => item.sessionId === ref.sessionId && item.turn === ref.turn)
    return previsitHandoffSchema.parse({
      ...receipt, messages, visitFacts, ...(task.content.simulation && { simulation: task.content.simulation }), organized: task.content.turns.some(turn => turn.mode === 'model'),
      ...(task.content.turns.some(turn => turn.intents.length) && {
        intents: task.content.turns.findLast(turn => turn.mode === 'model')?.intents,
      }),
      unasked: visitFacts.facts.filter(item => item.status === 'not-asked').map(item => item.factId),
      questions: organization?.questions ?? [],
      ...(organization?.departmentMismatch && { departmentMismatch: organization.departmentMismatch }),
      ...(risk && { priority: { quote: risk.text, at: risk.at } }),
      ...(organization?.summary && { summary: organization.summary }),
      ...(organization?.proxy && { proxy: organization.proxy }),
      ...(organization?.degraded && { degraded: organization.degraded }),
    })
  }
}
