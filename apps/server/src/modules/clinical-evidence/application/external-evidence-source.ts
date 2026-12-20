import { externalEvidenceQueryInputSchema } from '@clinmesh/contracts/narrow-ports'
import {
  createUnconnectedExternalEvidenceSourceProvider,
  instrumentCapabilityPort,
  type ClinMeshTelemetry,
} from '../../../kernel/index.ts'
import type { ClinicalEvidenceRepository } from '../infra/clinical-evidence-repository.ts'
import type {
  ExternalEvidenceQueryInput,
  ExternalEvidenceQueryResult,
  ExternalEvidenceSourcePort,
  ExternalVisibleHistoryReader,
} from '../ports.ts'

export { createUnconnectedExternalEvidenceSourceProvider }

export interface InternalExternalEvidenceSourceOptions {
  readonly repository: ClinicalEvidenceRepository
  readonly telemetry?: ClinMeshTelemetry | undefined
  readonly visibleHistoryReader?: ExternalVisibleHistoryReader | undefined
}

/**
 * 为任意 `ExternalEvidenceSourcePort` 实现包装 OpenTelemetry 窄端口埋点，
 * 仅记录白名单元数据（端口键、提供方、状态与结果计数），绝不记录任何临床正文。
 */
export function instrumentExternalEvidenceSourcePort(
  port: ExternalEvidenceSourcePort,
  telemetry: ClinMeshTelemetry | undefined,
): ExternalEvidenceSourcePort {
  return instrumentCapabilityPort('external-evidence-source', port, telemetry)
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

  const port: ExternalEvidenceSourcePort = {
    portKey: 'external-evidence-source',
    provider: 'internal',
    attachVisibleHistoryReader(reader: ExternalVisibleHistoryReader | undefined): void {
      visibleHistoryReader = reader
    },
    queryPatientEvidence(rawInput: ExternalEvidenceQueryInput): ExternalEvidenceQueryResult {
      const input = externalEvidenceQueryInputSchema.parse(rawInput)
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
  return instrumentExternalEvidenceSourcePort(port, options.telemetry)
}
