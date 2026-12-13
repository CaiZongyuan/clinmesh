import { z } from 'zod'
import { documentTargetSchema } from '@clinmesh/contracts/external-documents'
import { CommandConflictError, resolveActorKind, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import type { PatientDocumentStore } from '../infra/patient-document-store.ts'

export class AccessDenied extends Error {}

export function doctorDocuments(unit: UnitOfWork, store: PatientDocumentStore,
  resolve: (actor: ActorContext, caseId: string) => { patientId: string; registrationId?: string | undefined } | undefined) {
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
    if (version !== 1 || row.version !== version || resource?.meta?.versionId !== String(version)
      || resource.status !== 'current' || !z.object({ subject: z.object({ reference: z.literal(`Patient/${scope.patientId}`) }),
        content: z.tuple([z.object({ attachment: z.object({ url: z.literal(`urn:uuid:${row.object_id}`), contentType: z.literal(row.media_type) }) })]),
      }).safeParse(resource).success) throw new CommandConflictError('Document changed')
    return { row, resource }
  }
  function archive(actor: ActorContext, caseId: string, input: z.infer<typeof documentTargetSchema>, idempotencyKey: string) {
    let scope: ReturnType<typeof subject>
    try { scope = subject(actor, caseId) } catch (error) {
      unit.commands.recordAuditEvent(actor, 'evidence.document.archive', { caseId, ...input }, 'failed')
      throw error
    }
    const { documentId, version } = input
    const reference = `DocumentReference/${documentId}`
    return unit.commands.execute({ context: actor, operation: 'evidence.document.archive',
      idempotencyKey, expectedVersions: { [reference]: String(version) },
      input: { ...input, caseId }, dataSchema: documentTargetSchema,
    }, () => {
      const { row, resource } = exact(scope, documentId, version)
      store.archive(scope, row)
      fhir.update(actor, { ...resource, status: 'superseded' }, String(version))
      return { data: { documentId, version: version + 1 }, effects: [{ kind: 'updated', reference, versionId: String(version + 1) }] }
    })
  }
  return { subject, exact, archive }
}
