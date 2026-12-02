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
