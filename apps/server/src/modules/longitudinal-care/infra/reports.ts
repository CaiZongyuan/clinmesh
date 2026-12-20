import type { OrphanClaims } from '../../clinical-evidence/ports.ts'
import type { ExternalReportReceipt } from '@clinmesh/contracts/external-reports'
import { closureHeaderSchema, closureEventSchema, withdrawalSchema } from '@clinmesh/contracts/longitudinal-care'
import { releaseHistory, type ClosureEvent } from '../domain/release-history.ts'
import type { ClosureChangesets } from '../ports.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ActorContext, BusinessClock, ClinMeshDatabase, FhirRepository } from '../../../kernel/index.ts'
import type { CareTeamWritePort } from '../../identity/ports.ts'
import type { DiagnosticsReportPublishedHookPayload } from '../../diagnostics/ports.ts'

const terminal = new Set(['final', 'corrected', 'amended'])
const resultRefs = z.array(z.object({ reference: z.string() })).optional()
const markers = z.array(z.object({ coding: z.array(z.object({ code: z.string().optional() })).optional() })).optional()

export function abnormalPriority(fhir: FhirRepository, actor: ActorContext, patient: string, reportId: string, version: number) {
  const report = fhir.vread(actor, 'DiagnosticReport', reportId, String(version))
  let high = false
  for (const { reference } of resultRefs.parse(report.result) ?? []) {
    const match = /^Observation\/([^/]+)(?:\/_history\/(\d+))?$/.exec(reference)
    if (!match) continue
    const observation = match[2] ? fhir.vread(actor, 'Observation', match[1]!, match[2]) : fhir.read(actor, 'Observation', match[1]!)
    if (z.object({ reference: z.string() }).parse(observation.subject).reference !== `Patient/${patient}`) throw new Error('报告结果患者不符')
    for (const marker of markers.parse(observation.interpretation) ?? []) {
      for (const { code } of marker.coding ?? []) {
        if (code === 'HH' || code === 'LL' || code === 'AA') return 'urgent'
        if (code === 'H' || code === 'L' || code === 'A') high = true
      }
    }
  }
  return high ? 'high' : undefined
}
export function isTerminalReport(report: { external: boolean; reportStatus: string }) {
  return terminal.has(report.reportStatus) || (report.external && report.reportStatus === 'appended')
}

export const reportSchema = z.object({
  subject: z.object({ reference: z.string() }), encounter: z.object({ reference: z.string() }),
  basedOn: z.array(z.object({ reference: z.string().regex(/^ServiceRequest\/[^/]+$/) })).nonempty(),
  status: z.string().min(1),
})
const association = z.object({ id: z.string(), patient: z.string(), encounter: z.string().nullable(), task: z.string(), owner: z.string(), organization: z.string(), status: closureHeaderSchema.shape.status })
const linkSchema = z.object({
  request: z.string().nullable(), status: z.enum(['waiting', 'cancelled', 'reported']),
  reportId: z.string().nullable(), reportVersion: z.number().int().positive().nullable(), reportStatus: z.string().nullable(),
  receiptId: z.string().min(1).nullable(), events: z.string(), relatedEvents: z.string(),
})
const received = z.object({ kind: z.literal('received'), serviceRequestIds: z.array(z.string()) }).strict()

const disposition = z.object({
  kind: z.literal('disposition'), contact: closureHeaderSchema.shape.contact,
  responsibility: z.enum(['open', 'resolved', 'transferred']),
}).strict()
const review = z.object({
  kind: z.literal('review'), actorId: z.string().min(1), reviewedByRoleId: z.string().min(1),
  reviewedAt: z.iso.datetime({ offset: true }),
}).strict()
const reset = z.object({ kind: z.literal('withdraw'), releaseId: z.string().min(1) }).strict()
const events = z.tuple([received], z.discriminatedUnion('kind', [disposition, review, reset]))

export function reportTracking(database: ClinMeshDatabase, fhir: FhirRepository, team: CareTeamWritePort, clock: BusinessClock,
  changesets: () => ClosureChangesets | undefined) {
  const db = database.driver
  function history(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, id: string) {
    const raw = z.string().parse(db.prepare(`SELECT release_events_json FROM diagnostic_closure
      WHERE workspace_id=? AND epoch=? AND closure_id=?`).pluck().get(actor.workspaceId, actor.epoch, id))
    return z.array(closureEventSchema).parse(JSON.parse(raw))
  }
  function releases(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, id: string) {
    return releaseHistory(history(actor, id)).releases
  }
  function appendEvents(actor: ActorContext, id: string, additions: ClosureEvent[]) {
    const append = db.prepare(`UPDATE diagnostic_closure SET release_events_json=json_insert(release_events_json,'$[#]',json(?))
      WHERE workspace_id=? AND epoch=? AND closure_id=?`)
    for (const event of additions) append.run(JSON.stringify(closureEventSchema.parse(event)), actor.workspaceId, actor.epoch, id)
  }
  function commit(actor: ActorContext, id: string, input: {
    additions: ClosureEvent[]; status: string; now: string; contact: string; resolution: string | null
    resolutionNote: string | undefined; resolvedBy: string | undefined
  }) {
    const { additions, status, now, contact, resolution, resolutionNote, resolvedBy } = input
    const scope = [actor.workspaceId, actor.epoch, id]
    appendEvents(actor, id, additions)
    db.prepare(`UPDATE diagnostic_closure SET status=?,updated_at=?,revision=revision+1,
      contact=?,resolution=?,resolution_note=?,resolved_by_role_id=?,resolved_at=?
      WHERE workspace_id=? AND epoch=? AND closure_id=?`).run(status, now,
      contact, resolution, resolution ? resolutionNote ?? null : null,
      resolution ? resolvedBy : null, resolution ? now : null, ...scope)
    const before = links(actor, id).reports
    for (const item of releases(actor, id)) {
      const event = disposition.parse({ kind: 'disposition', contact: item.contact === 'pending' ? 'not-required' : item.contact,
        responsibility: item.contact === 'pending' ? 'open' : item.responsibility })
      for (const report of item.reports) {
        const old = before.find(link => link.reportId === report.reportId && link.reportVersion === report.reportVersion)?.disposition
        if (old?.contact === event.contact && old.responsibility === event.responsibility) continue
        db.prepare(`UPDATE diagnostic_closure_report_link SET events_json=json_insert(events_json,'$[#]',json(?))
          WHERE workspace_id=? AND epoch=? AND closure_id=? AND report_id=? AND report_version=?`)
          .run(JSON.stringify(event), ...scope, report.reportId, report.reportVersion)
      }
    }
  }
  function find(actor: ActorContext, request: string, kind = 'in-flight-encounter', includeClosed = false) {
    return association.optional().parse(db.prepare(`SELECT c.closure_id AS id,c.patient_id AS patient,c.status,
      c.origin_encounter_id AS encounter,c.task_id AS task,c.owner_role_id AS owner,c.organization_id AS organization FROM diagnostic_closure c
      JOIN diagnostic_closure_report_link l USING(workspace_id,epoch,closure_id)
      WHERE c.workspace_id=? AND c.epoch=? AND l.service_request_id=? AND c.kind=?
      AND c.status!='cancelled' AND (c.status!='closed' OR ?=1) LIMIT 1`).get(actor.workspaceId, actor.epoch, request, kind, Number(includeClosed)))
  }
  function links(actor: ActorContext, id: string) {
    // 同患者同版报告共享核对事件，告知和处置仅从当前关联读取。
    const rows = z.array(linkSchema).parse(db.prepare(`SELECT service_request_id AS request,l.status,
      report_id AS reportId,report_version AS reportVersion,report_status AS reportStatus,receipt_id AS receiptId,events_json AS events,
      (SELECT json_group_array(other.events_json) FROM diagnostic_closure_report_link other
        JOIN diagnostic_closure c USING(workspace_id,epoch,closure_id)
        WHERE other.workspace_id=l.workspace_id AND other.epoch=l.epoch AND other.report_id=l.report_id
        AND other.report_version=l.report_version AND other.closure_id!=l.closure_id
        AND other.reviewed_at IS NOT NULL AND c.patient_id=target.patient_id) AS relatedEvents
      FROM diagnostic_closure_report_link l JOIN diagnostic_closure target USING(workspace_id,epoch,closure_id)
      WHERE l.workspace_id=? AND l.epoch=? AND l.closure_id=?
      ORDER BY service_request_id,report_id,report_version`).all(actor.workspaceId, actor.epoch, id))
    const reports = rows.flatMap(row => {
      if (row.status !== 'reported') return []
      const [event, ...history] = events.parse(JSON.parse(row.events))
      const latest = history.findLast(item => item.kind !== 'review')
      const related = z.array(z.string()).parse(JSON.parse(row.relatedEvents))
      const reviews = history.concat(related.flatMap(raw => {
        const [, ...otherHistory] = events.parse(JSON.parse(raw))
        return otherHistory
      })).filter(e => e.kind === 'review')
      if (!event.serviceRequestIds.length && !row.receiptId) throw new Error('报告缺少申请与回执')
      return [{ reportId: row.reportId!, reportVersion: row.reportVersion!, reportStatus: row.reportStatus!,
        receiptId: row.receiptId, external: row.receiptId !== null, serviceRequestIds: event.serviceRequestIds, reviews,
        disposition: latest?.kind === 'disposition' ? latest : undefined }]
    })
    const heads = new Map(reports.map(report => [report.reportId, report]))
    const fulfilled = new Set([...heads.values()].flatMap(report => isTerminalReport(report) ? report.serviceRequestIds : []))
    return {
      allCancelled: rows.some(row => row.status === 'cancelled') && !rows.some(row => row.status === 'waiting')
        && [...heads.values()].every(report => report.reportStatus === 'registered' || report.reportStatus === 'entered-in-error'),
      pendingRequestIds: rows.filter(r => r.status === 'waiting' && !fulfilled.has(r.request!)).map(r => r.request!),
      cancelledRequestIds: rows.filter(r => r.status === 'cancelled').map(r => r.request!),
      reports,
    }
  }
  function project(actor: ActorContext, closure: z.infer<typeof association>, reportId?: string, correction = false) {
    const { pendingRequestIds, reports, allCancelled } = links(actor, closure.id)
    const status = correction ? 'reopened-by-amendment' : allCancelled ? 'cancelled' : pendingRequestIds.length
      ? reports.length ? 'partial-reported' : 'awaiting-report'
      : 'pending-review'
    const now = clock.now(actor)
    if (closure.status === 'closed') {
      if (!team.restoreLongitudinalAttending(actor, { subjectKind: 'diagnostic-closure', subjectId: closure.id })) throw new Error('无法恢复闭环责任')
    }
    const { contact } = releaseHistory(history(actor, closure.id))
    db.prepare(`UPDATE diagnostic_closure SET status=?,updated_at=?,revision=revision+1,contact=?,
      resolved_by_role_id=NULL,resolution=NULL,resolution_note=NULL,resolved_at=NULL
      WHERE workspace_id=? AND epoch=? AND closure_id=?`).run(status, now, contact, actor.workspaceId, actor.epoch, closure.id)
    if (status === 'cancelled') team.closeLongitudinalSubject(actor, { subjectKind: 'diagnostic-closure', subjectId: closure.id })
    if (status === 'cancelled') changesets()?.close(actor, closure.id, true)
    else changesets()?.open(actor, closure.id, closure.patient)
    const task = fhir.read(actor, 'Task', closure.task)
    const focus = reportId ?? reports.at(-1)?.reportId
    const updated = fhir.update(actor, {
      ...task, status: status === 'cancelled' ? 'cancelled' : 'in-progress', lastModified: now,
      businessStatus: { text: status },
      ...(correction ? { note: [...z.array(z.record(z.string(), z.unknown())).default([]).parse(task.note),
        { time: now, text: JSON.stringify({ correction: reportId, withdrawals: history(actor, closure.id)
          .filter(event => event.kind === 'withdraw' && event.replacement === reportId) }) }] } : {}),
      focus: focus ? { reference: `DiagnosticReport/${focus}` } : pendingRequestIds.length ? { reference: `ServiceRequest/${pendingRequestIds[0]}` } : task.focus,
      output: reports.map(r => ({ type: { text: '检查报告' }, valueReference: { reference: `DiagnosticReport/${r.reportId}/_history/${r.reportVersion}` } })),
    }, task.meta!.versionId!)
    return { kind: 'updated' as const, reference: `Task/${closure.task}`, versionId: updated.meta!.versionId! }
  }
  function followupFor(actor: ActorContext, patient: string, reportId: string, version: number) {
    return association.optional().parse(db.prepare(`SELECT c.closure_id AS id,c.patient_id AS patient,c.status,
      c.origin_encounter_id AS encounter,c.task_id AS task,c.owner_role_id AS owner,c.organization_id AS organization
      FROM diagnostic_closure c JOIN diagnostic_closure_report_link l USING(workspace_id,epoch,closure_id)
      WHERE c.workspace_id=? AND c.epoch=? AND c.patient_id=? AND c.kind='abnormal-followup'
        AND c.status!='cancelled' AND l.report_id=? AND l.report_version=?`)
      .get(actor.workspaceId, actor.epoch, patient, reportId, version))
  }
  function publish({ context: actor, reportReference }: DiagnosticsReportPublishedHookPayload, encounterId: string, prior?: string) {
    const [, reportId, , version] = z.string().regex(/^DiagnosticReport\/[^/]+\/_history\/[1-9]\d*$/).parse(reportReference).split('/')
    const report = reportSchema.parse(fhir.vread(actor, 'DiagnosticReport', reportId!, version!))
    if (report.status === 'corrected' && !prior) return
    const requests = [...new Set(report.basedOn.map(r => r.reference.slice('ServiceRequest/'.length)))].sort()
    const owners = requests.map(id => find(actor, id, 'in-flight-encounter', report.status === 'corrected'))
    const primary = owners.find(owner => owner !== undefined)
    const previousRef = prior?.split('/')
    const closure = primary ?? (previousRef && followupFor(actor, report.subject.reference.slice('Patient/'.length), previousRef[1]!, Number(previousRef[3])))
    if (!closure) return
    const current = links(actor, closure.id)
    if (closure.encounter !== encounterId || (primary && owners.some(owner => owner?.id !== closure.id)) || requests.some(id => current.cancelledRequestIds.includes(id))
      || report.subject.reference !== `Patient/${closure.patient}` || report.encounter.reference !== `Encounter/${closure.encounter}`) {
      throw new Error('检查报告与闭环患者、就诊或申请不匹配')
    }
    const previous = current.reports.filter(item => item.reportId === reportId)
    if (previous.some(r => r.serviceRequestIds.join('/') !== requests.join('/'))) throw new Error('报告申请集合不一致')
    if (previous.some(r => r.reportVersion === Number(version))) return
    const effects = recordReport(actor, closure, requests, reportId!, Number(version), report.status, null, prior)
    return { closure, reportId: reportId!, version: Number(version), effects }
  }
  function recordReport(actor: ActorContext, closure: z.infer<typeof association>, requests: string[],
    reportId: string, version: number, status: string, receiptId: string | null, prior?: string) {
    const previous = links(actor, closure.id).reports.filter(item => receiptId
      ? ['amended', 'corrected', 'entered-in-error'].includes(status) && item.reportId === reportId && item.reportVersion < version
      : `DiagnosticReport/${item.reportId}/_history/${item.reportVersion}` === prior).at(-1)
    if (prior && !previous) throw new Error('更正来源与闭环版本不匹配')
    if (previous && previous.serviceRequestIds.join('/') !== requests.join('/')) throw new Error('更正申请集合不一致')
    const related = previous && followupFor(actor, closure.patient, previous.reportId, previous.reportVersion)
    const targets = related && related.id !== closure.id ? [closure, related] : [closure]
    return targets.map(target => appendReport(actor, target, requests, reportId, version, status, receiptId, previous))
  }
  function appendReport(actor: ActorContext, closure: z.infer<typeof association>, requests: string[],
    reportId: string, version: number, status: string, receiptId: string | null,
    previous: { reportId: string; reportVersion: number } | undefined) {
    if (previous) {
      const affected = releases(actor, closure.id).filter(item => item.reports.some(report => report.reportId === previous.reportId && report.reportVersion === previous.reportVersion))
      for (const item of affected) {
        const event = withdrawalSchema.parse({ kind: 'withdraw', releaseId: item.releaseId, at: clock.now(actor),
          replacementVersion: version, recall: !!item.readAt || ['phone-verified', 'patient-confirmed', 'patient-read', 'message-sent'].includes(item.contact),
          reportId: previous.reportId, reportVersion: previous.reportVersion, replacement: reportId })
        db.prepare(`UPDATE diagnostic_closure SET release_events_json=json_insert(release_events_json,'$[#]',json(?))
          WHERE workspace_id=? AND epoch=? AND closure_id=?`).run(JSON.stringify(event), actor.workspaceId, actor.epoch, closure.id)
        for (const report of item.reports) {
          db.prepare(`UPDATE diagnostic_closure_report_link SET events_json=json_insert(events_json,'$[#]',json(?))
            WHERE workspace_id=? AND epoch=? AND closure_id=? AND report_id=? AND report_version=?`)
            .run(JSON.stringify({ kind: 'withdraw', releaseId: item.releaseId }), actor.workspaceId, actor.epoch, closure.id, report.reportId, report.reportVersion)
        }
      }
    }
    const event = received.parse({ kind: 'received', serviceRequestIds: requests })
    db.prepare(`INSERT INTO diagnostic_closure_report_link(workspace_id,epoch,closure_id,link_id,service_request_id,
      receipt_id,report_id,report_version,report_status,status,events_json) VALUES (?,?,?,?,?,?,?,?,?,'reported',?)`)
      .run(actor.workspaceId, actor.epoch, closure.id, randomUUID(), requests[0] ?? null, receiptId, reportId, version, status, JSON.stringify([event]))
    return project(actor, closure, reportId, !!previous)
  }
  function cancel({ context: actor, serviceRequestId }: { context: ActorContext; serviceRequestId: string }, kind = 'in-flight-encounter') {
    const closure = find(actor, serviceRequestId, kind)
    if (!closure || !links(actor, closure.id).pendingRequestIds.includes(serviceRequestId)) return
    db.prepare(`UPDATE diagnostic_closure_report_link SET status='cancelled' WHERE workspace_id=? AND epoch=?
      AND closure_id=? AND service_request_id=? AND status='waiting'`).run(actor.workspaceId, actor.epoch, closure.id, serviceRequestId)
    const remaining = links(actor, closure.id)
    if (!remaining.pendingRequestIds.length && remaining.reports.length) return closure.id
    project(actor, closure)
  }
  const external = {
    resolve(actor: ActorContext, patient: string, no: string) {
      const candidates = fhir.searchAll(actor, 'ServiceRequest', new URLSearchParams({ patient: 'Patient/' + patient }))
        .filter(request => z.array(z.object({ system: z.string().optional(), value: z.string().optional() }))
          .optional().parse(request.identifier)?.some(i => i.system === 'urn:clinmesh:placer-order' && i.value === no)
          && fhir.readSourceModule(actor, 'ServiceRequest', request.id) === 'longitudinal-care')
      if (candidates.length !== 1) return undefined
      const request = candidates[0]!.id
      return externalClosure(actor, request)?.patient === patient ? request : undefined
    },
    publish(actor: ActorContext, receipt: ExternalReportReceipt) {
      const request = receipt.serviceRequestId!
      const closure = externalClosure(actor, request)
      if (!closure || closure.patient !== receipt.patientId) throw new Error('医院申请与回执患者不符')
      const effects = recordReport(actor, closure, [request], receipt.diagnosticReportId,
        receipt.diagnosticReportVersion, receipt.reportStatus, receipt.receiptId)
      return { closure, reportId: receipt.diagnosticReportId, version: receipt.diagnosticReportVersion, effects }
    },
  }
  function externalClosure(actor: ActorContext, request: string) {
    return find(actor, request, 'external-order-tracking', true) ?? find(actor, request, 'external-procedure-tracking', true)
  }
  const claims: OrphanClaims = {
    reportIds(actor, patientId) {
      return z.array(z.object({ id: z.string() })).parse(db.prepare(`SELECT DISTINCT l.report_id AS id FROM diagnostic_closure c
        JOIN diagnostic_closure_report_link l USING(workspace_id,epoch,closure_id)
        WHERE c.workspace_id=? AND c.epoch=? AND c.kind='orphan-unmatched' AND (? IS NULL OR c.patient_id=?)`)
        .all(actor.workspaceId, actor.epoch, patientId ?? null, patientId ?? null)).map(row => row.id)
    },
    publish(actor, receipt) {
      const closure = association.parse(db.prepare(`SELECT c.closure_id AS id,c.patient_id AS patient,c.status,
        c.origin_encounter_id AS encounter,c.task_id AS task,c.owner_role_id AS owner,c.organization_id AS organization FROM diagnostic_closure c
        JOIN diagnostic_closure_report_link l USING(workspace_id,epoch,closure_id)
        WHERE c.workspace_id=? AND c.epoch=? AND c.kind='orphan-unmatched' AND c.patient_id=? AND l.report_id=?`)
        .get(actor.workspaceId, actor.epoch, receipt.patientId, receipt.diagnosticReportId))
      return recordReport(actor, closure, [], receipt.diagnosticReportId, receipt.diagnosticReportVersion, receipt.reportStatus, receipt.receiptId)
    },
  }
  function recordReview(actor: ActorContext, closureId: string, taskId: string, reportId: string, version: number) {
    const now = clock.now(actor)
    const event = review.parse({ kind: 'review', actorId: actor.actorId, reviewedByRoleId: actor.practitionerRoleId, reviewedAt: now })
    const scope = [actor.workspaceId, actor.epoch, closureId]
    const result = db.prepare(`UPDATE diagnostic_closure_report_link
      SET reviewed_by_role_id=?, reviewed_at=?, events_json=json_insert(events_json,'$[#]',json(?))
      WHERE workspace_id=? AND epoch=? AND closure_id=? AND report_id=? AND report_version=? AND status='reported'`)
      .run(event.reviewedByRoleId, now, JSON.stringify(event), ...scope, reportId, version)
    if (result.changes !== 1) throw new Error('复核报告关联已失效')
    db.prepare(`UPDATE diagnostic_closure SET updated_at=?,revision=revision+1
      WHERE workspace_id=? AND epoch=? AND closure_id=?`).run(now, ...scope)
    const task = fhir.read(actor, 'Task', taskId)
    const note = z.array(z.record(z.string(), z.unknown())).default([]).parse(task.note)
    const updated = fhir.update(actor, {
      ...task, lastModified: now, note: [...note, {
        authorReference: { reference: `PractitionerRole/${event.reviewedByRoleId}` },
        time: now, text: `已核对 DiagnosticReport/${reportId}/_history/${version}`,
      }],
    }, task.meta!.versionId!)
    return { reviewedAt: now, effect: { kind: 'updated' as const, reference: `Task/${taskId}`, versionId: updated.meta!.versionId! } }
  }
  function subject(scope: Pick<ActorContext, 'workspaceId' | 'epoch'>, id: string) {
    return closureHeaderSchema.optional().parse(db.prepare(`SELECT closure_id AS closureId,task_id AS taskId,
      patient_id AS patientId,origin_encounter_id AS originEncounterId,organization_id AS organizationId,
      owner_role_id AS ownerRoleId,kind,due_at AS dueAt,escalation_deadline_at AS escalationDeadlineAt,status,contact,revision FROM diagnostic_closure
      WHERE workspace_id=? AND epoch=? AND closure_id=? AND status!='cancelled'`).get(scope.workspaceId, scope.epoch, id))
  }
  return { publish, cancel, links, find, followupFor, external, claims, recordReport, recordReview, releases, history, appendEvents, commit, subject }
}
