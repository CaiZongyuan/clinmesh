import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  confirmIdentityQuarantineMergeBodySchema,
  confirmIdentityQuarantineMergeResponseSchema,
  DEFAULT_LOCAL_INGESTION_HOSPITAL_ID,
  DEFAULT_LOCAL_INGESTION_MAPPING_VERSION,
  DEFAULT_PATIENT_MATCH_CONFIDENCE_THRESHOLD,
  ingestLocalSourceBatchRequestSchema,
  ingestLocalSourceBatchResponseSchema,
  listIdentityQuarantineQuerySchema,
  listIdentityQuarantineResponseSchema,
  localIngestionBatchContractSchema,
  localIngestionPatientRefSchema,
  patientIdentityCandidateSchema,
  PRIMARY_LOCAL_SOURCE_SYSTEM_ID,
  SIM_LIS_V2_SOURCE_SYSTEM_ID,
  type ConfirmIdentityQuarantineMergeBody,
  type ConfirmIdentityQuarantineMergeResponse,
  type IngestLocalSourceBatchRequest,
  type IngestLocalSourceBatchResponse,
  type ListIdentityQuarantineQuery,
  type ListIdentityQuarantineResponse,
  type PatientIdentityCandidate,
} from '@clinmesh/contracts/local-source-ingestion'
import {
  isBatchComplete,
  matchSourcePatientIdentity,
  normalizePrimaryLisReportToFhir,
  normalizeSimLisV2ReportToFhir,
  type LocalPatientIndexEntry,
  type NormalizedFhirObservationRecord,
} from '@clinmesh/core/local-source-ingestion'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  FhirRepositoryError,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import {
  DsapRepository,
  type LocalIngestionQuarantineRow,
} from '../infra/dsap-repository.ts'
import type { DsapOutpatientContext } from '../ports.ts'

export class LocalSourceIngestionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'LocalSourceIngestionError'
  }
}

const fhirPatientContentSchema = z.object({
  id: z.string(),
  birthDate: z.string().optional(),
  name: z.array(z.object({
    text: z.string().optional(),
    family: z.string().optional(),
    given: z.array(z.string()).optional(),
  }).loose()).optional(),
  identifier: z.array(z.object({
    system: z.string().optional(),
    value: z.string().optional(),
    type: z.object({
      coding: z.array(z.object({
        code: z.string().optional(),
      }).loose()).optional(),
    }).loose().optional(),
  }).loose()).optional(),
  telecom: z.array(z.object({
    system: z.string().optional(),
    value: z.string().optional(),
  }).loose()).optional(),
}).loose()

const stringArraySchema = z.array(z.string())

const basedOnEntrySchema = z.object({
  display: z.string().optional(),
  identifier: z.unknown().optional(),
  reference: z.string().optional(),
}).loose()

const QUARANTINE_ALLOWED_ROLES = new Set(['administrator', 'registrar'])

function assertRole(context: ActorContext, allowed: ReadonlySet<string>): void {
  if (!allowed.has(context.roleCode)) {
    throw new LocalSourceIngestionError(
      'FORBIDDEN',
      `Role ${context.roleCode} cannot access local source ingestion controls`,
      403,
    )
  }
}

function extractPatientDemographics(rawContent: unknown): {
  fullName: string | null
  birthDate: string | null
  nationalId: string | null
  phone: string | null
} {
  const p = fhirPatientContentSchema.parse(rawContent)
  const nameEntry = p.name?.[0]
  const fullName = nameEntry?.text?.trim()
    || [nameEntry?.family ?? '', ...(nameEntry?.given ?? [])].join('').trim()
    || null
  const birthDate = p.birthDate ?? null

  let nationalId: string | null = null
  for (const ident of p.identifier ?? []) {
    if (!ident.value) continue
    const system = ident.system ?? ''
    const hasNiCoding = ident.type?.coding?.some(c => c.code === 'NNCHN' || c.code === 'NI') ?? false
    if (
      system === 'urn:oid:1.2.156.112605.1.1'
      || system === 'urn:cn-health-data:simulated-resident-id'
      || system.endsWith('national-id')
      || system.endsWith('resident-id')
      || hasNiCoding
    ) {
      nationalId = ident.value.trim()
      break
    }
  }
  if (nationalId === null) {
    const residentFallback = (p.identifier ?? []).find(
      ident => typeof ident.value === 'string' && /^\d{17}[\dXx]$/.test(ident.value.trim()),
    )
    if (residentFallback?.value) {
      nationalId = residentFallback.value.trim()
    }
  }

  const phone = p.telecom?.find(t => t.system === 'phone' && typeof t.value === 'string')?.value?.trim() ?? null
  return { fullName, birthDate, nationalId, phone }
}

function mapQuarantineRow(row: LocalIngestionQuarantineRow): PatientIdentityCandidate {
  return patientIdentityCandidateSchema.parse({
    candidateId: row.candidate_id,
    sourceSystemId: row.source_system_id,
    externalPatientId: row.external_patient_id,
    batchId: row.batch_id,
    patientPayload: localIngestionPatientRefSchema.parse(JSON.parse(row.patient_payload_json)),
    matchedLocalPatientId: row.target_patient_id,
    confidenceScore: row.confidence_score,
    confidenceThreshold: row.threshold,
    decision: row.decision,
    mismatchReasons: stringArraySchema.parse(JSON.parse(row.mismatch_reasons_json)),
    resolutionStatus: row.resolution_status,
    resolvedByActorId: row.resolved_by_actor_id,
    resolvedAt: row.resolved_at,
    auditNote: row.note,
  })
}

export interface LocalSourceIngestionReadPort {
  listActivePatientRecords(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyArray<{ readonly content_json: string; readonly id: string }>
}

export interface LocalSourceIngestionServiceOptions {
  commands: CommandExecutor
  database: ClinMeshDatabase
  fhir: FhirRepository
  outpatientContext: DsapOutpatientContext
  readPort?: LocalSourceIngestionReadPort
}

/**
 * Manages intra-hospital L0 multi-source batch ingestion, batch completeness gates,
 * and cross-system patient identity quarantine resolution.
 */
export class LocalSourceIngestionService {
  readonly #commands: CommandExecutor
  readonly #dsap: DsapRepository
  readonly #fhir: FhirRepository
  readonly #outpatient: DsapOutpatientContext
  readonly #readPort: LocalSourceIngestionReadPort | undefined

  constructor(options: LocalSourceIngestionServiceOptions) {
    this.#commands = options.commands
    this.#dsap = new DsapRepository(options.database)
    this.#fhir = options.fhir
    this.#outpatient = options.outpatientContext
    this.#readPort = options.readPort
  }

  ingestBatch(input: {
    context: ActorContext
    body: IngestLocalSourceBatchRequest
    idempotencyKey: string
  }): IngestLocalSourceBatchResponse {
    const parsedBody = ingestLocalSourceBatchRequestSchema.parse(input.body)
    return this.#commands.execute({
      authorize: () => assertRole(input.context, new Set(['administrator'])),
      context: input.context,
      dataSchema: ingestLocalSourceBatchResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsedBody,
      operation: 'sim.local-ingestion.batch.ingest',
    }, () => {
      const now = this.#outpatient.virtualTime(input.context)
      const isSimLisV2 = 'patient_ref' in parsedBody
      const sourceSystemId = parsedBody.sourceSystemId ?? SIM_LIS_V2_SOURCE_SYSTEM_ID
      const hospitalId = parsedBody.hospitalId ?? DEFAULT_LOCAL_INGESTION_HOSPITAL_ID
      const ingestedAt = now
      const patientRef = isSimLisV2 ? parsedBody.patient_ref : parsedBody.patientRef

      const existingBatch = this.#dsap.findLocalIngestionBatch(input.context, parsedBody.batchId)

      if (existingBatch) {
        if (
          existingBatch.source_system_id !== sourceSystemId
          || existingBatch.hospital_id !== hospitalId
          || existingBatch.expected_count !== parsedBody.expectedItemCount
        ) {
          throw new LocalSourceIngestionError(
            'INGESTION_BATCH_CONFLICT',
            `Batch ${parsedBody.batchId} metadata conflicts with existing batch definition`,
            409,
          )
        }
        if (existingBatch.received_count + parsedBody.records.length > existingBatch.expected_count) {
          throw new LocalSourceIngestionError(
            'INGESTION_BATCH_OVERFLOW',
            `Batch ${parsedBody.batchId} would exceed expectedItemCount ${existingBatch.expected_count}`,
            409,
          )
        }
      } else {
        if (parsedBody.records.length > parsedBody.expectedItemCount) {
          throw new LocalSourceIngestionError(
            'INGESTION_BATCH_OVERFLOW',
            `Chunk record count ${parsedBody.records.length} exceeds expectedItemCount ${parsedBody.expectedItemCount}`,
            409,
          )
        }
        this.#dsap.insertLocalIngestionBatch(input.context, {
          batchId: parsedBody.batchId,
          createdAt: ingestedAt,
          expectedCount: parsedBody.expectedItemCount,
          hospitalId,
          sourceSystemId,
        })
      }

      const existingQuarantine = this.#dsap.findLocalIngestionQuarantineByExternalKey(
        input.context,
        parsedBody.batchId,
        sourceSystemId,
        patientRef.externalPatientId,
      )

      let identityCandidate: PatientIdentityCandidate
      if (existingQuarantine) {
        const existingPayload = localIngestionPatientRefSchema.parse(JSON.parse(existingQuarantine.patient_payload_json))
        if (canonicalJsonHash(existingPayload) !== canonicalJsonHash(patientRef)) {
          throw new LocalSourceIngestionError(
            'INGESTION_PATIENT_PAYLOAD_CONFLICT',
            `Batch ${parsedBody.batchId} received conflicting demographics for externalPatientId ${patientRef.externalPatientId}`,
            409,
          )
        }
        identityCandidate = mapQuarantineRow(existingQuarantine)
      } else {
        const localPatients = this.#loadLocalPatientIndex(input.context)
        const candidateId = uuidv7()
        identityCandidate = matchSourcePatientIdentity({
          candidateId,
          sourceSystemId,
          batchId: parsedBody.batchId,
          patientPayload: patientRef,
          localPatients,
          confidenceThreshold: DEFAULT_PATIENT_MATCH_CONFIDENCE_THRESHOLD,
        })
        this.#dsap.insertLocalIngestionQuarantine(input.context, {
          batchId: parsedBody.batchId,
          candidateId: identityCandidate.candidateId,
          confidenceScore: identityCandidate.confidenceScore,
          createdAt: ingestedAt,
          decision: identityCandidate.decision,
          externalPatientId: patientRef.externalPatientId,
          mismatchReasonsJson: JSON.stringify(identityCandidate.mismatchReasons),
          note: identityCandidate.auditNote,
          patientPayloadJson: JSON.stringify(identityCandidate.patientPayload),
          resolutionStatus: identityCandidate.resolutionStatus,
          resolvedAt: identityCandidate.resolvedAt,
          resolvedByActorId: identityCandidate.resolvedByActorId,
          resolvedByPractitionerId: null,
          sourceSystemId,
          targetPatientId: identityCandidate.matchedLocalPatientId,
          threshold: identityCandidate.confidenceThreshold,
        })
      }

      const assignedPatientId =
        identityCandidate.resolutionStatus === 'auto-matched'
        || identityCandidate.resolutionStatus === 'confirmed-merged'
          ? identityCandidate.matchedLocalPatientId
          : null
      const subjectPatientIdPlaceholder = assignedPatientId ?? `quarantined-${identityCandidate.candidateId}`

      const normalizedRecords: NormalizedFhirObservationRecord[] = isSimLisV2
        ? parsedBody.records.map(record => normalizeSimLisV2ReportToFhir({
            record,
            batchId: parsedBody.batchId,
            localPatientId: subjectPatientIdPlaceholder,
            ingestedAt,
            sourceSystemId,
            hospitalId,
            specimenBarcode: parsedBody.specimen_barcode,
            mappingVersion: DEFAULT_LOCAL_INGESTION_MAPPING_VERSION,
          }))
        : parsedBody.records.map(record => normalizePrimaryLisReportToFhir({
            record,
            batchId: parsedBody.batchId,
            localPatientId: subjectPatientIdPlaceholder,
            ingestedAt,
            sourceSystemId: PRIMARY_LOCAL_SOURCE_SYSTEM_ID,
            hospitalId,
            specimenBarcode: parsedBody.specimenBarcode ?? null,
            mappingVersion: DEFAULT_LOCAL_INGESTION_MAPPING_VERSION,
          }))

      for (const normalized of normalizedRecords) {
        const ingestionRecordId = `${parsedBody.batchId}::${sourceSystemId}::${normalized.externalReportId}::v${normalized.version}`
        if (this.#dsap.hasLocalIngestionRecord(input.context, ingestionRecordId)) {
          throw new LocalSourceIngestionError(
            'INGESTION_RECORD_DUPLICATE',
            `Duplicate ingestion record ${ingestionRecordId} in batch ${parsedBody.batchId}`,
            409,
          )
        }
        this.#dsap.insertLocalIngestionRecord(input.context, {
          batchId: parsedBody.batchId,
          candidateId: identityCandidate.candidateId,
          fhirObservationJson: JSON.stringify(normalized.observation),
          ingestedAt,
          ingestionRecordId,
          patientId: assignedPatientId,
          provenanceJson: JSON.stringify(normalized.provenance),
          sourceSystemId,
        })
      }

      const totalCount = this.#dsap.countLocalIngestionRecordsByBatch(input.context, parsedBody.batchId)
      const complete = isBatchComplete(parsedBody.expectedItemCount, totalCount)
      const nextStatus = complete ? 'complete' : 'incomplete'
      const completedAt = complete ? ingestedAt : null

      this.#dsap.updateLocalIngestionBatchProgress(input.context, {
        batchId: parsedBody.batchId,
        completedAt,
        receivedCount: totalCount,
        status: nextStatus,
      })

      const updatedBatch = this.#dsap.findLocalIngestionBatch(input.context, parsedBody.batchId)
      if (updatedBatch === undefined) {
        throw new Error(`Expected updated local ingestion batch ${parsedBody.batchId}`)
      }

      const batchSummary = localIngestionBatchContractSchema.parse({
        sourceSystemId: updatedBatch.source_system_id,
        hospitalId: updatedBatch.hospital_id,
        batchId: updatedBatch.batch_id,
        expectedItemCount: updatedBatch.expected_count,
        receivedItemCount: updatedBatch.received_count,
        batchStatus: updatedBatch.status,
        ingestedAt,
      })

      const projectedEffects = complete
        ? this.#projectBatchRecordsToFhir(input.context, parsedBody.batchId)
        : []

      return {
        data: {
          batch: batchSummary,
          identityCandidate,
          acceptedRecordCount: normalizedRecords.length,
          visibleInClinicalLedger: complete && assignedPatientId !== null,
        },
        effects: [
          {
            kind: existingBatch ? 'updated' : 'created',
            reference: `LocalIngestionBatch/${parsedBody.batchId}`,
            versionId: String(updatedBatch.received_count),
          },
          {
            kind: existingQuarantine ? 'updated' : 'created',
            reference: `IdentityQuarantine/${identityCandidate.candidateId}`,
            versionId: '1',
          },
          ...projectedEffects,
        ],
      }
    })
  }

  listQuarantineCandidates(
    context: ActorContext,
    rawQuery: ListIdentityQuarantineQuery = {},
  ): ListIdentityQuarantineResponse {
    const query = listIdentityQuarantineQuerySchema.parse(rawQuery)
    try {
      assertRole(context, QUARANTINE_ALLOWED_ROLES)

      const rows = this.#dsap.listLocalIngestionQuarantines(context, {
        batchId: query.batchId,
        resolutionStatus: query.resolutionStatus,
        sourceSystemId: query.sourceSystemId,
      })
      const pendingTotal = this.#dsap.countPendingLocalIngestionQuarantines(context)

      const items = rows.map(mapQuarantineRow)
      const response = listIdentityQuarantineResponseSchema.parse({
        items,
        totalCount: items.length,
        pendingCount: pendingTotal,
      })

      this.#commands.auditRead(context, 'identity-quarantine.list', query, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'identity-quarantine.list', query, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  confirmMerge(input: {
    context: ActorContext
    candidateId: string
    body: ConfirmIdentityQuarantineMergeBody
    idempotencyKey: string
  }): ConfirmIdentityQuarantineMergeResponse {
    const parsedBody = confirmIdentityQuarantineMergeBodySchema.parse(input.body)
    return this.#commands.execute({
      authorize: () => assertRole(input.context, QUARANTINE_ALLOWED_ROLES),
      context: input.context,
      dataSchema: confirmIdentityQuarantineMergeResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: { candidateId: input.candidateId, ...parsedBody },
      operation: 'identity-quarantine.confirm-merge',
    }, () => {
      const row = this.#dsap.findLocalIngestionQuarantineById(input.context, input.candidateId)
      if (!row) {
        throw new LocalSourceIngestionError(
          'IDENTITY_QUARANTINE_NOT_FOUND',
          `Identity quarantine candidate ${input.candidateId} was not found`,
          404,
        )
      }
      if (row.resolution_status === 'confirmed-merged' || row.resolution_status === 'rejected-distinct') {
        throw new LocalSourceIngestionError(
          'IDENTITY_QUARANTINE_ALREADY_RESOLVED',
          `Identity quarantine candidate ${input.candidateId} was already resolved as ${row.resolution_status}`,
          409,
        )
      }
      if (row.resolution_status === 'auto-matched') {
        throw new LocalSourceIngestionError(
          'IDENTITY_QUARANTINE_ALREADY_AUTO_MATCHED',
          `Identity quarantine candidate ${input.candidateId} was already auto-matched`,
          409,
        )
      }

      const resolvedAt = this.#outpatient.virtualTime(input.context)
      const payload = localIngestionPatientRefSchema.parse(JSON.parse(row.patient_payload_json))

      if (parsedBody.decision === 'confirm-merge') {
        const targetPatientId = parsedBody.targetPatientId ?? row.target_patient_id
        if (!targetPatientId) {
          throw new LocalSourceIngestionError(
            'MISSING_TARGET_PATIENT_ID',
            'targetPatientId is required when confirming an identity quarantine merge',
            400,
          )
        }

        let patientResource: unknown
        try {
          patientResource = this.#fhir.read(input.context, 'Patient', targetPatientId)
        } catch (error) {
          if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
            throw new LocalSourceIngestionError(
              'TARGET_PATIENT_NOT_FOUND',
              `Target patient ${targetPatientId} was not found`,
              404,
            )
          }
          throw error
        }

        const demographics = extractPatientDemographics(patientResource)
        if (demographics.birthDate !== null && demographics.birthDate !== payload.birthDate) {
          throw new LocalSourceIngestionError(
            'BIRTH_DATE_MISMATCH_MERGE_FORBIDDEN',
            `Cannot merge ${row.candidate_id}: birthDate ${payload.birthDate} conflicts with target patient ${targetPatientId} (${demographics.birthDate})`,
            422,
          )
        }
        if (
          demographics.nationalId !== null
          && demographics.nationalId.trim().toUpperCase() !== payload.nationalId.trim().toUpperCase()
        ) {
          throw new LocalSourceIngestionError(
            'NATIONAL_ID_MISMATCH_MERGE_FORBIDDEN',
            `Cannot merge ${row.candidate_id}: nationalId conflicts with target patient ${targetPatientId}`,
            422,
          )
        }

        this.#dsap.confirmLocalIngestionQuarantineMerge(input.context, {
          candidateId: input.candidateId,
          note: parsedBody.auditNote,
          resolvedAt,
          resolvedByActorId: input.context.actorId,
          resolvedByPractitionerId: input.context.practitionerId ?? null,
          targetPatientId,
        })

        const records = this.#dsap.listLocalIngestionRecordsByCandidate(input.context, input.candidateId)
        for (const rec of records) {
          const parsedObs = fhirResourceSchema.parse(JSON.parse(rec.fhir_observation_json))
          const updatedObs = {
            ...parsedObs,
            subject: { reference: `Patient/${targetPatientId}` },
          }
          this.#dsap.updateLocalIngestionRecordPatientAndObservation(
            input.context,
            rec.ingestion_record_id,
            targetPatientId,
            JSON.stringify(updatedObs),
          )
        }

        const completeBatchIds = this.#dsap.listCompleteBatchIdsForCandidate(input.context, input.candidateId)
        const projectedEffects = completeBatchIds.flatMap(batchId => (
          this.#projectBatchRecordsToFhir(input.context, batchId, { candidateId: input.candidateId })
        ))

        const updatedRow = this.#dsap.findLocalIngestionQuarantineById(input.context, input.candidateId)
        if (updatedRow === undefined) {
          throw new Error(`Expected updated identity quarantine candidate ${input.candidateId}`)
        }
        const releasedCount = this.#dsap.countReleasedRecordsForCandidate(input.context, input.candidateId)

        return {
          data: {
            candidate: mapQuarantineRow(updatedRow),
            releasedObservationCount: releasedCount,
          },
          effects: [
            {
              kind: 'updated',
              reference: `IdentityQuarantine/${input.candidateId}`,
              versionId: '2',
            },
            ...projectedEffects,
          ],
        }
      }

      this.#dsap.rejectLocalIngestionQuarantineDistinct(input.context, {
        candidateId: input.candidateId,
        note: parsedBody.auditNote,
        resolvedAt,
        resolvedByActorId: input.context.actorId,
        resolvedByPractitionerId: input.context.practitionerId ?? null,
      })
      this.#dsap.clearLocalIngestionRecordPatientByCandidate(input.context, input.candidateId)

      const updatedRow = this.#dsap.findLocalIngestionQuarantineById(input.context, input.candidateId)
      if (updatedRow === undefined) {
        throw new Error(`Expected updated identity quarantine candidate ${input.candidateId}`)
      }

      return {
        data: {
          candidate: mapQuarantineRow(updatedRow),
          releasedObservationCount: 0,
        },
        effects: [
          {
            kind: 'updated',
            reference: `IdentityQuarantine/${input.candidateId}`,
            versionId: '2',
          },
        ],
      }
    })
  }

  #loadLocalPatientIndex(context: RepositoryContext): LocalPatientIndexEntry[] {
    const linkedRows = this.#dsap.listLinkedExternalPatientIds(context)

    const linksByPatient = new Map<string, Array<{ sourceSystemId: string; externalPatientId: string }>>()
    for (const link of linkedRows) {
      const list = linksByPatient.get(link.target_patient_id)
      const entry = {
        sourceSystemId: link.source_system_id,
        externalPatientId: link.external_patient_id,
      }
      if (list) list.push(entry)
      else linksByPatient.set(link.target_patient_id, [entry])
    }

    const entries: LocalPatientIndexEntry[] = []
    if (this.#readPort !== undefined) {
      for (const row of this.#readPort.listActivePatientRecords(context)) {
        const demographics = extractPatientDemographics(JSON.parse(row.content_json))
        if (!demographics.fullName || !demographics.birthDate) continue
        entries.push({
          localPatientId: row.id,
          fullName: demographics.fullName,
          birthDate: demographics.birthDate,
          nationalId: demographics.nationalId,
          phone: demographics.phone,
          linkedExternalIds: linksByPatient.get(row.id) ?? [],
        })
      }
      return entries
    }

    for (const patient of this.#fhir.listActiveByType(context, 'Patient')) {
      const demographics = extractPatientDemographics(patient)
      if (!demographics.fullName || !demographics.birthDate) continue
      entries.push({
        localPatientId: patient.id,
        fullName: demographics.fullName,
        birthDate: demographics.birthDate,
        nationalId: demographics.nationalId,
        phone: demographics.phone,
        linkedExternalIds: linksByPatient.get(patient.id) ?? [],
      })
    }
    return entries
  }

  #hasFhirResource(context: RepositoryContext, resourceType: string, resourceId: string): boolean {
    try {
      this.#fhir.read(context, resourceType, resourceId)
      return true
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') return false
      throw error
    }
  }

  #projectBatchRecordsToFhir(
    context: RepositoryContext,
    batchId: string,
    options?: { candidateId?: string },
  ): Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> {
    const rows = this.#dsap.listProjectableIngestionRecords(context, batchId, options?.candidateId)

    const effects: Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> = []
    for (const row of rows) {
      const parsedObs = fhirResourceSchema.parse(JSON.parse(row.fhir_observation_json))
      const parsedProv = fhirResourceSchema.parse(JSON.parse(row.provenance_json))
      if (this.#hasFhirResource(context, 'Provenance', parsedProv.id)) {
        continue
      }

      const rawBasedOn = parsedObs['basedOn']
      const sanitizedBasedOn = Array.isArray(rawBasedOn)
        ? z.array(basedOnEntrySchema).parse(rawBasedOn).map(entry => {
            if (typeof entry.reference === 'string' && entry.reference.startsWith('ServiceRequest/')) {
              const srId = entry.reference.slice('ServiceRequest/'.length)
              if (!this.#hasFhirResource(context, 'ServiceRequest', srId)) {
                return {
                  display: srId,
                  identifier: {
                    system: `urn:clinmesh:local-source:${row.source_system_id}:order`,
                    value: srId,
                  },
                }
              }
            }
            return entry
          })
        : undefined

      const obsForFhir = fhirResourceSchema.parse({
        ...parsedObs,
        subject: { reference: `Patient/${row.patient_id}` },
        ...(sanitizedBasedOn !== undefined ? { basedOn: sanitizedBasedOn } : {}),
      })

      let existingObsVersion: string | undefined
      try {
        existingObsVersion = this.#fhir.read(context, 'Observation', obsForFhir.id).meta?.versionId
      } catch (error) {
        if (!(error instanceof FhirRepositoryError && error.code === 'NOT_FOUND')) throw error
      }

      const committedObs = existingObsVersion === undefined
        ? this.#fhir.create(context, obsForFhir)
        : this.#fhir.update(context, obsForFhir, existingObsVersion)
      const committedVersionId = committedObs.meta?.versionId ?? '1'
      if (parsedObs.meta?.versionId !== committedVersionId) {
        const alignedObs = {
          ...obsForFhir,
          meta: {
            ...obsForFhir.meta,
            versionId: committedVersionId,
          },
        }
        this.#dsap.updateLocalIngestionRecordObservationJson(
          context,
          row.ingestion_record_id,
          JSON.stringify(alignedObs),
        )
      }
      effects.push({
        kind: existingObsVersion === undefined ? 'created' : 'updated',
        reference: `Observation/${committedObs.id}`,
        versionId: committedVersionId,
      })

      const committedProv = this.#fhir.createImmutable(context, parsedProv)
      effects.push({
        kind: 'created',
        reference: `Provenance/${committedProv.id}`,
        versionId: committedProv.meta?.versionId ?? '1',
      })
    }
    return effects
  }
}
