import { closureItemTargetSchema, reviewEvidenceSchema, reviewOperationSchema } from '@clinmesh/contracts/longitudinal-care'
import { reviewDetail } from './infra/review-detail.ts'
import { CLOSURE_REVIEW_PORT, CLOSURE_ITEMS_PORT, ReviewError } from './ports.ts'
import { registerOrders, registerPatientFeed } from './inbound.ts'
import { CLINICAL_EVIDENCE_PORT } from '../clinical-evidence/ports.ts'
import { STAFF_IDENTITY_PORT } from '../../kernel/index.ts'
import { randomUUID } from 'node:crypto'
import { assertClosureResolution, ClosureResolutionError } from './domain/resolution.ts'
import { CLOSURE_RESOLUTION_PORT, type ClosureQuery } from './ports.ts'
import { closureRoutes } from './http/routes.ts'
import { z } from 'zod'
import { CRITICAL_ALERT_STATUS_PORT, getTablesByOwner, type ActorContext, type ModuleDefinition } from '../../kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK, type DiagnosticsPort } from '../diagnostics/ports.ts'
import { isTerminalReport, reportTracking } from './infra/reports.ts'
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
  providesPorts: [CLOSURE_REVIEW_PORT, CLOSURE_ITEMS_PORT, OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, CLOSURE_RESOLUTION_PORT],
  consumesPorts: [IDENTITY_PORT, ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT],
  register(context) {
    if (!context.unitOfWork) throw new Error('纵向照护需要事务支持')
    const { database, workspaces, commands } = context.unitOfWork
    const fhir = context.unitOfWork.fhir.forModule('longitudinal-care')
    const identity = context.ports.resolve(IDENTITY_PORT)
    const access = context.ports.resolve(ACCESS_JUDGMENT_PORT)
    const team = context.ports.resolve(CARE_TEAM_SERVICE_PORT)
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
          ...report, external, superseded: isOld,
          mine: report.reviews.find(r => r.actorId === actor.actorId && r.reviewedByRoleId === actor.practitionerRoleId),
          pendingReview: !isOld && (external ? !report.reviews.length : !diagnostics?.isReportAcknowledged(actor, reportId, reportVersion)),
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

    function canReview(actor: ActorContext, row: ReturnType<typeof store.list>[number]) {
      if (!actor.practitionerRoleId || actor.roleCode !== 'outpatient-doctor' || (actor.actorKind ?? 'human') !== 'human'
        || row.status === 'closed' || row.status === 'cancelled') return false
      const decision = access.evaluateSubjectAccess(actor, {
        subjectKind: 'diagnostic-closure', subjectId: row.closureId, patientId: row.patientId,
      })
      const backup = team.activeClosureBackup(actor, row.closureId)
      return decision.canWrite && decision.source === 'personal-responsibility'
        && (!backup || backup === actor.practitionerRoleId)
    }

    function current(report: ReturnType<typeof reviewState>['reports'][number]) {
      return !report.superseded && (isTerminalReport(report) || ['partial', 'preliminary'].includes(report.reportStatus))
    }

    function tasksFor(actor: ActorContext, row: ReturnType<typeof store.list>[number], state: ReturnType<typeof reviewState>) {
      if (!canReview(actor, row)) return []
      return state.reports.filter(r => current(r) && !r.mine).map(({ reportId, reportVersion, reportStatus, external }) => ({
        reportId, reportVersion, reportStatus, external,
      }))
    }

    context.ports.register(CLOSURE_ITEMS_PORT, {
      list(actor) {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        if (!actor.practitionerRoleId || actor.roleCode !== 'outpatient-doctor') return []
        const practitionerRoleId = actor.practitionerRoleId
        return store.list(actor, {}).flatMap(row => tasksFor(actor, row, reviewState(actor, row.closureId)).map(task => ({
          practitionerRoleId, kind: 'closure-review' as const,
          target: { reference: row.closureId + '/' + task.reportId, revision: task.reportVersion },
        })))
      },
      canAct(actor, { target }) {
        const parsed = closureItemTargetSchema.safeParse(target)
        if (!parsed.success) return false
        const { closureId, reportId, reportVersion } = parsed.data
        const [row] = store.list(actor, { closureId })
        return !!row && tasksFor(actor, row, reviewState(actor, closureId))
          .some(task => task.reportId === reportId && task.reportVersion === reportVersion)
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
        const reviewTasks = tasksFor(actor, row, links).map(task => {
          if (!filter.closureId) return task
          const detail = reviewDetail(fhir, actor, row.patientId, task.reportId, task.reportVersion)
          if (task.external) return { ...task, ...detail }
          const localReport = diagnostics?.readReviewReport(actor, task.reportId, task.reportVersion)
          if (!localReport) throw new ReviewError(409)
          return { ...task, ...detail, localReport }
        })
        return { ...row, ...links, criticalAlerts, reviewTasks }
      }))
    }

    function requireTarget(actor: ActorContext, input: z.infer<typeof reviewOperationSchema>) {
      const { closureId, patientId, reportId, reportVersion } = input
      workspaces.assertCurrent(actor, actor.scenarioRunId)
      const [closure] = store.list(actor, { closureId })
      if (!closure || closure.patientId !== patientId || !actor.practitionerRoleId || !canReview(actor, closure)) throw new ReviewError(403)
      const report = reviewState(actor, closureId).reports.find(r => r.reportId === reportId && r.reportVersion === reportVersion)
      if (!report || !current(report)) throw new ReviewError(409)
      const resource = fhir.read(actor, 'DiagnosticReport', reportId)
      if (resource.meta?.versionId !== String(reportVersion) || resource.status !== report.reportStatus
        || !z.object({ subject: z.object({ reference: z.literal(`Patient/${patientId}`) }) }).safeParse(resource).success) throw new ReviewError(409)
      return { closure, report, role: actor.practitionerRoleId }
    }

    context.ports.register(CLOSURE_REVIEW_PORT, {
      requireReviewed(actor, { closureId, patientId, reports }) {
        if (!reports.length || new Set(reports.map(r => r.reportId)).size !== reports.length) throw new ReviewError(409)
        const reviews = reports.map(({ reportId, reportVersion }) => {
          const { report } = requireTarget(actor, { closureId, patientId, reportId, reportVersion })
          if (!report.mine || report.pendingReview) throw new ReviewError(409)
          const { reviewedByRoleId, reviewedAt } = report.mine
          return { reportId, reportVersion, reviewedByRoleId, reviewedAt }
        })
        return { reviews, pendingRequestIds: tracking.links(actor, closureId).pendingRequestIds }
      },
    }, { providerModuleId: 'longitudinal-care' })

    async function review(actor: ActorContext, input: z.infer<typeof reviewOperationSchema>, idempotencyKey: string) {
      const authorize = () => requireTarget(actor, input)
      // Only prepare asynchronous study availability here. Authorization and failures belong to the command.
      const acknowledge = await diagnostics?.prepareReportAcknowledgement(actor, input.reportId, input.reportVersion)
        .catch((error: unknown) => () => { throw error })
      return commands.execute({
        context: actor, contextRequirement: 'current', operation: 'longitudinal.closure.review', input,
        expectedVersions: { [`DiagnosticReport/${input.reportId}`]: String(input.reportVersion) },
        idempotencyKey, dataSchema: reviewEvidenceSchema, authorize, beforeReplay: authorize,
      }, transaction => {
        const { closure, report, role } = authorize()
        if (!report.external && !acknowledge) throw new ReviewError(409)
        const effects = report.external || report.mine ? [] : acknowledge!(transaction)
        const created = !report.mine && tracking.recordReview(actor, closure.closureId, closure.taskId, report.reportId, report.reportVersion)
        return {
          data: { ...input, reviewedByRoleId: role, reviewedAt: created ? created.reviewedAt : report.mine!.reviewedAt },
          effects: created ? [...effects, created.effect] : effects,
        }
      })
    }
    context.mountRoutes('/', closureRoutes(identity, query, review))
    return {
      link(link) {
        diagnostics = link.ports.tryResolve(DIAGNOSTICS_PORT)
        const evidence = link.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
        const inbound = link.kernel.inboundReliability
        if (!diagnostics && evidence && inbound) {
          if (!link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)) unsubscribe.push(registerPatientFeed(inbound, evidence))
          unsubscribe.push(evidence.registerOrderTracking(tracking.external))
          unsubscribe.push(registerOrders(inbound, evidence, identity, link.ports.resolve(STAFF_IDENTITY_PORT), fhir, open,
            (actor, serviceRequestId) => tracking.cancel({ context: actor, serviceRequestId }, 'external-order-tracking')))
        }
        const outpatient = link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)
        const unregister = diagnostics?.registerReportReviewAuthorizer?.(({ context: actor, serviceRequestId, diagnosticReportId, caseId }) => {
          if (actor.roleCode !== 'outpatient-doctor' || !outpatient) return false
          const closure = tracking.find(actor, serviceRequestId)
          if (!closure) return false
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
