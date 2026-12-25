import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { matchesOriginal } from '../application/doctor-documents.ts'
import {
  documentReceiptSchema,
  documentRecognitionResponseSchema,
  patientDocumentsSchema,
} from '@clinmesh/contracts/patient-channel'
import { documentOriginSchema, supplementTargetSchema } from '@clinmesh/contracts/external-documents'
import { maxPatientDocumentBytes, type patientDocumentPolicySchema } from '@clinmesh/contracts/runtime-assembly'
import { CommandConflictError, type UnitOfWork } from '../../../kernel/index.ts'
import { apiErrorBody } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort } from '../../identity/ports.ts'
import { mediaTypeSchema, type PatientDocumentStore } from '../infra/patient-document-store.ts'
import { denied, InvalidDocument, TooLarge, uploadDocument } from '../application/upload-document.ts'
import type { ExternalDocumentEvidenceChangedHookPayload } from '../ports.ts'

async function limitedBody(request: Request, limit: number) {
  if (Number(request.headers.get('content-length')) > limit) throw new TooLarge()
  const reader = request.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (reader) {
    const chunk = await reader.read()
    if (chunk.done) break
    size += chunk.value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new TooLarge()
    }
    chunks.push(chunk.value)
  }
  return Buffer.concat(chunks, size)
}

export function patientDocumentRoutes(unit: UnitOfWork, identity: IdentityPort, channel: PatientChannelPort,
  store: PatientDocumentStore, policy: () => z.infer<typeof patientDocumentPolicySchema>,
  materials: ReturnType<typeof import('../application/upload-document.ts').patientMaterials>,
  onChanged?: (payload: ExternalDocumentEvidenceChangedHookPayload) => void) {
  const router = new Hono()
  const clueId = (context: Context) => z.uuid().optional().parse(context.req.header('x-previsit-clue'))
  const resolve = (context: Context) => {
    context.header('Cache-Control', 'no-store')
    const origin = context.req.header('origin')
    if (context.req.method === 'POST' || origin) identity.assertTrustedMutation(new Headers({ origin: origin ?? '' }))
    const cookie = getCookie(context, 'cm_patient') ?? ''
    const session = channel.authenticate(cookie, context.req.header('x-patient-page') ?? '')
    if (session.scopeKind !== 'previsit' || session.sessionId !== context.req.header('x-patient-page')
      || new URL(context.req.url).search) denied()
    return { cookie, session }
  }
  router.onError((error, context) => {
    if (error instanceof InvalidDocument) return context.json(apiErrorBody(context, 'DOCUMENT_TYPE_INVALID', '请上传有效图片或 PDF'), 415)
    if (error instanceof TooLarge) return context.json(apiErrorBody(context, 'DOCUMENT_TOO_LARGE', '超过文件或会话大小限制'), 413)
    if (error instanceof IdentityError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
    if (error instanceof CommandConflictError) return context.json(apiErrorBody(context, 'DOCUMENT_CONFLICT', '请重新核对资料版本'), 409)
    if (error instanceof z.ZodError) return context.json(apiErrorBody(context, 'INVALID_INPUT', '上传参数无效'), 400)
    return context.json(apiErrorBody(context, 'DOCUMENT_UNAVAILABLE', '资料暂时不可用'), 503)
  })
  router.get('/api/patient-channel/documents', context => {
    const { session } = resolve(context)
    const allRows = session.verified ? store.list(session) : []
    const allSuperseded = new Set(allRows.map(row => row.supplements))
    const documents = session.verified ? allRows.map(row => {
      const isActive = row.version === 1 && row.expires_at > Date.now() && !allSuperseded.has(row.document_id)
      const recognition = isActive ? materials.readRecognitionForRow(session, row) : undefined
      const duplicateOf = isActive
        ? recognition?.duplicateOf
          ?? store.findEarlierDuplicate(session, row.registration_id, row.digest, { beforeDocumentId: row.document_id })?.document_id
        : undefined
      return {
        documentId: row.document_id, version: row.version, uploadedAt: row.uploaded_at, supplements: row.supplements,
        status: row.version > 1 ? 'archived' : row.expires_at <= Date.now() ? 'expired' : 'pending',
        ...(recognition ? { recognition } : {}),
        ...(duplicateOf ? { duplicateOf } : {}),
      }
    }) : []
    const current = store.list(session, session.scopeId)
    const submitted = current.some(row => row.media_type === 'application/json')
    const materialTitle = submitted ? undefined : materials.read(session)?.title
    const titles = new Map(materials.submitted(session).map(item => [item.id, item.name]))
    const replaced = new Set(current.map(row => row.supplements))
    const replaceable = session.canReplaceOwn ? current.filter(row =>
      row.version === 1 && row.expires_at > Date.now() && !replaced.has(row.document_id)
      && store.ownsUpload(session.sessionId, row.document_id),
    ).map(row => ({
      documentId: row.document_id, version: row.version, uploadedAt: row.uploaded_at, title: titles.get(row.document_id),
    })) : undefined
    const ownRows = session.verified
      ? []
      : current.filter(row => store.ownsUpload(session.sessionId, row.document_id))
    const ownDocuments = ownRows.length > 0 ? ownRows.map(row => {
      const isActive = row.version === 1 && row.expires_at > Date.now() && !replaced.has(row.document_id)
      const recognition = isActive ? materials.readRecognitionForRow(session, row) : undefined
      const duplicateOf = isActive
        ? recognition?.duplicateOf
          ?? store.findEarlierDuplicate(session, row.registration_id, row.digest, { beforeDocumentId: row.document_id })?.document_id
        : undefined
      return {
        documentId: row.document_id, version: row.version, uploadedAt: row.uploaded_at, supplements: row.supplements,
        status: row.version > 1 ? 'archived' as const : row.expires_at <= Date.now() ? 'expired' as const : 'pending' as const,
        ...(recognition ? { recognition } : {}),
        ...(duplicateOf ? { duplicateOf } : {}),
      }
    }) : undefined
    return context.json(patientDocumentsSchema.parse({
      materialTitle,
      replaceable,
      canVerify: !!session.revisit && !session.verified,
      verified: session.verified,
      fileBytes: policy().fileBytes,
      documents,
      ...(ownDocuments ? { ownDocuments } : {}),
    }))
  })
  router.post('/api/patient-channel/documents/:id/recognize', async context => {
    const { cookie, session } = resolve(context)
    const documentId = z.uuid().parse(context.req.param('id'))
    const rawText = await context.req.text()
    const body = z.strictObject({ force: z.boolean().optional() }).parse(rawText ? JSON.parse(rawText) : {})
    const outcome = documentRecognitionResponseSchema.parse(
      await materials.recognizeDocument(session, documentId, {
        force: body.force,
        signal: context.req.raw.signal,
        recheckSession: () => { channel.authenticate(cookie, session.sessionId) },
      }),
    )
    return context.json(outcome, outcome.status === 'withdrawn' ? 409 : 200)
  })
  router.post('/api/patient-channel/documents/:id/withdraw', context => {
    const {cookie,session}=resolve(context)
    const documentId=z.uuid().parse(context.req.param('id'))
    const reference='DocumentReference/'+documentId
    const receipt=channel.withDocumentUpload(cookie,session.sessionId,(actor,current)=>
      unit.commands.execute({
        context:actor,operation:'clinical.document.upload',input:{action:'withdraw',sessionId:current.sessionId,documentId},
        expectedVersions:{[reference]:'1'},idempotencyKey:current.sessionId+':withdraw:'+documentId,
        dataSchema:z.strictObject({documentId:z.uuid(),version:z.literal(2)}),
        authorize:()=>{if(!store.ownsUpload(current.sessionId,documentId))denied()},
      },()=>{
        const row=store.list(current,current.scopeId).find(item=>item.document_id===documentId)
        const fhir=unit.fhir.forModule('clinical-evidence')
        const resource=fhir.tryRead(actor,'DocumentReference',documentId)
        if(!row || row.media_type==='application/json' || row.verified_by || row.supplement_owner || row.supplements
          || !resource || !matchesOriginal(row,resource,current.patientId,1))throw new CommandConflictError('Document unavailable')
        store.archive(current,row)
        fhir.update(actor,{...resource,status:'superseded'},'1')
        return {data:{documentId,version:2 as const},effects:[{kind:'updated',reference,versionId:'2'}]}
      }).data)
    return context.json(receipt)
  })
  router.post('/api/patient-channel/documents/material', context => {
    const { cookie, session } = resolve(context)
    const receipt = channel.withDocumentUpload(cookie, session.sessionId, (actor, current) =>
      materials.submit(actor, current, () => channel.authenticate(cookie, current, 'upload'), clueId(context)))
    if (!receipt) denied()
    return context.json(receipt)
  })
  router.post('/api/patient-channel/documents', async context => {
    const { cookie, session } = resolve(context)
    const key = z.uuid().parse(context.req.header('idempotency-key'))
    const parent = context.req.header('x-supplements')
    const revision = context.req.header('x-document-version')
    if ((parent !== undefined || revision !== undefined) && !session.verified && !session.canReplaceOwn) denied()
    const target = parent === undefined && revision === undefined ? null : supplementTargetSchema.parse({ id: parent, version: revision })
    const encoded = context.req.header('x-document-institution')
    let institution: string | undefined
    try { if (encoded) institution = decodeURIComponent(encoded) } catch { return context.json(apiErrorBody(context, 'INVALID_INPUT', '机构名称无效'), 400) }
    const origin = documentOriginSchema.parse({ institution, date: context.req.header('x-document-date') })
    const mediaType = mediaTypeSchema.safeParse(context.req.header('content-type')).data
    const bytes = await limitedBody(context.req.raw, maxPatientDocumentBytes)
    if (!mediaType) throw new InvalidDocument()
    const receipt = await uploadDocument(unit, channel, store, policy, {
      clueId: clueId(context), cookie, page: session.sessionId, key, bytes, mediaType, target, origin,
    }, materials.recognize, onChanged)
    const stored = materials.readRecognition(session, receipt.documentId)
    const record = materials.submitted(session).find(item => item.id === receipt.documentId)
    const recognition = stored ?? (record && { name: record.name, source: record.source, date: record.date })
    return context.json(documentReceiptSchema.parse({ ...receipt, ...(recognition ? { recognition } : {}) }))
  })
  return router
}
