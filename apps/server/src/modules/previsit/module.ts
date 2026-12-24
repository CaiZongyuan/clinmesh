import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { previsitOrganizationSchema, previsitTaskInputSchema, previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { apiErrorBody, invalidInputResponse, requestIdempotencyKey } from '../../http/http-helpers.ts'
import { CommandConflictError, KERNEL_MODEL_EXECUTION_PORT, PREVISIT_SERVICE_MODEL_RESOLVER_PORT, getTablesByOwner, type ModuleDefinition } from '../../kernel/index.ts'
import {
  CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT,
  CLINICAL_EVIDENCE_PORT,
  DISEASE_PACK_DECLARATION_READ_PORT,
  InvalidVisitFactSource,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  VISIT_FACTS_PORT,
} from '../clinical-evidence/ports.ts'
import { IDENTITY_PORT, IdentityError, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import { PREVISIT_TASK_PORT } from './ports.ts'
import { EphemeralPrevisitTaskStore, PREVISIT_TRIAL_MONITOR_PORT } from './infra/ephemeral-tasks.ts'
import {
  AGENT_RUNTIME_TRACE_TOKEN,
  PREVISIT_MONITOR_SERVICE_PORT,
  PrevisitMonitorService,
  VOICE_SERVICE_TOKEN,
} from './infra/monitoring.ts'
import { createPrevisitMonitoringRoutes } from './http/monitoring-routes.ts'
import { PrevisitTasks } from './infra/tasks.ts'

class PrevisitTaskNotFoundError extends Error {}

const organizeRequestSchema = z.strictObject({
  input: z.strictObject({
    expectedRevision: z.int().nonnegative().optional(),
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
  providesPorts: [PREVISIT_TASK_PORT, PREVISIT_TRIAL_MONITOR_PORT, PREVISIT_MONITOR_SERVICE_PORT, PREVISIT_SERVICE_MODEL_RESOLVER_PORT],
  consumesPorts: [CLINICAL_EVIDENCE_PORT, DISEASE_PACK_DECLARATION_READ_PORT, VISIT_FACTS_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT],
  register(context) {
    const unit = context.unitOfWork
    if (!unit) throw new Error('预问诊需要工作单元')
    const declarations = context.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const visitFacts = context.ports.resolve(VISIT_FACTS_PORT)
    const runtimeAccessor = () => context.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
    const evidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)
    const tasks = new PrevisitTasks(unit, evidence,
      declarations, visitFacts, runtimeAccessor)
    context.ports.register(PREVISIT_TASK_PORT, tasks, { providerModuleId: 'previsit' })
    const identity = context.ports.resolve(IDENTITY_PORT)
    const channel = context.ports.resolve(PATIENT_CHANNEL_PORT)
    const ephemeral = new EphemeralPrevisitTaskStore(declarations, runtimeAccessor, channel, {
      voiceAllowed: () => context.deploymentPolicy?.isAllowed('cloud-and-browser-voice') ?? false,
    })
    context.ports.register(PREVISIT_TRIAL_MONITOR_PORT, ephemeral, { providerModuleId: 'previsit' })
    const monitor = new PrevisitMonitorService({
      unit,
      channel,
      ephemeral,
      visitFacts,
      evidence,
      runtime: runtimeAccessor,
      outpatientResolver: () => context.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT),
      outpatientContext: () => context.ports.tryResolve(CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT),
      agentRuntime: () => context.ports.tryResolve(AGENT_RUNTIME_TRACE_TOKEN),
      voice: () => context.ports.tryResolve(VOICE_SERVICE_TOKEN),
      credentials: context.credentials,
      deploymentPolicy: context.deploymentPolicy,
    })
    context.ports.register(PREVISIT_MONITOR_SERVICE_PORT, monitor, { providerModuleId: 'previsit' })
    context.ports.register(PREVISIT_SERVICE_MODEL_RESOLVER_PORT, monitor, { providerModuleId: 'previsit' })
    const unsubscribeEviction = channel.onTrialSessionEvicted(sessionId => {
      ephemeral.evict(sessionId)
      monitor.evictSession(sessionId)
    })
    const unregisterTrialDocs = channel.registerTrialDocumentHandler(req => ephemeral.handleDocumentRequest(req))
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
      const cookieHeader = c.req.header('cookie') ?? ''
      const page = c.req.header('x-patient-page') ?? ''
      const session = channel.authenticateCookieHeader(cookieHeader, page)
      if (session.scopeKind !== 'previsit' || page !== session.sessionId) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      const wait = c.req.header('x-previsit-wait')
      if (session.trial !== undefined) {
        const view = ephemeral.view(session)
        if (wait !== String(view.revision)) return c.json(view)
        const signal = c.req.raw.signal
        await ephemeral.waitForChange(session.sessionId, view.revision, signal)
        if (signal.aborted) return c.body(null, 204)
        const current = channel.authenticateCookieHeader(cookieHeader, session.sessionId)
        return c.json(ephemeral.view(current))
      }
      const view = tasks.view(session)
      if (wait !== String(view.revision)) return c.json(view)
      // 只传递本会话可见的新快照，事件内容和其他就诊标识不下发。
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
      const current = channel.authenticateCookieHeader(cookieHeader, session.sessionId)
      return c.json(tasks.view(current))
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
      const clientKeyHeader = c.req.header('idempotency-key')
      const clientKey = clientKeyHeader === undefined
        ? undefined
        : z.string().trim().min(8).max(128).safeParse(clientKeyHeader)
      if (clientKey && !clientKey.success) return invalidInputResponse(c)
      const parsedClientKey = clientKey?.data
      const cookieHeader = c.req.header('cookie') ?? ''
      const cookie = getCookie(c, 'cm_patient') ?? ''
      const page = c.req.header('x-patient-page') ?? ''
      const session = channel.authenticateCookieHeader(cookieHeader, page)
      if (session.scopeKind !== 'previsit' || session.sessionId !== page) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      if (session.trial !== undefined) {
        if (input.action === 'supplement') {
          if (!parsedClientKey) return invalidInputResponse(c)
          const writableSession = channel.authenticateCookieHeader(cookieHeader, page, 'write')
          return c.json(ephemeral.commitSupplement(writableSession, {
            text: input.text,
            author: input.author,
            source: input.source,
            idempotencyKey: `previsit-trial-supplement-${session.sessionId}-${parsedClientKey}`,
            rawInput: input,
          }))
        }
        const view = ephemeral.view(session)
        const idempotencyKey = parsedClientKey
          ? `previsit-trial-${session.sessionId}-${parsedClientKey}`
          : undefined
        const replay = idempotencyKey ? ephemeral.lookupIdempotency(session, idempotencyKey, input) : undefined
        const writable = !replay
          && !view.receipt
          && view.revision === input.revision
          && (input.expectedFactsVersion === undefined || view.visitFacts.version === input.expectedFactsVersion)
        if (writable && input.action === 'message' && input.source === 'guide'
          && !(view.latestTurn ?? view.opening)?.guides.some(guide => guide === input.text)) return invalidInputResponse(c)
        const acceptedUtterance = writable && input.action === 'message'
          ? ephemeral.acceptUtterance(session, {
              revision: input.revision,
              text: input.text,
              source: input.source,
              expectedFactsVersion: input.expectedFactsVersion,
            })
          : undefined
        const wantsSse = (c.req.header('accept') ?? '').includes('text/event-stream')
        const commitTrialAction = (suggestion: Awaited<ReturnType<typeof ephemeral.suggest>> | undefined) => {
          const currentSession = channel.authenticateCookieHeader(cookieHeader, page, 'write')
          if (input.action === 'message') {
            const committed = ephemeral.commitMessage(currentSession, {
              revision: input.revision,
              text: input.text,
              source: input.source,
              expectedFactsVersion: input.expectedFactsVersion,
              acceptedUtterance,
              idempotencyKey,
              rawInput: input,
              suggestion,
            })
            monitor.recordTurnObservationSafe({
              workspaceId: currentSession.workspaceId,
              epoch: currentSession.epoch,
              scopeId: currentSession.scopeId,
              patientId: currentSession.patientId,
              sessionId: currentSession.sessionId,
              turnIndex: committed.messages.length,
              at: committed.messages.at(-1)?.at ?? new Date().toISOString(),
            })
            return committed
          }
          if (input.action === 'open') {
            return ephemeral.commitOpen(currentSession, {
              revision: input.revision,
              expectedFactsVersion: input.expectedFactsVersion,
              idempotencyKey,
              rawInput: input,
              suggestion,
            })
          }
          return ephemeral.commitSubmit(currentSession, {
            revision: input.revision,
            expectedFactsVersion: input.expectedFactsVersion,
            idempotencyKey,
            rawInput: input,
          })
        }
        if (wantsSse) {
          const encoder = new TextEncoder()
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const send = (event: string, data: unknown) => {
                try {
                  controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
                } catch {
                  // 客户端断开连接时静默忽略写入失败。
                }
              }
              try {
                if (acceptedUtterance) {
                  send('progress', { phase: 'accepted', utteranceId: acceptedUtterance.utteranceId })
                }
                const respondent = input.action === 'message'
                  ? input.respondent ?? (view.speakingFor && view.speakingFor !== 'self' ? 'family' : 'self')
                  : 'self'
                const suggestion = input.action === 'open' && writable && !view.messages.length && !view.opened
                  ? await ephemeral.suggest(session, '', 'self', {
                      onProgress: event => send('progress', event),
                      onPreview: text => send('preview', { text }),
                    })
                  : input.action === 'message' && writable
                    ? await ephemeral.suggest(session, input.text, respondent, {
                        onProgress: event => send('progress', event),
                        onPreview: text => send('preview', { text }),
                      })
                    : undefined
                const resultView = replay ?? commitTrialAction(suggestion)
                send('complete', resultView)
              } catch (error) {
                const code = error instanceof IdentityError
                  ? error.code
                  : error instanceof CommandConflictError
                    ? error.code
                    : 'PREVISIT_ERROR'
                const message = error instanceof Error ? error.message : '预问诊处理失败'
                send('error', { code, message, recoverable: error instanceof CommandConflictError })
              } finally {
                try {
                  controller.close()
                } catch {
                  // 流可能已被取消。
                }
              }
            },
          })
          return new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-store',
              Connection: 'keep-alive',
            },
          })
        }
        if (replay) return c.json(replay)
        const suggestion = input.action === 'open' && writable && !view.messages.length && !view.opened
          ? await ephemeral.suggest(session, '', 'self')
          : input.action === 'message' && writable
            ? await ephemeral.suggest(session, input.text, input.respondent ?? (view.speakingFor && view.speakingFor !== 'self' ? 'family' : 'self'))
            : undefined
        return c.json(commitTrialAction(suggestion))
      }
      if (input.action === 'supplement') {
        if (!parsedClientKey) return invalidInputResponse(c)
        return c.json(channel.withPrevisitAnswer(cookie, page, (raw, _recorder, currentSession) => {
          const { sessionId, scopeId: visitId } = currentSession
          const receipt = unit.commands.execute({
            context: raw, operation: 'outpatient.previsit.answer', sourceModule: 'previsit',
            idempotencyKey: `previsit-task-supplement-${sessionId}-${parsedClientKey}`,
            input: { sessionId, input }, expectedVersions: {}, dataSchema: previsitTaskViewSchema,
          }, () => {
            const now = new Date(unit.businessClock.now(raw)).toISOString()
            tasks.supplement(raw, currentSession, now, input)
            const updated = tasks.view(currentSession)
            return { data: updated, effects: [
              { kind: 'updated' as const, reference: `PrevisitTask/${visitId}`, versionId: String(updated.revision) },
            ] }
          })
          return receipt.data
        }))
      }
      const view = tasks.view(session)
      const idempotencyKey = parsedClientKey
        ? `previsit-task-${session.sessionId}-${parsedClientKey}`
        : `previsit-task-${session.sessionId}-${input.revision}`
      const existingReceipt = parsedClientKey
        ? unit.commands.lookupCommandReceiptForScope(
            { workspaceId: session.workspaceId, epoch: session.epoch },
            'system:patient-channel',
            [['outpatient.previsit.answer', idempotencyKey]],
          )
        : undefined
      const writable = !existingReceipt
        && !view.receipt
        && view.revision === input.revision
        && (input.expectedFactsVersion === undefined || view.visitFacts.version === input.expectedFactsVersion)
      if (writable && input.action === 'message' && input.source === 'guide'
        && !(view.latestTurn ?? view.opening)?.guides.some(guide => guide === input.text)) return invalidInputResponse(c)
      const acceptedUtterance = writable && input.action === 'message'
        ? tasks.acceptUtterance(session, {
            revision: input.revision,
            text: input.text,
            source: input.source,
            expectedFactsVersion: input.expectedFactsVersion,
          })
        : undefined
      const wantsSse = (c.req.header('accept') ?? '').includes('text/event-stream')
      const commitTaskAction = (suggestion: Awaited<ReturnType<typeof tasks.suggest>> | undefined) =>
        channel.withPrevisitAnswer(cookie, page, (raw, _recorder, currentSession) => {
          const { patientId, sessionId, scopeId: visitId } = currentSession
          const receipt = unit.commands.execute({
            context: raw, operation: 'outpatient.previsit.answer', sourceModule: 'previsit',
            idempotencyKey,
            input: { sessionId, input }, expectedVersions: {}, dataSchema: previsitTaskViewSchema,
          }, () => {
            const now = new Date(unit.businessClock.now(raw)).toISOString()
            if (input.action === 'message') {
              const turn = tasks.record(raw, currentSession, now, input.text, suggestion, input.revision, input.source, {
                acceptedUtterance,
                expectedFactsVersion: input.expectedFactsVersion,
              })
              tasks.patientTurn?.(currentSession, view, input.text, turn, now)
              monitor.recordTurnObservationSafe({
                workspaceId: currentSession.workspaceId,
                epoch: currentSession.epoch,
                scopeId: currentSession.scopeId,
                patientId: currentSession.patientId,
                sessionId: currentSession.sessionId,
                turnIndex: view.messages.length + 1,
                at: now,
              })
            }
            else if (input.action === 'open') tasks.open(raw, currentSession, input.revision, suggestion, input.expectedFactsVersion)
            else tasks.submit(raw, { visitId, patientId }, now, {
              revision: input.revision,
              ...(input.expectedFactsVersion !== undefined && { expectedFactsVersion: input.expectedFactsVersion }),
            })
            return { data: tasks.view(currentSession), effects: [
              { kind: 'updated' as const, reference: `PrevisitTask/${visitId}`, versionId: String(input.revision + 1) },
            ] }
          })
          return receipt.data
        })

      if (wantsSse) {
        const encoder = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (event: string, data: unknown) => {
              try {
                controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
              } catch {
                // 客户端断开连接时静默忽略写入失败。
              }
            }
            try {
              if (acceptedUtterance) {
                send('progress', { phase: 'accepted', utteranceId: acceptedUtterance.utteranceId })
              }
              const respondent = input.action === 'message'
                ? input.respondent ?? (view.speakingFor && view.speakingFor !== 'self' ? 'family' : 'self')
                : 'self'
              const suggestion = input.action === 'open' && writable && !view.messages.length && !view.opened
                ? await tasks.suggest(session, '', 'self', {
                    onProgress: event => send('progress', event),
                    onPreview: text => send('preview', { text }),
                  })
                : input.action === 'message' && writable
                  ? await tasks.suggest(session, input.text, respondent, {
                      onProgress: event => send('progress', event),
                      onPreview: text => send('preview', { text }),
                    })
                  : undefined
              const resultView = commitTaskAction(suggestion)
              send('complete', resultView)
            } catch (error) {
              const code = error instanceof IdentityError
                ? error.code
                : error instanceof CommandConflictError
                  ? error.code
                  : 'PREVISIT_ERROR'
              const message = error instanceof Error ? error.message : '预问诊处理失败'
              send('error', { code, message, recoverable: error instanceof CommandConflictError })
            } finally {
              try {
                controller.close()
              } catch {
                // 流可能已被取消。
              }
            }
          },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
          },
        })
      }

      const suggestion = input.action === 'open' && writable && !view.messages.length && !view.opened
        ? await tasks.suggest(session, '', 'self')
        : input.action === 'message' && writable
        ? await tasks.suggest(session, input.text, input.respondent ?? (view.speakingFor && view.speakingFor !== 'self' ? 'family' : 'self'))
        : undefined
      return c.json(commitTaskAction(suggestion))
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
        if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
          throw new CommandConflictError('预问诊已更新或交出')
        }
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
          tasks.organize(actor, scope, input.organization, input.expectedRevision)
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
    context.mountRoutes('/', createPrevisitMonitoringRoutes({ identity, monitor }))
    return {
      close() {
        unsubscribeEviction()
        unregisterTrialDocs()
        ephemeral.clearAll()
        void monitor.close()
      },
    }
  },
}
