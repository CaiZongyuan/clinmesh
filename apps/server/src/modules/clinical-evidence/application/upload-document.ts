import { createVisitFactsPort, documentClue, documentClueUrl } from '../infra/visit-facts.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { recognitionSchema, type DocumentRecognition } from '@clinmesh/contracts/patient-channel'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { originalMaterialSchema, type documentOriginSchema, type supplementTargetSchema } from '@clinmesh/contracts/external-documents'
import type { patientDocumentPolicySchema } from '@clinmesh/contracts/runtime-assembly'
import { CommandConflictError, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError, type PatientChannelSession, type PatientChannelPort } from '../../identity/ports.ts'
import { ClinicalReportedFactRepository } from '../infra/clinical-reported-fact-repository.ts'
import { digest, type mediaTypeSchema, type PatientDocumentStore } from '../infra/patient-document-store.ts'
import {
  CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
  type ExternalDocumentEvidenceChangedHookPayload,
} from '../ports.ts'
import { validDocument } from '../../../infrastructure/document-decoder.ts'

export const documentInstitutionUrl = 'https://clinmesh.local/fhir/StructureDefinition/patient-reported-institution'

export class TooLarge extends Error {}
export class InvalidDocument extends Error {}

export function denied(): never {
  throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
}

export async function uploadDocument(unit: UnitOfWork, channel: PatientChannelPort, store: PatientDocumentStore,
  policy: () => z.infer<typeof patientDocumentPolicySchema>, request: {
    clueId?: string | undefined; cookie: string; page: string; key: string; bytes: Buffer; mediaType: z.infer<typeof mediaTypeSchema>
    origin: z.infer<typeof documentOriginSchema>
    target: z.infer<typeof supplementTargetSchema> | null
  }, recognize: (hash: string) => DocumentRecognition | undefined, onChanged?: (payload: ExternalDocumentEvidenceChangedHookPayload) => void) {
  const { cookie, page, key, bytes, mediaType, target, origin } = request
  const valid = await validDocument(bytes, mediaType)
  return channel.withDocumentUpload(cookie, page, (actor, current) =>
    saveDocument(unit, store, policy, actor, current, { key, bytes, mediaType, target, origin, valid, recognize, clueId: request.clueId },
      () => channel.authenticate(cookie, current, 'upload'), onChanged))
}

export function patientMaterials(unit: UnitOfWork, store: PatientDocumentStore, policy: () => z.infer<typeof patientDocumentPolicySchema>) {
  // 受控适配器只查服务端登记的文件摘要，文件名、患者自填机构和日期均不能触发识别。
  let results: ReadonlyMap<string, DocumentRecognition> = new Map()
  function attachRecognition(entries: typeof results) {
    results = new Map(entries)
  }
  function recognize(hash: string) {
    return recognitionSchema.safeParse(results.get(hash)).data
  }
  let reader: import('../ports.ts').PatientMaterialReader | undefined
  function read({ workspaceId, epoch, scopeId, scopeKind }: PatientChannelSession) {
    return scopeKind === 'previsit' ? reader?.({ workspaceId, epoch, registrationId: scopeId }) : undefined
  }
  function submit(actor: ActorContext, session: PatientChannelSession, authenticate?: () => void, clueId?: string) {
    if (actor.workspaceId !== session.workspaceId || actor.epoch !== session.epoch || Date.parse(session.expiresAt) <= Number(new Date(unit.businessClock.now(actor)))) denied()
    const material = read(session)
    if (!material) return
    const original = originalMaterialSchema.parse({ ...material, patientId: session.patientId })
    return saveDocument(unit, store, policy, actor, session, {
      clueId, key: 'fixed-material', bytes: Buffer.from(JSON.stringify(original)), mediaType: 'application/json',
      target: null, valid: true, origin: { institution: original.institution, date: original.date }, title: original.title,
    }, authenticate)
  }
  const metadata = z.object({
    status: z.literal('current'),
    subject: z.object({ reference: z.string() }),
    extension: z.array(z.object({ url: z.string(), valueString: z.string().optional() })),
    content: z.tuple([z.object({ attachment: z.object({ title: z.string().min(1).max(120), creation: z.iso.date() }) })]),
  })
  function submitted(session: Pick<PatientChannelSession, 'workspaceId' | 'epoch' | 'scopeKind' | 'scopeId' | 'patientId'>) {
    if (session.scopeKind !== 'previsit') return []
    const fhir = unit.fhir.forModule('clinical-evidence')
    const rows = store.list(session, session.scopeId)
    const superseded = new Set(rows.map(row => row.supplements))
    return rows.flatMap(row => {
      if (row.version !== 1 || row.expires_at <= Date.now() || superseded.has(row.document_id)) return []
      const data = metadata.safeParse(fhir.tryRead(session, 'DocumentReference', row.document_id)).data
      if (!data || data.subject.reference !== `Patient/${session.patientId}`) return []
      const source = data.extension.find(entry => entry.url === documentInstitutionUrl)?.valueString
      if (!source) return []
      const [{ attachment }] = data.content
      return [{ type: 'document' as const, id: row.document_id, origin: 'external' as const,
        name: attachment.title, date: attachment.creation, source }]
    })
  }
  return { read, submit, submitted, recognize, attachRecognition, attach: (provider: typeof reader) => { reader = provider } }
}

function saveDocument(unit: UnitOfWork, store: PatientDocumentStore, policy: () => z.infer<typeof patientDocumentPolicySchema>,
  actor: ActorContext, current: PatientChannelSession, request: {
    key: string; bytes: Buffer; mediaType: z.infer<typeof mediaTypeSchema> | 'application/json'
    clueId?: string | undefined
    recognize?: (hash: string) => DocumentRecognition | undefined
    origin: z.infer<typeof documentOriginSchema>; title?: string | undefined; target: z.infer<typeof supplementTargetSchema> | null; valid: boolean
  }, authenticate?: () => void, onChanged?: (payload: ExternalDocumentEvidenceChangedHookPayload) => void) {
  const { key, bytes, mediaType, target, valid } = request
  const fhir = unit.fhir.forModule('clinical-evidence')
  const reportedFacts = new ClinicalReportedFactRepository(unit.database)
  const hash = digest(bytes)
  let created: string | undefined
  try {
    const { sessionId, scopeId, patientId } = current
    let parent: ReturnType<PatientDocumentStore['list']>[number] | undefined
    return unit.commands.execute({ context: actor, operation: 'clinical.document.upload',
      input: { sessionId, scopeId, patientId, hash, mediaType, target, ...(request.clueId && { clueId: request.clueId }), ...(request.origin.institution || request.origin.date ? { origin: request.origin } : {}) },
      expectedVersions: target ? { [`DocumentReference/${target.id}`]: target.version } : {},
      mapExpectedVersionConflict: () => new CommandConflictError('Document changed'), idempotencyKey: `${sessionId}:${key}`,
      dataSchema: z.strictObject({ documentId: z.uuid(), version: z.literal(1) }),
      authorize: () => {
        if (!target) return
        if (!current.verified && !(current.canReplaceOwn && store.ownsUpload(sessionId, target.id))) denied()
        parent = store.list(current, current.verified ? undefined : scopeId).find(row => row.document_id === target.id)
        if (!parent) denied()
      },
    }, (transaction) => {
      if (request.clueId) {
        const snapshot = createVisitFactsPort(unit).read(actor, { patientId, visitId: scopeId })
        if (target || !snapshot?.clues.some(item => item.clueId === request.clueId)) denied()
      }
      const limits = policy()
      if (target && (target.version !== '1' || parent?.version !== 1 || parent.expires_at <= Date.now()
        || store.list(current).some(row => row.supplements === target.id))) {
        throw new CommandConflictError('Document unavailable')
      }
      if (bytes.length > limits.fileBytes || store.used(sessionId) + bytes.length > limits.sessionBytes) throw new TooLarge()
      if (!valid) throw new InvalidDocument()
      authenticate?.()
      if (mediaType === 'application/json' && store.list(current, scopeId).some(row => row.media_type === mediaType)) {
        throw new CommandConflictError('Already submitted')
      }
      const recognized = request.recognize?.(hash)
      const title = recognized?.name ?? request.title
      const origin = recognized ? { institution: recognized.source, date: recognized.date } : request.origin
      const documentId = randomUUID()
      const uploadedAt = new Date(unit.businessClock.now(actor)).toISOString()
      const clueId = target ? documentClue(fhir.tryRead(actor, 'DocumentReference', target.id)) : request.clueId
      const extension = []
      if (origin.institution) extension.push({ url: documentInstitutionUrl, valueString: origin.institution })
      if (clueId) extension.push({ url: documentClueUrl, valueString: clueId })
      created = randomUUID()
      store.save(current, { document_id: documentId, registration_id: scopeId, object_id: created, digest: hash,
        media_type: mediaType, size: bytes.length, version: 1, uploaded_at: uploadedAt,
        expires_at: Date.now() + limits.retentionDays * 86_400_000, supplements: target?.id ?? null }, bytes)
      fhir.create(actor, fhirResourceSchema.parse({ resourceType: 'DocumentReference', id: documentId,
        status: 'current', subject: { reference: `Patient/${patientId}` }, date: uploadedAt,
        ...(extension.length && { extension }),
        description: '外院资料（患者上传，未经核对）', author: [{ reference: `Patient/${patientId}` }],
        ...(target && { relatesTo: [{ code: { coding: [{ system: 'http://hl7.org/fhir/document-relationship-type', code: 'appends' }] },
          target: { reference: `DocumentReference/${target.id}/_history/${target.version}` } }] }),
        content: [{ attachment: { contentType: mediaType, ...(origin.date && { creation: origin.date }), ...(title && { title }), size: String(bytes.length), url: `urn:uuid:${created}` } }],
      }))
      if (target) {
        const priorFacts = reportedFacts.list(current, patientId).filter(
          fact => fact.sourceReference === `DocumentReference/${target.id}`
            && fact.sourceSystemId === 'clinmesh-external-manual-entry',
        )
        const supersededFactIds = new Set(priorFacts.map(fact => fact.supersedesReportedFactId))
        const activePriorFacts = priorFacts.filter(fact => !supersededFactIds.has(fact.reportedFactId))
        const invalidatedFactIds = activePriorFacts.map(fact => fact.reportedFactId)
        const affectedCaseId = activePriorFacts.find(fact => fact.subjectKind === 'outpatient')?.subjectId
        const payload: ExternalDocumentEvidenceChangedHookPayload = {
          context: actor,
          patientId,
          ...(affectedCaseId === undefined ? {} : { caseId: affectedCaseId }),
          registrationId: scopeId,
          documentId,
          documentVersion: 1,
          changeKind: 'replaced',
          supersededDocumentId: target.id,
          ...(invalidatedFactIds.length === 0 ? {} : { invalidatedFactIds }),
          recordedAt: uploadedAt,
        }
        transaction.publishHook(CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK, payload)
        transaction.onCommit(() => onChanged?.(payload))
      }
      return { data: { documentId, version: 1 as const }, effects: [{ kind: 'created', reference: `DocumentReference/${documentId}`, versionId: '1' }] }
    }).data
  } catch (error) {
    if (created) store.remove(created)
    throw error
  }
}
