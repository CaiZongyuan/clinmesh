import {
  approveHospitalConceptMappingsInputSchema,
  deprecateHospitalConceptMappingsInputSchema,
  hospitalConceptMappingListQuerySchema,
  proposeHospitalConceptMappingsInputSchema,
  rejectHospitalConceptMappingsInputSchema,
} from '@clinmesh/contracts/concept-vocabulary'
import {
  laboratoryServiceCandidateSearchInputSchema,
  laboratoryServicePublicationJobSchema,
  publishLaboratoryServicesRequestSchema,
} from '@clinmesh/contracts/his'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  CommandConflictError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import type { LaboratoryServicePublisher } from '../application/laboratory-service-publisher.ts'
import type { ReferenceDataService } from '../application/reference-data-service.ts'
import {
  ConceptMappingError,
  LaboratoryServicePublisherError,
  ReferenceDataError,
  type ConceptMappingPort,
} from '../ports.ts'

const referenceCatalogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  query: z.string().trim().min(2).max(100).optional(),
}).strict()

const referenceMedicationCatalogQuerySchema = referenceCatalogQuerySchema.extend({
  productId: z.string().trim().min(1).max(256).optional(),
  query: z.string().trim().min(1).max(100).optional(),
}).strict()

const laboratoryServiceCandidateQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  panelOnly: z.enum(['false', 'true']).transform(value => value === 'true').default(false),
  query: z.string().trim().min(2).max(100).optional(),
  sourceDataset: z.enum(['laboratory-cn', 'loinc-zh-cn']).optional(),
}).strict()

function parseReferenceCatalogQuery(context: Context): {
  page: number
  pageSize: number
  query?: string
} {
  const parsed = referenceCatalogQuerySchema.parse(context.req.query())
  return {
    page: parsed.page,
    pageSize: parsed.pageSize,
    ...(parsed.query === undefined ? {} : { query: parsed.query }),
  }
}

function parseReferenceMedicationCatalogQuery(context: Context): {
  page: number
  pageSize: number
  productId?: string
  query?: string
} {
  const parsed = referenceMedicationCatalogQuerySchema.parse(context.req.query())
  return {
    page: parsed.page,
    pageSize: parsed.pageSize,
    ...(parsed.productId === undefined ? {} : { productId: parsed.productId }),
    ...(parsed.query === undefined ? {} : { query: parsed.query }),
  }
}

function parseLaboratoryServiceCandidateQuery(context: Context) {
  const parsed = laboratoryServiceCandidateSearchInputSchema.parse(
    laboratoryServiceCandidateQuerySchema.parse(context.req.query()),
  )
  return {
    page: parsed.page,
    pageSize: parsed.pageSize,
    panelOnly: parsed.panelOnly,
    ...(parsed.query === undefined ? {} : { query: parsed.query }),
    ...(parsed.sourceDataset === undefined ? {} : { sourceDataset: parsed.sourceDataset }),
  }
}

const conceptMappingListQueryHttpSchema = z.object({
  asOf: z.string().optional(),
  domain: z.string().optional(),
  hospitalId: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  reviewQueueOnly: z.enum(['false', 'true']).transform(value => value === 'true').optional(),
  reviewStatus: z.string().optional(),
  sourceCode: z.string().optional(),
  sourceKind: z.string().optional(),
  sourceSystem: z.string().optional(),
  targetConceptCode: z.string().optional(),
}).strict()

const conceptMappingProposeRequestSchema = z.object({
  input: proposeHospitalConceptMappingsInputSchema,
}).strict()

const conceptMappingApproveRequestSchema = z.object({
  input: approveHospitalConceptMappingsInputSchema,
}).strict()

const conceptMappingRejectRequestSchema = z.object({
  input: rejectHospitalConceptMappingsInputSchema,
}).strict()

const conceptMappingDeprecateRequestSchema = z.object({
  input: deprecateHospitalConceptMappingsInputSchema,
}).strict()

function parseConceptMappingListQuery(context: Context) {
  const coerced = conceptMappingListQueryHttpSchema.parse(context.req.query())
  return hospitalConceptMappingListQuerySchema.parse(coerced)
}

function catalogErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (
    error instanceof IdentityError
    || error instanceof ReferenceDataError
    || error instanceof LaboratoryServicePublisherError
    || error instanceof ConceptMappingError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (
    error instanceof CommandConflictError
    || error instanceof ExpectedVersionConflictError
    || error instanceof FhirRepositoryError
    || error instanceof WorkspaceContextError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export interface HospitalCatalogRouterDeps {
  readonly identity: IdentityPort
  readonly referenceData?: ReferenceDataService
  readonly laboratoryServicePublisher?: LaboratoryServicePublisher
  readonly conceptMappings?: ConceptMappingPort
}

export function createHospitalCatalogRouter(deps: HospitalCatalogRouterDeps): Hono {
  const router = new Hono()
  const { identity, referenceData, laboratoryServicePublisher, conceptMappings } = deps

  if (referenceData !== undefined) {
    router.get('/api/his/v1/reference-data/offline-inventories', async (context) => {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(referenceData.offlineInventories(actor, context.req.query()))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })

    router.get('/api/his/v1/reference-data/releases', async (context) => {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(referenceData.list(actor))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })

    router.get('/api/his/v1/reference-catalogs/diagnoses', async (context) => {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(referenceData.searchDiagnoses(
          actor,
          referenceCatalogQuerySchema.extend({ conceptId: z.string().trim().min(1).max(256).optional() }).strict().parse(context.req.query()),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })

    router.get('/api/his/v1/reference-catalogs/medications', async (context) => {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(referenceData.searchMedications(
          actor,
          parseReferenceMedicationCatalogQuery(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })

    router.get('/api/his/v1/reference-catalogs/laboratory', async (context) => {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(referenceData.searchLaboratory(
          actor,
          parseReferenceCatalogQuery(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })
  }

  if (laboratoryServicePublisher !== undefined) {
    const resolveActor = (context: Context) => identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )

    router.get('/api/his/v1/admin/laboratory-services/candidates', async (context) => {
      try {
        return context.json(laboratoryServicePublisher.candidates(
          await resolveActor(context),
          parseLaboratoryServiceCandidateQuery(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })

    router.post('/api/his/v1/admin/laboratory-services/actions/publish', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const request = publishLaboratoryServicesRequestSchema.parse(await context.req.json())
        return context.json(await laboratoryServicePublisher.enqueue({
          context: await resolveActor(context),
          entries: request.input.entries,
          idempotencyKey: requestIdempotencyKey(context),
        }))
      } catch (error) {
        return catalogErrorResponse(context, error, 'The Laboratory Service publication request is invalid')
      }
    })

    router.get('/api/his/v1/admin/laboratory-services/jobs/:jobId', async (context) => {
      try {
        const jobId = laboratoryServicePublicationJobSchema.shape.jobId.parse(
          context.req.param('jobId'),
        )
        return context.json(laboratoryServicePublisher.getJob(
          await resolveActor(context),
          jobId,
        ))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })
  }

  if (conceptMappings !== undefined) {
    const resolveActor = (context: Context) => identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )

    router.get('/api/his/v1/catalogs/concept-mappings', async (context) => {
      try {
        return context.json(conceptMappings.list(
          await resolveActor(context),
          parseConceptMappingListQuery(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error)
      }
    })

    router.post('/api/his/v1/catalogs/concept-mappings/proposals', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveActor(context)
        const request = conceptMappingProposeRequestSchema.parse(await context.req.json())
        return context.json(conceptMappings.propose(
          actor,
          request.input,
          requestIdempotencyKey(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error, '术语映射提议请求参数无效')
      }
    })

    router.post('/api/his/v1/catalogs/concept-mappings/actions/approve', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveActor(context)
        const request = conceptMappingApproveRequestSchema.parse(await context.req.json())
        return context.json(conceptMappings.approve(
          actor,
          request.input,
          requestIdempotencyKey(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error, '术语映射批准请求参数无效')
      }
    })

    router.post('/api/his/v1/catalogs/concept-mappings/actions/reject', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveActor(context)
        const request = conceptMappingRejectRequestSchema.parse(await context.req.json())
        return context.json(conceptMappings.reject(
          actor,
          request.input,
          requestIdempotencyKey(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error, '术语映射驳回请求参数无效')
      }
    })

    router.post('/api/his/v1/catalogs/concept-mappings/actions/deprecate', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveActor(context)
        const request = conceptMappingDeprecateRequestSchema.parse(await context.req.json())
        return context.json(conceptMappings.deprecate(
          actor,
          request.input,
          requestIdempotencyKey(context),
        ))
      } catch (error) {
        return catalogErrorResponse(context, error, '术语映射作废请求参数无效')
      }
    })
  }

  return router
}
