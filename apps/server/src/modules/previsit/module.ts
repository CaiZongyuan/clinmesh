import { KERNEL_MODEL_EXECUTION_PORT } from '../../kernel/index.ts'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { previsitTaskInputSchema, previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { apiErrorBody, invalidInputResponse } from '../../http/http-helpers.ts'
import { CommandConflictError, getTablesByOwner, type ModuleDefinition } from '../../kernel/index.ts'
import { CLINICAL_EVIDENCE_PORT, DISEASE_PACK_DECLARATION_READ_PORT, VISIT_FACTS_PORT } from '../clinical-evidence/ports.ts'
import { IDENTITY_PORT, IdentityError, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import { PREVISIT_TASK_PORT } from './ports.ts'
import { PrevisitTasks } from './infra/tasks.ts'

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
    const tasks = new PrevisitTasks(unit, context.ports.resolve(CLINICAL_EVIDENCE_PORT),
      context.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT), context.ports.resolve(VISIT_FACTS_PORT),
      () => context.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT))
    context.ports.register(PREVISIT_TASK_PORT, tasks, { providerModuleId: 'previsit' })
    const identity = context.ports.resolve(IDENTITY_PORT)
    const channel = context.ports.resolve(PATIENT_CHANNEL_PORT)
    const router = new Hono()
    router.onError((error, c) => {
      if (error instanceof IdentityError) return c.json(apiErrorBody(c, error.code, error.message), error.status)
      if (error instanceof CommandConflictError) return c.json(apiErrorBody(c, error.code, '预问诊已更新或交出'), 409)
      if (error instanceof SyntaxError) return invalidInputResponse(c)
      throw error
    })
    const path = '/api/patient-channel/previsit/task'
    router.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store')
      if (Object.keys(c.req.query()).length) return invalidInputResponse(c)
      await next()
    })
    router.get(path, c => {
      const session = channel.authenticate(getCookie(c, 'cm_patient') ?? '')
      if (session.scopeKind !== 'previsit' || c.req.header('x-patient-page') !== session.sessionId) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      return c.json(tasks.view(session))
    })
    if (context.preset === 'previsit-only') {
      channel.registerResolver('previsit', (target, issuer) => {
        const task = tasks.find(target)
        if (!task) return
        return { patientId: task.patientId, visitDate: task.visitDate, canIssue: issuer?.roleCode === 'registrar' }
      })
      router.post(path, async c => {
        identity.assertTrustedMutation(new Headers({ origin: c.req.header('origin') ?? '' }))
        const parsed = previsitTaskInputSchema.safeParse(await c.req.json())
        if (!parsed.success) return invalidInputResponse(c)
        const input = parsed.data
        const cookie = getCookie(c, 'cm_patient') ?? ''
        const page = c.req.header('x-patient-page') ?? ''
        const session = channel.authenticate(cookie)
        if (session.scopeKind !== "previsit" || session.sessionId !== page) throw new IdentityError("PATIENT_CHANNEL_SCOPE_DENIED", "无权处理该事项")
        const suggestion = input.action === "message" && tasks.view(session).revision === input.revision ? await tasks.suggest(session, input.text, "self") : undefined
        return c.json(channel.withPrevisitAnswer(cookie, page, (raw, _recorder, session) => {
          const { patientId, sessionId, scopeId: visitId } = session
          const receipt = unit.commands.execute({
            context: raw, operation: 'outpatient.previsit.answer', sourceModule: 'previsit',
            idempotencyKey: `previsit-task-${sessionId}-${input.revision}`,
            input: { sessionId, input }, expectedVersions: {}, dataSchema: previsitTaskViewSchema,
          }, () => {
            const now = new Date(unit.businessClock.now(raw)).toISOString()
            if (input.action === 'message') tasks.record(raw, session, now, input.text, suggestion, input.revision)
            else tasks.submit(raw, { visitId, patientId }, now, input.revision)
            return { data: tasks.view(session), effects: [
              { kind: 'updated' as const, reference: `PrevisitTask/${visitId}`, versionId: String(input.revision + 1) },
            ] }
          })
          return receipt.data
        }))
      })
    }
    context.mountRoutes('/', router)
  },
}
