import {
  assetLicenseSchema,
  assetOriginSchema,
  assetSourceSchema,
  dataClassificationSchema,
  deidentificationAttestationSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
} from '@clinmesh/contracts/data-foundation'
import { patientPersonaContentSchema } from '@clinmesh/contracts/scenario'
import { z } from 'zod'

export type LakehouseModuleErrorStatus = 400 | 403 | 404 | 409 | 500 | 502 | 503

export class LakehouseModuleError extends Error {
  readonly code: string
  readonly status: LakehouseModuleErrorStatus
  readonly details?: Record<string, unknown>

  constructor(
    code: string,
    message: string,
    status: LakehouseModuleErrorStatus,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'LakehouseModuleError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export const lakehouseTableNameParamSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'Lakehouse table name must be lowercase snake_case')

export const lakehouseQueryBodySchema = z.object({
  version: z.coerce.number().int().positive().optional(),
  columns: z.array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/)).max(128).optional(),
  whereSql: z.string().trim().min(1).max(2_000).optional(),
  orderBy: z.string().trim().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(10_000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
}).strict()

export const lakehouseQueryParamsSchema = z.object({
  version: z.coerce.number().int().positive().optional(),
  whereSql: z.string().trim().min(1).max(2_000).optional(),
  orderBy: z.string().trim().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(10_000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
}).strict()

export const lakehouseFhirToGoldenCaseRequestSchema = z.object({
  bundle: z.unknown(),
  datasetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema.default('1.0.0'),
  title: z.string().trim().min(1).max(512).optional(),
  description: z.string().trim().max(4_000).optional(),
  origin: assetOriginSchema,
  classification: dataClassificationSchema,
  source: assetSourceSchema,
  license: assetLicenseSchema,
  deidentification: deidentificationAttestationSchema.optional(),
  packId: safeSingleSegmentIdSchema,
  packVersion: safeSingleSegmentVersionSchema.default('1.0.0'),
  caseId: safeSingleSegmentIdSchema.optional(),
  patientId: z.string().trim().min(1).max(256).optional(),
  indexEncounterReference: z.string().trim().min(1).max(512).optional(),
  persona: patientPersonaContentSchema.optional(),
  buildDatasetPackage: z.boolean().default(false),
  datasetPackageId: safeSingleSegmentIdSchema.optional(),
  remoteId: safeSingleSegmentIdSchema.optional(),
}).strict()

export type LakehouseQueryBody = z.infer<typeof lakehouseQueryBodySchema>
export type LakehouseQueryParams = z.infer<typeof lakehouseQueryParamsSchema>
export type LakehouseFhirToGoldenCaseRequest = z.infer<typeof lakehouseFhirToGoldenCaseRequestSchema>

export const lakehouseResearchCohortRowSchema = z.object({
  id: z.string().trim().min(1).max(128),
  identifier: z.string().trim().max(128).default(''),
  name: z.string().trim().max(256).default(''),
  gender: z.string().trim().max(32).default('unknown'),
  birthDate: z.string().trim().max(32).default(''),
  age: z.number().int().min(0).max(150).nullable().optional(),
}).strict()

export const lakehouseResearchCsvExportRequestSchema = z.object({
  rows: z.array(lakehouseResearchCohortRowSchema).min(1).max(5_000).optional(),
  query: z.string().trim().max(128).optional(),
  gender: z.enum(['all', 'male', 'female']).optional(),
  selectedIds: z.array(z.string().trim().min(1).max(128)).max(5_000).optional(),
}).strict()

export type LakehouseResearchCohortRow = z.infer<typeof lakehouseResearchCohortRowSchema>
export type LakehouseResearchCsvExportRequest = z.infer<typeof lakehouseResearchCsvExportRequestSchema>

function escapeResearchCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`
  }
  return value
}

export function formatResearchCohortCsv(rows: readonly LakehouseResearchCohortRow[]): string {
  const header = ['PatientID', 'Identifier', 'Name', 'Gender', 'BirthDate', 'Age']
  const lines = [
    header.join(','),
    ...rows.map(row => [
      row.id,
      row.identifier,
      row.name,
      row.gender,
      row.birthDate,
      row.age === null || row.age === undefined ? '' : String(row.age),
    ].map(escapeResearchCsvCell).join(',')),
  ]
  return `\uFEFF${lines.join('\n')}`
}
