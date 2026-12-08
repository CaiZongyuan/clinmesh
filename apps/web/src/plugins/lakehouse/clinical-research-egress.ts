export interface ClinicalResearchCsvExportContext {
  readonly workspaceId: string
  readonly roleCode: string
  readonly rowCount: number
}

/**
 * Single egress call site for clinical-research CSV exports (merged into the
 * `lakehouse` plugin). W2-8 (#751) wires deployment policy checks here in one line.
 */
export function assertClinicalResearchCsvExportAllowed(_context: ClinicalResearchCsvExportContext): void {
  // Policy check hook reserved for W2-8 (#751).
}
