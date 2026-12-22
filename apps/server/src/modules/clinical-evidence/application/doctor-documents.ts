import {
  CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
  type ClinicalReportedFactsPort,
  type ExternalDocumentEvidenceChangedHookPayload,
} from '../ports.ts'
import { ClinicalReportedFactRepository } from '../infra/clinical-reported-fact-repository.ts'
import { z } from 'zod'
import { originalMaterialSchema, documentTargetSchema, documentMetrics, documentReviewReceiptSchema, type DocumentReview } from '@clinmesh/contracts/external-documents'
import {
  AuditQuery,
  CommandConflictError,
  WorkspaceContextError,
  resolveActorKind,
  type ActorContext,
  type UnitOfWork,
} from '../../../kernel/index.ts'
import type { DocumentRow, PatientDocumentStore } from '../infra/patient-document-store.ts'

export function matchesOriginal(row: DocumentRow, resource: unknown, patientId: string, version: number) {
  return version === 1 && row.version === version && z.object({
    meta: z.object({ versionId: z.literal(String(version)) }), status: z.literal('current'),
    subject: z.object({ reference: z.literal(`Patient/${patientId}`) }),
    content: z.tuple([z.object({ attachment: z.object({ url: z.literal(`urn:uuid:${row.object_id}`), contentType: z.literal(row.media_type) }) })]),
  }).safeParse(resource).success
}

export class AccessDenied extends Error {}

export function doctorDocuments(unit: UnitOfWork, store: PatientDocumentStore,
  facts: () => ClinicalReportedFactsPort,
  resolve: (actor: ActorContext, caseId: string) => { patientId: string; registrationId?: string | undefined } | undefined,
  onChanged?: (payload: ExternalDocumentEvidenceChangedHookPayload) => void) {
  const fhir = unit.fhir.forModule('clinical-evidence')
  const auditQuery = new AuditQuery(unit.database)
  function subject(actor: ActorContext, caseId: string) {
    if (resolveActorKind(actor) !== 'human' || actor.roleCode !== 'outpatient-doctor') throw new AccessDenied()
    try {
      unit.workspaces.assertActive(actor, actor.scenarioRunId)
      const visit = resolve(actor, caseId)
      if (!visit?.registrationId) throw new AccessDenied()
      return { workspaceId: actor.workspaceId, epoch: actor.epoch, patientId: visit.patientId, registrationId: visit.registrationId }
    } catch { throw new AccessDenied() }
  }
  function exact(scope: ReturnType<typeof subject>, documentId: string, version: number) {
    const row = store.list(scope, scope.registrationId).find(item => item.document_id === documentId)
    if (!row) throw new AccessDenied()
    const resource = fhir.tryRead(scope, 'DocumentReference', documentId)
    if (!resource || !matchesOriginal(row, resource, scope.patientId, version)) throw new CommandConflictError('Document changed')
    return { row, resource }
  }
  function hasViewed(actor: ActorContext, caseId: string, documentId: string, version: number) {
    return auditQuery.hasSuccessfulAudit(actor, 'evidence.document.viewed', actor.actorId, { caseId, documentId, version })
  }
  function recordViewed(actor: ActorContext, caseId: string, documentId: string, version: number, inTransaction: boolean) {
    const viewInput = { caseId, documentId, version }
    if (auditQuery.hasSuccessfulAudit(actor, 'evidence.document.viewed', actor.actorId, viewInput)) return
    const options = { action: 'R' as const, entityReference: `DocumentReference/${documentId}`, entityRole: 'external-document-view' }
    if (inTransaction) {
      unit.commands.recordAuditEventInCurrentTransaction(actor, 'evidence.document.viewed', viewInput, 'success', options)
    } else {
      unit.commands.recordAuditEvent(actor, 'evidence.document.viewed', viewInput, 'success', options)
    }
  }
  function recordVerifiedInTransaction(actor: ActorContext, caseId: string, documentId: string, version: number, page: number) {
    const verifyInput = { caseId, documentId, version, page }
    if (auditQuery.hasSuccessfulAudit(actor, 'evidence.document.verified', actor.actorId, verifyInput)) return
    unit.commands.recordAuditEventInCurrentTransaction(actor, 'evidence.document.verified', verifyInput, 'success', {
      entityReference: `DocumentReference/${documentId}`, entityRole: 'external-document-verify',
    })
  }
  function archive(actor: ActorContext, caseId: string, input: z.infer<typeof documentTargetSchema>, idempotencyKey: string) {
    const { documentId, version } = input
    const reference = `DocumentReference/${documentId}`
    let scope: ReturnType<typeof subject> | undefined
    try {
      return unit.commands.execute({ context: actor, operation: 'evidence.document.archive',
        idempotencyKey, expectedVersions: { [reference]: String(version) },
        input: { ...input, caseId }, dataSchema: documentTargetSchema,
        authorize: () => { scope = subject(actor, caseId) },
      }, (transaction) => {
        const current = scope ?? subject(actor, caseId)
        const { row, resource } = exact(current, documentId, version)
        if (row.supplement_owner && !store.list(current).some(item => item.supplements === documentId)) {
          throw new CommandConflictError('Pending supplement')
        }
        const invalidatedFactIds = accepted(current, documentId).map(item => item.factId)
        store.archive(current, row)
        fhir.update(actor, { ...resource, status: 'superseded' }, String(version))
        const payload: ExternalDocumentEvidenceChangedHookPayload = {
          context: actor,
          patientId: current.patientId,
          caseId,
          registrationId: current.registrationId,
          documentId,
          documentVersion: version + 1,
          changeKind: 'archived',
          ...(invalidatedFactIds.length === 0 ? {} : { invalidatedFactIds }),
          recordedAt: new Date(unit.businessClock.now(actor)).toISOString(),
        }
        transaction.publishHook(CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK, payload)
        transaction.onCommit(() => onChanged?.(payload))
        return { data: { documentId, version: version + 1 }, effects: [{ kind: 'updated', reference, versionId: String(version + 1) }] }
      })
    } catch (error) {
      if (error instanceof WorkspaceContextError) throw new AccessDenied()
      throw error
    }
  }
  const repository = new ClinicalReportedFactRepository(unit.database)
  function accepted(scope: ReturnType<typeof subject>, documentId: string) {
    const facts = repository.list(scope, scope.patientId).filter(fact => fact.sourceReference === `DocumentReference/${documentId}`
      && fact.sourceSystemId === 'clinmesh-external-manual-entry')
    const superseded = new Set(facts.map(fact => fact.supersedesReportedFactId))
    return facts.filter(fact => !superseded.has(fact.reportedFactId)).map(fact => ({
      metric: fact.itemCode.code, factId: fact.reportedFactId, description: fact.value.rawText,
    }))
  }

  function review(actor: ActorContext, input: DocumentReview, idempotencyKey: string) {
    const { caseId, patientId, documentId, version, metric, decision } = input
    const reference = `DocumentReference/${documentId}`
    try {
      return unit.commands.execute({ context: actor, operation: 'evidence.document.review', input, idempotencyKey,
        expectedVersions: { [reference]: String(version) }, dataSchema: documentReviewReceiptSchema,
        authorize: () => { if (subject(actor, caseId).patientId !== patientId) throw new AccessDenied() },
      }, (transaction) => {
        const current = subject(actor, caseId)
        const { row } = exact(current, documentId, version)
        const bytes = store.original(row)
        if (!bytes || store.list(current).some(item => item.supplements === documentId)) {
          throw new CommandConflictError('Original expired or supplemented')
        }
        const previous = accepted(current, documentId).find(item => item.metric === metric)
        const receipt = { documentId, version, metric, decision }
        const finding = input.metric === 'external-report-finding'
        const textReport = row.media_type === 'application/json'
        if (row.supplements && decision !== 'ignore' && (!input.checks || !hasViewed(actor, caseId, documentId, version))) {
          throw new CommandConflictError('Review the new original')
        }
        const transcription = finding ? input.transcription : undefined
        if (transcription && (!row.supplements || textReport || decision !== 'verify-and-adopt')) {
          throw new CommandConflictError('Unexpected transcription')
        }
        if (finding !== (textReport || !!transcription)) throw new CommandConflictError('Wrong report type')
        const original = finding ? originalMaterialSchema.parse(transcription
          ? { ...transcription, page: input.page, patientId }
          : JSON.parse(bytes.toString('utf8'))) : undefined
        if (original && (original.patientId !== patientId || original.page !== input.page)) {
          throw new CommandConflictError('Incomplete or mismatched report')
        }
        if (decision === 'request-supplement') {
          if (original?.finding !== null || row.supplement_owner) throw new CommandConflictError('Check supplement status')
          store.requestSupplement(current, row, actor.actorId)
          return { data: { ...receipt, factId: null }, effects: [] }
        }
        if (original?.finding === null) throw new CommandConflictError('Missing findings page')
        if (decision === 'verify') {
          recordViewed(actor, caseId, documentId, version, true)
          store.verify(current, row, actor.actorId)
          recordVerifiedInTransaction(actor, caseId, documentId, version, input.page)
          return { data: { ...receipt, factId: null }, effects: [] }
        }
        const previousId = finding ? null : input.previousFactId
        if ((previous?.factId ?? null) !== previousId) throw new CommandConflictError('Item changed')
        if (decision === 'ignore') return { data: { ...receipt, factId: null }, effects: [] }
        if (finding && decision === 'adopt' && row.verified_by !== actor.actorId) throw new CommandConflictError('Unverified report')
        const date = finding ? original?.date : input.date
        if (!date) throw new CommandConflictError('Missing report date')
        const effectiveAt = new Date(date + 'T00:00:00+08:00').toISOString()
        if (Date.parse(effectiveAt) > Number(new Date(unit.businessClock.now(actor)))) throw new CommandConflictError('Future report')

        // 同一 SQLite 事务内分别独立留痕：1) 原件查看 viewed（幂等） 2) 身份与完整性核实 verified 3) 临床事实采信 adopted
        recordViewed(actor, caseId, documentId, version, true)
        if (decision === 'verify-and-adopt' || !finding) {
          store.verify(current, row, actor.actorId)
        }
        recordVerifiedInTransaction(actor, caseId, documentId, version, input.page)

        const display = finding ? original!.title : documentMetrics[input.metric].label
        const institution = finding ? original!.institution : input.institution
        const text = finding ? original!.finding : `${input.value} ${input.unit}`
        const fact = facts().registerInCurrentTransaction(actor, {
          patientId, subjectKind: 'outpatient', subjectId: caseId, category: finding ? 'examination' : 'laboratory', institutionScope: 'external',
          sourceSystemId: 'clinmesh-external-manual-entry', sourceReference: reference, sourceVersion: String(version),
          sourceItemKey: `${metric}/${previousId ?? 'first'}`, supersedesReportedFactId: previousId,
          presence: 'present', itemCode: { code: metric, display, system: finding ? 'https://clinmesh.local/external-report' : 'http://loinc.org' }, effectiveAt,
          value: { normalizedValue: finding
            ? original?.stenosis ? { code: original.stenosis, system: 'https://clinmesh.local/external-report/coronary-stenosis', display: original.finding ?? '' } : original!.finding
            : { value: input.value, unit: input.unit },
            rawText: `${institution ?? '机构不详'} · ${date} · 第 ${input.page} 页 · ${display} ${text}` },
        })
        const factId = fact.reportedFactId
        facts().verifyInCurrentTransaction(actor, { kind: 'outpatient', id: caseId, patientId },
          [{ factId, sourceReference: reference, sourceVersion: String(version) }])
        unit.commands.recordAuditEventInCurrentTransaction(actor, 'evidence.document.adopted', {
          caseId, documentId, version, metric, factId, page: input.page,
        }, 'success', {
          entityReference: `ClinicalReportedFact/${factId}`, entityRole: 'external-document-adopt',
        })

        const payload: ExternalDocumentEvidenceChangedHookPayload = {
          context: actor,
          patientId,
          caseId,
          registrationId: current.registrationId,
          documentId,
          documentVersion: version,
          changeKind: 'adopted',
          factId,
          metric,
          recordedAt: new Date(unit.businessClock.now(actor)).toISOString(),
        }
        transaction.publishHook(CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK, payload)
        transaction.onCommit(() => onChanged?.(payload))
        return { data: { ...receipt, factId }, effects: [{ kind: 'created', reference: `ClinicalReportedFact/${factId}`, versionId: '1' }] }
      })
    } catch (error) {
      if (error instanceof WorkspaceContextError) throw new AccessDenied()
      throw error
    }
  }
  return { subject, exact, hasViewed, recordViewed, archive, review, accepted }
}
