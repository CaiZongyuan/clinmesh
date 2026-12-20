import { visibleSourceClinicalSchema } from '@clinmesh/contracts/agent'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type {
  ExternalVisibleHistoryReader,
  ExternalVisibleHistoryRecord,
} from '../../clinical-evidence/ports.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'

/**
 * Sandbox-only external visible history reader attached to L2 `clinical-evidence`
 * when `case-simulation` is enabled, keeping `clinical-evidence` free of `case-simulation` imports.
 */
export function createSyntheticExternalVisibleHistoryReader(
  database: ClinMeshDatabase,
): ExternalVisibleHistoryReader {
  const syntheticCases = new SyntheticCaseRepository(database)

  return (input): readonly ExternalVisibleHistoryRecord[] => {
    let sourceCaseId: string | undefined
    if (input.subject.kind === 'outpatient') {
      const binding = syntheticCases.findMaterializationForOutpatientCase(
        input.context.workspaceId,
        input.context.epoch,
        input.subject.patientId,
        input.subject.id,
        input.subject.revisitSourceCaseId,
      )
      if (binding !== undefined) {
        const original = syntheticCases.get(input.context.workspaceId, binding.case_id)
        if (original !== undefined && original.status !== 'retired') {
          sourceCaseId = binding.case_id
        }
      }
    } else {
      sourceCaseId = input.subject.sourceCaseId
    }

    if (!sourceCaseId) return []

    return syntheticCases
      .listVisibleHistoryWithResources(input.context.workspaceId, sourceCaseId)
      .map(row => ({
        entryId: `${sourceCaseId}:${row.sequence}:${row.source_reference}`,
        sourceReference: row.source_reference,
        resourceType: row.resource_type,
        clinicalDate: row.clinical_date,
        title: row.title,
        clinical: visibleSourceClinicalSchema.parse(JSON.parse(row.resource_json)),
      }))
  }
}
