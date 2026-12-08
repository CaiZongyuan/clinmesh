import type { ClinicalEvidenceRepository } from '../infra/clinical-evidence-repository.ts'
import type {
  ExternalEvidenceQueryInput,
  ExternalEvidenceQueryResult,
  ExternalEvidenceSourcePort,
  ExternalVisibleHistoryReader,
} from '../ports.ts'

export interface InternalExternalEvidenceSourceOptions {
  readonly repository: ClinicalEvidenceRepository
  readonly visibleHistoryReader?: ExternalVisibleHistoryReader | undefined
}

/**
 * Built-in `internal` provider for the consumer-defined `external-evidence-source`
 * narrow port. Reads eligible locally ingested evidence rows from the
 * `clinical-evidence`-owned `local_ingestion_*` tables and optionally merges
 * visible external history records contributed by a sandbox reader when attached.
 */
export function createInternalExternalEvidenceSourceProvider(
  options: InternalExternalEvidenceSourceOptions,
): ExternalEvidenceSourcePort {
  let visibleHistoryReader: ExternalVisibleHistoryReader | undefined = options.visibleHistoryReader

  return {
    portKey: 'external-evidence-source',
    provider: 'internal',
    attachVisibleHistoryReader(reader: ExternalVisibleHistoryReader | undefined): void {
      visibleHistoryReader = reader
    },
    queryPatientEvidence(input: ExternalEvidenceQueryInput): ExternalEvidenceQueryResult {
      const scope = input.scope ?? 'all'
      const rows = scope === 'visible-history-only'
        ? []
        : options.repository.listEligibleIngestedObservationRows(
            input.context,
            input.subject.patientId,
          )
      const visibleHistoryRecords = scope === 'ingested-only' || visibleHistoryReader === undefined
        ? []
        : visibleHistoryReader(input)

      return {
        status: 'ready',
        provider: 'internal',
        visibleHistoryRecords,
        ingestedObservations: rows.map(row => ({
          ingestionRecordId: row.ingestion_record_id,
          sourceSystemId: row.source_system_id,
          fhirObservationJson: row.fhir_observation_json,
          provenanceJson: row.provenance_json,
          ingestedAt: row.ingested_at,
          completedAt: row.completed_at,
          resolutionStatus: row.resolution_status,
          resolvedAt: row.resolved_at,
          quarantineCreatedAt: row.quarantine_created_at,
        })),
      }
    },
  }
}

/**
 * Built-in `unconnected` provider for `external-evidence-source`. Never disguises
 * an unconnected external archive as an empty record list.
 */
export function createUnconnectedExternalEvidenceSourceProvider(
  reason = '未接入院外互认档案或本地资料解析提供方',
): ExternalEvidenceSourcePort {
  return {
    portKey: 'external-evidence-source',
    provider: 'unconnected',
    queryPatientEvidence(): ExternalEvidenceQueryResult {
      return {
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      }
    },
  }
}
