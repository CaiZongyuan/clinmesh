import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { previsitOrganizationSchema, previsitTaskInputSchema, previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { apiErrorBody, invalidInputResponse, requestIdempotencyKey } from '../../http/http-helpers.ts'
import { CommandConflictError, KERNEL_MODEL_EXECUTION_PORT, getTablesByOwner, type ModuleDefinition } from '../../kernel/index.ts'
import { CLINICAL_EVIDENCE_PORT, DISEASE_PACK_DECLARATION_READ_PORT, InvalidVisitFactSource, VISIT_FACTS_PORT } from '../clinical-evidence/ports.ts'
import { IDENTITY_PORT, IdentityError, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import { PREVISIT_TASK_PORT } from './ports.ts'
import { PrevisitTasks } from './infra/tasks.ts'

class PrevisitTaskNotFoundError extends Error {}

const organizeRequestSchema = z.strictObject({
  input: z.strictObject({
    facts: visitFactWriteSchema.optional(),
    organization: previsitOrganizationSchema.optional(),
  }).refine(value => value.facts !== undefined || value.organization !== undefined),
})

const organizeResponseDataSchema = z.strictObject({
  revision: z.int().nonnegative(),
  factsVersion: z.int().nonnegative(),
  factIds: z.array(z.uuid()),
})

export const previsitModule: ModuleDefinition = {
  id: 'previsit',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'clinical-evidence'],
  ownedTables: getTablesByOwner('previsit'),
  providesPorts: [PREVISIT_TASK_PORT],
  consumesPorts: [CLINICAL_EVIDENCE_PORT, DISEASE_PACK_DECLARATION_READ_PORT, VISIT_FACTS_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT],
  register(context) {
    const unit = context.unitOfWork
    if (!unit) throw new Error('预问诊需要工作单元')
    const visitFacts = context.ports.resolve(VISIT_FACTS_PORT)
    const tasks = new PrevisitTasks(unit, context.ports.resolve(CLINICAL_EVIDENCE_PORT),
      context.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT), visitFacts,
      () => context.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT))
    context.ports.register(PREVISIT_TASK_PORT, tasks, { providerModuleId: 'previsit' })
    const identity = context.ports.resolve(IDENTITY_PORT)
    const channel = context.ports.resolve(PATIENT_CHANNEL_PORT)
    const router = new Hono()
    router.onError((error, c) => {
      if (error instanceof IdentityError) return c.json(apiErrorBody(c, error.code, error.message), error.status)
      if (error instanceof PrevisitTaskNotFoundError) return c.json(apiErrorBody(c, 'PREVISIT_TASK_NOT_FOUND', '预问诊任务不存在'), 404)
      if (error instanceof InvalidVisitFactSource) return c.json(apiErrorBody(c, 'INVALID_SOURCE', '就诊事实出处不符'), 400)
      if (error instanceof CommandConflictError) return c.json(apiErrorBody(c, error.code, error.message || '预问诊已更新或交出'), 409)
      if (error instanceof SyntaxError || error instanceof z.ZodError) return invalidInputResponse(c)
      throw error
    })
    const path = '/api/patient-channel/previsit/task'
    router.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store')
      if (Object.keys(c.req.query()).length) return invalidInputResponse(c)
      await next()
    })
    router.get(path, async c => {
      const session = channel.authenticate(getCookie(c, 'cm_patient') ?? '')
      if (session.scopeKind !== 'previsit' || c.req.header('x-patient-page') !== session.sessionId) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      const wait = c.req.header('x-previsit-wait')
      const view = tasks.view(session)
      if (wait !== String(view.revision)) return c.json(view)
      // 只传递本会话可见的新快照，事件内容和其他就诊标识不下发。
      const ended = tasks.visitEnd?.(session)
      const signal = c.req.raw.signal
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(deadline)
          unsubscribe()
          signal.removeEventListener('abort', finish)
          resolve()
        }
        const deadline = setTimeout(finish, 25000)
        const unsubscribe = unit.commands.subscribe((scope, effects) => {
          if (session.workspaceId === scope.workspaceId && session.epoch === scope.epoch &&
            effects.some(({ reference }) => ['PatientChannelSession', 'PrevisitTask', 'Registration', 'Encounter', 'Task', 'OutpatientCase'].includes(reference.split('/')[0]!))) finish()
        })
        if (signal.aborted) finish()
        else signal.addEventListener('abort', finish, { once: true })
      })
      if (signal.aborted) return c.body(null, 204)
      try {
        const current = channel.authenticate(getCookie(c, 'cm_patient') ?? '')
        if (current.sessionId !== session.sessionId) throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
        return c.json(tasks.view(current))
      } catch (error) {
        // 订阅期间就诊结束，正常关闭本次等待，不再返回患者快照。
        if (error instanceof IdentityError && error.code === 'PATIENT_CHANNEL_ENTRY_INVALID' && ended?.()) return c.body(null, 204)
        throw error
      }
    })
    if (context.preset === 'previsit-only') {
      channel.registerResolver('previsit', (target, issuer) => {
        const task = tasks.find(target)
        if (!task) return
        return { patientId: task.patientId, visitDate: task.visitDate, canIssue: issuer?.roleCode === 'registrar' }
      })
    }
    router.post(path, async c => {
      identity.assertTrustedMutation(new Headers({ origin: c.req.header('origin') ?? '' }))
      const parsed = previsitTaskInputSchema.safeParse(await c.req.json())
      if (!parsed.success) return invalidInputResponse(c)
      const input = parsed.data
      const cookie = getCookie(c, 'cm_patient') ?? ''
      const page = c.req.header('x-patient-page') ?? ''
      const session = channel.authenticate(cookie)
      if (session.scopeKind !== 'previsit' || session.sessionId !== page) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      const view = tasks.view(session)
      const current = view.revision === input.revision
      if (current && input.action === 'message' && input.source === 'guide'
        && !(view.latestTurn ?? view.opening)?.guides.some(guide => guide === input.text)) return invalidInputResponse(c)
      const suggestion = input.action === 'open' && current && !view.messages.length && !view.opened
        ? await tasks.suggest(session, '', 'self')
        : input.action === 'message' && current
        ? await tasks.suggest(session, input.text, input.respondent ?? (view.speakingFor && view.speakingFor !== 'self' ? 'family' : 'self'))
        : undefined
      return c.json(channel.withPrevisitAnswer(cookie, page, (raw, _recorder, currentSession) => {
        const { patientId, sessionId, scopeId: visitId } = currentSession
        const receipt = unit.commands.execute({
          context: raw, operation: 'outpatient.previsit.answer', sourceModule: 'previsit',
          idempotencyKey: `previsit-task-${sessionId}-${input.revision}`,
          input: { sessionId, input }, expectedVersions: {}, dataSchema: previsitTaskViewSchema,
        }, () => {
          const now = new Date(unit.businessClock.now(raw)).toISOString()
          if (input.action === 'message') {
            const turn = tasks.record(raw, currentSession, now, input.text, suggestion, input.revision, input.source)
            tasks.patientTurn?.(currentSession, view, input.text, turn, now)
          }
          else if (input.action === 'open') tasks.open(raw, currentSession, input.revision, suggestion)
          else tasks.submit(raw, { visitId, patientId }, now, { revision: input.revision })
          return { data: tasks.view(currentSession), effects: [
            { kind: 'updated' as const, reference: `PrevisitTask/${visitId}`, versionId: String(input.revision + 1) },
          ] }
        })
        return receipt.data
      }))
    })
    router.post('/api/previsit/tasks/:visitId/organize', async c => {
      c.header('Cache-Control', 'no-store')
      identity.assertTrustedMutation(c.req.raw.headers)
      const { actor } = await identity.resolveSessionContext(c.req.raw.headers, { requirePractitionerRoleHeader: true })
      if (!['outpatient-doctor', 'registrar', 'admin'].includes(actor.roleCode)) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '无权整理预问诊任务')
      }
      const visitId = c.req.param('visitId')
      const { input } = organizeRequestSchema.parse(await c.req.json())
      return c.json(unit.commands.execute({
        context: actor, operation: 'previsit.task.organize', sourceModule: 'previsit',
        idempotencyKey: requestIdempotencyKey(c),
        input: { visitId, ...input }, expectedVersions: {}, dataSchema: organizeResponseDataSchema,
      }, () => {
        const task = tasks.find({ workspaceId: actor.workspaceId, epoch: actor.epoch, scopeId: visitId })
        if (!task) throw new PrevisitTaskNotFoundError()
        if (task.receipt) throw new CommandConflictError('预问诊任务已关闭')
        const scope = { visitId, patientId: task.patientId }
        if (input.facts) {
          if (task.content.organization?.degraded && input.facts.changes.length > 0) {
            throw new CommandConflictError('存在就诊事实时不能标记未经智能整理')
          }
          visitFacts.writeInCurrentTransaction(actor, scope, input.facts, source => {
            if (source.kind !== 'patient') return undefined
            return task.content.messages.find(item => item.sessionId === source.sessionId && item.turn === source.turn)?.text
          })
        }
        if (input.organization) {
          tasks.organize(actor, scope, input.organization)
        }
        const updated = tasks.find({ workspaceId: actor.workspaceId, epoch: actor.epoch, scopeId: visitId })!
        const snapshot = visitFacts.read(actor, scope)!
        return {
          data: {
            revision: updated.revision,
            factsVersion: snapshot.version,
            factIds: snapshot.facts.map(item => item.factId),
          },
          effects: [{ kind: 'updated' as const, reference: `PrevisitTask/${visitId}`, versionId: String(updated.revision) }],
        }
      }))
    })
    context.mountRoutes('/', router)
  },
}
