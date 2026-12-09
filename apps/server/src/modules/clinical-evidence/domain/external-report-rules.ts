import { createHash } from 'node:crypto'
import type {
  ExternalReportCategory,
  ExternalReportIngestionChannel,
  ExternalReportReceiptStatus,
  IngestExternalReportInput,
} from '@clinmesh/contracts/external-reports'
import type { DiagnosticReportFeedStatus } from '@clinmesh/contracts/narrow-ports'

export type DiagnosticReportSystemRole = 'lis-system' | 'ris-system' | 'pathology-system'
export type DiagnosticReportSystemActorId = 'actor-lis-system' | 'actor-ris-system' | 'actor-pathology-system'

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i
const STRUCTURED_REVISION_PATTERN = /^([a-z_-]*)(\d+(?:\.\d+)*)$/i

const PRE_FINAL_REPORT_STATUSES = new Set<ExternalReportReceiptStatus>([
  'registered',
  'partial',
  'preliminary',
  'modified',
])

const FINAL_OR_POST_FINAL_STATUSES = new Set<ExternalReportReceiptStatus>([
  'final',
  'amended',
  'corrected',
  'appended',
  'entered-in-error',
])

export function expectedSystemRoleForReportCategory(
  category: ExternalReportCategory,
): DiagnosticReportSystemRole {
  if (category === 'laboratory') return 'lis-system'
  if (category === 'pathology') return 'pathology-system'
  return 'ris-system'
}

export function expectedSystemActorIdForReportCategory(
  category: ExternalReportCategory,
): DiagnosticReportSystemActorId {
  if (category === 'laboratory') return 'actor-lis-system'
  if (category === 'pathology') return 'actor-pathology-system'
  return 'actor-ris-system'
}

export function isNonIngestedReportStatus(
  status: DiagnosticReportFeedStatus,
): status is 'cancelled' | 'unknown' {
  return status === 'cancelled' || status === 'unknown'
}

export function isOrphanQueueEligible(
  ingestionChannel: ExternalReportIngestionChannel,
  serviceRequestId: string | null | undefined,
): boolean {
  return ingestionChannel === 'diagnostic-report-feed'
    && (serviceRequestId === null || serviceRequestId === undefined)
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalizeJsonValue(entry)]),
  )
}

function normalizeIsoInstant(iso: string | undefined): string | null {
  if (iso === undefined) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : iso.trim()
}

/**
 * Computes the deterministic SHA-256 digest of a normalized external report payload,
 * explicitly including `reportStatus` so status-only transitions produce a distinct digest
 * and derived `source_revision`.
 */
export function computeExternalReportContentSha256(input: IngestExternalReportInput): string {
  const normalizedPayload = canonicalizeJsonValue({
    category: input.category,
    conclusionText: input.conclusionText?.trim() ?? null,
    documentReference: input.documentReference === undefined
      ? null
      : {
          contentType: input.documentReference.contentType.trim(),
          createdAt: normalizeIsoInstant(input.documentReference.createdAt),
          description: input.documentReference.description?.trim() ?? null,
          documentId: input.documentReference.documentId ?? null,
          hashSha256: input.documentReference.hashSha256?.toLowerCase() ?? null,
          size: input.documentReference.size ?? null,
          title: input.documentReference.title.trim(),
          url: input.documentReference.url?.trim() ?? null,
        },
    effectiveAt: normalizeIsoInstant(input.effectiveAt),
    encounterId: input.encounterId ?? null,
    externalPatientId: input.externalPatientId ?? input.patientRef?.externalPatientId ?? null,
    fillerReportNo: input.fillerReportNo,
    ingestionChannel: input.ingestionChannel,
    issuedAt: normalizeIsoInstant(input.issuedAt),
    observations: input.observations.map(item => ({
      bodySite: item.bodySite === undefined
        ? null
        : {
            code: item.bodySite.code,
            display: item.bodySite.display,
            system: item.bodySite.system ?? null,
          },
      code: item.code,
      codeSystem: item.codeSystem ?? null,
      display: item.display,
      effectiveAt: normalizeIsoInstant(item.effectiveAt),
      interpretation: item.interpretation ?? null,
      observationId: item.observationId ?? null,
      referenceRangeText: item.referenceRangeText?.trim() ?? null,
      status: item.status,
      valueBoolean: item.valueBoolean ?? null,
      valueCodeableConcept: item.valueCodeableConcept === undefined
        ? null
        : {
            code: item.valueCodeableConcept.code,
            display: item.valueCodeableConcept.display,
            system: item.valueCodeableConcept.system ?? null,
          },
      valueQuantity: item.valueQuantity === undefined
        ? null
        : {
            unit: item.valueQuantity.unit ?? null,
            value: item.valueQuantity.value,
          },
      valueString: item.valueString?.trim() ?? null,
    })),
    patientId: input.patientId ?? input.patientRef?.localPatientId ?? null,
    placerOrderNo: input.placerOrderNo ?? null,
    reportCode: input.reportCode === undefined
      ? null
      : {
          code: input.reportCode.code,
          display: input.reportCode.display,
          system: input.reportCode.system ?? null,
        },
    reportStatus: input.reportStatus,
    serviceRequestId: input.serviceRequestId ?? null,
    sourceSystem: input.sourceSystem,
  })
  return createHash('sha256').update(JSON.stringify(normalizedPayload)).digest('hex')
}

export function resolveExternalReportSourceRevision(
  explicitSourceRevision: string | undefined,
  contentSha256: string,
): string {
  return explicitSourceRevision !== undefined && explicitSourceRevision.trim().length > 0
    ? explicitSourceRevision.trim()
    : contentSha256
}

/**
 * Compares two explicit source revision tokens (`1` vs `2`, `v1` vs `v10`, `rev-2` vs `rev-3`, `1.2` vs `1.10`).
 * Returns `-1` when `incoming < head`, `0` when equal, `1` when `incoming > head`,
 * or `null` when tokens are SHA-256 content hashes or otherwise non-comparable.
 */
export function compareSourceRevisions(incoming: string, head: string): -1 | 0 | 1 | null {
  const left = incoming.trim()
  const right = head.trim()
  if (left === right) return 0
  if (SHA256_HEX_PATTERN.test(left) || SHA256_HEX_PATTERN.test(right)) return null

  const leftMatch = STRUCTURED_REVISION_PATTERN.exec(left)
  const rightMatch = STRUCTURED_REVISION_PATTERN.exec(right)
  if (leftMatch === null || rightMatch === null) return null

  const leftPrefix = (leftMatch[1] ?? '').toLowerCase()
  const rightPrefix = (rightMatch[1] ?? '').toLowerCase()
  if (leftPrefix !== rightPrefix) return null

  const leftSegments = leftMatch[2]!.split('.').map(segment => Number.parseInt(segment, 10))
  const rightSegments = rightMatch[2]!.split('.').map(segment => Number.parseInt(segment, 10))
  const maxLen = Math.max(leftSegments.length, rightSegments.length)
  for (let i = 0; i < maxLen; i += 1) {
    const l = leftSegments[i] ?? 0
    const r = rightSegments[i] ?? 0
    if (l < r) return -1
    if (l > r) return 1
  }
  return 0
}

export interface OutOfOrderCheckInput {
  readonly explicitIncomingRevision: string | undefined
  readonly incomingStatus: ExternalReportReceiptStatus
  readonly incomingIssuedAt: string | undefined
  readonly supersedesSourceRevision: string | undefined
  readonly head: {
    readonly sourceRevision: string
    readonly contentSha256: string
    readonly reportStatus: ExternalReportReceiptStatus
    readonly sourceIssuedAt: string | null
  }
  readonly knownSourceRevisions: ReadonlySet<string>
}

export type OutOfOrderCheckResult =
  | { readonly stale: false }
  | {
      readonly stale: true
      readonly reason:
        | 'source-revision-older-than-head'
        | 'source-issued-at-older-than-head'
        | 'supersedes-non-head-revision'
        | 'prefinal-status-after-final-head'
    }

/**
 * Detects out-of-order late arrivals relative to the current linear chain head:
 * - explicit `sourceRevision` numerically older than head's explicit `sourceRevision`
 * - `source_issued_at` strictly earlier than head's `source_issued_at`
 * - explicit `supersedesSourceRevision` pointing to an already-superseded non-head receipt
 * - pre-final status arriving after a finalized/post-final head
 */
export function classifyOutOfOrderArrival(input: OutOfOrderCheckInput): OutOfOrderCheckResult {
  const { head } = input
  if (
    input.explicitIncomingRevision !== undefined
    && head.sourceRevision !== head.contentSha256
  ) {
    const revisionCmp = compareSourceRevisions(input.explicitIncomingRevision, head.sourceRevision)
    if (revisionCmp === -1) {
      return { stale: true, reason: 'source-revision-older-than-head' }
    }
  }

  if (input.incomingIssuedAt !== undefined && head.sourceIssuedAt !== null) {
    const incomingMs = Date.parse(input.incomingIssuedAt)
    const headMs = Date.parse(head.sourceIssuedAt)
    if (Number.isFinite(incomingMs) && Number.isFinite(headMs) && incomingMs < headMs) {
      return { stale: true, reason: 'source-issued-at-older-than-head' }
    }
  }

  if (
    input.supersedesSourceRevision !== undefined
    && input.supersedesSourceRevision !== head.sourceRevision
    && input.knownSourceRevisions.has(input.supersedesSourceRevision)
  ) {
    return { stale: true, reason: 'supersedes-non-head-revision' }
  }

  if (
    PRE_FINAL_REPORT_STATUSES.has(input.incomingStatus)
    && FINAL_OR_POST_FINAL_STATUSES.has(head.reportStatus)
  ) {
    return { stale: true, reason: 'prefinal-status-after-final-head' }
  }

  return { stale: false }
}

export function normalizeObservationPair(
  firstObservationId: string,
  secondObservationId: string,
): readonly [string, string] {
  return firstObservationId < secondObservationId
    ? [firstObservationId, secondObservationId]
    : [secondObservationId, firstObservationId]
}
