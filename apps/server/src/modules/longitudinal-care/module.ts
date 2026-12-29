import { patientResults } from './infra/patient-results.ts'
import { closureCommandSchema, closureItemTargetSchema, closureResultSchema,
  releaseSchema, reviewEvidenceSchema, reviewOperationSchema } from '@clinmesh/contracts/longitudinal-care'
import { reviewDetail } from './infra/review-detail.ts'
import { resultRoutes } from './http/results.ts'
import { followupRoutes } from './http/followup.ts'
import { createPatientFollowupService } from './infra/patient-followup.ts'
import { releaseHistory, type ClosureEvent } from './domain/release-history.ts'
import { CLOSURE_ACTION_PORT, CLOSURE_ITEMS_PORT, CLOSURE_RESOLUTION_PORT, CLOSURE_REVIEW_PORT,
  ReviewError, type ClosureChangesets, type ClosureQuery } from './ports.ts'
import { registerOrders, registerPatientFeed } from './inbound.ts'
import { CLINICAL_EVIDENCE_PORT, PACK_SELECTION_PORT, LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT, PACK_BINDING_PLAN_IMPACT_PORT } from '../clinical-evidence/ports.ts'
import { registerPlanInventory } from './infra/plan-inventory.ts'
import { planActions } from './infra/plan-actions.ts'
import { mountPlanQueries } from './http/care-plans.ts'
import { mountWorkItemRoutes } from './http/work-items.ts'
import { isTerminalWorkItemStatus } from './domain/work-item-rules.ts'
import { createWorkItemService } from './infra/work-item-service.ts'
import { CARE_WORK_ITEM_PORT, LONGITUDINAL_SCOPE_LOOKUP_PORT, PLAN_ACTION_PORT } from './ports.ts'
import { createHash, randomUUID } from 'node:crypto'
import {
  abnormalFollowupSchema, claimOrphanSchema, closureCreatedSchema, closurePrioritySchema,
  externalIssuedSchema, issueExternalSchema, returnVisitSchema, returnVisitDataSchema,
} from '@clinmesh/contracts/longitudinal-care'
import { assertClosureResolution, ClosureResolutionError } from './domain/resolution.ts'
import { ClosureConflict, closureRoutes } from './http/routes.ts'
import { z } from 'zod'
import { CRITICAL_ALERT_STATUS_PORT, STAFF_IDENTITY_PORT, getTablesByOwner, resolveActorKind, type ActorContext, type ModuleDefinition } from '../../kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT, IdentityError } from '../identity/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_CORRECTED_HOOK, DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK, DIAGNOSTICS_SCOPE_LOOKUP_PORT, type DiagnosticsPort } from '../diagnostics/ports.ts'
import { abnormalPriority, isTerminalReport, reportSchema, reportTracking } from './infra/reports.ts'
import { closureStore } from './infra/closure-store.ts'
import { OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, OUTPATIENT_RETURN_VISIT_PORT, OUTPATIENT_SCOPE_LOOKUP_PORT } from '../outpatient/ports.ts'

export const longitudinalCareModule: ModuleDefinition = {
  id: 'longitudinal-care',
  layer: 3,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  optionalConsumes: ['outpatient', 'inpatient', 'diagnostics', 'clinical-evidence'],
  ownedTables: getTablesByOwner('longitudinal-care'),
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REPORT_CORRECTED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK],
  providesPorts: [CLOSURE_ACTION_PORT, CLOSURE_REVIEW_PORT, CLOSURE_ITEMS_PORT, OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, CLOSURE_RESOLUTION_PORT,
    LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT, PACK_BINDING_PLAN_IMPACT_PORT, PLAN_ACTION_PORT, CARE_WORK_ITEM_PORT, LONGITUDINAL_SCOPE_LOOKUP_PORT],
  consumesPorts: [IDENTITY_PORT, ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT],
  register(context) {
    if (!context.unitOfWork) throw new Error('纵向照护需要事务支持')
    const { database, workspaces, commands, businessClock } = context.unitOfWork
    const fhir = context.unitOfWork.fhir.forModule('longitudinal-care')
    const identity = context.ports.resolve(IDENTITY_PORT)
    const access = context.ports.resolve(ACCESS_JUDGMENT_PORT)
    const team = context.ports.resolve(CARE_TEAM_SERVICE_PORT)
    let diagnostics: DiagnosticsPort | undefined
    const store = closureStore(database, fhir, access)
    registerPlanInventory(context, database, access)
    mountPlanQueries(context)
    context.ports.register(PLAN_ACTION_PORT, planActions(context), { providerModuleId: 'longitudinal-care' })
    const workItems = createWorkItemService(context)
    mountWorkItemRoutes(context, workItems)
    context.ports.register(CARE_WORK_ITEM_PORT, {
      assertAutomaticOutreachEligible: workItems.assertAutomaticOutreachEligible,
      recordPatientReplyInTransaction: workItems.recordPatientReplyInTransaction,
      recordPatientReply: workItems.recordPatientReply,
    }, { providerModuleId: 'longitudinal-care' })
    context.ports.register(LONGITUDINAL_SCOPE_LOOKUP_PORT, {
      findClosurePatientId: store.findPatientId,
      findWorkItemPatientId: workItems.store.findPatientId,
      findWorkItemSubject: workItems.store.findWorkItemSubject,
      findWorkItemIdByOutreachAttempt: workItems.outreach.findWorkItemIdByAttemptId,
    }, { providerModuleId: 'longitudinal-care' })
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
    const tracking = reportTracking(database, fhir, team, businessClock, () => changesets)
    const unsubscribe: Array<() => void> = []

    function open(actor: ActorContext, patientId: string, encounterId: string | null, organizationId: string,
      owner: string, completedAt: string, ids: string[], options?: {
        id: string; reportId?: string; kind: 'orphan-unmatched' | 'external-procedure-tracking' | 'abnormal-followup'
        priority?: z.infer<typeof closurePrioritySchema>
      }) {
      const { id = randomUUID(), reportId, priority } = options ?? {}
      const start = Date.parse(completedAt)
      const hospitalDay = new Date(start + 8 * 3600_000).toISOString().slice(0, 10)
      const deadline = priority === 'urgent' ? new Date(start + 2 * 3600_000).toISOString()
        : priority === 'high' ? new Date(`${hospitalDay}T23:59:59.999+08:00`).toISOString() : null
      const focus = reportId ? `DiagnosticReport/${reportId}` : `ServiceRequest/${ids[0]}`
      store.open(actor, { id, patientId, encounterId, organizationId, owner, completedAt, ids, deadline, ...(options && { kind: options.kind }) })
      changesets?.open(actor, id, patientId)
      team.recordLongitudinalAttending(actor, {
        subjectKind: 'diagnostic-closure', subjectId: id, patientId, organizationId,
        practitionerRoleId: owner, sourceKind: options?.kind === 'orphan-unmatched' ? 'orphan-claim' : 'diagnostic-closure-open', sourceReference: reportId || !encounterId ? focus : `Encounter/${encounterId}`,
      })
      const task = fhir.create(actor, {
        resourceType: 'Task', id, status: 'in-progress', intent: 'order', authoredOn: completedAt,
        code: { coding: [{ code: 'diagnostic-closure' }] }, businessStatus: { text: 'awaiting-report' },
        for: { reference: `Patient/${patientId}` }, owner: { reference: `PractitionerRole/${owner}` },
        focus: { reference: focus },
        ...(deadline && { requestedPeriod: { end: deadline } }),
        ...(priority && { priority: priority === 'high' ? 'asap' : priority }),
        ...(ids.length ? { basedOn: ids.map(key => ({ reference: `ServiceRequest/${key}` })) } : {}),
      })
      return [{ kind: 'created' as const, reference: `Task/${id}`, versionId: task.meta!.versionId! }]
    }

    context.ports.register(OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, {
      evaluate(actor, caseId) {
        const ids = diagnostics?.pendingServiceRequestIds(actor, caseId) ?? []
        return { handoffCount: ids.length, inFlightClosureSatisfied: ids.length > 0 && !!actor.practitionerRoleId }
      },
      wasHandedOff: store.wasHandedOff,
      hasOpenWork: actor => store.hasOpenWork(actor) || changesets?.hasPlanDraft(actor) === true,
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

    function reviewRows(actor: ActorContext, filter: ClosureQuery) {
      const states = store.list(actor, filter).map(row => {
        const links = reviewState(actor, row.closureId)
        return { row, links, tasks: tasksFor(actor, row, links) }
      })
      // 同一医生和岗位仅在有权办理的责任中选择入口，优先保留原申请的入口。
      const seen = new Set<string>()
      for (const state of states.toSorted((a, b) =>
        Number(a.row.kind === 'abnormal-followup') - Number(b.row.kind === 'abnormal-followup'))) {
        state.tasks = state.tasks.filter(task => {
          const key = JSON.stringify([state.row.patientId, task.reportId, task.reportVersion])
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
      }
      return states
    }

    context.ports.register(CLOSURE_ITEMS_PORT, {
      list(actor) {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        if (!actor.practitionerRoleId || actor.roleCode !== 'outpatient-doctor') return []
        const practitionerRoleId = actor.practitionerRoleId
        return reviewRows(actor, {}).flatMap(({ row, tasks }) => tasks.map(task => ({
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
      const rows = reviewRows(actor, filter)
      return Promise.all(rows.map(async ({ row, links, tasks }) => {
        const { reports } = links
        const alerts = reports.length ? await context.ports.tryResolve(CRITICAL_ALERT_STATUS_PORT)?.queryCurrentStatus({
          workspaceId: actor.workspaceId, epoch: actor.epoch, patientId: row.patientId,
        }) : undefined
        const criticalAlerts = alerts?.status === 'ready' ? alerts.data.alerts.filter(alert => alert.patientId === row.patientId
          && reports.some(r => r.reportId === alert.diagnosticReportId)) : null
        const reviewTasks = tasks.map(task => {
          if (!filter.closureId) return task
          const detail = reviewDetail(fhir, actor, row.patientId, task.reportId, task.reportVersion)
          if (task.external) return { ...task, ...detail }
          const localReport = diagnostics?.readReviewReport(actor, task.reportId, task.reportVersion)
          if (!localReport) throw new ReviewError(409)
          return { ...task, ...detail, localReport }
        })
        const { releases, recalls } = releaseHistory(tracking.history(actor, row.closureId))
        return { ...row, ...links, criticalAlerts, reviewTasks, releases, recalls,
          reports: reports.map(({ reviewedByMe, ...report }) => ({ ...report, ...(reviewedByMe ? { reviewedByMe } : {}) })),
          changeset: canReview(actor, row) ? changesets?.read(actor, row.closureId) : undefined }
      }))
    }

    function doctor(actor: ActorContext) {
      if (resolveActorKind(actor) !== 'human' || actor.roleCode !== 'outpatient-doctor' || !actor.practitionerRoleId || !actor.organizationId) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '仅限本人门诊医生岗位')
      }
      return { owner: actor.practitionerRoleId, organization: actor.organizationId }
    }

    function permissions(actor: ActorContext, authorize: () => void, authorizeReplay = authorize) {
      return { authorize, beforeReplay() {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        authorizeReplay()
      } }
    }

    function claim(actor: ActorContext, idempotencyKey: string, input: z.infer<typeof claimOrphanSchema>) {
      return commands.execute({ context: actor, contextRequirement: 'current', input, idempotencyKey, expectedVersions: {},
        operation: 'longitudinal.closure.claim-orphan', dataSchema: closureCreatedSchema,
        ...permissions(actor, () => { doctor(actor); access.assertPatientRead(actor, input.patientId) }),
      }, () => {
        const { owner, organization } = doctor(actor)
        const { patientId, receiptId } = input
        const receipt = context.ports.tryResolve(CLINICAL_EVIDENCE_PORT)?.orphanReceipt(actor, patientId, receiptId)
        if (!receipt) throw new ClosureConflict('当前患者没有可认领的该回执')
        const { diagnosticReportId, diagnosticReportVersion, reportStatus } = receipt
        const id = randomUUID()
        const effects = open(actor, patientId, null, organization, owner, businessClock.now(actor), [], { id, reportId: diagnosticReportId, kind: 'orphan-unmatched' })
        const reportEffects = tracking.recordReport(actor, { id, patient: patientId, encounter: null, owner, task: id, organization, status: 'awaiting-report' }, [], diagnosticReportId, diagnosticReportVersion, reportStatus, receiptId)
        return { data: { closureId: id }, effects: [...effects, ...reportEffects] }
      })
    }
    function responsible(actor: ActorContext, input: z.infer<typeof returnVisitSchema>) {
      const { owner } = doctor(actor)
      const [row] = store.list(actor, { closureId: input.closureId })
      const decision = access.evaluateSubjectAccess(actor, { subjectKind: 'diagnostic-closure', subjectId: input.closureId, patientId: input.patientId })
      if (!row || row.patientId !== input.patientId || row.ownerRoleId !== owner || !decision.canWrite || decision.source !== 'personal-responsibility') {
        throw new IdentityError('ROLE_NOT_ALLOWED', '仅限闭环责任医生本人')
      }
      return row
    }

    function returnVisit(actor: ActorContext, idempotencyKey: string, input: z.infer<typeof returnVisitSchema>) {
      return commands.execute({ context: actor, contextRequirement: 'current', input, idempotencyKey, expectedVersions: {},
        operation: 'longitudinal.closure.return-visit', dataSchema: returnVisitDataSchema,
        ...permissions(actor, () => { responsible(actor, input) }),
      }, () => {
        const { originEncounterId, patientId, status } = responsible(actor, input)
        const outpatient = context.ports.tryResolve(OUTPATIENT_RETURN_VISIT_PORT)
        if (!outpatient || !originEncounterId || status === 'cancelled') throw new ClosureConflict('没有可回诊的原门诊')
        const origin = z.object({ status: z.literal('completed'), subject: z.object({ reference: z.literal(`Patient/${patientId}`) }),
          actualPeriod: z.object({ end: z.iso.datetime({ offset: true }) }) }).safeParse(fhir.read(actor, 'Encounter', originEncounterId))
        if (!origin.success) throw new ClosureConflict('原门诊尚未完诊或患者不符')
        const elapsed = Date.parse(businessClock.now(actor)) - Date.parse(origin.data.actualPeriod.end)
        if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 72 * 3600_000) throw new ClosureConflict('不在完诊后 72 小时回诊窗口内')
        const resumed = workspaces.resumeCompletedRun(actor)
        const { data, effects } = outpatient.start(actor, patientId, originEncounterId)
        if (resumed) effects.push({ kind: 'updated', reference: `ScenarioRun/${actor.scenarioRunId}`, versionId: '3' })
        return { data: { ...data, originEncounterId, paymentPolicy: 'waived' as const }, effects }
      })
    }
    function issueExternal(actor: ActorContext, idempotencyKey: string, input: z.infer<typeof issueExternalSchema>) {
      const { patientId, encounterId, placerOrderNo, service, performer, priority } = input
      function authorizeOrder(mode: 'issue' | 'replay') {
        doctor(actor)
        const scope = context.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)?.findCaseScopeByEncounterId(actor, encounterId)
        if (scope?.patientId !== patientId) throw new IdentityError('ROLE_NOT_ALLOWED', '就诊与患者不匹配')
        const subject = { subjectKind: 'outpatient' as const, subjectId: scope.caseId, patientId }
        const decision = mode === 'issue' ? access.assertSubjectWrite(actor, subject) : access.assertSubjectRead(actor, subject)
        if (decision.source !== 'personal-responsibility' || decision.handoffReadonly
          || (!decision.canWrite && fhir.read(actor, 'Encounter', encounterId).status !== 'completed')) {
          throw new IdentityError('ROLE_NOT_ALLOWED', '仅门诊责任医生可签发外送申请或恢复回执')
        }
      }
      return commands.execute({ context: actor, input, idempotencyKey, expectedVersions: {},
        operation: 'longitudinal.closure.issue-external', dataSchema: externalIssuedSchema,
        ...permissions(actor, () => authorizeOrder('issue'), () => authorizeOrder('replay')),
      }, () => {
        if (fhir.read(actor, 'Encounter', encounterId).status !== 'in-progress') throw new ClosureConflict('仅在诊期间可签发外送申请')
        const { owner, organization } = doctor(actor)
        const serviceRequestId = createHash('sha256').update(JSON.stringify(['external-procedure', patientId, placerOrderNo])).digest('hex')
        const reference = `ServiceRequest/${serviceRequestId}`
        const details = {
          subject: { reference: `Patient/${patientId}` }, encounter: { reference: `Encounter/${encounterId}` },
          requester: { reference: `PractitionerRole/${owner}` }, performer: [{ display: performer }],
          code: { concept: { text: service } }, priority: priority === 'high' ? 'asap' : priority,
        }
        const previous = fhir.tryRead(actor, 'ServiceRequest', serviceRequestId)
        if (previous) {
          const closure = tracking.find(actor, serviceRequestId, 'external-procedure-tracking')
          if (!closure || Object.entries(details).some(([key, value]) => JSON.stringify(previous[key]) !== JSON.stringify(value))) {
            throw new ClosureConflict('该外送申请单号已使用')
          }
          return { data: { closureId: closure.id, serviceRequestId }, effects: [] }
        }
        const now = businessClock.now(actor)
        const request = fhir.create(actor, { resourceType: 'ServiceRequest', id: serviceRequestId, intent: 'order', status: 'active',
          authoredOn: now, identifier: [{ system: 'urn:clinmesh:placer-order', value: placerOrderNo }], ...details })
        const closureId = randomUUID()
        const effects = open(actor, patientId, encounterId, organization, owner, now, [serviceRequestId], {
          id: closureId, kind: 'external-procedure-tracking', priority,
        })
        context.ports.tryResolve(CLINICAL_EVIDENCE_PORT)?.reconcileOrder(actor, patientId, placerOrderNo)
        return { data: { closureId, serviceRequestId }, effects: [{ kind: 'created', reference, versionId: request.meta!.versionId! }, ...effects] }
      })
    }
    function abnormal(actor: ActorContext, source: Pick<ReturnType<typeof store.list>[number], 'patientId' | 'originEncounterId' | 'ownerRoleId' | 'organizationId'>,
      report: Pick<ReturnType<typeof tracking.links>['reports'][number], 'reportId' | 'reportVersion' | 'serviceRequestIds' | 'reportStatus' | 'receiptId'>,
      priority: z.infer<typeof closurePrioritySchema>) {
      const { reportId, reportVersion, serviceRequestIds, reportStatus, receiptId } = report
      const { patientId, originEncounterId, ownerRoleId, organizationId } = source
      const existing = tracking.followupFor(actor, patientId, reportId, reportVersion)
      if (existing) return { data: { closureId: existing.id }, effects: [] }
      const id = createHash('sha256').update(JSON.stringify(['abnormal-followup', patientId, reportId, reportVersion])).digest('hex')
      if (fhir.exists(actor, 'Task', id)) return { data: { closureId: id }, effects: [] }
      const effects = open(actor, patientId, originEncounterId, organizationId, ownerRoleId, businessClock.now(actor), serviceRequestIds,
        { id, kind: 'abnormal-followup', priority, reportId })
      const reportEffects = tracking.recordReport(actor, { id, task: id, patient: patientId, owner: ownerRoleId, encounter: originEncounterId, organization: organizationId, status: 'awaiting-report' },
        serviceRequestIds, reportId, reportVersion, reportStatus, receiptId)
      return { data: { closureId: id }, effects: [...effects, ...reportEffects] }
    }

    function evaluatePublished(actor: ActorContext, published: ReturnType<typeof tracking.publish>) {
      if (!published) return
      const { closure, reportId, version } = published
      if (!closure.encounter || fhir.read(actor, 'Encounter', closure.encounter).status !== 'completed') return
      const report = tracking.links(actor, closure.id).reports.find(row => row.reportId === reportId && row.reportVersion === version)
      if (!report || !['final', 'corrected', 'amended'].includes(report.reportStatus)) return
      const priority = abnormalPriority(fhir, actor, closure.patient, reportId, version)
      if (priority) return abnormal(actor, { patientId: closure.patient, originEncounterId: closure.encounter,
        ownerRoleId: closure.owner, organizationId: closure.organization }, report, priority).effects
    }

    function originalRequest(actor: ActorContext, patientId: string, serviceRequestId: string) {
      const { owner, organization } = doctor(actor)
      const request = context.ports.tryResolve(DIAGNOSTICS_SCOPE_LOOKUP_PORT)?.findRequestScopeByServiceRequestId(actor, serviceRequestId)
      const visit = request && context.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)?.findCaseScopeByCaseId(actor, request.caseId)
      if (!visit || !request || visit.patientId !== patientId) throw new IdentityError('ROLE_NOT_ALLOWED', '申请不属于该患者的门诊病例')
      const decision = access.evaluateSubjectAccess(actor, { subjectKind: 'outpatient', subjectId: visit.caseId, patientId })
      if (decision.source !== 'personal-responsibility' || !decision.canRead || decision.handoffReadonly
        || (!decision.canWrite && fhir.read(actor, 'Encounter', visit.encounterId).status !== 'completed')) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '仅原门诊责任医生可判定异常')
      }
      return { patientId, originEncounterId: visit.encounterId, ownerRoleId: owner, organizationId: organization, diagnosticReportId: request.diagnosticReportId }
    }

    function followup(actor: ActorContext, idempotencyKey: string, input: z.infer<typeof abnormalFollowupSchema>) {
      return commands.execute({ context: actor, contextRequirement: 'current', input, idempotencyKey, expectedVersions: {},
        operation: 'longitudinal.closure.abnormal-followup', dataSchema: closureCreatedSchema,
        ...permissions(actor, () => {
          if ('closureId' in input) responsible(actor, input)
          else originalRequest(actor, input.patientId, input.serviceRequestId)
        }),
      }, () => {
        if ('serviceRequestId' in input) {
          const { patientId, serviceRequestId, reportId, reportVersion } = input
          const source = originalRequest(actor, patientId, serviceRequestId)
          if (source.diagnosticReportId !== reportId || tracking.find(actor, serviceRequestId)) throw new ClosureConflict('请核对当前报告或从已有闭环办理')
          const resource = fhir.tryRead(actor, 'DiagnosticReport', reportId)
          const report = reportSchema.safeParse(resource)
          if (!report.success || resource?.meta?.versionId !== String(reportVersion) || !['final', 'amended', 'corrected'].includes(report.data.status)
            || report.data.subject.reference !== `Patient/${patientId}` || report.data.encounter.reference !== `Encounter/${source.originEncounterId}`
            || report.data.basedOn.some(item => item.reference !== `ServiceRequest/${serviceRequestId}`)) throw new ClosureConflict('报告版本或原申请不匹配')
          return abnormal(actor, source, { reportId, reportVersion, reportStatus: report.data.status,
            serviceRequestIds: [serviceRequestId], receiptId: null }, input.priority)
        }
        const source = responsible(actor, input)
        const report = reviewState(actor, input.closureId).reports.find(row => row.reportId === input.reportId
          && row.reportVersion === input.reportVersion && !row.superseded)
        if (!report || !['final', 'corrected', 'amended'].includes(report.reportStatus)) throw new ClosureConflict('报告版本不可随访')
        return abnormal(actor, source, report, input.priority)
      })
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
          // The receipt already binds the actor, acting role and request. A backup signer can differ from the owner.
          workspaces.assertCurrent(actor, actor.scenarioRunId)
          if (input.stage === 'sign' && actor.roleCode === 'outpatient-doctor' && (actor.actorKind ?? 'human') === 'human'
            && store.signedTerminalClosure(actor, closureId, input.patientId)) return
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
        const now = businessClock.now(actor)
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
        const now = businessClock.now(actor)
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
        const cancelled = links.allCancelled && !releases.length && !openResponsibilities.length
        const status = cancelled ? 'cancelled' : resolution ? 'closed' : links.pendingRequestIds.length ? 'partial-reported'
          : reports.some(report => !report.responsibility) ? 'pending-review' : unfinished ? 'communicating-patient' : 'action-scheduled'
        tracking.commit(actor, closureId, { additions: events, status, now, contact, resolution, resolutionNote, resolvedBy })
        if (resolution || cancelled) {
          if (!changesets) throw new ReviewError(409)
          changesets.close(actor, closureId, cancelled)
          team.closeLongitudinalSubject(actor, { subjectKind: 'diagnostic-closure', subjectId: closureId })
        }
        return updateTask(actor, row, events, status)
    }
    function updateTask(actor: ActorContext, row: ReturnType<typeof store.list>[number], events: ClosureEvent[], status?: string) {
        const now = businessClock.now(actor)
        const task = fhir.read(actor, 'Task', row.taskId)
        const note = z.array(z.record(z.string(), z.unknown())).default([]).parse(task.note)
        const updated = fhir.update(actor, { ...task, lastModified: now,
          ...(status ? { businessStatus: { text: status }, status: status === 'closed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'in-progress' } : {}),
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
      channel.registerResolver('followup', (target, issuer) => {
        const item = workItems.store.get(target, target.scopeId)
        if (!item) return undefined
        if (!issuer) {
          return { patientId: item.patientId, canIssue: false }
        }
        if (isTerminalWorkItemStatus(item.status)) {
          return { patientId: item.patientId, canIssue: false }
        }
        if (item.carePlanId !== null && !workItems.store.readActivePlanSnapshot(target, item.carePlanId, item.carePlanVersion ?? undefined)) {
          return { patientId: item.patientId, canIssue: false }
        }
        if (resolveActorKind(issuer) !== 'human' || !issuer.practitionerRoleId) {
          return { patientId: item.patientId, canIssue: false }
        }
        const subject = workItems.store.subjectFor(item)
        const decision = access.evaluateSubjectAccess(issuer, subject)
        const canIssue = issuer.roleCode === 'followup-nurse'
          ? (!decision.handoffReadonly && (decision.canWrite || decision.canClaim))
          : issuer.roleCode === 'outpatient-doctor'
            ? (!decision.handoffReadonly && decision.canWrite && decision.source === 'personal-responsibility')
            : false
        return { patientId: item.patientId, canIssue }
      })
      const patientFollowup = createPatientFollowupService(context, workItems, channel, () => changesets)
      context.mountRoutes('/', followupRoutes(identity, channel, patientFollowup))
      channel.registerResolver('closure-result', (target, issuer) => {
        const id = target.scopeId.slice('closure/'.length)
        const row = tracking.subject(target, id)
        if (!row) return undefined
        const canIssue = !!issuer && (row.status === 'closed'
          ? (issuer.actorKind ?? 'human') === 'human' && issuer.roleCode === 'outpatient-doctor' && !!issuer.practitionerRoleId
            && access.evaluateSubjectAccess(issuer, { subjectKind: 'diagnostic-closure', subjectId: id, patientId: row.patientId }).canRead
            && tracking.releases(target, id).length > 0
          : canReview(issuer, row))
        return { patientId: row.patientId, canIssue }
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
          const events = unread.map(releaseId => ({ kind: 'read' as const, releaseId, at: businessClock.now(actor), actorId: actor.actorId }))
          tracking.appendEvents(actor, id, events)
          return { data: { releaseIds: unread }, effects: updateTask(actor, row, events) }
        })
        return patientResults(fhir, actor, tracking.links(actor, id), releases)
      }, (actor, session, { releaseId, expectedReports }) => {
        const closureId = session.scopeId.slice('closure/'.length)
        const row = tracking.subject(actor, closureId)
        const item = tracking.releases(actor, closureId).find(entry => entry.releaseId === releaseId)
        // An append may advance the FHIR resource without withdrawing a previously signed version.
        if (!row || row.patientId !== session.patientId || !item || item.reports.length !== expectedReports.length
          || item.reports.some(({ reportId, reportVersion }, index) => reportId !== expectedReports[index]?.reportId
            || reportVersion !== expectedReports[index]?.reportVersion)) throw new ReviewError(409)
        return commands.execute({ context: actor, contextRequirement: 'current', operation: 'longitudinal.result.confirm',
          input: { closureId, releaseId }, expectedVersions: {}, idempotencyKey: `result-${releaseId}`,
          dataSchema: z.object({ releaseId: z.string() }),
        }, () => {
          if (row.status === 'closed') throw new ReviewError(409)
          return { data: { releaseId }, effects: applyEvents(actor, row, [{ kind: 'confirmation', releaseId, at: businessClock.now(actor), actorId: actor.actorId }], false) }
        }).data
      }))
    }
    context.mountRoutes('/', closureRoutes(identity, query, claim, returnVisit, issueExternal, followup, review, context.ports.resolve(CLOSURE_ACTION_PORT).execute))
    return {
      link(link) {
        diagnostics = link.ports.tryResolve(DIAGNOSTICS_PORT)
        const evidence = link.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
        if (evidence) unsubscribe.push(evidence.registerOrphanClaims(tracking.claims), evidence.registerOrderTracking({
          resolve: tracking.external.resolve,
          publish(actor, receipt) {
            const published = tracking.external.publish(actor, receipt)
            return [...published.effects, ...(evaluatePublished(actor, published) ?? [])]
          },
        }))
        const inbound = link.kernel.inboundReliability
        if (!diagnostics && evidence && inbound) {
          if (!link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)) {
            unsubscribe.push(registerPatientFeed(inbound, evidence, link.ports.tryResolve(PACK_SELECTION_PORT)))
          }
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
        unsubscribe.push(businessClock.registerDueScanner({
          id: 'longitudinal-care.followup-due',
          listDue(input) {
            return workItems.store.listDueCandidates(input.context, input.businessTime, input.afterCursor, input.limit)
          },
          async handle(item, input) {
            workItems.generateDueWorkItem(input.context, item.payload, input.businessTime)
          },
        }))
        if (diagnostics && hooks) {
          unsubscribe.push(hooks.register(DIAGNOSTICS_REPORT_CORRECTED_HOOK, {
            subscriberModuleId: 'longitudinal-care',
            handler(payload) {
              const scope = outpatient?.findCaseScopeByCaseId(payload.context, payload.caseId)
              if (!scope) return
              const published = tracking.publish(payload, scope.encounterId, payload.previousReportReference)
              if (!published) return
              for (const effect of [...published.effects, ...(evaluatePublished(payload.context, published) ?? [])]) payload.recordClosureEffect?.(effect)
            },
          }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
            subscriberModuleId: 'longitudinal-care',
            handler(payload) {
              const scope = outpatient?.findCaseScopeByCaseId(payload.context, payload.caseId)
              if (!scope || !store.wasHandedOff(payload.context, scope.encounterId)) return
              evaluatePublished(payload.context, tracking.publish(payload, scope.encounterId))
            },
          }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REQUEST_CANCELLED_HOOK, { subscriberModuleId: 'longitudinal-care', handler: payload => cancelRequest(payload.context, payload.serviceRequestId) }))
        }
      },
      shutdown() { for (const remove of unsubscribe) remove() },
    }
  },
}
