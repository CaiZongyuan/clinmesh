import { registerOrders, registerPatientFeed } from './inbound.ts'
import { CLINICAL_EVIDENCE_PORT, PACK_SELECTION_PORT } from '../clinical-evidence/ports.ts'
import { STAFF_IDENTITY_PORT } from '../../kernel/index.ts'
import { randomUUID } from 'node:crypto'
import { assertClosureResolution, ClosureResolutionError } from './domain/resolution.ts'
import { CLOSURE_RESOLUTION_PORT, type ClosureQuery } from './ports.ts'
import { closureRoutes } from './http/routes.ts'
import { z } from 'zod'
import { CRITICAL_ALERT_STATUS_PORT, getTablesByOwner, type ActorContext, type ModuleDefinition } from '../../kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_WRITE_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK, type DiagnosticsPort } from '../diagnostics/ports.ts'
import { reportTracking } from './infra/reports.ts'
import { closureStore } from './infra/closure-store.ts'
import { OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, OUTPATIENT_SCOPE_LOOKUP_PORT } from '../outpatient/ports.ts'

export const longitudinalCareModule: ModuleDefinition = {
  id: 'longitudinal-care',
  layer: 3,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  optionalConsumes: ['outpatient', 'inpatient', 'diagnostics', 'clinical-evidence'],
  ownedTables: getTablesByOwner('longitudinal-care'),
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK],
  providesPorts: [OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, CLOSURE_RESOLUTION_PORT],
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

    function open(actor: ActorContext, patientId: string, encounterId: string | null, organizationId: string,
      owner: string, completedAt: string, ids: string[]) {
      const id = randomUUID()
      store.open(actor, { id, patientId, encounterId, organizationId, owner, completedAt, ids })
      team.recordLongitudinalAttending(actor, {
        subjectKind: 'diagnostic-closure', subjectId: id, patientId, organizationId,
        practitionerRoleId: owner, sourceKind: 'diagnostic-closure-open', sourceReference: encounterId ? `Encounter/${encounterId}` : `ServiceRequest/${ids[0]}`,
      })
      const task = fhir.create(actor, {
        resourceType: 'Task', id, status: 'in-progress', intent: 'order', authoredOn: completedAt,
        code: { coding: [{ code: 'diagnostic-closure' }] }, businessStatus: { text: 'awaiting-report' },
        for: { reference: `Patient/${patientId}` }, owner: { reference: `PractitionerRole/${owner}` },
        focus: { reference: `ServiceRequest/${ids[0]}` },
        basedOn: ids.map(key => ({ reference: `ServiceRequest/${key}` })),
      })
      return [{ kind: 'created' as const, reference: `Task/${id}`, versionId: task.meta!.versionId! }]
    }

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
        return open(actor, patientId, encounterId, organizationId, owner, completedAt, ids)
      },
    }, { providerModuleId: 'longitudinal-care' })

    function reviewState(actor: ActorContext, closureId: string) {
      const links = tracking.links(actor, closureId)
      const superseded = new Set<string>()
      const latestExternal = new Map<string, number>()
      for (const report of links.reports) {
        if (report.external) {
          latestExternal.set(report.reportId, Math.max(latestExternal.get(report.reportId) ?? 0, report.reportVersion))
          continue
        }
        if (report.reportStatus !== 'corrected') continue
        const previous = diagnostics?.supersededReportId(actor, report.reportId)
        if (previous) superseded.add(previous)
      }
      const reports = links.reports.map(({ external, ...report }) => {
        const { reportId, reportVersion } = report
        const isOld = external ? latestExternal.get(reportId) !== reportVersion : superseded.has(reportId)
        return {
          ...report, superseded: isOld,
          pendingReview: !isOld && (external || !diagnostics?.isReportAcknowledged(actor, reportId, reportVersion)),
        }
      })
      return { ...links, reports }
    }

    context.ports.register(CLOSURE_RESOLUTION_PORT, {
      assertResolvable(actor, { closureId, resolution, resolutionNote }) {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        const [closure] = store.list(actor, { closureId })
        if (!closure || closure.status === 'closed' || closure.status === 'cancelled') {
          throw new ClosureResolutionError('没有可结束的检查结果闭环')
        }
        const links = reviewState(actor, closureId)
        const reports = links.reports.filter(r => !r.superseded).map(r => ({
          reportId: r.reportId, reportVersion: r.reportVersion, reviewed: !r.pendingReview,
          contact: r.disposition?.contact, responsibility: r.disposition?.responsibility,
        }))
        assertClosureResolution({
          resolvedByRoleId: actor.practitionerRoleId, resolution, resolutionNote, contact: closure.contact,
          pendingRequestIds: links.pendingRequestIds, reports,
          openResponsibilities: links.reports.filter(r => r.disposition?.responsibility === 'open').map(r => r.reportId),
        })
      },
    }, { providerModuleId: 'longitudinal-care' })

    function query(actor: ActorContext, filter: ClosureQuery) {
      workspaces.assertCurrent(actor, actor.scenarioRunId)
      const rows = store.list(actor, filter)
      return Promise.all(rows.map(async row => {
        const links = reviewState(actor, row.closureId)
        const { reports } = links
        const alerts = reports.length ? await context.ports.tryResolve(CRITICAL_ALERT_STATUS_PORT)?.queryCurrentStatus({
          workspaceId: actor.workspaceId, epoch: actor.epoch, patientId: row.patientId,
        }) : undefined
        const criticalAlerts = alerts?.status === 'ready' ? alerts.data.alerts.filter(alert => alert.patientId === row.patientId
          && reports.some(r => r.reportId === alert.diagnosticReportId)) : null
        return { ...row, ...links, criticalAlerts }
      }))
    }

    context.mountRoutes('/', closureRoutes(identity, query))
    return {
      link(link) {
        diagnostics = link.ports.tryResolve(DIAGNOSTICS_PORT)
        const evidence = link.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
        const inbound = link.kernel.inboundReliability
        if (!diagnostics && evidence && inbound) {
          if (!link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)) {
            unsubscribe.push(registerPatientFeed(inbound, evidence, link.ports.tryResolve(PACK_SELECTION_PORT)))
          }
          unsubscribe.push(evidence.registerOrderTracking(tracking.external))
          unsubscribe.push(registerOrders(inbound, evidence, identity, link.ports.resolve(STAFF_IDENTITY_PORT), fhir, open,
            (actor, serviceRequestId) => tracking.cancel({ context: actor, serviceRequestId }, 'external-order-tracking')))
        }
        const outpatient = link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)
        const unregister = diagnostics?.registerReportReviewAuthorizer?.(({ context: actor, serviceRequestId, diagnosticReportId, caseId }) => {
          if (actor.roleCode !== 'outpatient-doctor' || !outpatient) return false
          const closure = tracking.find(actor, serviceRequestId)
          if (!closure || closure.owner !== actor.practitionerRoleId) return false
          const scope = outpatient.findCaseScopeByCaseId(actor, caseId)
          if (scope?.encounterId !== closure.encounter || scope.patientId !== closure.patient) return false
          const decision = access.evaluateSubjectAccess(actor, {
            subjectKind: 'diagnostic-closure', subjectId: closure.id, patientId: closure.patient,
          })
          return decision.canWrite && decision.source === 'personal-responsibility'
            && tracking.links(actor, closure.id).reports.some(r => r.reportId === diagnosticReportId && r.serviceRequestIds.includes(serviceRequestId))
        })
        if (unregister) unsubscribe.push(unregister)
        const hooks = link.kernel.inTransactionHooks
        if (diagnostics && hooks) {
          unsubscribe.push(hooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
            subscriberModuleId: 'longitudinal-care',
            handler(payload) {
              const scope = outpatient?.findCaseScopeByCaseId(payload.context, payload.caseId)
              if (scope && store.wasHandedOff(payload.context, scope.encounterId)) tracking.publish(payload, scope.encounterId)
            },
          }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REQUEST_CANCELLED_HOOK, { subscriberModuleId: 'longitudinal-care', handler: payload => tracking.cancel(payload) }))
        }
      },
      shutdown() { for (const remove of unsubscribe) remove() },
    }
  },
}
