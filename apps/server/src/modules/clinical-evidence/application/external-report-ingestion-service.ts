import { createHash } from 'node:crypto'
import {
  DEFAULT_EXTERNAL_REPORT_LIST_LIMIT,
  externalReportReceiptSchema,
  ingestExternalReportInputSchema,
  ingestExternalReportResponseSchema,
  listExternalReportReceiptsQuerySchema,
  listExternalReportReceiptsResponseSchema,
  type ExternalReportCategory,
  type ExternalReportReceipt,
  type IngestExternalReportInput,
  type IngestExternalReportResponse,
  type ListExternalReportReceiptsQuery,
  type ListExternalReportReceiptsResponse,
} from '@clinmesh/contracts/external-reports'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  DEFAULT_LOCAL_INGESTION_HOSPITAL_ID,
  DEFAULT_PATIENT_MATCH_CONFIDENCE_THRESHOLD,
  type PatientIdentityCandidate,
} from '@clinmesh/contracts/local-source-ingestion'
import type { DiagnosticReportFeedEnvelope } from '@clinmesh/contracts/narrow-ports'
import {
  matchSourcePatientIdentity,
  type LocalPatientIndexEntry,
} from '@clinmesh/core/local-source-ingestion'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  FhirRepositoryError,
  resolveActorKind,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandEffect,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'
import {
  ExternalReportIdempotencyConflictError,
  ExternalReportIngestionError,
  ExternalReportPatientUnmatchedError,
} from '../domain/errors.ts'
import {
  classifyOutOfOrderArrival,
  computeExternalReportContentSha256,
  expectedSystemRoleForReportCategory,
  isNonIngestedReportStatus,
  isOrphanQueueEligible,
  resolveExternalReportSourceRevision,
} from '../domain/external-report-rules.ts'
import {
  ClinicalEvidenceRepository,
  type ExternalReportReceiptDbRow,
} from '../infra/clinical-evidence-repository.ts'
import {
  CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK,
  type DsapOutpatientContext,
} from '../ports.ts'
import type { LocalSourceIngestionReadPort } from './local-source-ingestion-service.ts'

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

const subjectRefSchema = z.object({
  status: z.string().optional(),
  subject: z.object({
    reference: z.string().optional(),
  }).loose().optional(),
}).loose()

const documentReferenceOwnershipSchema = z.object({
  identifier: z.array(z.object({
    system: z.string().optional(),
    value: z.string().optional(),
  }).loose()).optional(),
  subject: z.object({
    reference: z.string().optional(),
  }).loose().optional(),
}).loose()

export const FHIR_ATTACHMENT_SHA256_EXTENSION_URL =
  'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/attachment-sha256'

const SOURCE_PATIENT_IDENTIFIER_SYSTEM_PREFIX = 'urn:clinmesh:source-patient:'
const LIST_ALLOWED_ROLES = new Set(['administrator', 'outpatient-doctor', 'inpatient-doctor'])
const INVALID_ENCOUNTER_STATUSES = new Set(['entered-in-error', 'cancelled'])

type ExternalPatientLookupResult =
  | { readonly status: 'matched'; readonly patientId: string }
  | { readonly status: 'unmatched' }
  | {
      readonly status: 'ambiguous'
      readonly reason:
        | 'multiple-source-bindings'
        | 'multiple-identifier-matches'
        | 'binding-identifier-conflict'
    }

function isRegisteredIdentifierSystemUri(rawSystem: string): boolean {
  const lower = rawSystem.trim().toLowerCase()
  return lower.startsWith('urn:') || lower.startsWith('http://') || lower.startsWith('https://')
}

function parseQualifiedIdentifierToken(
  externalPatientId: string,
): { readonly system: string; readonly value: string } | undefined {
  const pipeIndex = externalPatientId.indexOf('|')
  if (pipeIndex <= 0) return undefined
  const system = externalPatientId.slice(0, pipeIndex).trim()
  const value = externalPatientId.slice(pipeIndex + 1).trim()
  if (system.length === 0 || value.length === 0) return undefined
  if (!isRegisteredIdentifierSystemUri(system)) return undefined
  return { system, value }
}

function normalizeSlug(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleaned.length === 0) return 'external-source'
  if (cleaned.length === 1) return `src-${cleaned}`
  const trimmed = cleaned.slice(0, 64).replace(/-+$/g, '')
  return trimmed.length >= 2 ? trimmed : `src-${cleaned[0]!}`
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

function mapReceiptRow(row: ExternalReportReceiptDbRow, claimed: readonly string[] = [], current = !row.superseded): ExternalReportReceipt {
  return externalReportReceiptSchema.parse({
    receiptId: row.receipt_id,
    patientId: row.patient_id,
    ingestionChannel: row.ingestion_channel,
    sourceSystem: row.source_system,
    fillerReportNo: row.filler_report_no,
    sourceRevision: row.source_revision,
    reportStatus: row.report_status,
    diagnosticReportId: row.diagnostic_report_id,
    diagnosticReportVersion: row.diagnostic_report_version,
    placerOrderNo: row.placer_order_no,
    serviceRequestId: row.service_request_id,
    supersedesReceiptId: row.supersedes_receipt_id,
    contentSha256: row.content_sha256,
    sourceIssuedAt: row.source_issued_at,
    receivedAt: row.received_at,
    orphanQueued: current && row.report_status !== 'entered-in-error' && !claimed.includes(row.diagnostic_report_id)
      && isOrphanQueueEligible(row.ingestion_channel, row.service_request_id),
  })
}

function fhirCategoryForExternalReport(category: ExternalReportCategory): {
  readonly obsCode: string
  readonly drCode: string
  readonly drDisplay: string
  readonly defaultReportDisplay: string
} {
  switch (category) {
    case 'laboratory':
      return { obsCode: 'laboratory', drCode: 'LAB', drDisplay: 'Laboratory', defaultReportDisplay: '外部检验报告' }
    case 'imaging':
      return { obsCode: 'imaging', drCode: 'RAD', drDisplay: 'Radiology', defaultReportDisplay: '外部影像报告' }
    case 'pathology':
      return { obsCode: 'exam', drCode: 'PAT', drDisplay: 'Pathology', defaultReportDisplay: '外部病理报告' }
    case 'examination':
      return { obsCode: 'exam', drCode: 'EXAM', drDisplay: 'Examination', defaultReportDisplay: '外部检查报告' }
  }
}

export interface ExternalReportIngestionServiceOptions {
  readonly accessJudgment?: AccessJudgmentPort | undefined
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly outpatientContext: DsapOutpatientContext
  readonly readPort?: LocalSourceIngestionReadPort | undefined
}

/**
 * Implements `evidence.external-report.ingest` and `evidence.external-report.list`:
 * - Writes report content as FHIR R5 `DiagnosticReport` + `Observation` (and optional `DocumentReference`)
 * - Tracks linear, non-branching revision chains in `external_report_receipt` without overwriting v1
 * - Enforces `(ingestion_channel, source_system, filler_report_no, source_revision)` idempotency & conflict detection
 * - Audits out-of-order late arrivals and acknowledges them so inbound feed cursors advance normally
 * - Isolates unmatched patient demographics via existing `local_ingestion_quarantine`
 * - Routes unlinked reports to the orphan queue strictly for `diagnostic-report-feed`
 */
export class ExternalReportIngestionService {
  #tracking: import('../ports.ts').ExternalOrderTracking | undefined
  #claims: import('../ports.ts').OrphanClaims | undefined

  registerOrphanClaims(reader: import('../ports.ts').OrphanClaims) {
    this.#claims = reader
    return () => { this.#claims = undefined }
  }

  orphanReceipt(actor: ActorContext, patientId: string, receiptId: string) {
    const [row] = this.#evidence.listExternalReportReceipts(actor, {
      patientId, receiptId, orphanOnly: true, claimed: this.#claims?.reportIds(actor, patientId) ?? [],
    })
    return row && mapReceiptRow(row)
  }

  reconcileOrder(actor: ActorContext, patient: string, no: string) {
    const request = this.#tracking?.resolve(actor, patient, no)
    if (!request) return
    for (const row of this.#evidence.attachUnclaimedReports(actor, patient, no, request, this.#claims?.reportIds(actor, patient) ?? [])) {
      this.#tracking?.publish(actor, mapReceiptRow(row))
    }
  }

  registerOrderTracking(tracking: import('../ports.ts').ExternalOrderTracking) {
    this.#tracking = tracking
    return () => { this.#tracking = undefined }
  }
  #accessJudgment: AccessJudgmentPort | undefined
  readonly #commands: CommandExecutor
  readonly #evidence: ClinicalEvidenceRepository
  readonly #fhir: FhirRepository
  readonly #outpatient: DsapOutpatientContext
  readonly #readPort: LocalSourceIngestionReadPort | undefined

  constructor(options: ExternalReportIngestionServiceOptions) {
    this.#accessJudgment = options.accessJudgment
    this.#commands = options.commands
    this.#evidence = new ClinicalEvidenceRepository(options.database)
    this.#fhir = options.fhir
    this.#outpatient = options.outpatientContext
    this.#readPort = options.readPort
  }

  attachAccessJudgment(accessJudgment: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = accessJudgment
  }

  ingestExternalReport(input: {
    readonly context: ActorContext
    readonly body: IngestExternalReportInput
    readonly idempotencyKey: string
  }): IngestExternalReportResponse {
    const parsed = ingestExternalReportInputSchema.parse(input.body)
    return this.#commands.execute({
      authorize: () => this.#assertIngestAuthorized(input.context, parsed.category),
      context: input.context,
      dataSchema: ingestExternalReportResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'evidence.external-report.ingest',
    }, transaction => {
      const now = this.#outpatient.virtualTime(input.context)

      // 1. `cancelled` and `unknown` never post into `external_report_receipt` or FHIR.
      if (isNonIngestedReportStatus(parsed.reportStatus)) {
        this.#commands.recordAuditEventInCurrentTransaction(
          input.context,
          'evidence.external-report.ingest.ignored-status',
          {
            fillerReportNo: parsed.fillerReportNo,
            ingestionChannel: parsed.ingestionChannel,
            reportStatus: parsed.reportStatus,
            sourceSystem: parsed.sourceSystem,
          },
          'success',
          {
            action: 'E',
            details: [
              { type: 'ingestionChannel', value: parsed.ingestionChannel },
              { type: 'sourceSystem', value: parsed.sourceSystem },
              { type: 'fillerReportNo', value: parsed.fillerReportNo },
              { type: 'reportStatus', value: parsed.reportStatus },
            ],
            entityReference: `ExternalReport/${parsed.sourceSystem}/${parsed.fillerReportNo}`,
            entityRole: 'ignored-status',
          },
        )
        return {
          data: {
            outcome: 'ignored-status',
            ingested: false,
            acknowledged: true,
            receipt: null,
            headReceipt: null,
            diagnosticReportId: null,
            diagnosticReportVersion: null,
            documentReferenceId: null,
            observationIds: [],
            orphanQueued: false,
            reason: `报告状态 "${parsed.reportStatus}" 不入账`,
            identityCandidate: null,
          },
          effects: [],
        }
      }

      const receiptStatus = parsed.reportStatus
      const contentSha256 = computeExternalReportContentSha256(parsed)
      const effectiveSourceRevision = resolveExternalReportSourceRevision(
        parsed.sourceRevision,
        contentSha256,
      )

      // 2. Check exact idempotency key (channel, source_system, filler_report_no, source_revision).
      const existingByIdemKey = this.#evidence.findExternalReportReceiptByIdempotencyKey(
        input.context,
        {
          fillerReportNo: parsed.fillerReportNo,
          ingestionChannel: parsed.ingestionChannel,
          sourceRevision: effectiveSourceRevision,
          sourceSystem: parsed.sourceSystem,
        },
      )
      if (existingByIdemKey !== undefined) {
        const samePayload = existingByIdemKey.content_sha256 === contentSha256
          && existingByIdemKey.report_status === receiptStatus
        if (!samePayload) {
          const shouldDeadLetter = parsed.ingestionChannel === 'diagnostic-report-feed'
          throw new ExternalReportIdempotencyConflictError(
            `外部报告幂等键冲突（channel=${parsed.ingestionChannel}, source=${parsed.sourceSystem}, fillerReportNo=${parsed.fillerReportNo}, revision=${effectiveSourceRevision}）：内容或状态与已入账回执不一致`,
            {
              deadLetterFailureKind: 'idempotency-conflict',
              existingContentSha256: existingByIdemKey.content_sha256,
              existingReceiptId: existingByIdemKey.receipt_id,
              existingReportStatus: existingByIdemKey.report_status,
              fillerReportNo: parsed.fillerReportNo,
              incomingContentSha256: contentSha256,
              incomingReportStatus: receiptStatus,
              ingestionChannel: parsed.ingestionChannel,
              shouldDeadLetter,
              sourceRevision: effectiveSourceRevision,
              sourceSystem: parsed.sourceSystem,
            },
          )
        }
        const chainReceipts = this.#evidence.listExternalReportReceiptsByReportKey(
          input.context,
          {
            fillerReportNo: parsed.fillerReportNo,
            ingestionChannel: parsed.ingestionChannel,
            sourceSystem: parsed.sourceSystem,
          },
        )
        const latestHead = chainReceipts.at(-1) ?? existingByIdemKey
        const claims = this.#claims?.reportIds(input.context, latestHead.patient_id)
        const mappedExisting = mapReceiptRow(existingByIdemKey, claims, existingByIdemKey.receipt_id === latestHead.receipt_id)
        const mappedHead = mapReceiptRow(latestHead, claims)
        return {
          data: {
            outcome: 'duplicate',
            ingested: false,
            acknowledged: true,
            receipt: mappedExisting,
            headReceipt: mappedHead,
            diagnosticReportId: mappedExisting.diagnosticReportId,
            diagnosticReportVersion: mappedExisting.diagnosticReportVersion,
            documentReferenceId: null,
            observationIds: [],
            orphanQueued: mappedExisting.orphanQueued,
            reason: '命中外部报告幂等键且内容一致，跳过重复入账',
            identityCandidate: null,
          },
          effects: [],
        }
      }

      // 3. Resolve local patient identity; demographic mismatch routes into existing identity quarantine.
      const patientResolution = this.#resolveOrQuarantinePatient(
        input.context,
        parsed,
        effectiveSourceRevision,
        now,
      )
      if (patientResolution.status === 'quarantined') {
        this.#commands.recordAuditEventInCurrentTransaction(
          input.context,
          'evidence.external-report.ingest.patient-quarantined',
          {
            candidateId: patientResolution.candidate.candidateId,
            fillerReportNo: parsed.fillerReportNo,
            ingestionChannel: parsed.ingestionChannel,
            sourceSystem: parsed.sourceSystem,
          },
          'success',
          {
            action: 'E',
            details: [
              { type: 'candidateId', value: patientResolution.candidate.candidateId },
              { type: 'decision', value: patientResolution.candidate.decision },
              { type: 'resolutionStatus', value: patientResolution.candidate.resolutionStatus },
            ],
            entityReference: `IdentityQuarantine/${patientResolution.candidate.candidateId}`,
            entityRole: 'quarantined-patient',
          },
        )
        return {
          data: {
            outcome: 'quarantined-patient-mismatch',
            ingested: false,
            acknowledged: true,
            receipt: null,
            headReceipt: null,
            diagnosticReportId: null,
            diagnosticReportVersion: null,
            documentReferenceId: null,
            observationIds: [],
            orphanQueued: false,
            reason: '患者身份不匹配，已转入既有身份隔离队列',
            identityCandidate: patientResolution.candidate,
          },
          effects: patientResolution.effects,
        }
      }
      const resolvedPatientId = patientResolution.patientId

      // 4. Validate optional ServiceRequest and Encounter references belong to the resolved patient.
      const resolvedServiceRequestId = this.#validateOptionalServiceRequest(
        input.context,
        parsed.serviceRequestId,
        resolvedPatientId,
      )
      const resolvedEncounterId = this.#validateOptionalEncounter(
        input.context,
        parsed.encounterId,
        resolvedPatientId,
      )

      // 5. Inspect existing linear revision chain for (channel, source_system, filler_report_no).
      const chainReceipts = this.#evidence.listExternalReportReceiptsByReportKey(
        input.context,
        {
          fillerReportNo: parsed.fillerReportNo,
          ingestionChannel: parsed.ingestionChannel,
          sourceSystem: parsed.sourceSystem,
        },
      )
      const head = chainReceipts.at(-1)

      if (head !== undefined) {
        if (head.patient_id !== resolvedPatientId) {
          throw new ExternalReportIngestionError(
            'EXTERNAL_REPORT_PATIENT_MISMATCH',
            `外部报告 ${parsed.sourceSystem}/${parsed.fillerReportNo} 目标患者与既有报告修订链不匹配`,
            409,
          )
        }

        const outOfOrder = classifyOutOfOrderArrival({
          explicitIncomingRevision: parsed.sourceRevision,
          head: {
            contentSha256: head.content_sha256,
            reportStatus: head.report_status,
            sourceIssuedAt: head.source_issued_at,
            sourceRevision: head.source_revision,
          },
          incomingIssuedAt: parsed.issuedAt,
          incomingStatus: receiptStatus,
          knownSourceRevisions: new Set(chainReceipts.map(row => row.source_revision)),
          supersedesSourceRevision: parsed.supersedesSourceRevision,
        })

        if (outOfOrder.stale) {
          this.#commands.recordAuditEventInCurrentTransaction(
            input.context,
            'evidence.external-report.ingest.stale-ignored',
            {
              fillerReportNo: parsed.fillerReportNo,
              headReceiptId: head.receipt_id,
              headSourceIssuedAt: head.source_issued_at,
              headSourceRevision: head.source_revision,
              incomingIssuedAt: parsed.issuedAt ?? null,
              incomingSourceRevision: effectiveSourceRevision,
              ingestionChannel: parsed.ingestionChannel,
              reason: outOfOrder.reason,
              sourceSystem: parsed.sourceSystem,
            },
            'success',
            {
              action: 'E',
              details: [
                { type: 'reason', value: outOfOrder.reason },
                { type: 'incomingSourceRevision', value: effectiveSourceRevision },
                { type: 'headSourceRevision', value: head.source_revision },
                { type: 'headReceiptId', value: head.receipt_id },
              ],
              entityReference: `DiagnosticReport/${head.diagnostic_report_id}`,
              entityRole: 'stale-revision-ignored',
            },
          )
          const mappedHead = mapReceiptRow(head, this.#claims?.reportIds(input.context, head.patient_id))
          return {
            data: {
              outcome: 'stale-ignored',
              ingested: false,
              acknowledged: true,
              receipt: null,
              headReceipt: mappedHead,
              diagnosticReportId: mappedHead.diagnosticReportId,
              diagnosticReportVersion: mappedHead.diagnosticReportVersion,
              documentReferenceId: null,
              observationIds: [],
              orphanQueued: false,
              reason: `乱序晚到报告不入链（${outOfOrder.reason}），已记审计并确认游标前进`,
              identityCandidate: null,
            },
            effects: [],
          }
        }

        if (head.report_status === 'entered-in-error' && receiptStatus !== 'entered-in-error') {
          throw new ExternalReportIngestionError(
            'EXTERNAL_REPORT_RETRACTED',
            `外部报告 ${parsed.sourceSystem}/${parsed.fillerReportNo} 已撤回作废（entered-in-error），不可被非撤回修订静默恢复`,
            409,
          )
        }
      }

      // 6. Write FHIR R5 Observation(s), optional DocumentReference, and DiagnosticReport (v1 or next version).
      const effects: CommandEffect[] = []
      const placerOrderNo = parsed.placerOrderNo ?? null
      // An established claim belongs to the revision chain. Only a new claim needs a unique order match.
      const existingClaim = head?.service_request_id
      const isFeed = parsed.ingestionChannel === 'diagnostic-report-feed'
      const matched = isFeed && !existingClaim && placerOrderNo
        ? this.#tracking?.resolve(input.context, resolvedPatientId, placerOrderNo) : undefined
      const claimed = head && this.#claims?.reportIds(input.context, resolvedPatientId).includes(head.diagnostic_report_id)
      const candidate = claimed ? null : existingClaim ?? resolvedServiceRequestId ?? matched ?? null
      const tracked = isFeed && candidate !== null
        && this.#fhir.readSourceModule(input.context, 'ServiceRequest', candidate) === 'longitudinal-care'
      const effectiveServiceRequestId = tracked && !existingClaim && candidate !== matched ? null : candidate
      const categoryMeta = fhirCategoryForExternalReport(parsed.category)

      const observationIds: string[] = []
      const externalObservationIdentifierSystem =
        `urn:clinmesh:external-report-observation:${parsed.ingestionChannel}:${parsed.sourceSystem}:${parsed.fillerReportNo}`
      for (const item of parsed.observations) {
        const obsId = `ext-obs-${uuidv7()}`
        const obsStatus = receiptStatus === 'entered-in-error' ? 'entered-in-error' : item.status
        const obsResource = fhirResourceSchema.parse({
          resourceType: 'Observation',
          id: obsId,
          ...(item.observationId === undefined
            ? {}
            : {
                identifier: [{
                  system: externalObservationIdentifierSystem,
                  value: item.observationId,
                }],
              }),
          status: obsStatus,
          category: [{
            coding: [{
              code: categoryMeta.obsCode,
              system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            }],
          }],
          code: {
            coding: [{
              code: item.code,
              display: item.display,
              system: item.codeSystem ?? (parsed.category === 'laboratory' ? 'http://loinc.org' : 'urn:clinmesh:external-report'),
            }],
            text: item.display,
          },
          subject: { reference: `Patient/${resolvedPatientId}` },
          ...(resolvedEncounterId === undefined ? {} : { encounter: { reference: `Encounter/${resolvedEncounterId}` } }),
          ...(effectiveServiceRequestId === null ? {} : { basedOn: [{ reference: `ServiceRequest/${effectiveServiceRequestId}` }] }),
          effectiveDateTime: item.effectiveAt ?? parsed.effectiveAt ?? parsed.issuedAt ?? now,
          issued: parsed.issuedAt ?? now,
          ...(item.valueQuantity === undefined
            ? {}
            : {
                valueQuantity: {
                  value: item.valueQuantity.value,
                  ...(item.valueQuantity.unit === undefined
                    ? {}
                    : { unit: item.valueQuantity.unit, code: item.valueQuantity.unit }),
                },
              }),
          ...(item.valueString === undefined ? {} : { valueString: item.valueString }),
          ...(item.valueBoolean === undefined ? {} : { valueBoolean: item.valueBoolean }),
          ...(item.valueCodeableConcept === undefined
            ? {}
            : {
                valueCodeableConcept: {
                  coding: [{
                    code: item.valueCodeableConcept.code,
                    display: item.valueCodeableConcept.display,
                    ...(item.valueCodeableConcept.system === undefined
                      ? {}
                      : { system: item.valueCodeableConcept.system }),
                  }],
                  text: item.valueCodeableConcept.display,
                },
              }),
          ...(item.interpretation === undefined
            ? {}
            : {
                interpretation: [{
                  coding: [{ code: item.interpretation }],
                  text: item.interpretation,
                }],
              }),
          ...(item.referenceRangeText === undefined
            ? {}
            : { referenceRange: [{ text: item.referenceRangeText }] }),
          ...(item.bodySite === undefined
            ? {}
            : {
                bodySite: {
                  coding: [{
                    code: item.bodySite.code,
                    display: item.bodySite.display,
                    ...(item.bodySite.system === undefined ? {} : { system: item.bodySite.system }),
                  }],
                  text: item.bodySite.display,
                },
              }),
        })
        const committedObs = this.#fhir.create(input.context, obsResource)
        observationIds.push(committedObs.id)
        effects.push({
          kind: 'created',
          reference: `Observation/${committedObs.id}`,
          versionId: committedObs.meta?.versionId ?? '1',
        })
      }

      const diagnosticReportId = head?.diagnostic_report_id ?? `ext-dr-${uuidv7()}`
      const reportChainIdentifierSystem = `urn:clinmesh:external-report:${parsed.ingestionChannel}:${parsed.sourceSystem}`

      // 写入 FHIR 资源前先校验可选 DocumentReference 的归属权，冲突时提前中止。
      let existingDoc: ReturnType<FhirRepository['tryRead']> = undefined
      let targetDocId: string | undefined = undefined
      if (parsed.documentReference !== undefined) {
        targetDocId = parsed.documentReference.documentId ?? `ext-doc-${uuidv7()}`
        existingDoc = this.#fhir.tryRead(input.context, 'DocumentReference', targetDocId)
        if (existingDoc !== undefined) {
          const parsedExistingDoc = documentReferenceOwnershipSchema.parse(existingDoc)
          if (parsedExistingDoc.subject?.reference !== `Patient/${resolvedPatientId}`) {
            throw new ExternalReportIngestionError(
              'EXTERNAL_REPORT_DOCUMENT_CONFLICT',
              `DocumentReference/${targetDocId} 不属于当前目标患者，禁止跨患者覆盖`,
              409,
            )
          }
          const belongsToCurrentReportChain = head !== undefined
            && (parsedExistingDoc.identifier?.some(
              entry => entry.system === reportChainIdentifierSystem && entry.value === parsed.fillerReportNo,
            ) ?? false)
          if (!belongsToCurrentReportChain) {
            throw new ExternalReportIngestionError(
              'EXTERNAL_REPORT_DOCUMENT_CONFLICT',
              `DocumentReference/${targetDocId} 不属于当前外部报告修订链，禁止覆盖既有文档`,
              409,
            )
          }
        }
      }

      const reportResource = fhirResourceSchema.parse({
        resourceType: 'DiagnosticReport',
        id: diagnosticReportId,
        identifier: [{
          system: reportChainIdentifierSystem,
          value: parsed.fillerReportNo,
        }],
        status: receiptStatus,
        category: [{
          coding: [{
            code: categoryMeta.drCode,
            display: categoryMeta.drDisplay,
            system: 'http://terminology.hl7.org/CodeSystem/v2-0074',
          }],
        }],
        code: parsed.reportCode === undefined
          ? {
              coding: [{
                code: `${parsed.category}-report`,
                display: categoryMeta.defaultReportDisplay,
                system: 'urn:clinmesh:external-report',
              }],
              text: categoryMeta.defaultReportDisplay,
            }
          : {
              coding: [{
                code: parsed.reportCode.code,
                display: parsed.reportCode.display,
                system: parsed.reportCode.system ?? 'urn:clinmesh:external-report',
              }],
              text: parsed.reportCode.display,
            },
        subject: { reference: `Patient/${resolvedPatientId}` },
        ...(resolvedEncounterId === undefined ? {} : { encounter: { reference: `Encounter/${resolvedEncounterId}` } }),
        ...(effectiveServiceRequestId === null ? {} : { basedOn: [{ reference: `ServiceRequest/${effectiveServiceRequestId}` }] }),
        effectiveDateTime: parsed.effectiveAt ?? parsed.issuedAt ?? now,
        issued: parsed.issuedAt ?? now,
        ...(observationIds.length > 0
          ? { result: observationIds.map(id => ({ reference: `Observation/${id}` })) }
          : {}),
        ...(parsed.conclusionText === undefined ? {} : { conclusion: parsed.conclusionText }),
      })

      const committedReport = head === undefined
        ? this.#fhir.create(input.context, reportResource)
        : this.#fhir.update(input.context, reportResource, String(head.diagnostic_report_version))
      const diagnosticReportVersion = Number.parseInt(committedReport.meta?.versionId ?? '1', 10)
      effects.push({
        kind: head === undefined ? 'created' : 'updated',
        reference: `DiagnosticReport/${committedReport.id}`,
        versionId: String(diagnosticReportVersion),
      })

      let documentReferenceId: string | null = null
      if (parsed.documentReference !== undefined && targetDocId !== undefined) {
        // FHIR R5 规定 Attachment.hash 为 SHA-1（20 字节）Base64；SHA-256 摘要须存于独立扩展，不得混填标准 hash 字段。
        const docResource = fhirResourceSchema.parse({
          resourceType: 'DocumentReference',
          id: targetDocId,
          identifier: [{
            system: reportChainIdentifierSystem,
            value: parsed.fillerReportNo,
          }],
          status: receiptStatus === 'entered-in-error' ? 'entered-in-error' : 'current',
          subject: { reference: `Patient/${resolvedPatientId}` },
          ...(resolvedEncounterId === undefined ? {} : { context: [{ reference: `Encounter/${resolvedEncounterId}` }] }),
          date: parsed.documentReference.createdAt ?? parsed.issuedAt ?? now,
          description: parsed.documentReference.description ?? parsed.documentReference.title,
          content: [{
            attachment: {
              contentType: parsed.documentReference.contentType,
              title: parsed.documentReference.title,
              ...(parsed.documentReference.url === undefined ? {} : { url: parsed.documentReference.url }),
              ...(parsed.documentReference.size === undefined ? {} : { size: parsed.documentReference.size }),
              ...(parsed.documentReference.hashSha256 === undefined
                ? {}
                : {
                    extension: [{
                      url: FHIR_ATTACHMENT_SHA256_EXTENSION_URL,
                      valueString: parsed.documentReference.hashSha256.toLowerCase(),
                    }],
                  }),
            },
          }],
        })
        const committedDoc = existingDoc === undefined
          ? this.#fhir.create(input.context, docResource)
          : this.#fhir.update(input.context, docResource, existingDoc.meta?.versionId ?? '1')
        documentReferenceId = committedDoc.id
        effects.push({
          kind: existingDoc === undefined ? 'created' : 'updated',
          reference: `DocumentReference/${committedDoc.id}`,
          versionId: committedDoc.meta?.versionId ?? '1',
        })
      }

      const receiptId = uuidv7()
      this.#evidence.insertExternalReportReceipt(input.context, {
        placerOrderNo,
        contentSha256,
        diagnosticReportId: committedReport.id,
        diagnosticReportVersion,
        fillerReportNo: parsed.fillerReportNo,
        ingestionChannel: parsed.ingestionChannel,
        patientId: resolvedPatientId,
        receiptId,
        receivedAt: now,
        reportStatus: receiptStatus,
        serviceRequestId: effectiveServiceRequestId,
        sourceIssuedAt: parsed.issuedAt ?? null,
        sourceRevision: effectiveSourceRevision,
        sourceSystem: parsed.sourceSystem,
        supersedesReceiptId: head?.receipt_id ?? null,
      })

      const receipt = externalReportReceiptSchema.parse({
        placerOrderNo,
        receiptId,
        patientId: resolvedPatientId,
        ingestionChannel: parsed.ingestionChannel,
        sourceSystem: parsed.sourceSystem,
        fillerReportNo: parsed.fillerReportNo,
        sourceRevision: effectiveSourceRevision,
        reportStatus: receiptStatus,
        diagnosticReportId: committedReport.id,
        diagnosticReportVersion,
        serviceRequestId: effectiveServiceRequestId,
        supersedesReceiptId: head?.receipt_id ?? null,
        contentSha256,
        sourceIssuedAt: parsed.issuedAt ?? null,
        receivedAt: now,
        orphanQueued: !claimed && receiptStatus !== 'entered-in-error' && isOrphanQueueEligible(parsed.ingestionChannel, effectiveServiceRequestId),
      })

      if (tracked && effectiveServiceRequestId && this.#tracking) effects.push(...this.#tracking.publish(input.context, receipt))
      if (claimed && this.#claims) effects.push(...this.#claims.publish(input.context, receipt))
      effects.push({
        kind: 'created',
        reference: `ExternalReportReceipt/${receiptId}`,
        versionId: String(diagnosticReportVersion),
      })

      const outcome = head === undefined ? 'created' : 'superseded'
      transaction.publishHook(CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK, {
        context: input.context,
        patientId: resolvedPatientId,
        diagnosticReportId: committedReport.id,
        diagnosticReportVersion,
        receiptId,
        category: parsed.category,
        outcome,
        recordedAt: now,
      })

      return {
        data: {
          outcome,
          ingested: true,
          acknowledged: true,
          receipt,
          headReceipt: head === undefined ? null : mapReceiptRow(head, [], false),
          diagnosticReportId: committedReport.id,
          diagnosticReportVersion,
          documentReferenceId,
          observationIds,
          orphanQueued: receipt.orphanQueued,
          reason: null,
          identityCandidate: null,
        },
        effects,
      }
    })
  }

  /**
   * Typed inbound adapter entry point bridging W2-10 `DiagnosticReportFeedEnvelope`
   * directly into `evidence.external-report.ingest` for W2-11 kernel inbound pipeline wiring.
   */
  ingestFromDiagnosticReportFeed(input: {
    readonly context: ActorContext
    readonly envelope: DiagnosticReportFeedEnvelope
    readonly idempotencyKey?: string | undefined
  }): IngestExternalReportResponse {
    if (input.envelope.eventKind !== 'event') {
      throw new ExternalReportIngestionError(
        'INVALID_FEED_ENVELOPE',
        `Expected diagnostic-report-feed event envelope, received "${input.envelope.eventKind}"`,
        400,
      )
    }
    const { payload, revision } = input.envelope
    if (revision?.action === 'retract' && payload.reportStatus !== 'entered-in-error') {
      throw new ExternalReportIngestionError(
        'EXTERNAL_REPORT_REVISION_ACTION_MISMATCH',
        '诊断报告修订动作 "retract" 必须与 reportStatus="entered-in-error" 一致',
        400,
      )
    }
    if (revision?.action === 'cancel' && payload.reportStatus !== 'cancelled') {
      throw new ExternalReportIngestionError(
        'EXTERNAL_REPORT_REVISION_ACTION_MISMATCH',
        '诊断报告修订动作 "cancel" 必须与 reportStatus="cancelled" 一致',
        400,
      )
    }
    if (payload.reportStatus === 'entered-in-error' && revision?.action !== undefined && revision.action !== 'retract') {
      throw new ExternalReportIngestionError(
        'EXTERNAL_REPORT_REVISION_ACTION_MISMATCH',
        'reportStatus="entered-in-error" 必须匹配修订动作 "retract"',
        400,
      )
    }
    if (payload.reportStatus === 'cancelled' && revision?.action !== undefined && revision.action !== 'cancel') {
      throw new ExternalReportIngestionError(
        'EXTERNAL_REPORT_REVISION_ACTION_MISMATCH',
        'reportStatus="cancelled" 必须匹配修订动作 "cancel"',
        400,
      )
    }

    const resolvedFeedEncounterId = payload.externalEncounterId === undefined
      ? undefined
      : this.#tryResolveFeedEncounterId(
          input.context,
          payload.sourceSystem,
          payload.externalPatientId,
          payload.externalEncounterId,
        )

    const body: IngestExternalReportInput = ingestExternalReportInputSchema.parse({
      category: payload.category,
      ...(payload.conclusionText === undefined ? {} : { conclusionText: payload.conclusionText }),
      ...(resolvedFeedEncounterId === undefined ? {} : { encounterId: resolvedFeedEncounterId }),
      externalPatientId: payload.externalPatientId,
      fillerReportNo: payload.fillerReportNo,
      ingestionChannel: 'diagnostic-report-feed',
      ...(payload.issuedAt ?? revision?.sourceIssuedAt
        ? { issuedAt: payload.issuedAt ?? revision?.sourceIssuedAt }
        : {}),
      observations: payload.observations.map(item => ({
        code: item.code,
        ...(item.codeSystem === undefined ? {} : { codeSystem: item.codeSystem }),
        display: item.display,
        ...(item.interpretation === undefined ? {} : { interpretation: item.interpretation }),
        ...(item.observationId === undefined ? {} : { observationId: item.observationId }),
        ...(item.referenceRangeText === undefined ? {} : { referenceRangeText: item.referenceRangeText }),
        status: item.status,
        ...(item.valueQuantity === undefined ? {} : { valueQuantity: item.valueQuantity }),
        ...(item.valueString === undefined ? {} : { valueString: item.valueString }),
      })),
      ...(payload.placerOrderNo === undefined ? {} : { placerOrderNo: payload.placerOrderNo }),
      reportStatus: payload.reportStatus,
      ...(payload.serviceRequestId === undefined ? {} : { serviceRequestId: payload.serviceRequestId }),
      ...(payload.sourceRevision ?? revision?.sourceRevision
        ? { sourceRevision: payload.sourceRevision ?? revision?.sourceRevision }
        : {}),
      sourceSystem: payload.sourceSystem,
      ...(payload.supersedesSourceRevision ?? revision?.supersedesSourceRevision
        ? { supersedesSourceRevision: payload.supersedesSourceRevision ?? revision?.supersedesSourceRevision }
        : {}),
    })

    const contentSha256 = computeExternalReportContentSha256(body)
    const effectiveRevision = resolveExternalReportSourceRevision(body.sourceRevision, contentSha256)
    const idempotencyKey = input.idempotencyKey
      ?? `feed:${body.sourceSystem}:${body.fillerReportNo}:${effectiveRevision}:${contentSha256}`

    return this.ingestExternalReport({
      body,
      context: input.context,
      idempotencyKey,
    })
  }

  listExternalReportReceipts(
    context: ActorContext,
    rawQuery: ListExternalReportReceiptsQuery = {},
  ): ListExternalReportReceiptsResponse {
    const query = listExternalReportReceiptsQuerySchema.parse(rawQuery)
    try {
      if (!LIST_ALLOWED_ROLES.has(context.roleCode)) {
        throw new ExternalReportIngestionError(
          'ROLE_NOT_ALLOWED',
          `Role "${context.roleCode}" cannot query external report receipts`,
          403,
        )
      }
      const isAdministrator = context.roleCode === 'administrator'
      if (!isAdministrator && query.patientId === undefined) {
        throw new ExternalReportIngestionError(
          'PATIENT_SCOPE_REQUIRED',
          '非管理员查询外部报告回执必须指定 patientId',
          403,
        )
      }
      if (!isAdministrator && query.patientId !== undefined) {
        if (this.#accessJudgment === undefined) {
          throw new ExternalReportIngestionError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝查询外部报告回执', 403)
        }
        this.#accessJudgment.assertPatientRead(context, query.patientId)
      }
      const limit = query.limit ?? DEFAULT_EXTERNAL_REPORT_LIST_LIMIT
      const offset = query.offset ?? 0
      const patientId = isAdministrator ? undefined : query.patientId
      const claimed = this.#claims?.reportIds(context, patientId) ?? []
      const rows = this.#evidence.listExternalReportReceipts(context, { ...query, claimed, limit, offset })
      const totalCount = this.#evidence.countExternalReportReceipts(context, { ...query, claimed })
      const orphanCount = this.#evidence.countExternalReportReceipts(context, { orphanOnly: true, patientId, claimed })
      const response = listExternalReportReceiptsResponseSchema.parse({
        items: rows.map(row => mapReceiptRow(row, claimed)),
        orphanCount,
        totalCount,
      })
      this.#commands.auditRead(context, 'evidence.external-report.list', query, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'evidence.external-report.list', query, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  #assertIngestAuthorized(context: ActorContext, category: ExternalReportCategory): void {
    const actorKind = resolveActorKind(context)
    if (actorKind === 'system') {
      const requiredRole = expectedSystemRoleForReportCategory(category)
      if (context.roleCode !== requiredRole) {
        throw new ExternalReportIngestionError(
          'ROLE_NOT_ALLOWED',
          `报告类别 "${category}" 必须由系统主体 "${requiredRole}" 入账，当前主体角色为 "${context.roleCode}"`,
          403,
        )
      }
      return
    }
    if (actorKind === 'human') {
      if (context.roleCode !== 'administrator') {
        throw new ExternalReportIngestionError(
          'ROLE_NOT_ALLOWED',
          `Role "${context.roleCode}" is not allowed to ingest external reports`,
          403,
        )
      }
      return
    }
    throw new ExternalReportIngestionError(
      'OPERATION_IDENTITY_NOT_ALLOWED',
      'Agent identity cannot execute evidence.external-report.ingest directly',
      403,
    )
  }

  #resolveOrQuarantinePatient(
    context: ActorContext,
    input: IngestExternalReportInput,
    effectiveSourceRevision: string,
    now: string,
  ):
    | { readonly status: 'matched'; readonly patientId: string }
    | {
        readonly status: 'quarantined'
        readonly candidate: PatientIdentityCandidate
        readonly effects: CommandEffect[]
      } {
    if (input.patientRef !== undefined) {
      const localPatients = this.#loadLocalPatientIndex(context)
      const slugSourceSystem = normalizeSlug(input.sourceSystem)
      const batchHash = createHash('sha256')
        .update([
          input.ingestionChannel,
          slugSourceSystem,
          input.fillerReportNo,
          effectiveSourceRevision,
        ].join('\0'))
        .digest('hex')
        .slice(0, 48)
      const batchId = `ext-rpt-${batchHash}`
      const candidateId = uuidv7()
      const matched = matchSourcePatientIdentity({
        batchId,
        candidateId,
        confidenceThreshold: DEFAULT_PATIENT_MATCH_CONFIDENCE_THRESHOLD,
        localPatients,
        patientPayload: input.patientRef,
        sourceSystemId: slugSourceSystem,
      })

      const externalResolution = input.externalPatientId === undefined
        ? undefined
        : this.#resolveLocalPatientByExternalId(context, input.sourceSystem, input.externalPatientId)
      const externalResolvedId = externalResolution?.status === 'matched'
        ? externalResolution.patientId
        : undefined
      const externalAmbiguous = externalResolution?.status === 'ambiguous'
      const explicitPatientMismatch = (
        input.patientId !== undefined
        && (
          !this.#fhir.exists(context, 'Patient', input.patientId)
          || (matched.matchedLocalPatientId !== null && input.patientId !== matched.matchedLocalPatientId)
        )
      ) || externalAmbiguous || (
        externalResolvedId !== undefined
        && matched.matchedLocalPatientId !== null
        && externalResolvedId !== matched.matchedLocalPatientId
      )

      if (
        matched.resolutionStatus === 'auto-matched'
        && matched.matchedLocalPatientId !== null
        && !explicitPatientMismatch
      ) {
        return { status: 'matched', patientId: matched.matchedLocalPatientId }
      }

      const extraReasons: string[] = []
      if (externalAmbiguous) extraReasons.push('ambiguous-external-patient-id')
      else if (explicitPatientMismatch) extraReasons.push('explicit-patient-id-conflict')
      const quarantineCandidate: PatientIdentityCandidate = explicitPatientMismatch
        ? {
            ...matched,
            decision: 'quarantined',
            matchedLocalPatientId: null,
            mismatchReasons: [...new Set([...matched.mismatchReasons, ...extraReasons])],
            resolutionStatus: 'pending-review',
          }
        : matched

      const existingBatch = this.#evidence.findLocalIngestionBatch(context, batchId)
      if (existingBatch === undefined) {
        this.#evidence.insertLocalIngestionBatch(context, {
          batchId,
          createdAt: now,
          expectedCount: 1,
          hospitalId: DEFAULT_LOCAL_INGESTION_HOSPITAL_ID,
          sourceSystemId: slugSourceSystem,
        })
      }

      const existingQuarantine = this.#evidence.findLocalIngestionQuarantineByExternalKey(
        context,
        batchId,
        slugSourceSystem,
        input.patientRef.externalPatientId,
      )
      let finalCandidate = quarantineCandidate
      const effects: CommandEffect[] = []
      if (existingQuarantine === undefined) {
        this.#evidence.insertLocalIngestionQuarantine(context, {
          batchId,
          candidateId: quarantineCandidate.candidateId,
          confidenceScore: quarantineCandidate.confidenceScore,
          createdAt: now,
          decision: quarantineCandidate.decision,
          externalPatientId: input.patientRef.externalPatientId,
          mismatchReasonsJson: JSON.stringify(quarantineCandidate.mismatchReasons),
          note: quarantineCandidate.auditNote,
          patientPayloadJson: JSON.stringify(quarantineCandidate.patientPayload),
          resolutionStatus: quarantineCandidate.resolutionStatus,
          resolvedAt: quarantineCandidate.resolvedAt,
          resolvedByActorId: quarantineCandidate.resolvedByActorId,
          resolvedByPractitionerId: null,
          sourceSystemId: slugSourceSystem,
          targetPatientId: quarantineCandidate.matchedLocalPatientId,
          threshold: quarantineCandidate.confidenceThreshold,
        })
        effects.push({
          kind: 'created',
          reference: `IdentityQuarantine/${quarantineCandidate.candidateId}`,
          versionId: '1',
        })
      } else {
        finalCandidate = {
          ...quarantineCandidate,
          candidateId: existingQuarantine.candidate_id,
        }
      }

      return {
        candidate: finalCandidate,
        effects,
        status: 'quarantined',
      }
    }

    if (input.patientId !== undefined) {
      if (!this.#fhir.exists(context, 'Patient', input.patientId)) {
        // 显式指定了不存在的本地 patientId 时绝不静默跌落到 externalPatientId 匹配的其他患者。
        throw new ExternalReportPatientUnmatchedError(
          `外部报告 ${input.sourceSystem}/${input.fillerReportNo} 无法匹配本地有效患者`,
          {
            deadLetterFailureKind: 'patient-unmatched',
            ...(input.externalPatientId === undefined ? {} : { externalPatientId: input.externalPatientId }),
            fillerReportNo: input.fillerReportNo,
            ingestionChannel: input.ingestionChannel,
            patientId: input.patientId,
            shouldDeadLetter: input.ingestionChannel === 'diagnostic-report-feed',
            sourceSystem: input.sourceSystem,
          },
        )
      }
      if (input.externalPatientId !== undefined) {
        const resolvedByExternal = this.#resolveLocalPatientByExternalId(
          context,
          input.sourceSystem,
          input.externalPatientId,
        )
        if (
          resolvedByExternal.status === 'ambiguous'
          || (resolvedByExternal.status === 'matched' && resolvedByExternal.patientId !== input.patientId)
        ) {
          throw new ExternalReportIngestionError(
            'EXTERNAL_REPORT_PATIENT_MISMATCH',
            `外部报告 ${input.sourceSystem}/${input.fillerReportNo} 指定的 patientId 与 externalPatientId 解析目标患者不一致或存在歧义`,
            409,
          )
        }
      }
      return { status: 'matched', patientId: input.patientId }
    }

    if (input.externalPatientId !== undefined) {
      const resolvedByExternal = this.#resolveLocalPatientByExternalId(
        context,
        input.sourceSystem,
        input.externalPatientId,
      )
      if (resolvedByExternal.status === 'matched') {
        return { status: 'matched', patientId: resolvedByExternal.patientId }
      }
      if (resolvedByExternal.status === 'ambiguous') {
        throw new ExternalReportPatientUnmatchedError(
          `外部报告 ${input.sourceSystem}/${input.fillerReportNo} 患者标识存在冲突或歧义（${resolvedByExternal.reason}），拒绝自动合并`,
          {
            deadLetterFailureKind: 'patient-unmatched',
            externalPatientId: input.externalPatientId,
            fillerReportNo: input.fillerReportNo,
            ingestionChannel: input.ingestionChannel,
            shouldDeadLetter: input.ingestionChannel === 'diagnostic-report-feed',
            sourceSystem: input.sourceSystem,
          },
        )
      }
    }

    throw new ExternalReportPatientUnmatchedError(
      `外部报告 ${input.sourceSystem}/${input.fillerReportNo} 无法匹配本地有效患者`,
      {
        deadLetterFailureKind: 'patient-unmatched',
        ...(input.externalPatientId === undefined ? {} : { externalPatientId: input.externalPatientId }),
        fillerReportNo: input.fillerReportNo,
        ingestionChannel: input.ingestionChannel,
        ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
        shouldDeadLetter: input.ingestionChannel === 'diagnostic-report-feed',
        sourceSystem: input.sourceSystem,
      },
    )
  }

  #validateOptionalServiceRequest(
    context: RepositoryContext,
    serviceRequestId: string | undefined,
    resolvedPatientId: string,
  ): string | undefined {
    if (serviceRequestId === undefined) return undefined
    let srResource: unknown
    try {
      srResource = this.#fhir.read(context, 'ServiceRequest', serviceRequestId)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
        throw new ExternalReportIngestionError(
          'SERVICE_REQUEST_NOT_FOUND',
          `ServiceRequest/${serviceRequestId} was not found`,
          404,
        )
      }
      throw error
    }
    const parsedSr = subjectRefSchema.parse(srResource)
    if (
      parsedSr.subject?.reference !== undefined
      && parsedSr.subject.reference !== `Patient/${resolvedPatientId}`
    ) {
      throw new ExternalReportIngestionError(
        'EXTERNAL_REPORT_SERVICE_REQUEST_PATIENT_MISMATCH',
        `ServiceRequest/${serviceRequestId} does not belong to Patient/${resolvedPatientId}`,
        409,
      )
    }
    return serviceRequestId
  }

  #validateOptionalEncounter(
    context: RepositoryContext,
    encounterId: string | undefined,
    resolvedPatientId: string,
  ): string | undefined {
    if (encounterId === undefined) return undefined
    let encResource: unknown
    try {
      encResource = this.#fhir.read(context, 'Encounter', encounterId)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
        throw new ExternalReportIngestionError(
          'ENCOUNTER_NOT_FOUND',
          `Encounter/${encounterId} was not found`,
          404,
        )
      }
      throw error
    }
    const parsedEnc = subjectRefSchema.parse(encResource)
    if (
      parsedEnc.subject?.reference !== undefined
      && parsedEnc.subject.reference !== `Patient/${resolvedPatientId}`
    ) {
      throw new ExternalReportIngestionError(
        'EXTERNAL_REPORT_ENCOUNTER_PATIENT_MISMATCH',
        `Encounter/${encounterId} does not belong to Patient/${resolvedPatientId}`,
        409,
      )
    }
    return encounterId
  }

  /**
   * 仅允许两类安全的命名空间内外部患者匹配，绝不将原始 `externalPatientId` 回退为本地 `Patient.id`
   * 或按无 `system` 限定的 `Patient.identifier.value` 跨体系合并：
   * 1. 来源级患者绑定：`local_ingestion_quarantine` 中同 `(sourceSystem, externalPatientId)` 的唯一有效合并/自动匹配记录；
   * 2. 显式命名空间 `(system, value)` 唯一匹配：
   *    - `externalPatientId` 显式携带注册命名空间令牌 `system|value`（如 `urn:oid:1.2.156.112605.1.1|<id>`）；
   *    - 或 `Patient.identifier` 登记了本来源专属命名空间 `urn:clinmesh:source-patient:<sourceSystem>`（或 URI 形式的 `sourceSystem`）。
   * 任何多命中或绑定与标识冲突一律返回 `ambiguous`，安全闭合隔离。
   */
  resolveFeedPatient(context: RepositoryContext, sourceSystem: string, externalPatientId: string, identifierSystem?: string) {
    if (identifierSystem && (identifierSystem.includes('|') || externalPatientId.includes('|') || !isRegisteredIdentifierSystemUri(identifierSystem))) return
    const resolved = this.#resolveLocalPatientByExternalId(context, sourceSystem, externalPatientId, identifierSystem)
    return resolved.status === 'matched' ? resolved.patientId : undefined
  }

  matchFeedPatient(context: RepositoryContext, sourceSystem: string, externalId: string) {
    return this.resolveFeedPatient(context, sourceSystem, externalId)
  }

  #resolveLocalPatientByExternalId(
    context: RepositoryContext,
    sourceSystem: string,
    externalPatientId: string,
    identifierSystem?: string,
  ): ExternalPatientLookupResult {
    const slugSourceSystem = normalizeSlug(sourceSystem)
    const linkedIds = this.#evidence
      .listLinkedPatientIdsByExternalId(context, [sourceSystem, slugSourceSystem], externalPatientId)
      .filter(patientId => this.#fhir.exists(context, 'Patient', patientId))
    if (linkedIds.length > 1) {
      return { status: 'ambiguous', reason: 'multiple-source-bindings' }
    }
    const boundPatientId = linkedIds[0]

    const qualified = identifierSystem ? { system: identifierSystem, value: externalPatientId } : parseQualifiedIdentifierToken(externalPatientId)
    let allowedSystems: ReadonlySet<string>
    let searchValue: string
    if (qualified !== undefined) {
      allowedSystems = new Set([qualified.system])
      searchValue = qualified.value
    } else {
      const sourceSystems = new Set<string>([
        `${SOURCE_PATIENT_IDENTIFIER_SYSTEM_PREFIX}${sourceSystem}`,
        `${SOURCE_PATIENT_IDENTIFIER_SYSTEM_PREFIX}${slugSourceSystem}`,
      ])
      if (isRegisteredIdentifierSystemUri(sourceSystem)) {
        sourceSystems.add(sourceSystem.trim())
      }
      allowedSystems = sourceSystems
      searchValue = externalPatientId
    }

    const candidates = this.#fhir.searchAll(
      context,
      'Patient',
      new URLSearchParams({ identifier: searchValue }),
    )
    const matchedIdentifierPatientIds: string[] = []
    for (const candidate of candidates) {
      const parsedPatient = fhirPatientContentSchema.parse(candidate)
      const exactNamespaceMatch = (parsedPatient.identifier ?? []).some(ident => {
        const identSystem = ident.system?.trim()
        const identValue = ident.value?.trim()
        return identSystem !== undefined
          && identSystem.length > 0
          && allowedSystems.has(identSystem)
          && identValue === searchValue
      })
      if (exactNamespaceMatch) {
        matchedIdentifierPatientIds.push(parsedPatient.id)
      }
    }

    const uniqueIdentifierPatientIds = [...new Set(matchedIdentifierPatientIds)]
    if (uniqueIdentifierPatientIds.length > 1) {
      return { status: 'ambiguous', reason: 'multiple-identifier-matches' }
    }
    const identifierPatientId = uniqueIdentifierPatientIds[0]
    if (identifierSystem && identifierPatientId === undefined) return { status: 'unmatched' }

    if (
      boundPatientId !== undefined
      && identifierPatientId !== undefined
      && boundPatientId !== identifierPatientId
    ) {
      return { status: 'ambiguous', reason: 'binding-identifier-conflict' }
    }
    if (boundPatientId !== undefined) {
      return { status: 'matched', patientId: boundPatientId }
    }
    if (identifierPatientId !== undefined) {
      return { status: 'matched', patientId: identifierPatientId }
    }
    return { status: 'unmatched' }
  }

  #tryResolveFeedEncounterId(
    context: RepositoryContext,
    sourceSystem: string,
    externalPatientId: string,
    externalEncounterId: string,
  ): string | undefined {
    const resolved = this.#resolveLocalPatientByExternalId(
      context,
      sourceSystem,
      externalPatientId,
    )
    if (resolved.status !== 'matched') return undefined
    const resolvedPatientId = resolved.patientId
    const encResource = this.#fhir.tryRead(context, 'Encounter', externalEncounterId)
    if (encResource === undefined) return undefined
    const parsedEnc = subjectRefSchema.parse(encResource)
    if (parsedEnc.subject?.reference !== `Patient/${resolvedPatientId}`) {
      return undefined
    }
    if (parsedEnc.status !== undefined && INVALID_ENCOUNTER_STATUSES.has(parsedEnc.status)) {
      return undefined
    }
    return encResource.id
  }

  #loadLocalPatientIndex(context: RepositoryContext): LocalPatientIndexEntry[] {
    const linkedRows = this.#evidence.listLinkedExternalPatientIds(context)
    const linksByPatient = new Map<string, Array<{ sourceSystemId: string; externalPatientId: string }>>()
    for (const link of linkedRows) {
      const list = linksByPatient.get(link.target_patient_id)
      const entry = {
        externalPatientId: link.external_patient_id,
        sourceSystemId: link.source_system_id,
      }
      if (list) list.push(entry)
      else linksByPatient.set(link.target_patient_id, [entry])
    }

    const entries: LocalPatientIndexEntry[] = []
    const rows = this.#readPort !== undefined
      ? this.#readPort.listActivePatientRecords(context)
      : this.#fhir.listActiveByType(context, 'Patient').map(p => ({
          content_json: JSON.stringify(p),
          id: p.id,
        }))

    for (const row of rows) {
      const demographics = extractPatientDemographics(JSON.parse(row.content_json))
      if (!demographics.fullName || !demographics.birthDate) continue
      entries.push({
        birthDate: demographics.birthDate,
        fullName: demographics.fullName,
        linkedExternalIds: linksByPatient.get(row.id) ?? [],
        localPatientId: row.id,
        nationalId: demographics.nationalId,
        phone: demographics.phone,
      })
    }
    return entries
  }
}
