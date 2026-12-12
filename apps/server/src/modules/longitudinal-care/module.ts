import { randomUUID } from 'node:crypto'
import { closureRoutes } from './http/routes.ts'
import { z } from 'zod'
import { CRITICAL_ALERT_STATUS_PORT, getTablesByOwner, type ActorContext, type ModuleDefinition } from '../../kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_WRITE_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK, type DiagnosticsPort } from '../diagnostics/ports.ts'
import { reportTracking } from './infra/reports.ts'
import { closureStore } from './infra/closure-store.ts'
import { OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT } from '../outpatient/ports.ts'

export const longitudinalCareModule: ModuleDefinition = {
  id: 'longitudinal-care',
  layer: 3,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  optionalConsumes: ['outpatient', 'inpatient', 'diagnostics', 'clinical-evidence'],
  ownedTables: getTablesByOwner('longitudinal-care'),
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK],
  providesPorts: [OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT],
  consumesPorts: [IDENTITY_PORT, ACCESS_JUDGMENT_PORT, CARE_TEAM_WRITE_PORT],
  register(context) {
    if (!context.unitOfWork) throw new Error('纵向照护需要事务支持')
    const { database, workspaces } = context.unitOfWork
    const fhir = context.unitOfWork.fhir.forModule('longitudinal-care')
    const identity = context.ports.resolve(IDENTITY_PORT)
    const access = context.ports.resolve(ACCESS_JUDGMENT_PORT)
    const team = context.ports.resolve(CARE_TEAM_WRITE_PORT)
    let diagnostics: DiagnosticsPort | undefined
    const store = closureStore(database, fhir, access)
    const tracking = reportTracking(database, fhir, team, context.unitOfWork.businessClock)
    const unsubscribe: Array<() => void> = []

    context.ports.register(OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, {
      evaluate(actor, caseId) {
        const ids = diagnostics?.pendingServiceRequestIds(actor, caseId) ?? []
        return { handoffCount: ids.length, inFlightClosureSatisfied: ids.length > 0 && !!actor.practitionerRoleId }
      },
      wasHandedOff: store.wasHandedOff,
      hasOpenWork: store.hasOpenWork,
      handoff(actor, { caseId, encounterId, organizationId, patientId, completedAt }) {
        const ids = diagnostics?.pendingServiceRequestIds(actor, caseId) ?? []
        if (!ids.length) return []
        const owner = z.string().min(1).parse(actor.practitionerRoleId)
        const id = randomUUID()
        store.open(actor, { id, patientId, encounterId, organizationId, owner, completedAt, ids })
        team.recordLongitudinalAttending(actor, {
          subjectKind: 'diagnostic-closure', subjectId: id, patientId, organizationId,
          practitionerRoleId: owner, sourceKind: 'diagnostic-closure-open', sourceReference: `Encounter/${encounterId}`,
        })
        const task = fhir.create(actor, {
          resourceType: 'Task', id, status: 'in-progress', intent: 'order', authoredOn: completedAt,
          code: { coding: [{ code: 'diagnostic-closure' }] }, businessStatus: { text: 'awaiting-report' },
          for: { reference: `Patient/${patientId}` }, owner: { reference: `PractitionerRole/${owner}` },
          focus: { reference: `ServiceRequest/${ids[0]}` },
          basedOn: ids.map(key => ({ reference: `ServiceRequest/${key}` })),
        })
        return [{ kind: 'created', reference: `Task/${id}`, versionId: task.meta!.versionId! }]
      },
    }, { providerModuleId: 'longitudinal-care' })

    function query(actor: ActorContext, patientId?: string, closureId?: string) {
      workspaces.assertCurrent(actor, actor.scenarioRunId)
      const rows = store.list(actor, patientId, closureId)
      return Promise.all(rows.map(async row => {
        const links = tracking.links(actor, row.closureId)
        const reports = links.reports.map(report => ({ ...report,
          pendingReview: !diagnostics?.isReportAcknowledged(actor, report.reportId),
        }))
        const alerts = reports.length ? await context.ports.tryResolve(CRITICAL_ALERT_STATUS_PORT)?.queryCurrentStatus({
          workspaceId: actor.workspaceId, epoch: actor.epoch, patientId: row.patientId,
        }) : undefined
        const criticalAlerts = alerts?.status === 'ready' ? alerts.data.alerts.filter(alert => alert.patientId === row.patientId
          && reports.some(r => r.reportId === alert.diagnosticReportId)) : null
        return { ...row, ...links, reports, criticalAlerts }
      }))
    }

    context.mountRoutes('/', closureRoutes(identity, query))
    return {
      link(link) {
        diagnostics = link.ports.tryResolve(DIAGNOSTICS_PORT)
        const hooks = link.kernel.inTransactionHooks
        if (diagnostics && hooks) {
          unsubscribe.push(hooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, { subscriberModuleId: 'longitudinal-care', handler: tracking.publish }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REQUEST_CANCELLED_HOOK, { subscriberModuleId: 'longitudinal-care', handler: tracking.cancel }))
        }
      },
      shutdown() { for (const remove of unsubscribe) remove() },
    }
  },
}
