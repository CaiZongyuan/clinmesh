import { Hono } from 'hono'
import { z } from 'zod'
import { documentOriginSchema, documentReviewInputSchema, documentTargetSchema, documentVersionTextSchema, externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { CommandConflictError, ExpectedVersionConflictError, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import { apiErrorBody, requestIdempotencyKey } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import type { PatientDocumentStore } from '../infra/patient-document-store.ts'

import { documentInstitutionUrl } from '../application/upload-document.ts'
import { AccessDenied, doctorDocuments } from '../application/doctor-documents.ts'
import type { ExternalDocumentEvidenceChangedHookPayload } from '../ports.ts'

export function doctorDocumentRoutes(unit: UnitOfWork, identity: IdentityPort, store: PatientDocumentStore,
  facts: () => import('../ports.ts').ClinicalReportedFactsPort,
  resolve: (actor: ActorContext, caseId: string) => { patientId: string; registrationId?: string | undefined } | undefined,
  onChanged?: (payload: ExternalDocumentEvidenceChangedHookPayload) => void) {
  const router = new Hono()
  const { subject, exact, hasViewed, recordViewed, archive, review, accepted } = doctorDocuments(unit, store, facts, resolve, onChanged)
  router.onError((error, context) => {
    if (error instanceof IdentityError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
    if (error instanceof AccessDenied) return context.json(apiErrorBody(context, 'ROLE_NOT_ALLOWED', '无当前接诊责任'), 403)
    if (error instanceof CommandConflictError || error instanceof ExpectedVersionConflictError) return context.json(apiErrorBody(context, 'DOCUMENT_CONFLICT', '请刷新资料列表'), 409)
    if (error instanceof SyntaxError || error instanceof z.ZodError) return context.json(apiErrorBody(context, 'INVALID_INPUT', '资料参数无效'), 400)
    return context.json(apiErrorBody(context, 'DOCUMENT_UNAVAILABLE', '原件暂时不可用'), 503)
  })
  function auditedRead<Result>(actor: ActorContext, operation: string, input: unknown, read: () => Result) {
    let result: Result
    try { result = read() } catch (error) {
      unit.commands.auditRead(actor, operation, input, 'failed')
      throw error
    }
    unit.commands.auditRead(actor, operation, input, 'success')
    return result
  }
  router.get('/api/his/v1/doctor/cases/:caseId/external-documents', async context => {
    context.header('Cache-Control', 'no-store')
    const actor = await identity.resolveActorContext(context.req.raw.headers, 'evidence.document.list')
    const caseId = context.req.param('caseId')
    return context.json(auditedRead(actor, 'evidence.document.list', { caseId }, () => {
      const scope = subject(actor, caseId)
      const all = store.list(scope)
      const byId = new Map(all.map(row => [row.document_id, row]))
      const superseded = new Set(all.map(row => row.supplements))
      const documents = all.filter(row => row.registration_id === scope.registrationId && row.version === 1).map(row => {
        const { resource } = exact(scope, row.document_id, row.version)
        const data = z.object({
          extension: z.array(z.object({ url: z.string(), valueString: z.string().optional() })).optional(),
          content: z.tuple([z.object({ attachment: z.object({ creation: z.string().optional(), title: z.string().optional() }) })]),
        }).parse(resource)
        const origin = documentOriginSchema.parse({
          institution: data.extension?.find(entry => entry.url === documentInstitutionUrl)?.valueString,
          date: data.content[0].attachment.creation,
        })
        const title = data.content[0].attachment.title
        const hasSupplement = superseded.has(row.document_id)
        const available = row.expires_at > Date.now()
        const activeDocument = !hasSupplement && available
        const recognition = activeDocument ? store.readRecognition(scope, row) : undefined
        const duplicateOf = activeDocument
          ? (recognition?.duplicateOf ?? store.findEarlierDuplicate(
              scope,
              scope.registrationId,
              row.digest,
              { beforeDocumentId: row.document_id },
            )?.document_id)
          : undefined
        const facts = accepted(scope, row.document_id)
        let edition = 1
        let parent = row.supplements
        while (parent && edition <= all.length) {
          edition++
          parent = byId.get(parent)?.supplements ?? null
        }
        return {
          ...origin, ...(title ? { title } : {}), supplementOwner: row.supplement_owner ?? undefined,
          viewedByMe: hasViewed(actor, caseId, row.document_id, row.version),
          verifiedByMe: row.verified_by === actor.actorId,
          patientId: scope.patientId, edition, hasSupplement, accepted: hasSupplement ? [] : facts,
          withdrawn: hasSupplement && facts.length > 0,
          ...(recognition ? { recognition } : {}),
          ...(duplicateOf ? { duplicateOf } : {}),
          documentId: row.document_id, version: row.version, mediaType: row.media_type, uploadedAt: row.uploaded_at,
          source: 'patient-upload', size: row.size, supplements: row.supplements, available,
        }
      })
      return externalDocumentsSchema.parse({ documents })
    }))
  })
  router.get('/api/clinical-evidence/cases/:caseId/originals/:documentId/:version', async context => {
    context.header('Cache-Control', 'private, no-store')
    context.header('X-Content-Type-Options', 'nosniff')
    context.header('Cross-Origin-Resource-Policy', 'same-origin')
    const actor = await identity.resolveActorContext(context.req.raw.headers, 'evidence.document.original')
    const { caseId, documentId, version } = context.req.param()
    const id = z.uuid().parse(documentId)
    const revision = Number(documentVersionTextSchema.parse(version))
    const bytes = auditedRead(actor, 'evidence.document.original', { caseId, documentId, version }, () => {
      const { row } = exact(subject(actor, caseId), id, revision)
      const original = store.original(row)
      if (!original) throw new Error('Original unavailable')
      return original
    })
    recordViewed(actor, caseId, id, revision, false)
    return context.body(Uint8Array.from(bytes), 200, { 'Content-Type': 'application/octet-stream' })
  })
  router.post('/api/his/v1/doctor/cases/:caseId/external-documents/archive', async context => {
    identity.assertTrustedMutation(context.req.raw.headers)
    const { input } = z.strictObject({ input: documentTargetSchema }).parse(await context.req.json())
    const actor = await identity.resolveActorContext(context.req.raw.headers, 'evidence.document.archive')
    const caseId = context.req.param('caseId')
    return context.json(archive(actor, caseId, input, requestIdempotencyKey(context)))
  })
  router.post('/api/his/v1/doctor/cases/:caseId/external-documents/review', async context => {
    identity.assertTrustedMutation(context.req.raw.headers)
    const { input } = z.strictObject({ input: z.record(z.string(), z.unknown()) }).parse(await context.req.json())
    if ('caseId' in input) throw new AccessDenied()
    const body = documentReviewInputSchema.parse({ ...input, caseId: context.req.param('caseId') })
    const actor = await identity.resolveActorContext(context.req.raw.headers, 'evidence.document.review')
    return context.json(review(actor, body, requestIdempotencyKey(context)))
  })
  return router
}
