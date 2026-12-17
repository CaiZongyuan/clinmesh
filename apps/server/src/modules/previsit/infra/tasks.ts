import { z } from 'zod'
import { previsitOrganizationSchema, previsitHandoffSchema, previsitReceiptSchema, previsitTaskViewSchema, type PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import { CommandConflictError, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import type { VisitFactsPort } from '../../clinical-evidence/ports.ts'
import type { PatientChannelSession, PatientChannelTarget } from '../../identity/ports.ts'
import type { PrevisitTaskPort, TaskScope } from '../ports.ts'

const contentSchema = previsitTaskViewSchema.pick({ messages: true, registration: true }).extend({ organization: previsitOrganizationSchema.optional() })
const receiptSchema = previsitReceiptSchema.safeExtend({ factsVersion: z.int().nonnegative() })
const taskSchema = z.object({
  revision: z.int().nonnegative(), patientId: z.string().min(1), visitDate: z.iso.date(),
  content: z.string().transform(value => contentSchema.parse(JSON.parse(value))),
  receipt: z.string().transform(value => receiptSchema.parse(JSON.parse(value))).nullable(),
})

export class PrevisitTasks implements PrevisitTaskPort {
  constructor(private unit: UnitOfWork, private facts: VisitFactsPort) {}

  create: PrevisitTaskPort['create'] = (actor, input) => {
    const { workspaceId, epoch } = actor
    const { visitId, patientId, visitDate, registration } = input
    const content = contentSchema.parse({ registration, messages: [] })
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

  view(session: PatientChannelSession): PrevisitTaskView {
    const task = this.find(session)
    if (!task || task.patientId !== session.patientId) throw new CommandConflictError('预问诊任务不存在')
    const { factsVersion, ...receipt } = task.receipt ?? {}
    return previsitTaskViewSchema.parse({
      revision: task.revision, messages: task.content.messages, registration: task.content.registration, ...(factsVersion === undefined ? {} : { receipt }),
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

  record(session: PatientChannelSession, at: string, text?: string, revision?: number) {
    const { sessionId, scopeId: visitId, patientId } = session
    this.update(session, { visitId, patientId }, ({ messages }) => {
      if (!text) return
      const turn = 1 + messages.filter(item => item.sessionId === sessionId).length
      messages.push({ text, at, sessionId, turn })
    }, revision)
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

  submit(actor: ActorContext, scope: TaskScope, handedAt: string, revision?: number) {
    this.freeze(actor, scope, handedAt, 'patient', revision)
  }

  receive(actor: ActorContext, scope: TaskScope, now: string) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    if (!task) return
    if (!task.receipt) this.freeze(actor, scope, now, 'reception', task.revision)
    return this.handoff(actor, scope)
  }

  private freeze(actor: ActorContext, scope: TaskScope, handedAt: string, method: 'patient' | 'reception', revision?: number) {
    const task = this.find({ ...actor, scopeId: scope.visitId })
    const currentFacts = this.facts.read(actor, scope)!
    if (task?.content.organization?.degraded && currentFacts.facts.length > 0) {
      throw new CommandConflictError('存在就诊事实时不能标记未经智能整理')
    }
    const factsVersion = currentFacts.version
    const receipt = receiptSchema.parse({ factsVersion, method, reviewed: method === 'patient', handedAt, version: 1 })
    const result = this.unit.database.driver.prepare(`UPDATE previsit_task SET revision=revision+1,receipt=?
      WHERE workspace_id=? AND epoch=? AND visit_id=? AND patient_id=? AND (revision=? OR ? IS NULL) AND receipt IS NULL`)
      .run(JSON.stringify(receipt), actor.workspaceId, actor.epoch, scope.visitId, scope.patientId, revision ?? null, revision ?? null)
    if (!result.changes) throw new CommandConflictError('预问诊已更新或交出')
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
      ...receipt, messages, visitFacts,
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
