import { previsitTaskViewSchema, type PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import { CommandConflictError, type UnitOfWork } from '../../kernel/index.ts'
import type { PrevisitTasks } from './infra/tasks.ts'
import type { PrevisitMonitorService } from './infra/monitoring.ts'
import type { PrevisitTaskPort } from './ports.ts'

// 先受理原话，推理期间不持写锁。提交时由入口重新核验身份并在事务内执行同一个命令。
export function createTaskAction(
  unit: UnitOfWork, tasks: PrevisitTasks, observe: PrevisitMonitorService['recordTurnObservationSafe'],
): PrevisitTaskPort['prepareAction'] {
  return (session, input, parsedClientKey) => {
    const idempotencyKey = parsedClientKey
      ? `previsit-task-${session.sessionId}-${parsedClientKey}`
      : `previsit-task-${session.sessionId}-${input.revision}`
    const task = tasks.find(session)
    const view = tasks.view(session, task)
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
      && !(view.latestTurn ?? view.opening)?.guides.some(guide => guide === input.text)) return undefined
    const acceptedUtterance = writable && input.action === 'message'
      ? tasks.acceptUtterance(session, {
          revision: input.revision,
          text: input.text,
          source: input.source,
          expectedFactsVersion: input.expectedFactsVersion,
        })
      : undefined
    return async (authorize, options = {}) => {
      if (acceptedUtterance) options.onAccepted?.(acceptedUtterance.utteranceId)
      const respondent = input.action === 'message'
        ? input.respondent ?? (view.speakingFor && view.speakingFor !== 'self' ? 'family' : 'self')
        : 'self'
      const directSignal = options.directSummary && task?.content.simulation ? options.signal : undefined
      const suggestion = input.action === 'open' && writable && !view.messages.length && !view.opened
        ? await tasks.suggest(session, '', 'self', options)
        : input.action === 'message' && writable
          ? directSignal
            ? await tasks.summarize(session, view, input.text, directSignal)
            : await tasks.suggest(session, input.text, respondent, options)
          : undefined
      options.signal?.throwIfAborted()
      let result: PrevisitTaskView | undefined
      authorize((raw, currentSession) => {
        if (session.sessionId !== currentSession.sessionId || session.scopeId !== currentSession.scopeId
          || session.patientId !== currentSession.patientId || session.workspaceId !== currentSession.workspaceId
          || session.epoch !== currentSession.epoch || session.verified !== currentSession.verified) {
          throw new CommandConflictError('预问诊会话已变更')
        }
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
            tasks.patientTurn?.(currentSession, view, input.text, turn, now, !!task?.content.simulation)
            observe({
              workspaceId: currentSession.workspaceId,
              epoch: currentSession.epoch,
              scopeId: currentSession.scopeId,
              patientId: currentSession.patientId,
              sessionId: currentSession.sessionId,
              turnIndex: view.messages.length + 1,
              at: now,
            })
            if (directSignal) {
              tasks.submit(raw, { visitId, patientId }, now, { revision: input.revision + 1 })
              tasks.patientSubmitted?.(currentSession, now)
            }
          } else if (input.action === 'open') {
            tasks.open(raw, currentSession, input.revision, suggestion, input.expectedFactsVersion)
          } else {
            tasks.submit(raw, { visitId, patientId }, now, {
              revision: input.revision,
              ...(options.patientFailed && { patientFailed: true }),
              ...(input.expectedFactsVersion !== undefined && { expectedFactsVersion: input.expectedFactsVersion }),
            })
            tasks.patientSubmitted?.(currentSession, now)
          }
          const data = tasks.view(currentSession)
          return { data, effects: [
            { kind: 'updated' as const, reference: `PrevisitTask/${visitId}`, versionId: String(data.revision) },
          ] }
        })
        result = receipt.data
      })
      if (!result) throw new CommandConflictError('预问诊会话已关闭')
      return result
    }
  }
}
