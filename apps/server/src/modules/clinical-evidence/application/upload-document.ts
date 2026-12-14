import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import type { documentOriginSchema, supplementTargetSchema } from '@clinmesh/contracts/external-documents'
import type { patientDocumentPolicySchema } from '@clinmesh/contracts/runtime-assembly'
import { CommandConflictError, type UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError, type PatientChannelPort } from '../../identity/ports.ts'
import { digest, type mediaTypeSchema, type PatientDocumentStore } from '../infra/patient-document-store.ts'
import { validDocument } from '../../../infrastructure/document-decoder.ts'

export const documentInstitutionUrl = 'https://clinmesh.local/fhir/StructureDefinition/patient-reported-institution'

export class TooLarge extends Error {}
export class InvalidDocument extends Error {}

export function denied(): never {
  throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
}

export async function uploadDocument(unit: UnitOfWork, channel: PatientChannelPort, store: PatientDocumentStore,
  policy: () => z.infer<typeof patientDocumentPolicySchema>, request: {
    cookie: string; page: string; key: string; bytes: Buffer; mediaType: z.infer<typeof mediaTypeSchema>
    origin: z.infer<typeof documentOriginSchema>
    target: z.infer<typeof supplementTargetSchema> | null
  }) {
  const { cookie, page, key, bytes, mediaType, target, origin } = request
  const fhir = unit.fhir.forModule('clinical-evidence')
  const valid = await validDocument(bytes, mediaType)
  const hash = digest(bytes)
  let created: string | undefined
  try {
    return channel.withDocumentUpload(cookie, page, (actor, current) => {
      const { sessionId, scopeId, patientId } = current
      let parent: ReturnType<PatientDocumentStore['list']>[number] | undefined
      return unit.commands.execute({ context: actor, operation: 'clinical.document.upload',
        input: { sessionId, scopeId, patientId, hash, mediaType, target, ...(origin.institution || origin.date ? { origin } : {}) },
        expectedVersions: target ? { [`DocumentReference/${target.id}`]: target.version } : {},
        mapExpectedVersionConflict: () => new CommandConflictError('Document changed'), idempotencyKey: `${sessionId}:${key}`,
        dataSchema: z.strictObject({ documentId: z.uuid(), version: z.literal(1) }),
        authorize: () => {
          if (!target) return
          parent = current.verified ? store.list(current).find(row => row.document_id === target.id) : undefined
          if (!parent) denied()
        },
      }, () => {
        const limits = policy()
        if (target && (target.version !== '1' || parent?.version !== 1 || parent.expires_at <= Date.now())) {
          throw new CommandConflictError('Document unavailable')
        }
        if (bytes.length > limits.fileBytes || store.used(sessionId) + bytes.length > limits.sessionBytes) throw new TooLarge()
        if (!valid) throw new InvalidDocument()
        channel.authenticate(cookie, current, 'upload')
        const documentId = randomUUID()
        const uploadedAt = new Date(unit.businessClock.now(actor)).toISOString()
        created = randomUUID()
        store.save(current, { document_id: documentId, registration_id: scopeId, object_id: created, digest: hash,
          media_type: mediaType, size: bytes.length, version: 1, uploaded_at: uploadedAt,
          expires_at: Date.now() + limits.retentionDays * 86_400_000, supplements: target?.id ?? null }, bytes)
        fhir.create(actor, fhirResourceSchema.parse({ resourceType: 'DocumentReference', id: documentId,
          status: 'current', subject: { reference: `Patient/${patientId}` }, date: uploadedAt,
          ...(origin.institution && { extension: [{ url: documentInstitutionUrl, valueString: origin.institution }] }),
          description: '外院资料（患者上传，未经核对）', author: [{ reference: `Patient/${patientId}` }],
          ...(target && { relatesTo: [{ code: { coding: [{ system: 'http://hl7.org/fhir/document-relationship-type', code: 'appends' }] },
            target: { reference: `DocumentReference/${target.id}/_history/${target.version}` } }] }),
          content: [{ attachment: { contentType: mediaType, ...(origin.date && { creation: origin.date }), size: String(bytes.length), url: `urn:uuid:${created}` } }],
        }))
        return { data: { documentId, version: 1 as const }, effects: [{ kind: 'created', reference: `DocumentReference/${documentId}`, versionId: '1' }] }
      }).data
    })
  } catch (error) {
    if (created) store.remove(created)
    throw error
  }
}
