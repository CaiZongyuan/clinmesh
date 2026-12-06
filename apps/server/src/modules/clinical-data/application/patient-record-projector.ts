import {
  buildDefaultDataUsagePolicy,
  type DataNature,
  type FieldDerivation,
} from '@clinmesh/contracts/data-policy'
import {
  clinMeshAssetManifestSchema,
  type DataClassification,
  type DeidentificationAttestation,
  type PackMediaRef,
} from '@clinmesh/contracts/data-foundation'
import {
  PATIENT_RECORD_SCHEMA_VERSION,
  clinicalTimelineEventSchema,
  patientRecordConsultationTurnSchema,
  patientRecordFieldDerivationEntrySchema,
  patientRecordManifestSchema,
  patientRecordSubjectSchema,
  type ClinicalEventCertainty,
  type ClinicalSnapshotFileFormat,
  type ClinicalTimelineEvent,
  type ClinicalTimelineStage,
  type ExportPatientRecordRequest,
  type PatientRecordConsultationTurn,
  type PatientRecordCounts,
  type PatientRecordCoverage,
  type PatientRecordFieldDerivationEntry,
  type PatientRecordManifest,
  type PatientRecordPayloadFile,
  type PatientRecordRedactionReport,
  type PatientRecordSubject,
} from '@clinmesh/contracts/patient-record'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import { ClinicalDataError } from '../domain/errors.ts'
import {
  canonicalHash,
  canonicalJsonStringify,
  createEmptyDirectIdentifierCorpus,
  createEmptyRedactionStats,
  deidentifyClinicalRecord,
  deidentifyFhirPatientResource,
  deidentifyText,
  extractDirectIdentifiersFromFhirPatient,
  mergeRedactionStats,
  pseudonymizeDirectIdentifier,
  sanitizeAssetIdSegment,
  scrubClinicalRecord,
  scrubClinicalString,
  truncateBirthDateToYear,
  type DirectIdentifierCorpus,
} from '../domain/redaction.ts'
import { writeTimelineParquetBytes } from '../infra/parquet-writer.ts'
import type {
  ClinicalConsultationTurnRecord,
  ClinicalDataActorContext,
  ClinicalDataReadPort,
  ClinicalFhirResourceRecord,
  ClinicalMediaStudyRefRecord,
} from '../ports.ts'

const SUPPORTED_FHIR_RESOURCE_TYPES = [
  'Patient',
  'Encounter',
  'Condition',
  'Observation',
  'Procedure',
  'MedicationRequest',
  'DiagnosticReport',
  'Composition',
  'AllergyIntolerance',
  'ServiceRequest',
  'MedicationDispense',
  'MedicationAdministration',
] as const

const SUPPORTED_FHIR_SET = new Set<string>(SUPPORTED_FHIR_RESOURCE_TYPES)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function normalizeIsoTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== 'string') return fallbackIso
  const trimmed = raw.trim()
  if (trimmed.length === 0) return fallbackIso
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00.000Z`
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed)) return fallbackIso
  return new Date(parsed).toISOString()
}

function extractOptionalIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00.000Z`
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed)) return undefined
  return new Date(parsed).toISOString()
}

function extractRefId(ref: unknown): string | undefined {
  const rec = asRecord(ref)
  const raw = asString(rec?.reference)
  if (raw === undefined) return undefined
  const slash = raw.lastIndexOf('/')
  return slash >= 0 ? raw.slice(slash + 1) : raw
}

function extractCodeText(codeable: unknown): string | undefined {
  const rec = asRecord(codeable)
  if (rec === undefined) return undefined
  const text = asString(rec.text)
  if (text !== undefined) return text
  const coding = Array.isArray(rec.coding) ? asRecord(rec.coding[0]) : undefined
  return asString(coding?.display) ?? asString(coding?.code)
}

function extractCodeSystem(codeable: unknown): string | undefined {
  const rec = asRecord(codeable)
  if (rec === undefined) return undefined
  const coding = Array.isArray(rec.coding) ? asRecord(rec.coding[0]) : undefined
  return asString(coding?.system)
}

function inferTimelineStage(resource: ClinicalFhirResourceRecord): ClinicalTimelineStage {
  const { resourceType, content } = resource
  switch (resourceType) {
    case 'AllergyIntolerance':
      return 'history'
    case 'Condition': {
      const categories = Array.isArray(content.category) ? content.category : []
      const firstCat = extractCodeText(categories[0])?.toLowerCase() ?? ''
      if (firstCat.includes('problem-list') || firstCat.includes('history') || firstCat.includes('既往')) {
        return 'history'
      }
      return 'encounter'
    }
    case 'Encounter': {
      const status = asString(content.status)?.toLowerCase() ?? ''
      if (status === 'discharged') return 'discharge'
      return 'encounter'
    }
    case 'Procedure': {
      const codeText = (extractCodeText(content.code) ?? '').toLowerCase()
      const catText = (extractCodeText(content.category) ?? '').toLowerCase()
      if (
        codeText.includes('pci')
        || codeText.includes('surgery')
        || codeText.includes('angio')
        || codeText.includes('手术')
        || codeText.includes('介入')
        || codeText.includes('造影')
        || catText.includes('surgical')
      ) {
        return 'perioperative'
      }
      return 'treatment'
    }
    case 'MedicationRequest':
    case 'MedicationDispense':
    case 'MedicationAdministration':
      return 'treatment'
    case 'Composition': {
      const title = (asString(content.title) ?? '').toLowerCase()
      const typeText = (extractCodeText(content.type) ?? '').toLowerCase()
      if (title.includes('出院') || title.includes('discharge') || typeText.includes('discharge')) {
        return 'discharge'
      }
      return 'encounter'
    }
    case 'Observation':
    case 'DiagnosticReport':
    case 'ServiceRequest':
    default:
      return 'encounter'
  }
}

function inferCertainty(resource: ClinicalFhirResourceRecord): ClinicalEventCertainty {
  const { resourceType, content } = resource
  const status = asString(content.status)?.toLowerCase()
  if (resourceType === 'Condition') {
    const ver = extractCodeText(content.verificationStatus)?.toLowerCase() ?? ''
    if (ver.includes('confirm')) return 'confirmed'
    if (ver.includes('provisional') || ver.includes('differential')) return 'estimated'
    return 'unknown'
  }
  if (
    status === 'final'
    || status === 'completed'
    || status === 'active'
    || status === 'amended'
    || status === 'finished'
  ) {
    return 'confirmed'
  }
  if (status === 'preliminary' || status === 'in-progress' || status === 'draft') {
    return 'estimated'
  }
  return 'unknown'
}

function summarizeFhirResource(resource: ClinicalFhirResourceRecord): string {
  const { resourceType, resourceId, content } = resource
  switch (resourceType) {
    case 'Encounter': {
      const status = asString(content.status) ?? 'active'
      const serviceTypes = Array.isArray(content.serviceType) ? content.serviceType : []
      const firstSvc = asRecord(serviceTypes[0])
      const dept = extractCodeText(firstSvc?.concept ?? firstSvc) ?? '临床就诊'
      return `Encounter (${status}): ${dept}`
    }
    case 'Condition':
      return `Condition: ${extractCodeText(content.code) ?? resourceId}`
    case 'Observation': {
      const label = extractCodeText(content.code) ?? resourceId
      const vq = asRecord(content.valueQuantity)
      if (vq !== undefined && typeof vq.value === 'number') {
        const unit = asString(vq.unit) ?? asString(vq.code) ?? ''
        return `Observation: ${label} = ${vq.value}${unit ? ` ${unit}` : ''}`
      }
      const valStr = asString(content.valueString)
      return valStr !== undefined ? `Observation: ${label} = ${valStr}` : `Observation: ${label}`
    }
    case 'Procedure':
      return `Procedure: ${extractCodeText(content.code) ?? resourceId}`
    case 'MedicationRequest': {
      const med = asRecord(content.medication)
      const label = extractCodeText(med?.concept ?? content.medicationCodeableConcept) ?? resourceId
      const status = asString(content.status) ?? 'active'
      return `MedicationRequest (${status}): ${label}`
    }
    case 'DiagnosticReport': {
      const label = extractCodeText(content.code) ?? resourceId
      const conclusion = asString(content.conclusion)
      return conclusion !== undefined
        ? `DiagnosticReport: ${label} — ${conclusion.slice(0, 180)}`
        : `DiagnosticReport: ${label}`
    }
    case 'Composition': {
      const title = asString(content.title) ?? extractCodeText(content.type) ?? resourceId
      const status = asString(content.status) ?? 'final'
      return `Composition (${status}): ${title}`
    }
    default:
      return `${resourceType}: ${extractCodeText(content.code) ?? resourceId}`
  }
}

function buildPatientSubject(
  patientId: string,
  patientResource: ClinicalFhirResourceRecord | undefined,
  nature: DataNature,
  classification: DataClassification,
  deidentifyOptions?: { readonly enabled: true; readonly salt: string },
): PatientRecordSubject {
  const content = patientResource?.content ?? {}
  let displayName: string | undefined
  if (deidentifyOptions?.enabled === true) {
    displayName = 'De-identified Patient'
  } else if (Array.isArray(content.name) && content.name.length > 0) {
    const first = asRecord(content.name[0])
    displayName = asString(first?.text)
    if (displayName === undefined) {
      const family = asString(first?.family) ?? ''
      const given = Array.isArray(first?.given)
        ? first.given.filter((g): g is string => typeof g === 'string').join('')
        : ''
      const combined = `${family}${given}`.trim()
      if (combined.length > 0) displayName = combined
    }
  }

  const rawIdentifiers = Array.isArray(content.identifier) ? content.identifier : []
  const identifiers = rawIdentifiers
    .map((entry) => {
      const rec = asRecord(entry)
      const value = asString(rec?.value)
      if (value === undefined) return undefined
      const system = asString(rec?.system)
      const use = asString(rec?.use)
      const finalValue = deidentifyOptions?.enabled === true && !value.startsWith('PSEUDO-')
        ? pseudonymizeDirectIdentifier(value, system, deidentifyOptions.salt)
        : value
      return {
        ...(system !== undefined ? { system } : {}),
        value: finalValue,
        ...(use !== undefined ? { use } : {}),
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)

  const gender = asString(content.gender)
  const rawBirthDate = asString(content.birthDate)
  const birthDate = deidentifyOptions?.enabled === true
    ? truncateBirthDateToYear(rawBirthDate)
    : rawBirthDate

  return patientRecordSubjectSchema.parse({
    patientId,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(gender !== undefined ? { gender } : {}),
    ...(birthDate !== undefined ? { birthDate } : {}),
    identifiers,
    nature,
    classification,
  })
}

function buildTimelineEventFromFhir(
  resource: ClinicalFhirResourceRecord,
  patientId: string,
  nature: DataNature,
  derivation: FieldDerivation,
  fallbackIso: string,
): ClinicalTimelineEvent {
  const { resourceType, resourceId, content } = resource
  const recordedAt = normalizeIsoTimestamp(
    content.recordedDate ?? asRecord(content.meta)?.lastUpdated ?? resource.lastUpdated,
    fallbackIso,
  )
  const actualPeriod = asRecord(content.actualPeriod) ?? asRecord(content.period)
  const occurredAt = extractOptionalIsoTimestamp(
    content.effectiveDateTime
    ?? content.onsetDateTime
    ?? content.occurrenceDateTime
    ?? actualPeriod?.start
    ?? content.authoredOn
    ?? content.date
    ?? content.issued,
  )
  const availableAt = extractOptionalIsoTimestamp(content.issued) ?? recordedAt
  const encounterId = resourceType === 'Encounter'
    ? resourceId
    : extractRefId(content.encounter)
  const episodeId = extractRefId(
    Array.isArray(content.episodeOfCare) ? content.episodeOfCare[0] : content.episodeOfCare,
  )

  return clinicalTimelineEventSchema.parse({
    id: `fhir:${resourceType}:${resourceId}:v${resource.versionId}`,
    subjectId: patientId,
    ...(episodeId !== undefined ? { episodeId } : {}),
    ...(encounterId !== undefined ? { encounterId } : {}),
    stage: inferTimelineStage(resource),
    category: resourceType.toLowerCase(),
    ...(occurredAt !== undefined ? { occurredAt } : {}),
    recordedAt,
    availableAt,
    resourceRef: `${resourceType}/${resourceId}`,
    nature,
    derivation,
    certainty: inferCertainty(resource),
    summary: summarizeFhirResource(resource).slice(0, 2_000),
    payload: {
      resourceType,
      resourceId,
      versionId: resource.versionId,
      ...(asString(content.status) !== undefined ? { status: asString(content.status) } : {}),
      ...(extractCodeText(content.code) !== undefined ? { codeDisplay: extractCodeText(content.code) } : {}),
    },
  })
}

function buildTimelineEventFromConsultation(
  turn: PatientRecordConsultationTurn,
  patientId: string,
  nature: DataNature,
  derivation: FieldDerivation,
  fallbackIso: string,
): ClinicalTimelineEvent {
  const recordedAt = normalizeIsoTimestamp(turn.recordedAt, fallbackIso)
  return clinicalTimelineEventSchema.parse({
    id: `consultation:${turn.caseId}:${turn.turnId}`,
    subjectId: patientId,
    ...(turn.encounterId !== undefined ? { encounterId: turn.encounterId } : {}),
    stage: 'encounter',
    category: 'consultation',
    occurredAt: recordedAt,
    recordedAt,
    availableAt: recordedAt,
    resourceRef: `ConsultationTurn/${turn.turnId}`,
    nature,
    derivation,
    certainty: 'confirmed',
    summary: `${turn.speaker === 'doctor' ? '医生' : '患者'}: ${turn.messageText.slice(0, 240)}`,
    payload: {
      caseId: turn.caseId,
      sequence: turn.sequence,
      speaker: turn.speaker,
      kind: turn.kind,
      source: turn.source,
    },
  })
}

function buildFieldDerivations(
  resources: readonly ClinicalFhirResourceRecord[],
  nature: DataNature,
  derivation: FieldDerivation,
): PatientRecordFieldDerivationEntry[] {
  const byKey = new Map<string, PatientRecordFieldDerivationEntry>()
  const add = (
    resourceType: string,
    fieldPath: string,
    sourceSystem?: string,
    notes?: string,
  ): void => {
    const key = `${resourceType}:${fieldPath}`
    if (byKey.has(key)) return
    byKey.set(
      key,
      patientRecordFieldDerivationEntrySchema.parse({
        resourceType,
        fieldPath,
        derivation,
        nature,
        ...(sourceSystem !== undefined ? { sourceSystem } : {}),
        ...(notes !== undefined ? { notes } : {}),
      }),
    )
  }

  for (const resource of resources) {
    const { resourceType, content } = resource
    const codeSystem = extractCodeSystem(content.code)
    switch (resourceType) {
      case 'Patient':
        add('Patient', 'name', 'clinmesh-his-fhir', 'Localized or synthetic patient demographics')
        add('Patient', 'gender', 'clinmesh-his-fhir')
        add('Patient', 'birthDate', 'clinmesh-his-fhir')
        break
      case 'Encounter':
        add('Encounter', 'status', 'clinmesh-his-fhir')
        add('Encounter', 'actualPeriod', 'clinmesh-his-fhir')
        break
      case 'Condition':
        add('Condition', 'code', codeSystem ?? 'clinmesh-his-fhir')
        add('Condition', 'verificationStatus', 'clinmesh-his-fhir')
        break
      case 'Observation':
        add('Observation', 'code', codeSystem ?? 'clinmesh-his-fhir')
        add('Observation', 'valueQuantity', 'clinmesh-his-fhir')
        break
      case 'Procedure':
        add('Procedure', 'code', codeSystem ?? 'clinmesh-his-fhir')
        break
      case 'MedicationRequest':
        add('MedicationRequest', 'medication', 'clinmesh-his-fhir')
        break
      case 'DiagnosticReport':
        add('DiagnosticReport', 'conclusion', 'clinmesh-his-fhir')
        break
      case 'Composition':
        add('Composition', 'section', 'clinmesh-his-fhir')
        break
      default:
        add(resourceType, 'content', 'clinmesh-his-fhir')
        break
    }
  }

  return [...byKey.values()].toSorted((a, b) => {
    const left = `${a.resourceType}:${a.fieldPath}`
    const right = `${b.resourceType}:${b.fieldPath}`
    return left < right ? -1 : left > right ? 1 : 0
  })
}

export interface ProjectedPatientRecordPackage {
  readonly assetId: string
  readonly assetVersion: string
  readonly blobKey: string
  readonly contentHash: string
  readonly manifest: PatientRecordManifest
  readonly patient: PatientRecordSubject
  readonly timeline: readonly ClinicalTimelineEvent[]
  readonly conversations: readonly PatientRecordConsultationTurn[]
  readonly mediaRefs: readonly PackMediaRef[]
  readonly fieldDerivations: readonly PatientRecordFieldDerivationEntry[]
}

export interface PatientRecordProjectorDeps {
  readonly readPort: ClinicalDataReadPort
  readonly blobStore: BlobStorePort
  readonly catalogStore?: DataCatalogStore | undefined
  readonly assertSnapshotSlotAvailable?: (
    assetId: string,
    assetVersion: string,
    workspaceId: string,
    contentHash: string,
  ) => void
  readonly now?: (() => Date) | undefined
}

export class PatientRecordProjector {
  readonly #readPort: ClinicalDataReadPort
  readonly #blobStore: BlobStorePort
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #assertSnapshotSlotAvailable: PatientRecordProjectorDeps['assertSnapshotSlotAvailable']
  readonly #now: () => Date

  constructor(deps: PatientRecordProjectorDeps) {
    this.#readPort = deps.readPort
    this.#blobStore = deps.blobStore
    this.#catalogStore = deps.catalogStore
    this.#assertSnapshotSlotAvailable = deps.assertSnapshotSlotAvailable
    this.#now = deps.now ?? (() => new Date())
  }

  async projectAndPublish(
    actor: ClinicalDataActorContext,
    input: ExportPatientRecordRequest,
  ): Promise<ProjectedPatientRecordPackage> {
    const sourceEpoch = input.epoch ?? actor.epoch
    const scope = { workspaceId: actor.workspaceId, epoch: sourceEpoch }
    const createdAt = this.#now().toISOString()

    const nature: DataNature = input.nature ?? 'simulated'
    const classification: DataClassification = input.classification ?? 'synthetic'
    const requiresDeidentification =
      classification === 'public-deidentified' || classification === 'controlled-deidentified'

    let deidentificationAttestation: DeidentificationAttestation | undefined
    if (requiresDeidentification || nature === 'observed') {
      if (!requiresDeidentification) {
        throw new ClinicalDataError(
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '导出 observed 患者档案必须指定 public-deidentified 或 controlled-deidentified 分类并提供去标识化声明。',
          400,
        )
      }
      if (input.deidentification === undefined || input.deidentification.noDirectIdentifiers !== true) {
        throw new ClinicalDataError(
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '去标识化分类导出必须由调用方显式提供 deidentification 且 noDirectIdentifiers 为 true。',
          400,
        )
      }
      deidentificationAttestation = {
        attestedBy: input.deidentification.attestedBy ?? actor.actorId,
        attestedAt: createdAt,
        method: input.deidentification.method,
        noDirectIdentifiers: true,
        ...(input.deidentification.notes !== undefined ? { notes: input.deidentification.notes } : {}),
      }
    }

    const defaultDerivation: FieldDerivation = nature === 'observed' ? 'observed' : 'synthetic'
    const usagePolicy = buildDefaultDataUsagePolicy({ classification, nature })

    const patientScope = this.#readPort.resolvePatientScope(scope, input.patientId, input.encounterId)
    const rawFhirResources = this.#readPort
      .readPatientFhirResources(scope, input.patientId, input.encounterId)
      .filter(resource => SUPPORTED_FHIR_SET.has(resource.resourceType))
      .toSorted((a, b) => {
        if (a.resourceType !== b.resourceType) {
          return a.resourceType < b.resourceType ? -1 : 1
        }
        return a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0
      })

    const rawConsultations = this.#readPort
      .readConsultationTurns(scope, {
        patientId: input.patientId,
        encounterId: input.encounterId,
        caseIds: patientScope?.caseIds,
      })
      .toSorted((a, b) => {
        if (a.recordedAt !== b.recordedAt) return a.recordedAt < b.recordedAt ? -1 : 1
        if (a.caseId !== b.caseId) return a.caseId < b.caseId ? -1 : 1
        return a.sequence - b.sequence
      })

    const rawMediaStudies = this.#readPort
      .readMediaStudyRefs(scope, {
        patientId: input.patientId,
        encounterId: input.encounterId,
        caseIds: patientScope?.caseIds,
      })
      .toSorted((a, b) => (a.mediaId < b.mediaId ? -1 : a.mediaId > b.mediaId ? 1 : 0))

    const stats = createEmptyRedactionStats()
    const deidSalt = `clinmesh-deid:v1:${actor.workspaceId}:${sourceEpoch}`

    // Extract direct identifier corpus from raw Patient resource BEFORE scrubbing when de-identifying
    const rawPatientResource = rawFhirResources.find(
      res => res.resourceType === 'Patient' && res.resourceId === input.patientId,
    ) ?? rawFhirResources.find(res => res.resourceType === 'Patient')

    const directIdentifierCorpus: DirectIdentifierCorpus = requiresDeidentification && rawPatientResource !== undefined
      ? extractDirectIdentifiersFromFhirPatient(rawPatientResource.content)
      : createEmptyDirectIdentifierCorpus()

    // Scrub FHIR resources before projecting (and de-identify when required)
    const scrubbedFhirResources: ClinicalFhirResourceRecord[] = rawFhirResources.map((res) => {
      const scrubbed = scrubClinicalRecord(res.content, { stripCoT: true })
      mergeRedactionStats(stats, scrubbed.stats)
      const finalContent = requiresDeidentification
        ? (res.resourceType === 'Patient'
            ? deidentifyClinicalRecord(
                deidentifyFhirPatientResource(scrubbed.value, deidSalt),
                directIdentifierCorpus,
              )
            : deidentifyClinicalRecord(scrubbed.value, directIdentifierCorpus))
        : scrubbed.value
      return {
        ...res,
        content: finalContent,
      }
    })

    const patientResource = scrubbedFhirResources.find(
      res => res.resourceType === 'Patient' && res.resourceId === input.patientId,
    ) ?? scrubbedFhirResources.find(res => res.resourceType === 'Patient')

    const patient = buildPatientSubject(
      input.patientId,
      patientResource,
      nature,
      classification,
      requiresDeidentification ? { enabled: true, salt: deidSalt } : undefined,
    )

    // Deterministic fallback timestamp when a resource lacks timestamps (never uses wall-clock createdAt
    // so contentHash stays identical across repeated exports of the same frozen snapshot!)
    const deterministicFallbackIso = scrubbedFhirResources[0]?.lastUpdated
      ?? rawConsultations[0]?.recordedAt
      ?? '1970-01-01T00:00:00.000Z'

    const conversations: PatientRecordConsultationTurn[] = rawConsultations.map((turn: ClinicalConsultationTurnRecord) => {
      const scrubbedMessage = scrubClinicalString(turn.messageText, { stripCoT: true })
      mergeRedactionStats(stats, scrubbedMessage.stats)
      const finalMessageText = requiresDeidentification
        ? deidentifyText(scrubbedMessage.value, directIdentifierCorpus)
        : scrubbedMessage.value
      const scrubbedReportRef = turn.reportReference !== undefined
        ? scrubClinicalString(turn.reportReference, { stripCoT: true })
        : undefined
      if (scrubbedReportRef !== undefined) mergeRedactionStats(stats, scrubbedReportRef.stats)
      const finalReportRef = scrubbedReportRef !== undefined
        ? (requiresDeidentification
            ? deidentifyText(scrubbedReportRef.value, directIdentifierCorpus)
            : scrubbedReportRef.value)
        : undefined

      return patientRecordConsultationTurnSchema.parse({
        turnId: turn.turnId,
        caseId: turn.caseId,
        ...(turn.encounterId !== undefined ? { encounterId: turn.encounterId } : {}),
        sequence: turn.sequence,
        speaker: turn.speaker,
        kind: turn.kind,
        source: turn.source,
        messageText: finalMessageText,
        ...(finalReportRef !== undefined ? { reportReference: finalReportRef } : {}),
        ...(turn.actorId !== undefined ? { actorId: turn.actorId } : {}),
        recordedAt: normalizeIsoTimestamp(turn.recordedAt, deterministicFallbackIso),
      })
    })

    const timelineEvents: ClinicalTimelineEvent[] = []
    for (const resource of scrubbedFhirResources) {
      if (resource.resourceType === 'Patient') continue
      timelineEvents.push(
        buildTimelineEventFromFhir(resource, input.patientId, nature, defaultDerivation, deterministicFallbackIso),
      )
    }
    for (const turn of conversations) {
      timelineEvents.push(
        buildTimelineEventFromConsultation(
          turn,
          input.patientId,
          nature,
          defaultDerivation,
          deterministicFallbackIso,
        ),
      )
    }

    timelineEvents.sort((a, b) => {
      const timeA = a.occurredAt ?? a.recordedAt
      const timeB = b.occurredAt ?? b.recordedAt
      if (timeA !== timeB) return timeA < timeB ? -1 : 1
      if (a.recordedAt !== b.recordedAt) return a.recordedAt < b.recordedAt ? -1 : 1
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

    const mediaRefs: PackMediaRef[] = rawMediaStudies.map((study: ClinicalMediaStudyRefRecord) => ({
      mediaId: study.mediaId,
      sha256: study.sha256.toLowerCase(),
      byteLength: study.byteLength,
      modality: study.modality,
    }))

    const fieldDerivations = buildFieldDerivations(scrubbedFhirResources, nature, defaultDerivation)

    // Group FHIR resources by type deterministically
    const fhirByType: Record<string, Record<string, unknown>[]> = {}
    for (const resource of scrubbedFhirResources) {
      const bucket = fhirByType[resource.resourceType] ?? []
      bucket.push(resource.content)
      fhirByType[resource.resourceType] = bucket
    }

    const byResourceType: Record<string, number> = {}
    for (const [type, list] of Object.entries(fhirByType).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
      byResourceType[type] = list.length
    }

    const byStage: Record<string, number> = {}
    const stageSet = new Set<ClinicalTimelineStage>()
    let earliestOccurredAt: string | undefined
    let latestRecordedAt: string | undefined

    for (const event of timelineEvents) {
      stageSet.add(event.stage)
      byStage[event.stage] = (byStage[event.stage] ?? 0) + 1
      const occurred = event.occurredAt ?? event.recordedAt
      if (earliestOccurredAt === undefined || occurred < earliestOccurredAt) {
        earliestOccurredAt = occurred
      }
      if (latestRecordedAt === undefined || event.recordedAt > latestRecordedAt) {
        latestRecordedAt = event.recordedAt
      }
    }

    const coverage: PatientRecordCoverage = {
      stages: [...stageSet].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      resourceTypes: Object.keys(byResourceType),
      hasConsultations: conversations.length > 0,
      hasMediaRefs: mediaRefs.length > 0,
      ...(earliestOccurredAt !== undefined ? { earliestOccurredAt } : {}),
      ...(latestRecordedAt !== undefined ? { latestRecordedAt } : {}),
    }

    const counts: PatientRecordCounts = {
      timelineEvents: timelineEvents.length,
      fhirResources: scrubbedFhirResources.length,
      consultations: conversations.length,
      mediaRefs: mediaRefs.length,
      fieldDerivations: fieldDerivations.length,
      byResourceType,
      byStage,
    }

    const redactionReport: PatientRecordRedactionReport = {
      strippedCaseTruth: true,
      strippedPrivateMediaBindings: true,
      strippedCredentials: true,
      strippedKeyCount: stats.strippedCaseTruthCount + stats.strippedCoTFieldCount,
      redactedSecretCount: stats.redactedSecretCount,
    }

    // Deterministic canonical contentHash excluding wall-clock createdAt / exportId / assetVersion
    const contentHash = canonicalHash({
      schemaVersion: PATIENT_RECORD_SCHEMA_VERSION,
      workspaceId: actor.workspaceId,
      sourceEpoch,
      patientId: input.patientId,
      ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
      nature,
      classification,
      patient,
      timeline: timelineEvents,
      fhirByType,
      conversations,
      mediaRefs,
      fieldDerivations,
    })

    const wsSeg = sanitizeAssetIdSegment(actor.workspaceId, 'workspace', 64)
    const patSeg = sanitizeAssetIdSegment(input.patientId, 'patient', 120)
    const recordId = `patient-record-${wsSeg}-${patSeg}`
    const assetVersion = input.version ?? `1.0.0-${contentHash.slice(0, 12)}`
    const blobPrefix = `clinical-data/patient-records/${wsSeg}/${recordId}/${assetVersion}-${contentHash.slice(0, 12)}`

    // Immutability & cross-workspace collision guard BEFORE writing blobs or catalog
    if (this.#catalogStore !== undefined) {
      const existing = this.#catalogStore.getAsset(recordId, assetVersion)
      if (existing !== undefined) {
        const sameWorkspace = existing.manifest.source.sourceId.startsWith(`${actor.workspaceId}:`)
        const sameContentHash = existing.manifest.lineage?.snapshotId === contentHash
        if (!sameWorkspace || !sameContentHash) {
          throw new ClinicalDataError(
            'SNAPSHOT_CONFLICT',
            `资产 ${recordId}@${assetVersion} 已存在且所属工作区或内容哈希不一致，禁止覆盖不可变快照。`,
            409,
          )
        }
      }
    }
    this.#assertSnapshotSlotAvailable?.(recordId, assetVersion, actor.workspaceId, contentHash)

    const encoder = new TextEncoder()
    const payloadFiles: PatientRecordPayloadFile[] = []

    const putTextFile = async (
      relPath: string,
      text: string,
      mediaType: string,
      format: ClinicalSnapshotFileFormat,
    ): Promise<void> => {
      const bytes = encoder.encode(text)
      const meta = await this.#blobStore.put(`${blobPrefix}/${relPath}`, bytes, {
        contentType: mediaType,
      })
      payloadFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        mediaType,
        format,
      })
    }

    const putBinaryFile = async (
      relPath: string,
      bytes: Uint8Array,
      mediaType: string,
      format: ClinicalSnapshotFileFormat,
    ): Promise<void> => {
      const meta = await this.#blobStore.put(`${blobPrefix}/${relPath}`, bytes, {
        contentType: mediaType,
      })
      payloadFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        mediaType,
        format,
      })
    }

    await putTextFile('patient.json', `${canonicalJsonStringify(patient)}\n`, 'application/json', 'json')
    await putTextFile('timeline.json', `${canonicalJsonStringify(timelineEvents)}\n`, 'application/json', 'json')
    await putTextFile(
      'timeline.ndjson',
      timelineEvents.length > 0
        ? `${timelineEvents.map(ev => canonicalJsonStringify(ev)).join('\n')}\n`
        : '',
      'application/x-ndjson',
      'ndjson',
    )

    const timelineParquetBytes = await writeTimelineParquetBytes(timelineEvents)
    await putBinaryFile(
      'timeline.parquet',
      timelineParquetBytes,
      'application/vnd.apache.parquet',
      'parquet',
    )

    for (const [resourceType, list] of Object.entries(fhirByType).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
      await putTextFile(
        `fhir/${resourceType}.ndjson`,
        `${list.map(item => canonicalJsonStringify(item)).join('\n')}\n`,
        'application/x-ndjson',
        'ndjson',
      )
    }

    await putTextFile(
      'conversations.jsonl',
      conversations.length > 0
        ? `${conversations.map(turn => canonicalJsonStringify(turn)).join('\n')}\n`
        : '',
      'application/x-ndjson',
      'jsonl',
    )
    await putTextFile('media-refs.json', `${canonicalJsonStringify(mediaRefs)}\n`, 'application/json', 'json')
    await putTextFile(
      'field-derivations.json',
      `${canonicalJsonStringify(fieldDerivations)}\n`,
      'application/json',
      'json',
    )

    const manifest = patientRecordManifestSchema.parse({
      schemaVersion: PATIENT_RECORD_SCHEMA_VERSION,
      recordId,
      version: assetVersion,
      workspaceId: actor.workspaceId,
      sourceEpoch,
      patientId: input.patientId,
      ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
      nature,
      classification,
      usagePolicy,
      coverage,
      counts,
      files: payloadFiles,
      mediaRefs,
      redactionReport,
      contentHash,
      createdAt,
    })

    const manifestBlobKey = `${blobPrefix}/manifest.json`
    const manifestBytes = encoder.encode(`${canonicalJsonStringify(manifest)}\n`)
    const manifestMeta = await this.#blobStore.put(manifestBlobKey, manifestBytes, {
      contentType: 'application/json',
    })

    if (this.#catalogStore !== undefined) {
      const catalogManifest = clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: recordId,
        version: assetVersion,
        category: 'clinical',
        packKind: 'patient-record-snapshot',
        title: `Patient Record Snapshot (${input.patientId})`,
        description: `Immutable clinmesh.patient-record.v1 projection for patient ${input.patientId} from epoch ${sourceEpoch}`,
        classification,
        origin: nature === 'observed' ? 'deidentified-real' : 'authored-synthetic',
        nature,
        usagePolicy,
        source: {
          publisher: 'clinmesh-clinical-data',
          sourceId: `${actor.workspaceId}:${sourceEpoch}:${input.patientId}`,
          retrievedAt: createdAt,
        },
        license: {
          id: classification === 'synthetic' ? 'CC0-1.0' : 'ClinMesh-Controlled',
          redistribution: classification === 'synthetic',
        },
        ...(deidentificationAttestation !== undefined ? { deidentification: deidentificationAttestation } : {}),
        storage: {
          format: PATIENT_RECORD_SCHEMA_VERSION,
          uri: manifestBlobKey,
          sha256: manifestMeta.sha256,
          byteLength: manifestMeta.byteLength,
        },
        lineage: {
          snapshotId: contentHash,
        },
        createdAt,
      })
      this.#catalogStore.registerAsset(catalogManifest)
    }

    return {
      assetId: recordId,
      assetVersion,
      blobKey: manifestBlobKey,
      contentHash,
      manifest,
      patient,
      timeline: timelineEvents,
      conversations,
      mediaRefs,
      fieldDerivations,
    }
  }
}
