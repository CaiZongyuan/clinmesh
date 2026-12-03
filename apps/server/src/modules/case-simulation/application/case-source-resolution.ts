import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { DiagnosticsRepository } from '../../diagnostics/index.ts'
import { InpatientAdmissionRepository } from '../../inpatient/index.ts'
import { OutpatientCaseRepository } from '../../outpatient/index.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'

export interface ResolvedClinicalRequestSource {
  readonly admissionId: string | null
  readonly clinicalCaseId: string
  readonly encounterId: string
  readonly isRevisit: boolean
  readonly outpatientCaseId: string | null
  readonly patientId: string
  readonly profileId: string | null
  readonly profileRevision: number | null
  readonly syntheticCaseId: string | null
  readonly syntheticCaseRevision: number | null
}

export interface CaseSourceResolutionDeps {
  readonly diagnostics?: DiagnosticsRepository
  readonly inpatientAdmissions?: InpatientAdmissionRepository
  readonly outpatientCases?: OutpatientCaseRepository
  readonly syntheticCases?: SyntheticCaseRepository
}

/**
 * Cross-module replacement for the legacy `clinical_request_source` SQL view join.
 * Composes strictly owner-scoped repositories (`DiagnosticsRepository`,
 * `OutpatientCaseRepository`, `InpatientAdmissionRepository`, `SyntheticCaseRepository`)
 * so L3 resolvers perform zero cross-owner SQL.
 */
export class CaseSourceResolutionService {
  readonly #diagnostics: DiagnosticsRepository
  readonly #inpatientAdmissions: InpatientAdmissionRepository
  readonly #outpatientCases: OutpatientCaseRepository
  readonly #syntheticCases: SyntheticCaseRepository

  constructor(database: ClinMeshDatabase, deps: CaseSourceResolutionDeps = {}) {
    this.#diagnostics = deps.diagnostics ?? new DiagnosticsRepository(database)
    this.#outpatientCases = deps.outpatientCases ?? new OutpatientCaseRepository(database)
    this.#inpatientAdmissions = deps.inpatientAdmissions ?? new InpatientAdmissionRepository(database)
    this.#syntheticCases = deps.syntheticCases ?? new SyntheticCaseRepository(database)
  }

  resolveForCase(
    workspaceId: string,
    epoch: string,
    caseId: string,
  ): ResolvedClinicalRequestSource | undefined {
    const scope = { workspaceId, epoch }
    const ctx = this.#diagnostics.findClinicalRequestContext(scope, caseId)
    if (ctx === undefined) return undefined

    let revisitSourceCaseId: string | undefined
    let binding:
      | {
          readonly case_id: string
          readonly case_revision: number
          readonly profile_id: string
          readonly profile_revision: number
        }
      | undefined

    if (ctx.outpatient_case_id !== null) {
      revisitSourceCaseId = this.#outpatientCases.findOutpatientCaseSourceId(
        scope,
        ctx.outpatient_case_id,
      )
      binding = this.#syntheticCases.findMaterializationForOutpatientCase(
        workspaceId,
        epoch,
        ctx.patient_id,
        ctx.outpatient_case_id,
        revisitSourceCaseId,
      )
    } else if (ctx.admission_id !== null) {
      const admissionSourceCaseId = this.#inpatientAdmissions.findAdmissionSourceCaseId(
        scope,
        ctx.admission_id,
      )
      if (admissionSourceCaseId !== undefined) {
        binding = this.#syntheticCases.findMaterializationForInpatientCase(
          workspaceId,
          epoch,
          ctx.patient_id,
          admissionSourceCaseId,
        )
      }
    }

    return {
      admissionId: ctx.admission_id,
      clinicalCaseId: ctx.case_id,
      encounterId: ctx.encounter_id,
      isRevisit: revisitSourceCaseId !== undefined,
      outpatientCaseId: ctx.outpatient_case_id,
      patientId: ctx.patient_id,
      profileId: binding?.profile_id ?? null,
      profileRevision: binding?.profile_revision ?? null,
      syntheticCaseId: binding?.case_id ?? null,
      syntheticCaseRevision: binding?.case_revision ?? null,
    }
  }
}
