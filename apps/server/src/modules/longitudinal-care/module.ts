import { closureCommandSchema, closureItemTargetSchema, closureResultSchema, patientReleaseSchema,
  releaseSchema, reviewEvidenceSchema, reviewOperationSchema } from '@clinmesh/contracts/longitudinal-care'
import { reviewDetail } from './infra/review-detail.ts'
import { resultRoutes } from './http/results.ts'
import { releaseHistory, type ClosureEvent } from './domain/release-history.ts'
import { CLOSURE_ACTION_PORT, CLOSURE_ITEMS_PORT, CLOSURE_RESOLUTION_PORT, CLOSURE_REVIEW_PORT,
  ReviewError, type ClosureChangesets, type ClosureQuery } from './ports.ts'
import { registerOrders, registerPatientFeed } from './inbound.ts'
import { CLINICAL_EVIDENCE_PORT } from '../clinical-evidence/ports.ts'
import { STAFF_IDENTITY_PORT } from '../../kernel/index.ts'
import { randomUUID } from 'node:crypto'
import { assertClosureResolution, ClosureResolutionError } from './domain/resolution.ts'
import { closureRoutes } from './http/routes.ts'
import { z } from 'zod'
import { CRITICAL_ALERT_STATUS_PORT, getTablesByOwner, type ActorContext, type ModuleDefinition } from '../../kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_CORRECTED_HOOK, DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  DIAGNOSTICS_REQUEST_CANCELLED_HOOK, type DiagnosticsPort } from '../diagnostics/ports.ts'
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
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REPORT_CORRECTED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK],
  providesPorts: [CLOSURE_ACTION_PORT, CLOSURE_REVIEW_PORT, CLOSURE_ITEMS_PORT, OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, CLOSURE_RESOLUTION_PORT],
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
    let changesets: ClosureChangesets | undefined
    context.ports.register(CLOSURE_ACTION_PORT, {
      execute: action,
      canPropose(actor, id, draft) {
        const [row] = store.list(actor, { closureId: id })
        if (!row || !hasResponsibility(actor, row) || row.revision !== draft.revision) return false
        const state = reviewState(actor, id)
        return draft.actions.every(item => item.kind === 'release' && JSON.stringify(item.pendingRequestIds) === JSON.stringify(state.pendingRequestIds)
          && item.reports.every(ref => state.reports.some(report => current(report) && report.reportId === ref.reportId && report.reportVersion === ref.reportVersion)))
      },
      connect(participant) {
        if (changesets) throw new Error('闭环签批参与者已注册')
        changesets = participant
        return () => { changesets = undefined }
      },
    }, { providerModuleId: 'longitudinal-care' })
    const clock = context.unitOfWork.businessClock
    const tracking = reportTracking(database, fhir, team, clock, () => changesets)
    const unsubscribe: Array<() => void> = []

    function open(actor: ActorContext, patientId: string, encounterId: string | null, organizationId: string,
      owner: string, completedAt: string, ids: string[]) {
      const id = randomUUID()
      store.open(actor, { id, patientId, encounterId, organizationId, owner, completedAt, ids })
      changesets?.open(actor, id, patientId)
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
          reviewedByMe: report.reviews.some(review => review.actorId === actor.actorId && review.reviewedByRoleId === actor.practitionerRoleId),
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
          openResponsibilities: [...links.reports.filter(r => !r.superseded && r.disposition?.responsibility === 'open').map(r => r.reportId),
            ...releaseHistory(tracking.history(actor, closureId)).openResponsibilities],
        })
      },
    }, { providerModuleId: 'longitudinal-care' })

    function canReview(actor: ActorContext, row: ReturnType<typeof store.list>[number]) {
      return (actor.actorKind ?? 'human') === 'human' && hasResponsibility(actor, row)
    }

    function hasResponsibility(actor: ActorContext, row: ReturnType<typeof store.list>[number]) {
      if (!actor.practitionerRoleId || actor.roleCode !== 'outpatient-doctor'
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
        const { releases, recalls } = releaseHistory(tracking.history(actor, row.closureId))
        return { ...row, ...links, criticalAlerts, reviewTasks, releases, recalls,
          reports: reports.map(({ reviewedByMe, superseded, ...report }) => ({ ...report,
            ...(reviewedByMe ? { reviewedByMe } : {}), ...(superseded ? { superseded } : {}) })),
          changeset: canReview(actor, row) ? changesets?.read(actor, row.closureId) : undefined }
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
    function action(actor: ActorContext, closureId: string, input: z.infer<typeof closureCommandSchema>, idempotencyKey: string) {
      const authorize = () => {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        const [row] = store.list(actor, { closureId })
        if (!row || row.patientId !== input.patientId || !canReview(actor, row)) throw new ReviewError(403)
        return row
      }
      return commands.execute({ context: actor, contextRequirement: 'current', input: { closureId, ...input },
        operation: input.stage === 'sign' ? 'longitudinal.action.apply' : `longitudinal.action.${input.stage}`,
        expectedVersions: {}, idempotencyKey, dataSchema: closureResultSchema, authorize,
        beforeCommit({ response }) {
          if (input.stage === 'sign') changesets!.attachReceipt(actor, input.changesetId, idempotencyKey, response)
        },
        beforeReplay() {
          const [row] = store.list(actor, { closureId })
          if (input.stage === 'sign' && row?.status === 'closed' && row.patientId === input.patientId
            && actor.roleCode === 'outpatient-doctor' && (actor.actorKind ?? 'human') === 'human'
            && row.ownerRoleId === actor.practitionerRoleId && tracking.history(actor, closureId).some(event =>
              'signedBy' in event && event.actorId === actor.actorId && event.signedBy === actor.practitionerRoleId)) return
          authorize()
        },
      }, () => {
        const row = authorize()
        if (!changesets || row.revision !== input.revision) throw new ReviewError(409)
        const group = changesets.stage(actor, closureId, input, idempotencyKey)
        const actions = group.draft!.actions
        const data = { closureId, revision: row.revision, rev: group.rev, actions }
        if (input.stage === 'edit') return { data, effects: [] }
        const existing = tracking.releases(actor, closureId)
        const seen = new Set(existing.flatMap(item => item.reports.map(report => `${report.reportId}/${report.reportVersion}`)))
        const now = clock.now(actor)
        const signature = { at: now, signedBy: actor.practitionerRoleId!, actorId: actor.actorId }
        const events = actions.map((item, index): ClosureEvent => {
          if (item.kind === 'finish' && index !== actions.length - 1) throw new ReviewError(409)
          if (item.kind !== 'release') return { ...item, ...signature }
          const evidence = context.ports.resolve(CLOSURE_REVIEW_PORT).requireReviewed(actor, { closureId, patientId: row.patientId, reports: item.reports })
          if (JSON.stringify(item.pendingRequestIds) !== JSON.stringify(evidence.pendingRequestIds)) throw new ReviewError(409)
          for (const report of item.reports) {
            const key = `${report.reportId}/${report.reportVersion}`
            if (seen.has(key)) throw new ReviewError(409)
            seen.add(key)
          }
          return releaseSchema.parse({ ...item, ...evidence, releaseId: randomUUID(), ...signature })
        })
        const effects = applyEvents(actor, row, events, input.stage === 'preview')
        return { data: { ...data, revision: row.revision + Number(input.stage === 'sign') }, effects }
      })
    }
    function applyEvents(actor: ActorContext, row: ReturnType<typeof store.list>[number], events: ClosureEvent[], preview: boolean) {
        const { closureId } = row
        const now = clock.now(actor)
        const log = [...tracking.history(actor, closureId), ...events]
        const { releases, openResponsibilities, contact, unfinished, informed } = releaseHistory(log)
        const links = reviewState(actor, closureId)
        const reports = links.reports.filter(report => current(report) || releases.some(entry => entry.reports.some(ref =>
          ref.reportId === report.reportId && ref.reportVersion === report.reportVersion))).map(report => {
          const item = releases.find(entry => entry.reports.some(ref => ref.reportId === report.reportId && ref.reportVersion === report.reportVersion))
          return { reportId: report.reportId, reportVersion: report.reportVersion, reviewed: !report.pendingReview,
            contact: item?.contact, responsibility: item?.responsibility }
        })
        const finish = events.find(item => item.kind === 'finish')
        const ready = !links.pendingRequestIds.length && !openResponsibilities.length && reports.length > 0
          && reports.every(report => report.reviewed && report.responsibility && report.responsibility !== 'open')
        const automatic = ready && releases.every(item => !item.needsFollowup)
        const resolution = finish?.resolution ?? (automatic ? contact === 'phone-verified' ? 'phone-verified-informed'
          : contact === 'patient-confirmed' ? 'patient-informed-confirmed' : 'normal-no-contact-needed' : null)
        const resolutionNote = finish ? finish.resolutionNote : informed?.contactNote
        const resolvedBy = finish ? finish.signedBy : releases.at(-1)?.signedBy
        if (resolution) assertClosureResolution({ resolution, resolutionNote, resolvedByRoleId: resolvedBy, contact,
          pendingRequestIds: links.pendingRequestIds, reports, openResponsibilities })
        if (preview) return []
        const status = resolution ? 'closed' : links.pendingRequestIds.length ? 'partial-reported'
          : reports.some(report => !report.responsibility) ? 'pending-review' : unfinished ? 'communicating-patient' : 'action-scheduled'
        tracking.commit(actor, closureId, { additions: events, status, now, contact, resolution, resolutionNote, resolvedBy })
        if (resolution) {
          if (!changesets) throw new ReviewError(409)
          changesets.close(actor, closureId, false)
          team.closeLongitudinalSubject(actor, { subjectKind: 'diagnostic-closure', subjectId: closureId })
        }
        return updateTask(actor, row, events, status)
    }
    function updateTask(actor: ActorContext, row: ReturnType<typeof store.list>[number], events: ClosureEvent[], status?: string) {
        const now = clock.now(actor)
        const task = fhir.read(actor, 'Task', row.taskId)
        const note = z.array(z.record(z.string(), z.unknown())).default([]).parse(task.note)
        const updated = fhir.update(actor, { ...task, lastModified: now,
          ...(status ? { businessStatus: { text: status }, status: status === 'closed' ? 'completed' : 'in-progress' } : {}),
          note: [...note, ...events.map(item => ({ time: now, authorReference: { reference: 'signedBy' in item ? `PractitionerRole/${item.signedBy}` : `Patient/${row.patientId}` }, text: JSON.stringify(item) }))] }, task.meta!.versionId!)
        return [{ kind: 'updated' as const, reference: `Task/${row.taskId}`, versionId: updated.meta!.versionId! }]
    }
    function cancelRequest(actor: ActorContext, serviceRequestId: string, kind?: string) {
      const id = tracking.cancel({ context: actor, serviceRequestId }, kind)
      if (!id) return
      const row = tracking.subject(actor, id)
      if (!row) throw new ReviewError(409)
      applyEvents(actor, row, [], false)
    }
    const channel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
    if (channel) {
      channel.registerResolver('closure-result', (target, issuer) => {
        const id = target.scopeId.slice('closure/'.length)
        const row = tracking.subject(target, id)
        if (!row) return undefined
        return { patientId: row.patientId, canIssue: !!issuer && canReview(issuer, row) }
      })
      context.mountRoutes('/', resultRoutes(identity, channel, (actor, session) => {
        const id = session.scopeId.slice('closure/'.length)
        const row = tracking.subject(actor, id)
        if (!row || row.patientId !== session.patientId) throw new ReviewError(403)
        const releases = tracking.releases(session, id)
        const unread = releases.filter(item => !item.readAt).map(item => item.releaseId)
        if (unread.length) commands.execute({ context: actor, contextRequirement: 'current', operation: 'longitudinal.result.read',
          input: { closureId: id, releaseIds: unread }, expectedVersions: {}, idempotencyKey: `read-${unread[0]}`,
          dataSchema: z.object({ releaseIds: z.array(z.uuid()) }),
        }, () => {
          const events = unread.map(releaseId => ({ kind: 'read' as const, releaseId, at: clock.now(actor), actorId: actor.actorId }))
          tracking.appendEvents(actor, id, events)
          return { data: { releaseIds: unread }, effects: updateTask(actor, row, events) }
        })
        return releases.map(({ releaseId, reports, pendingRequestIds, explanation, nextStep, contact }) =>
          patientReleaseSchema.parse({ releaseId, reports, pendingRequestIds, explanation, nextStep, confirmed: contact === 'patient-confirmed' }))
      }, (actor, session, releaseId) => {
        const closureId = session.scopeId.slice('closure/'.length)
        const row = tracking.subject(actor, closureId)
        const item = tracking.releases(actor, closureId).find(entry => entry.releaseId === releaseId)
        if (!row || row.patientId !== session.patientId || !item) throw new ReviewError(409)
        return commands.execute({ context: actor, contextRequirement: 'current', operation: 'longitudinal.result.confirm',
          input: { closureId, releaseId }, expectedVersions: {}, idempotencyKey: `result-${releaseId}`,
          dataSchema: z.object({ releaseId: z.string() }),
        }, () => {
          if (row.status === 'closed') throw new ReviewError(409)
          return { data: { releaseId }, effects: applyEvents(actor, row, [{ kind: 'confirmation', releaseId, at: clock.now(actor), actorId: actor.actorId }], false) }
        }).data
      }))
    }
    context.mountRoutes('/', closureRoutes(identity, query, review, context.ports.resolve(CLOSURE_ACTION_PORT).execute))
    return {
      link(link) {
        diagnostics = link.ports.tryResolve(DIAGNOSTICS_PORT)
        const evidence = link.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
        const inbound = link.kernel.inboundReliability
        if (!diagnostics && evidence && inbound) {
          if (!link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)) unsubscribe.push(registerPatientFeed(inbound, evidence))
          unsubscribe.push(evidence.registerOrderTracking(tracking.external))
          unsubscribe.push(registerOrders(inbound, evidence, identity, link.ports.resolve(STAFF_IDENTITY_PORT), fhir, open,
            (actor, serviceRequestId) => cancelRequest(actor, serviceRequestId, 'external-order-tracking')))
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
          unsubscribe.push(hooks.register(DIAGNOSTICS_REPORT_CORRECTED_HOOK, {
            subscriberModuleId: 'longitudinal-care',
            handler(payload) {
              const scope = outpatient?.findCaseScopeByCaseId(payload.context, payload.caseId)
              if (!scope || !store.wasHandedOff(payload.context, scope.encounterId)) return
              const effect = tracking.publish(payload, scope.encounterId, payload.previousReportReference)
              if (effect) payload.recordClosureEffect?.(effect)
            },
          }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
            subscriberModuleId: 'longitudinal-care',
            handler(payload) {
              const scope = outpatient?.findCaseScopeByCaseId(payload.context, payload.caseId)
              if (scope && store.wasHandedOff(payload.context, scope.encounterId)) tracking.publish(payload, scope.encounterId)
            },
          }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REQUEST_CANCELLED_HOOK, { subscriberModuleId: 'longitudinal-care', handler: payload => cancelRequest(payload.context, payload.serviceRequestId) }))
        }
      },
      shutdown() { for (const remove of unsubscribe) remove() },
    }
  },
}
