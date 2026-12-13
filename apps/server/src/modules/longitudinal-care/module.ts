import { closureItemTargetSchema, reviewEvidenceSchema, reviewOperationSchema } from '@clinmesh/contracts/longitudinal-care'
import { reviewDetail } from './infra/review-detail.ts'
import { CLOSURE_REVIEW_PORT, CLOSURE_ITEMS_PORT, ReviewError } from './ports.ts'
import { registerOrders, registerPatientFeed } from './inbound.ts'
import { CLINICAL_EVIDENCE_PORT, PACK_SELECTION_PORT } from '../clinical-evidence/ports.ts'
import { createHash, randomUUID } from 'node:crypto'
import {
  abnormalFollowupSchema, claimOrphanSchema, closureCreatedSchema, closurePrioritySchema,
  externalIssuedSchema, issueExternalSchema, returnVisitSchema, returnVisitDataSchema,
} from '@clinmesh/contracts/longitudinal-care'
import { assertClosureResolution, ClosureResolutionError } from './domain/resolution.ts'
import { CLOSURE_RESOLUTION_PORT, type ClosureQuery } from './ports.ts'
import { ClosureConflict, closureRoutes } from './http/routes.ts'
import { z } from 'zod'
import { CRITICAL_ALERT_STATUS_PORT, STAFF_IDENTITY_PORT, getTablesByOwner, resolveActorKind, type ActorContext, type ModuleDefinition } from '../../kernel/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, IDENTITY_PORT, IdentityError } from '../identity/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK, DIAGNOSTICS_SCOPE_LOOKUP_PORT, type DiagnosticsPort } from '../diagnostics/ports.ts'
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
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK],
  providesPorts: [CLOSURE_REVIEW_PORT, CLOSURE_ITEMS_PORT, OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT, CLOSURE_RESOLUTION_PORT],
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
    const tracking = reportTracking(database, fhir, team, businessClock)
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
        return { ...row, ...links, criticalAlerts, reviewTasks }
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
        const task = tracking.recordReport(actor, { id, patient: patientId, encounter: null, owner, task: id, organization }, [], diagnosticReportId, diagnosticReportVersion, reportStatus, receiptId)
        return { data: { closureId: id }, effects: [...effects, { kind: 'updated', reference: `Task/${id}`, versionId: task.meta!.versionId! }] }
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
      const id = createHash('sha256').update(JSON.stringify(['abnormal-followup', patientId, reportId, reportVersion])).digest('hex')
      if (fhir.exists(actor, 'Task', id)) return { data: { closureId: id }, effects: [] }
      const effects = open(actor, patientId, originEncounterId, organizationId, ownerRoleId, businessClock.now(actor), serviceRequestIds,
        { id, kind: 'abnormal-followup', priority, reportId })
      const task = tracking.recordReport(actor, { id, task: id, patient: patientId, owner: ownerRoleId, encounter: originEncounterId, organization: organizationId },
        serviceRequestIds, reportId, reportVersion, reportStatus, receiptId)
      return { data: { closureId: id }, effects: [...effects, { kind: 'updated' as const, reference: `Task/${id}`, versionId: task.meta!.versionId! }] }
    }

    function evaluatePublished(actor: ActorContext, published: ReturnType<typeof tracking.publish>) {
      if (!published) return
      const { closure, reportId, version } = published
      if (!closure.encounter || fhir.read(actor, 'Encounter', closure.encounter).status !== 'completed') return
      const report = tracking.links(actor, closure.id).reports.find(row => row.reportId === reportId && row.reportVersion === version)
      if (!report || !['final', 'corrected', 'amended'].includes(report.reportStatus)) return
      const priority = abnormalPriority(fhir, actor, closure.patient, reportId, version)
      if (priority) abnormal(actor, { patientId: closure.patient, originEncounterId: closure.encounter,
        ownerRoleId: closure.owner, organizationId: closure.organization }, report, priority)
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
    context.mountRoutes('/', closureRoutes(identity, query, claim, returnVisit, issueExternal, followup, review))
    return {
      link(link) {
        diagnostics = link.ports.tryResolve(DIAGNOSTICS_PORT)
        const evidence = link.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
        if (evidence) unsubscribe.push(evidence.registerOrphanClaims(tracking.claims), evidence.registerOrderTracking({
          resolve: tracking.external.resolve,
          publish(actor, receipt) { evaluatePublished(actor, tracking.external.publish(actor, receipt)) },
        }))
        const inbound = link.kernel.inboundReliability
        if (!diagnostics && evidence && inbound) {
          if (!link.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)) {
            unsubscribe.push(registerPatientFeed(inbound, evidence, link.ports.tryResolve(PACK_SELECTION_PORT)))
          }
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
              if (!scope || !store.wasHandedOff(payload.context, scope.encounterId)) return
              evaluatePublished(payload.context, tracking.publish(payload, scope.encounterId))
            },
          }))
          unsubscribe.push(hooks.register(DIAGNOSTICS_REQUEST_CANCELLED_HOOK, { subscriberModuleId: 'longitudinal-care', handler: payload => tracking.cancel(payload) }))
        }
      },
      shutdown() { for (const remove of unsubscribe) remove() },
    }
  },
}
