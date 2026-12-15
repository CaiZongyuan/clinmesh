import type { ClinicalReportedFactsPort } from '../ports.ts'
import { ClinicalReportedFactRepository } from '../infra/clinical-reported-fact-repository.ts'
import { z } from 'zod'
import { originalMaterialSchema, documentTargetSchema, documentMetrics, documentReviewReceiptSchema, type DocumentReview } from '@clinmesh/contracts/external-documents'
import { CommandConflictError, resolveActorKind, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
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
  facts: () => ClinicalReportedFactsPort, resolve: (actor: ActorContext, caseId: string) => { patientId: string; registrationId?: string | undefined } | undefined) {
  const fhir = unit.fhir.forModule('clinical-evidence')
  function subject(actor: ActorContext, caseId: string) {
    if (resolveActorKind(actor) !== 'human' || actor.roleCode !== 'outpatient-doctor') throw new AccessDenied()
    try {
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
  function archive(actor: ActorContext, caseId: string, input: z.infer<typeof documentTargetSchema>, idempotencyKey: string) {
    const { documentId, version } = input
    const reference = `DocumentReference/${documentId}`
    let scope: ReturnType<typeof subject> | undefined
    return unit.commands.execute({ context: actor, operation: 'evidence.document.archive',
      idempotencyKey, expectedVersions: { [reference]: String(version) },
      input: { ...input, caseId }, dataSchema: documentTargetSchema,
      authorize: () => { scope = subject(actor, caseId) },
    }, () => {
      const current = scope ?? subject(actor, caseId)
      const { row, resource } = exact(current, documentId, version)
      if (row.supplement_owner && !store.list(current).some(item => item.supplements === documentId)) {
        throw new CommandConflictError('Pending supplement')
      }
      store.archive(current, row)
      fhir.update(actor, { ...resource, status: 'superseded' }, String(version))
      return { data: { documentId, version: version + 1 }, effects: [{ kind: 'updated', reference, versionId: String(version + 1) }] }
    })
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
    return unit.commands.execute({ context: actor, operation: 'evidence.document.review', input, idempotencyKey,
      expectedVersions: { [reference]: String(version) }, dataSchema: documentReviewReceiptSchema,
      authorize: () => { if (subject(actor, caseId).patientId !== patientId) throw new AccessDenied() },
    }, () => {
      const current = subject(actor, caseId)
      const { row } = exact(current, documentId, version)
      const bytes = store.original(row)
      if (!bytes || store.list(current).some(item => item.supplements === documentId)) {
        throw new CommandConflictError('Original expired or supplemented')
      }
      const previous = accepted(current, documentId).find(item => item.metric === metric)
      const receipt = { documentId, version, metric, decision }
      const finding = input.metric === 'external-report-finding'
      if (finding !== (row.media_type === 'application/json')) throw new CommandConflictError('Wrong report type')
      const original = finding ? originalMaterialSchema.parse(JSON.parse(bytes.toString('utf8'))) : undefined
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
        store.verify(current, row, actor.actorId)
        return { data: { ...receipt, factId: null }, effects: [] }
      }
      const previousId = finding ? null : input.previousFactId
      if ((previous?.factId ?? null) !== previousId) throw new CommandConflictError('Item changed')
      if (decision === 'ignore') return { data: { ...receipt, factId: null }, effects: [] }
      if (finding && row.verified_by !== actor.actorId) throw new CommandConflictError('Unverified report')
      const date = finding ? original?.date : input.date
      if (!date) throw new CommandConflictError('Missing report date')
      const effectiveAt = new Date(date + 'T00:00:00+08:00').toISOString()
      if (Date.parse(effectiveAt) > Number(new Date(unit.businessClock.now(actor)))) throw new CommandConflictError('Future report')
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
      return { data: { ...receipt, factId }, effects: [{ kind: 'created', reference: `ClinicalReportedFact/${factId}`, versionId: '1' }] }
    })
  }
  return { subject, exact, archive, review, accepted }
}
