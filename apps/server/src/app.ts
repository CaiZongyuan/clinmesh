import { extname } from 'node:path'
import type { HealthResponse } from '@clinmesh/contracts/health'
import {
  modelUsageControlUpdateSchema,
  modelUsageFilterSchema,
  modelUsageReconcileSchema,
  modelUsageRepriceSchema,
  modelUsageRetentionUpdateSchema,
} from '@clinmesh/contracts/model-usage'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { AgentSessionError, type AgentSessionService } from './application/agent-session-service.ts'
import { ArtifactServiceError, type ArtifactService } from './application/artifact-service.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ExpectedVersionConflictError,
} from './application/command-executor.ts'
import { ConsultationDialogueError, type ConsultationDialogueService } from './application/consultation-dialogue-service.ts'
import type { InpatientService } from './application/inpatient-service.ts'
import { ModelUsagePolicyError } from './application/model-usage-control.ts'
import type { ModelUsageService } from './application/model-usage-service.ts'
import { OpenArtifactServiceError, type OpenArtifactService } from './application/open-artifact-service.ts'
import type { VoiceService } from './application/voice-service.ts'
import type { WorkflowService } from './application/workflow-service.ts'
import { createCapabilityStatement, isSupportedResourceType } from './fhir/capabilities.ts'
import { registerAgentSessionRoutes } from './http/agent-session-routes.ts'
import { registerArtifactRoutes } from './http/artifact-routes.ts'
import {
  apiErrorBody,
  ensureRequestCorrelationId,
  invalidInputResponse,
  requestCorrelationId,
  requestIdempotencyKey,
} from './http/http-helpers.ts'
import { registerOpenArtifactRoutes } from './http/open-artifact-routes.ts'
import { registerVoiceRoutes } from './http/voice-routes.ts'
import {
  FhirRepositoryError,
  type FhirRepository,
  type RepositoryContext,
} from './infrastructure/sqlite/fhir-repository.ts'
import { RegistrationNumberError } from './infrastructure/sqlite/registration-numbering.ts'
import { WorkspaceContextError } from './infrastructure/sqlite/workspace-repository.ts'
import { VoiceServiceError } from './infrastructure/voice/bailian-voice-config.ts'
import type { ModuleHost } from './kernel/index.ts'
import {
  BillingError,
  createBillingRouter,
  InsuranceError,
  isDomainCodedError,
  type BillingPort,
} from './modules/billing/index.ts'
import {
  AuthoredCasePackError,
  createCaseSimulationRouter,
  ImagingPreparationError,
  PathologyPreparationError,
  PatientPersonaError,
  PciCaseSourceError,
  ScenarioDataError,
  ScenarioError,
  SyntheticCaseVisitError,
  type CaseSimulationPort,
} from './modules/case-simulation/index.ts'
import {
  ClinicalQualityError,
  ClinicalQualityReadError,
  createCdsRouter,
  type CdsPort,
} from './modules/cds/index.ts'
import {
  createDataGovernanceRouter,
  DataGovernanceError,
  type DataGovernancePort,
} from './modules/data-governance/index.ts'
import {
  createDiagnosticsRouter,
  DiagnosticsError,
  ImagingStudyReadError,
  type DiagnosticsPort,
} from './modules/diagnostics/index.ts'
import {
  createHospitalCatalogRouter,
  LaboratoryServicePublisherError,
  ReferenceDataError,
  type LaboratoryServicePublisher,
  type ReferenceDataService,
} from './modules/hospital-catalog/index.ts'
import { createIdentityRouter, IdentityError, type IdentityService } from './modules/identity/index.ts'
import {
  createInpatientRouter,
  InpatientError,
  type InpatientPort,
} from './modules/inpatient/index.ts'
import {
  createOutpatientRouter,
  WorkflowError,
  type OutpatientPort,
} from './modules/outpatient/index.ts'
import {
  createPharmacyRouter,
  PharmacyError,
  type PharmacyPort,
} from './modules/pharmacy/index.ts'
import { reportRuntimeError } from './runtime-error-reporting.ts'

interface FhirRuntime {
  repository: FhirRepository
  resolveContext: (request: Request) => Promise<RepositoryContext> | RepositoryContext
}

export interface CreateAppOptions {
  billing?: BillingPort
  caseSimulation?: CaseSimulationPort
  cds?: CdsPort
  dataGovernance?: DataGovernancePort
  diagnostics?: DiagnosticsPort
  inpatientPort?: InpatientPort
  outpatient?: OutpatientPort
  pharmacy?: PharmacyPort
  moduleHost?: ModuleHost
  modelUsage?: ModelUsageService
  inpatient?: InpatientService
  fhir?: FhirRuntime
  identity?: IdentityService
  laboratoryServicePublisher?: LaboratoryServicePublisher
  consultationDialogue?: ConsultationDialogueService
  agentSessions?: AgentSessionService
  artifacts?: ArtifactService
  openArtifact?: OpenArtifactService
  voice?: VoiceService
  referenceData?: ReferenceDataService
  workflow?: WorkflowService
  webRoot?: string
}

function operationOutcome(code: string, diagnostics: string) {
  return {
    resourceType: 'OperationOutcome' as const,
    issue: [{ severity: 'error' as const, code, diagnostics }],
  }
}

function apiErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof ClinicalQualityError) {
    return context.json(apiErrorBody(context, error.code, error.message, undefined, undefined, error.check), error.status)
  }
  if (error instanceof DataGovernanceError) {
    const base = apiErrorBody(context, error.code, error.message)
    return context.json(
      error.details === undefined
        ? base
        : { ...base, error: { ...base.error, details: error.details } },
      error.status,
    )
  }
  if (
    error instanceof IdentityError
    || error instanceof ClinicalQualityReadError
    || error instanceof ModelUsagePolicyError
    || error instanceof BillingError
    || error instanceof InsuranceError
    || error instanceof InpatientError
    || error instanceof ConsultationDialogueError
    || error instanceof AgentSessionError
    || error instanceof ArtifactServiceError
    || error instanceof OpenArtifactServiceError
    || error instanceof VoiceServiceError
    || error instanceof LaboratoryServicePublisherError
    || error instanceof PatientPersonaError
    || error instanceof ImagingPreparationError
    || error instanceof PathologyPreparationError
    || error instanceof DiagnosticsError
    || error instanceof ImagingStudyReadError
    || error instanceof PharmacyError
    || error instanceof SyntheticCaseVisitError
    || error instanceof AuthoredCasePackError
    || error instanceof PciCaseSourceError
    || error instanceof ReferenceDataError
    || error instanceof ScenarioDataError
    || error instanceof ScenarioError
    || error instanceof WorkflowError
    || error instanceof RegistrationNumberError
    || error instanceof CommandReceiptNotFoundError
  ) {
    return context.json(apiErrorBody(
      context,
      error.code,
      error.message,
      error instanceof WorkflowError || error instanceof DiagnosticsError || error instanceof PharmacyError ? error.conflict : undefined,
      error instanceof WorkflowError || error instanceof DiagnosticsError || error instanceof PharmacyError || error instanceof InpatientError || error instanceof BillingError ? error.reason : undefined,
      error instanceof WorkflowError || error instanceof InpatientError || error instanceof PharmacyError ? error.clinicalQuality : undefined,
    ), error.status)
  }
  if (
    isDomainCodedError(error)
    && (error.status === 400 || error.status === 403 || error.status === 404 || error.status === 409 || error.status === 503)
  ) {
    return context.json(apiErrorBody(context, error.code, error.message, undefined, error.reason), error.status)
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

function fhirErrorStatus(error: FhirRepositoryError): 400 | 404 | 412 {
  if (error.code === 'NOT_FOUND') return 404
  if (error.code === 'CONFLICT') return 412
  return 400
}

function fhirIssueCode(error: FhirRepositoryError): string {
  if (error.code === 'NOT_SUPPORTED') return 'not-supported'
  if (error.code === 'NOT_FOUND') return 'not-found'
  if (error.code === 'CONFLICT') return 'conflict'
  return 'invalid'
}

function fhirErrorResponse(context: Context, error: unknown) {
  if (error instanceof IdentityError) {
    const code = error.status === 401 ? 'login' : 'forbidden'
    return context.json(operationOutcome(code, error.message), error.status, {
      'Content-Type': 'application/fhir+json',
    })
  }
  if (error instanceof FhirRepositoryError) {
    return context.json(operationOutcome(fhirIssueCode(error), error.message), fhirErrorStatus(error), {
      'Content-Type': 'application/fhir+json',
    })
  }
  throw error
}

function isServicePath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/') || path === '/fhir' || path.startsWith('/fhir/')
}

function isStaticAssetPath(path: string): boolean {
  return extname(path) !== ''
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono()

  app.use('*', async (context, next) => {
    const correlationId = ensureRequestCorrelationId(context)
    await next()
    context.header('X-Correlation-Id', correlationId)
  })

  app.onError((error, context) => {
    const correlationId = requestCorrelationId(context)
    reportRuntimeError({
      correlationId,
      error,
      method: context.req.method,
      route: context.req.routePath,
      scope: 'http',
    })
    context.header('X-Correlation-Id', correlationId)
    if (context.req.path === '/fhir' || context.req.path.startsWith('/fhir/')) {
      return context.json(
        operationOutcome('exception', 'The FHIR request could not be completed'),
        500,
        { 'Content-Type': 'application/fhir+json' },
      )
    }
    return context.json({
      error: {
        code: 'INTERNAL_ERROR',
        correlationId,
        message: 'The ClinMesh request could not be completed',
      },
    }, 500)
  })

  app.get('/api/health', (context) => {
    const response: HealthResponse = {
      service: 'clinmesh-server',
      status: 'ok',
      fhirVersion: '5.0.0',
    }
    return context.json(response)
  })

  if (options.moduleHost !== undefined) {
    app.route('/', options.moduleHost.app)
    if (!options.moduleHost.bootedModules.includes('drg-cn')) {
      app.all('/api/his/v1/inpatient/admissions/:admissionId/drg/*', (context) => (
        context.json(
          apiErrorBody(context, 'MODULE_DISABLED', 'Optional module "drg-cn" is disabled in the active Runtime Assembly Profile'),
          503,
        )
      ))
    }
  } else if (options.identity !== undefined) {
    app.route('/', createIdentityRouter({ identity: options.identity }))
    if (options.referenceData !== undefined || options.laboratoryServicePublisher !== undefined) {
      app.route('/', createHospitalCatalogRouter({
        identity: options.identity,
        ...(options.referenceData === undefined ? {} : { referenceData: options.referenceData }),
        ...(options.laboratoryServicePublisher === undefined
          ? {}
          : { laboratoryServicePublisher: options.laboratoryServicePublisher }),
      }))
    }
    if (options.dataGovernance !== undefined) {
      app.route('/', createDataGovernanceRouter({
        identity: options.identity,
        dataGovernance: options.dataGovernance,
      }))
    }
    if (options.billing !== undefined) {
      app.route('/', createBillingRouter({
        identity: options.identity,
        billing: options.billing,
      }))
    }
    if (options.cds !== undefined) {
      app.route('/', createCdsRouter({
        identity: options.identity,
        cds: options.cds,
      }))
    }
    if (options.diagnostics !== undefined) {
      app.route('/', createDiagnosticsRouter({
        identity: options.identity,
        diagnostics: options.diagnostics,
      }))
    }
    if (options.pharmacy !== undefined) {
      app.route('/', createPharmacyRouter({
        identity: options.identity,
        pharmacy: options.pharmacy,
      }))
    }
    const fallbackOutpatient = options.outpatient ?? options.workflow?.outpatientService
    if (fallbackOutpatient !== undefined) {
      app.route('/', createOutpatientRouter({
        identity: options.identity,
        outpatient: fallbackOutpatient,
      }))
    }
    const fallbackInpatient = options.inpatientPort ?? options.inpatient?.moduleService
    if (fallbackInpatient !== undefined) {
      app.route('/', createInpatientRouter({
        identity: options.identity,
        inpatient: fallbackInpatient,
      }))
    }
    if (options.caseSimulation !== undefined) {
      app.route('/', createCaseSimulationRouter({
        identity: options.identity,
        caseSimulation: options.caseSimulation,
      }))
    }
  }

  if (options.identity !== undefined && options.modelUsage !== undefined) {
    const identity = options.identity
    const usage = options.modelUsage
    app.get('/api/model-usage/retention', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.retention(session.actor.workspaceId))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.put('/api/model-usage/retention', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.updateRetention(session.actor, modelUsageRetentionUpdateSchema.parse(await context.req.json()), requestIdempotencyKey(context)))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/pricing', async (context) => {
      try {
        await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.pricing())
      } catch (error) { return apiErrorResponse(context, error) }
    })
    for (const operation of ['reconcile', 'reprice'] as const) {
      app.post(`/api/model-usage/requests/:attemptId/${operation}`, async (context) => {
        try {
          identity.assertTrustedMutation(context.req.raw.headers)
          const id = z.uuid().parse(context.req.param('attemptId'))
          const body: unknown = await context.req.json()
          const administrator = await identity.resolveAdministratorActor(context.req.raw.headers, context.req.raw.method, context.req.path)
          return context.json(operation === 'reconcile'
            ? usage.reconcile(administrator, id, modelUsageReconcileSchema.parse(body), requestIdempotencyKey(context), true)
            : usage.reprice(administrator, id, modelUsageRepriceSchema.parse(body), requestIdempotencyKey(context), true))
        } catch (error) { return apiErrorResponse(context, error) }
      })
    }
    app.get('/api/model-usage/control', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.controlFor(session.actor))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.put('/api/model-usage/control', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.updateControl(session.actor, modelUsageControlUpdateSchema.parse(await context.req.json()), requestIdempotencyKey(context)))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/overview', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.overview(session.actor, modelUsageFilterSchema.parse(context.req.query())))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/requests', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.list(session.actor, modelUsageFilterSchema.parse(context.req.query())))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/requests/:attemptId', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const record = usage.detail(session.actor, z.string().uuid().parse(context.req.param('attemptId')))
        return record === undefined ? context.json(apiErrorBody(context, 'NOT_FOUND', 'The model request was not found'), 404) : context.json(record)
      } catch (error) { return apiErrorResponse(context, error) }
    })
  }

  if (options.identity !== undefined && options.workflow !== undefined) {
    const identity = options.identity
    const workflow = options.workflow

    app.get('/api/his/v1/command-receipts', async (context) => {
      try {
        const query = z.object({
          idempotencyKey: z.string().min(8).max(128),
          operationId: z.string().min(1).max(128),
        }).strict().parse(context.req.query())
        return context.json(workflow.commandReceipt(
          await identity.resolveReceiptActor(
            context.req.raw.headers,
            context.req.raw.method,
            context.req.path,
            query.operationId,
          ),
          query.operationId,
          query.idempotencyKey,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
  }

  app.get('/fhir/R5/metadata', async (context) => {
    try {
      await options.fhir?.resolveContext(context.req.raw)
      return context.json(
        createCapabilityStatement({ includeResources: options.fhir !== undefined }),
        200,
        { 'Content-Type': 'application/fhir+json' },
      )
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  if (options.fhir !== undefined) {
    const fhirRuntime = options.fhir

    app.put('/fhir/R5/:resourceType/:resourceId', (context) => {
      const resourceType = context.req.param('resourceType')
      const diagnostic = isSupportedResourceType(resourceType)
        ? `Direct update of ${resourceType} is not supported; use the owning business command`
        : `Resource type ${resourceType} is not supported`
      return context.json(operationOutcome('not-supported', diagnostic), 405, {
        Allow: 'GET',
        'Content-Type': 'application/fhir+json',
      })
    })

    app.get('/fhir/R5/:resourceType/:resourceId/_history/:versionId', async (context) => {
      try {
        const resourceType = context.req.param('resourceType')
        if (!isSupportedResourceType(resourceType)) {
          throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
        }
        const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
        const resource = fhirRuntime.repository.vread(
          repositoryContext,
          resourceType,
          context.req.param('resourceId'),
          context.req.param('versionId'),
        )
        return context.json(resource, 200, {
          'Content-Type': 'application/fhir+json',
          ETag: `W/"${resource.meta?.versionId}"`,
        })
      } catch (error) {
        return fhirErrorResponse(context, error)
      }
    })

    app.get('/fhir/R5/:resourceType/:resourceId/_history', async (context) => {
      try {
        const resourceType = context.req.param('resourceType')
        if (!isSupportedResourceType(resourceType)) {
          throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
        }
        const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
        const resources = fhirRuntime.repository.history(
          repositoryContext,
          resourceType,
          context.req.param('resourceId'),
        )
        const baseUrl = new URL(context.req.url)
        const body = {
          resourceType: 'Bundle' as const,
          type: 'history' as const,
          total: resources.length,
          link: [{ relation: 'self', url: baseUrl.toString() }],
          entry: resources.map(resource => ({
            fullUrl: new URL(`/fhir/R5/${resource.resourceType}/${resource.id}`, baseUrl).toString(),
            resource,
          })),
        }
        return context.json(body, 200, { 'Content-Type': 'application/fhir+json' })
      } catch (error) {
        return fhirErrorResponse(context, error)
      }
    })

    app.get('/fhir/R5/:resourceType/:resourceId', async (context) => {
      try {
        const resourceType = context.req.param('resourceType')
        if (!isSupportedResourceType(resourceType)) {
          throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
        }
        const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
        const resource = fhirRuntime.repository.read(
          repositoryContext,
          resourceType,
          context.req.param('resourceId'),
        )
        return context.json(resource, 200, {
          'Content-Type': 'application/fhir+json',
          ETag: `W/"${resource.meta?.versionId}"`,
        })
      } catch (error) {
        return fhirErrorResponse(context, error)
      }
    })

    app.get('/fhir/R5/:resourceType', async (context) => {
      try {
        const resourceType = context.req.param('resourceType')
        if (!isSupportedResourceType(resourceType)) {
          throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
        }
        const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
        const url = new URL(context.req.url)
        const page = fhirRuntime.repository.search(repositoryContext, resourceType, url.searchParams)
        const links = [{ relation: 'self', url: url.toString() }]
        if (page.nextCursor !== undefined) {
          const nextUrl = new URL(url)
          nextUrl.searchParams.set('_cursor', page.nextCursor)
          links.push({ relation: 'next', url: nextUrl.toString() })
        }
        const body = {
          resourceType: 'Bundle' as const,
          type: 'searchset' as const,
          ...(page.total === undefined ? {} : { total: page.total }),
          link: links,
          entry: page.resources.map(resource => ({
            fullUrl: new URL(`/fhir/R5/${resource.resourceType}/${resource.id}`, url).toString(),
            resource,
          })),
        }
        return context.json(body, 200, { 'Content-Type': 'application/fhir+json' })
      } catch (error) {
        return fhirErrorResponse(context, error)
      }
    })

    app.all('/fhir/R5/*', (context) => {
      if (context.req.method === 'GET') {
        return context.json(operationOutcome('not-found', 'The requested FHIR endpoint was not found'), 404, {
          'Content-Type': 'application/fhir+json',
        })
      }
      return context.json(operationOutcome(
        'not-supported',
        `FHIR ${context.req.method} is not supported; use the owning business command`,
      ), 405, {
        Allow: 'GET',
        'Content-Type': 'application/fhir+json',
      })
    })
  }

  if (options.identity !== undefined && options.agentSessions !== undefined) {
    registerAgentSessionRoutes(app, {
      identity: options.identity,
      agentSessions: options.agentSessions,
      apiErrorResponse,
    })
    if (options.artifacts !== undefined) {
      registerArtifactRoutes(app, {
        identity: options.identity,
        artifacts: options.artifacts,
        agentSessions: options.agentSessions,
        apiErrorResponse,
      })
    }
    if (options.openArtifact !== undefined) {
      registerOpenArtifactRoutes(app, {
        identity: options.identity,
        agentSessions: options.agentSessions,
        openArtifact: options.openArtifact,
        apiErrorResponse,
      })
    }
  }

  if (options.identity !== undefined && options.voice !== undefined) {
    registerVoiceRoutes(app, {
      identity: options.identity,
      voice: options.voice,
      apiErrorResponse,
    })
  }

  if (options.webRoot !== undefined) {
    // Allow opaque-origin (<iframe sandbox="allow-scripts">) widget runtime pages to load
    // their own static JS/CSS module assets without ever granting allow-same-origin.
    app.use('/assets/*', async (context, next) => {
      await next()
      if (context.req.method === 'GET' || context.req.method === 'HEAD') {
        context.header('Access-Control-Allow-Origin', '*')
      }
    })
    app.use('/widget-runtime/*', async (context, next) => {
      await next()
      if (context.req.method === 'GET' || context.req.method === 'HEAD') {
        context.header('Access-Control-Allow-Origin', '*')
      }
    })
    app.use('*', serveStatic({ root: options.webRoot, precompressed: true }))
    const serveEntryPoint = serveStatic({ root: options.webRoot, path: 'index.html' })

    app.get('*', async (context, next) => {
      if (isServicePath(context.req.path) || isStaticAssetPath(context.req.path)) return context.notFound()

      const response = await serveEntryPoint(context, next)
      return response ?? context.notFound()
    })
  }

  return app
}
