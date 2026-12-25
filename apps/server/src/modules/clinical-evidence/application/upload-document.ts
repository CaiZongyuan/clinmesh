import { createVisitFactsPort, documentClue, documentClueUrl } from '../infra/visit-facts.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  recognitionSchema,
  type DocumentRecognition,
  type DocumentRecognitionResponse,
} from '@clinmesh/contracts/patient-channel'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { originalMaterialSchema, type documentOriginSchema, type supplementTargetSchema } from '@clinmesh/contracts/external-documents'
import type { patientDocumentPolicySchema } from '@clinmesh/contracts/runtime-assembly'
import { CommandConflictError, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError, type PatientChannelSession, type PatientChannelPort } from '../../identity/ports.ts'
import { ClinicalReportedFactRepository } from '../infra/clinical-reported-fact-repository.ts'
import { digest, type DocumentRow, type mediaTypeSchema, type PatientDocumentStore } from '../infra/patient-document-store.ts'
import { matchesOriginal } from './doctor-documents.ts'
import {
  CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
  type DocumentRecognizer,
  type ExternalDocumentEvidenceChangedHookPayload,
} from '../ports.ts'
import { validDocument } from '../../../infrastructure/document-decoder.ts'

export const documentInstitutionUrl = 'https://clinmesh.local/fhir/StructureDefinition/patient-reported-institution'

export class TooLarge extends Error {}
export class InvalidDocument extends Error {}

export function hasExtendedRecognition(recognition: DocumentRecognition): boolean {
  return (
    recognition.category !== undefined
    || recognition.summary !== undefined
    || recognition.reportKind !== undefined
    || recognition.reportItems !== undefined
    || recognition.medications !== undefined
    || recognition.duplicateOf !== undefined
    || recognition.relevant !== undefined
    || recognition.recognizedAt !== undefined
  )
}

function isExcludedFromContext(recognition: DocumentRecognition): boolean {
  return (
    recognition.category === 'irrelevant'
    || recognition.category === 'unrecognized'
    || recognition.relevant === false
  )
}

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
  let recognizer: DocumentRecognizer | undefined
  function attachRecognition(entries: typeof results) {
    results = new Map(entries)
  }
  function attachRecognizer(next: DocumentRecognizer | undefined) {
    recognizer = next
  }
  function recognize(hash: string) {
    return recognitionSchema.safeParse(results.get(hash)).data
  }
  function readRecognition(session: Pick<PatientChannelSession, 'workspaceId' | 'epoch' | 'scopeKind' | 'scopeId' | 'patientId'>, documentId: string) {
    const row = store.list(session, session.scopeId).find(item => item.document_id === documentId)
    if (!row) return undefined
    return store.readRecognition(session, row)
  }
  function readRecognitionForRow(session: Pick<PatientChannelSession, 'workspaceId' | 'epoch'>, row: DocumentRow) {
    return store.readRecognition(session, row)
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
  const activeMetadata = z.object({
    status: z.literal('current'),
    subject: z.object({ reference: z.string() }),
  })
  const metadata = z.object({
    status: z.literal('current'),
    subject: z.object({ reference: z.string() }),
    extension: z.array(z.object({ url: z.string(), valueString: z.string().optional() })),
    content: z.tuple([z.object({ attachment: z.object({ title: z.string().min(1).max(120), creation: z.iso.date() }) })]),
  })
  function checkActiveDocument(session: PatientChannelSession, documentId: string) {
    const fhir = unit.fhir.forModule('clinical-evidence')
    const rows = store.list(session, session.scopeId)
    const row = rows.find(item => item.document_id === documentId)
    if (!row) return { active: false as const, version: 1 }
    const superseded = rows.some(item => item.supplements === documentId)
    if (row.version !== 1 || row.expires_at <= Date.now() || superseded) {
      return { active: false as const, version: row.version }
    }
    const resource = fhir.tryRead(session, 'DocumentReference', documentId)
    if (!resource || !matchesOriginal(row, resource, session.patientId, 1)) {
      return { active: false as const, version: row.version }
    }
    return { active: true as const, row }
  }
  async function recognizeDocument(
    session: PatientChannelSession,
    documentId: string,
    options?: {
      readonly force?: boolean | undefined
      readonly signal?: AbortSignal | undefined
      readonly recheckSession?: (() => void) | undefined
    },
  ): Promise<DocumentRecognitionResponse> {
    const existingRow = store.list(session, session.scopeId).find(item => item.document_id === documentId)
    if (!existingRow) denied()
    if (!store.ownsUpload(session.sessionId, documentId) && !session.verified) denied()
    const initial = checkActiveDocument(session, documentId)
    if (!initial.active) return { documentId, version: initial.version, status: 'withdrawn' }
    if (!options?.force) {
      const cached = store.readRecognition(session, initial.row)
      if (cached) {
        const duplicateOf = cached.duplicateOf
          ?? store.findEarlierDuplicate(session, session.scopeId, initial.row.digest, { beforeDocumentId: documentId })?.document_id
        return {
          documentId,
          version: 1,
          status: cached.category === 'unrecognized' ? 'unrecognized' : 'recognized',
          recognition: cached,
          ...(duplicateOf ? { duplicateOf } : {}),
        }
      }
    }
    const byHash = recognize(initial.row.digest)
    const raw = byHash ?? (recognizer
      ? await recognizer({
          documentId,
          digest: initial.row.digest,
          mediaType: initial.row.media_type,
          size: initial.row.size,
          uploadedAt: initial.row.uploaded_at,
          force: Boolean(options?.force),
          workspaceId: session.workspaceId,
          epoch: session.epoch,
          sessionId: session.sessionId,
          bytes: store.original(initial.row),
          assertCurrent: () => {
            options?.recheckSession?.()
            if (!checkActiveDocument(session, documentId).active) {
              throw new CommandConflictError('Document withdrawn')
            }
          },
          ...(options?.signal ? { signal: options.signal } : {}),
        })
      : undefined)
    options?.recheckSession?.()
    return unit.runInTransaction((): DocumentRecognitionResponse => {
      const after = checkActiveDocument(session, documentId)
      if (!after.active) {
        return { documentId, version: after.version, status: 'withdrawn' }
      }
      if (options?.signal?.aborted) {
        throw new CommandConflictError('Recognition aborted')
      }
      const duplicateOf = store.findEarlierDuplicate(
        session,
        session.scopeId,
        after.row.digest,
        { beforeDocumentId: documentId },
      )?.document_id
      if (raw === undefined) {
        const cached = options?.force ? store.readRecognition(session, after.row) : undefined
        if (cached) {
          return {
            documentId,
            version: 1,
            status: cached.category === 'unrecognized' ? 'unrecognized' : 'recognized',
            recognition: cached,
            ...(duplicateOf ? { duplicateOf } : {}),
          }
        }
        return {
          documentId,
          version: 1,
          status: 'unrecognized',
          ...(duplicateOf ? { duplicateOf } : {}),
        }
      }
      const recognizedAt = raw.recognizedAt ?? new Date(unit.businessClock.tryNow(session) ?? Date.now()).toISOString()
      const normalized = recognitionSchema.parse({
        ...raw,
        recognizedAt,
        ...(duplicateOf && !raw.duplicateOf ? { duplicateOf } : {}),
      })
      store.saveRecognition(session, after.row, normalized)
      return {
        documentId,
        version: 1,
        status: normalized.category === 'unrecognized' ? 'unrecognized' : 'recognized',
        recognition: normalized,
        ...(duplicateOf ? { duplicateOf } : {}),
      }
    })
  }
  function submitted(session: Pick<PatientChannelSession, 'workspaceId' | 'epoch' | 'scopeKind' | 'scopeId' | 'patientId'>) {
    if (session.scopeKind !== 'previsit') return []
    const fhir = unit.fhir.forModule('clinical-evidence')
    const rows = store.list(session, session.scopeId)
    const superseded = new Set(rows.map(row => row.supplements))
    return rows.flatMap(row => {
      if (row.version !== 1 || row.expires_at <= Date.now() || superseded.has(row.document_id)) return []
      const resource = fhir.tryRead(session, 'DocumentReference', row.document_id)
      const active = activeMetadata.safeParse(resource).data
      if (!active || active.subject.reference !== `Patient/${session.patientId}`) return []
      const stored = store.readRecognition(session, row)
      if (stored) {
        if (isExcludedFromContext(stored)) return []
        return [{
          type: 'document' as const,
          id: row.document_id,
          origin: 'external' as const,
          name: stored.name,
          date: stored.date,
          source: stored.source,
          ...(hasExtendedRecognition(stored) ? {
            ...(stored.category ? { category: stored.category } : {}),
            ...(stored.summary ? { summary: stored.summary } : {}),
            recognitionJson: JSON.stringify(stored),
          } : {}),
        }]
      }
      const data = metadata.safeParse(resource).data
      if (!data || data.subject.reference !== `Patient/${session.patientId}`) return []
      const source = data.extension.find(entry => entry.url === documentInstitutionUrl)?.valueString
      if (!source) return []
      const [{ attachment }] = data.content
      return [{ type: 'document' as const, id: row.document_id, origin: 'external' as const,
        name: attachment.title, date: attachment.creation, source }]
    })
  }
  return {
    read,
    submit,
    submitted,
    recognize,
    attachRecognition,
    attachRecognizer,
    readRecognition,
    readRecognitionForRow,
    recognizeDocument,
    attach: (provider: typeof reader) => { reader = provider },
  }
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
      dataSchema: z.strictObject({ documentId: z.uuid(), version: z.literal(1), duplicateOf: z.uuid().optional() }),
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
      const duplicateOf = store.findEarlierDuplicate(
        current,
        scopeId,
        hash,
        target ? { excludeIds: [target.id] } : undefined,
      )?.document_id
      const recognized = request.recognize?.(hash)
      const title = recognized?.name ?? request.title
      const origin = recognized ? { institution: recognized.source, date: recognized.date } : request.origin
      const documentId = randomUUID()
      const uploadedAt = new Date(unit.businessClock.now(actor)).toISOString()
      const expiresAt = Date.now() + limits.retentionDays * 86_400_000
      const clueId = target ? documentClue(fhir.tryRead(actor, 'DocumentReference', target.id)) : request.clueId
      const extension = []
      if (origin.institution) extension.push({ url: documentInstitutionUrl, valueString: origin.institution })
      if (clueId) extension.push({ url: documentClueUrl, valueString: clueId })
      created = randomUUID()
      const savedRow: DocumentRow = {
        document_id: documentId,
        registration_id: scopeId,
        object_id: created,
        digest: hash,
        media_type: mediaType,
        size: bytes.length,
        version: 1,
        uploaded_at: uploadedAt,
        expires_at: expiresAt,
        supplements: target?.id ?? null,
      }
      store.save(current, savedRow, bytes)
      fhir.create(actor, fhirResourceSchema.parse({ resourceType: 'DocumentReference', id: documentId,
        status: 'current', subject: { reference: `Patient/${patientId}` }, date: uploadedAt,
        ...(extension.length && { extension }),
        description: '外院资料（患者上传，未经核对）', author: [{ reference: `Patient/${patientId}` }],
        ...(target && { relatesTo: [{ code: { coding: [{ system: 'http://hl7.org/fhir/document-relationship-type', code: 'appends' }] },
          target: { reference: `DocumentReference/${target.id}/_history/${target.version}` } }] }),
        content: [{ attachment: { contentType: mediaType, ...(origin.date && { creation: origin.date }), ...(title && { title }), size: String(bytes.length), url: `urn:uuid:${created}` } }],
      }))
      if (recognized && hasExtendedRecognition(recognized)) {
        const stored = recognitionSchema.parse({
          ...recognized,
          ...(duplicateOf && !recognized.duplicateOf ? { duplicateOf } : {}),
        })
        transaction.onCommit(() => store.saveRecognition(current, savedRow, stored))
      }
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
      return {
        data: { documentId, version: 1 as const, ...(duplicateOf ? { duplicateOf } : {}) },
        effects: [{ kind: 'created', reference: `DocumentReference/${documentId}`, versionId: '1' }],
      }
    }).data
  } catch (error) {
    if (created) store.remove(created)
    throw error
  }
}
