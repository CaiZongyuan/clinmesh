import {
  BillingError,
  createBillingRouter,
  InsuranceError,
  isDomainCodedError,
  type BillingPort,
} from './modules/billing/index.ts'
import {
  ClinicalQualityError,
  ClinicalQualityReadError,
  createCdsRouter,
  type CdsPort,
} from './modules/cds/index.ts'
import {
  createDiagnosticsRouter,
  DiagnosticsError,
  ImagingStudyReadError,
  type DiagnosticsPort,
  type ImagingStudyReader,
  type PathologySlideReader,
} from './modules/diagnostics/index.ts'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { inpatientOrderSetDraftQuerySchema, orderSetDraftQuerySchema, orderSetTemplateListQuerySchema } from '@clinmesh/contracts/order-set-templates'
import { inpatientPciSelectionConfirmInputSchema, inpatientPciSelectionSaveInputSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientRecordSubmitInputSchema, inpatientRecordReviewInputSchema, inpatientRecordArchiveInputSchema } from '@clinmesh/contracts/inpatient-record'
import { inpatientDischargeInputSchema, inpatientDischargeIssueInputSchema, inpatientSettleInputSchema, inpatientDepartInputSchema } from '@clinmesh/contracts/inpatient-discharge'
import { inpatientSurgeryRequestBodySchema, inpatientLegacySurgeryRequestBodySchema, inpatientSurgeryConfirmConsentBodySchema, inpatientSurgeryActionInputSchema, inpatientSurgeryExecuteInputSchema, inpatientSurgeryStartInputSchema, inpatientSurgeryRecordMaterialInputSchema, inpatientSurgeryRecordMedicationInputSchema, inpatientSurgerySupplementMaterialInputSchema, inpatientSurgeryCorrectMaterialInputSchema, inpatientSurgeryCompleteInputSchema, inpatientSurgeryCompletionReviewInputSchema, inpatientSurgeryCompletionPreviewSchema, inpatientSurgeryConvertToPciInputSchema, inpatientSurgeryFinalizeStandbyInputSchema } from '@clinmesh/contracts/inpatient-surgery'
import { inpatientTransferRequestInputSchema,inpatientTransferActionInputSchema,inpatientTransferReceiveInputSchema } from '@clinmesh/contracts/inpatient-transfer'
import { inpatientChargeReverseInputSchema, inpatientExecutionActionInputSchema, inpatientDispenseInputSchema, inpatientOrderIssueInputSchema, inpatientOrderActionInputSchema, inpatientOrderReasonInputSchema, inpatientDiagnosisConfirmInputSchema } from '@clinmesh/contracts/inpatient-clinical'
import { authoredCasePackPrepareRequestSchema, inpatientPciDataPrepareRequestSchema, pciCaseSourcePrepareRequestSchema, startSyntheticInpatientCaseRequestSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { InpatientError, type InpatientService } from './application/inpatient-service.ts'
import { inpatientRegistrationInputSchema, inpatientBedInputSchema, inpatientSwapInputSchema, advanceVirtualTimeInputSchema, inpatientReferralInputSchema } from '@clinmesh/contracts/inpatient'
import { modelUsageFilterSchema, modelUsageControlUpdateSchema, modelUsageReconcileSchema, modelUsageRepriceSchema, modelUsageRetentionUpdateSchema } from '@clinmesh/contracts/model-usage'
import { ModelUsagePolicyError } from './application/model-usage-control.ts'
import type { ModelUsageService } from './application/model-usage-service.ts'
import { extname } from 'node:path'
import type { HealthResponse } from '@clinmesh/contracts/health'
import { syntheticCaseRegistrationListInputSchema } from '@clinmesh/contracts/his-operations'
import {
  resetScenarioRequestSchema,
  doctorQueueViewSchema,
  completeHospitalServiceRequestSchema,
  completeEncounterRequestSchema,
  confirmDiagnosisRequestSchema,
  confirmNoMedicationRequestSchema,
  deletePrescriptionDraftRequestSchema,
  issuePrescriptionRequestSchema,
  orderHospitalServiceRequestSchema,
  previewClinicalDocumentSignRequestSchema,
  cancelClinicalDocumentSignRequestSchema,
  reviseClinicalDocumentRequestSchema,
  saveClinicalDocumentDraftRequestSchema,
  confirmClinicalVisitKindRequestSchema,
  saveDiagnosisDraftRequestSchema,
  savePrescriptionDraftRequestSchema,
  signClinicalDocumentRequestSchema,
  withdrawPrescriptionRequestSchema,
} from '@clinmesh/contracts/his'
import { referenceDataItemIdSchema } from '@clinmesh/contracts/reference-data'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { prepareImagingCasesRequestSchema } from '@clinmesh/contracts/imaging'
import { preparePathologyCasesRequestSchema } from '@clinmesh/contracts/pathology'
import type { ImagingResultResolver } from './application/imaging-result-resolver.ts'
import type { ImagingAssetLibrary } from './infrastructure/imaging-assets/imaging-asset-library.ts'
import { PathologyPreparationError, type PathologyPreparationService } from './application/pathology-preparation-service.ts'
import type { PathologyResultResolver } from './application/pathology-result-resolver.ts'
import {
  selectPatientPersonaRevisionRequestSchema,
  startSyntheticCaseRequestSchema,
  updateSyntheticPatientProfileRequestSchema,
} from '@clinmesh/contracts/scenario'
import type { IdentityService } from './modules/identity/index.ts'
import { createIdentityRouter, IdentityError } from './modules/identity/index.ts'
import type { InvestigationService } from './application/investigation-service.ts'
import {
  createHospitalCatalogRouter,
  LaboratoryServicePublisherError,
  ReferenceDataError,
  type LaboratoryServicePublisher,
  type ReferenceDataService,
} from './modules/hospital-catalog/index.ts'
import {
  createDataGovernanceRouter,
  DataGovernanceError,
  type DataGovernancePort,
} from './modules/data-governance/index.ts'
import type { ModuleHost } from './kernel/index.ts'
import {
  apiErrorBody,
  ensureRequestCorrelationId,
  invalidInputResponse,
  requestCorrelationId,
  requestIdempotencyKey,
} from './http/http-helpers.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ExpectedVersionConflictError,
} from './application/command-executor.ts'
import type { ScenarioService } from './application/scenario-service.ts'
import { ScenarioError } from './application/scenario-service.ts'
import type { ScenarioDataService } from './application/scenario-data/scenario-data-service.ts'
import { ScenarioDataError } from './application/scenario-data/scenario-data-service.ts'
import { ConsultationDialogueError, type ConsultationDialogueService } from './application/consultation-dialogue-service.ts'
import { AgentSessionError, type AgentSessionService } from './application/agent-session-service.ts'
import { ArtifactServiceError, type ArtifactService } from './application/artifact-service.ts'
import { OpenArtifactServiceError, type OpenArtifactService } from './application/open-artifact-service.ts'
import { registerAgentSessionRoutes } from './http/agent-session-routes.ts'
import { registerArtifactRoutes } from './http/artifact-routes.ts'
import { registerOpenArtifactRoutes } from './http/open-artifact-routes.ts'
import type { VoiceService } from './application/voice-service.ts'
import { VoiceServiceError } from './infrastructure/voice/bailian-voice-config.ts'
import { registerVoiceRoutes } from './http/voice-routes.ts'
import { createPatientPersonaRevisionFromEditRequestSchema } from '@clinmesh/contracts/scenario'
import type { PatientPersonaService } from './application/patient-persona-service.ts'
import { PatientPersonaError } from './application/patient-persona-service.ts'
import {
  ImagingPreparationError,
  type ImagingPreparationService,
} from './application/imaging-preparation-service.ts'
import type { SyntheticCaseVisitService } from './application/synthetic-case-visit-service.ts'
import { SyntheticCaseVisitError } from './application/synthetic-case-visit-service.ts'
import { AuthoredCasePackError } from './application/scenario-data/authored-case-pack-service.ts'
import { PciCaseSourceError } from './application/scenario-data/pci-case-source.ts'
import type { WorkflowService } from './application/workflow-service.ts'
import { WorkflowError } from './application/workflow-service.ts'
import { RegistrationNumberError } from './infrastructure/sqlite/registration-numbering.ts'
import type { DoctorRecommendationsService } from './application/doctor-recommendations-service.ts'
import { doctorRecommendationKindSchema, confirmDoctorPreparationRequestSchema } from '@clinmesh/contracts/doctor-recommendations'
import { createCapabilityStatement } from './fhir/capabilities.ts'
import { isSupportedResourceType } from './fhir/capabilities.ts'
import {
  FhirRepositoryError,
  type FhirRepository,
  type RepositoryContext,
} from './infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceContextError } from './infrastructure/sqlite/workspace-repository.ts'
import { reportRuntimeError } from './runtime-error-reporting.ts'
import {
  doctorCaseHistoryInputSchema,
  doctorCaseHistoryDetailInputSchema,
} from '@clinmesh/contracts/agent'

interface FhirRuntime {
  repository: FhirRepository
  resolveContext: (request: Request) => Promise<RepositoryContext> | RepositoryContext
}

export interface CreateAppOptions {
  billing?: BillingPort
  cds?: CdsPort
  dataGovernance?: DataGovernancePort
  diagnostics?: DiagnosticsPort
  moduleHost?: ModuleHost
  modelUsage?: ModelUsageService
  inpatient?: InpatientService
  doctorRecommendations?: DoctorRecommendationsService
  caseVisits?: SyntheticCaseVisitService
  fhir?: FhirRuntime
  identity?: IdentityService
  imaging?: { library: ImagingAssetLibrary; reader: ImagingStudyReader; results: ImagingResultResolver }
  imagingPreparation?: ImagingPreparationService
  pathology?: {
    preparation: PathologyPreparationService
    reader: PathologySlideReader
    results: PathologyResultResolver
  }
  investigation?: InvestigationService
  laboratoryServicePublisher?: LaboratoryServicePublisher
  consultationDialogue?: ConsultationDialogueService
  agentSessions?: AgentSessionService
  artifacts?: ArtifactService
  openArtifact?: OpenArtifactService
  voice?: VoiceService
  patientPersona?: PatientPersonaService
  referenceData?: ReferenceDataService
  scenario?: ScenarioService
  scenarioData?: ScenarioDataService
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
      error instanceof WorkflowError || error instanceof DiagnosticsError ? error.conflict : undefined,
      error instanceof WorkflowError || error instanceof DiagnosticsError || error instanceof InpatientError || error instanceof BillingError ? error.reason : undefined,
      error instanceof WorkflowError || error instanceof InpatientError ? error.clinicalQuality : undefined,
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
  }

  if (options.identity !== undefined && options.modelUsage !== undefined) {
    const identity = options.identity
    const usage = options.modelUsage
    app.get('/api/model-usage/retention', async context => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.retention(session.actor.workspaceId))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.put('/api/model-usage/retention', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.updateRetention(session.actor, modelUsageRetentionUpdateSchema.parse(await context.req.json()), requestIdempotencyKey(context)))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/pricing', async context => {
      try {
        await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.pricing())
      } catch (error) { return apiErrorResponse(context, error) }
    })
    for (const operation of ['reconcile', 'reprice'] as const) {
      app.post(`/api/model-usage/requests/:attemptId/${operation}`, async context => {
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
    app.get('/api/model-usage/control', async context => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.controlFor(session.actor))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.put('/api/model-usage/control', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.updateControl(session.actor, modelUsageControlUpdateSchema.parse(await context.req.json()), requestIdempotencyKey(context)))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/overview', async context => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.overview(session.actor, modelUsageFilterSchema.parse(context.req.query())))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/requests', async context => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(usage.list(session.actor, modelUsageFilterSchema.parse(context.req.query())))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/model-usage/requests/:attemptId', async context => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const record = usage.detail(session.actor, z.string().uuid().parse(context.req.param('attemptId')))
        return record === undefined ? context.json(apiErrorBody(context, 'NOT_FOUND', 'The model request was not found'), 404) : context.json(record)
      } catch (error) { return apiErrorResponse(context, error) }
    })
  }

  if (options.identity !== undefined && options.scenario !== undefined) {
    const identity = options.identity
    const scenario = options.scenario
    app.get('/api/sim/v1/scenario-runs/current', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(scenario.current(session.actor))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/sim/v1/scenario-runs/:scenarioRunId/actions/reset', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const request = resetScenarioRequestSchema.parse(await context.req.json())
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(scenario.reset({
          clearPatientLibrary: request.clearPatientLibrary,
          context: session.actor,
          idempotencyKey,
          scenarioRunId: context.req.param('scenarioRunId'),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/sim/v1/scenarios/actions/install', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const input = z.object({
          kind: z.enum(['candidate', 'density']),
        }).parse(await context.req.json())
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(scenario.install({
          context: session.actor,
          idempotencyKey,
          kind: input.kind,
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Scenario installation request is invalid')
      }
    })
  }

  if (options.identity !== undefined && options.scenarioData !== undefined) {
    const identity = options.identity
    const scenarioData = options.scenarioData
    app.post('/api/sim/v1/synthetic-cases/pci/prepare', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = pciCaseSourcePrepareRequestSchema.parse(await context.req.json())
        const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
        return context.json(scenarioData.preparePciCaseSource(actor, body.input,
          z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/sim/v1/synthetic-cases/authored-pack', async context => {
      try {
        const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
        context.header('cache-control', 'private, no-store')
        return context.json(scenarioData.readAuthoredCasePack(actor))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/sim/v1/synthetic-cases/authored-pack/prepare', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = authoredCasePackPrepareRequestSchema.parse(await context.req.json())
        const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
        return context.json(scenarioData.prepareAuthoredCasePack(actor, body.input,
          z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/sim/v1/synthetic-patients', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          search: z.string().trim().min(1).max(120).optional(),
        }).parse(context.req.query())
        return context.json(scenarioData.listSyntheticPatients(session.actor, {
          page: query.page,
          pageSize: query.pageSize,
          ...(query.search === undefined ? {} : { search: query.search }),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/admin/synthetic-cases/:caseId/truth', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const caseId = z.string().min(1).max(128).parse(context.req.param('caseId'))
        return context.json(scenarioData.getAdministratorCaseTruth(session.actor, caseId))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/synthetic-cases/:caseId/history/detail', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const query = z.object({
          sourceReference: z.string().min(1).max(512),
        }).parse(context.req.query())
        return context.json(scenarioData.getSyntheticCaseHistoryDetail(
          session.actor,
          context.req.param('caseId'),
          query.sourceReference,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/synthetic-cases/:caseId/history', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(20).default(20),
        }).parse(context.req.query())
        return context.json(scenarioData.listSyntheticCaseHistory(session.actor, {
          caseId: context.req.param('caseId'),
          page: query.page,
          pageSize: query.pageSize,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/synthetic-cases/:caseId', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(scenarioData.getSyntheticCase(
          session.actor,
          context.req.param('caseId'),
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/synthetic-patients/:profileId', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(scenarioData.getSyntheticPatient(
          session.actor,
          context.req.param('profileId'),
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.put('/api/sim/v1/synthetic-patients/:profileId', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const body = updateSyntheticPatientProfileRequestSchema.parse(await context.req.json())
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(scenarioData.updateSyntheticPatient({
          context: session.actor,
          expectedRevision: body.expectedRevision,
          idempotencyKey,
          identity: body.input,
          profileId: context.req.param('profileId'),
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Synthetic Patient Profile update is invalid')
      }
    })
  }

  function requireConsultationDialogue(): ConsultationDialogueService {
    if (options.consultationDialogue === undefined) {
      throw new ConsultationDialogueError(
        'CONSULTATION_REPLY_UNAVAILABLE',
        'Patient dialogue generation is not configured',
      )
    }
    return options.consultationDialogue
  }

  if (options.identity !== undefined && options.imagingPreparation !== undefined) {
    const identity = options.identity
    const imagingPreparation = options.imagingPreparation
    // 影像准备与覆盖清单只面向管理员：不进入 Operation Catalog、CLI、Page Context 或 Agent Tools。
    app.post('/api/sim/v1/admin/imaging-preparations', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = prepareImagingCasesRequestSchema.parse(await context.req.json())
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(await imagingPreparation.prepareBatch({
          caseIds: body.input.caseIds,
          context: session.actor,
          idempotencyKey,
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The imaging preparation request is invalid')
      }
    })
    app.get('/api/sim/v1/admin/imaging-coverage', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(await imagingPreparation.coverage(session.actor))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/admin/synthetic-cases/:caseId/imaging-preparation', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const caseId = z.string().min(1).max(128).parse(context.req.param('caseId'))
        return context.json(imagingPreparation.getCasePreparation(session.actor, caseId))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
  }
  if (options.identity !== undefined && options.pathology !== undefined) {
    const identity = options.identity
    const { preparation } = options.pathology
    // 病理准备与覆盖清单只面向管理员：不进入 Operation Catalog、CLI、Page Context 或 Agent Tools。
    app.post('/api/sim/v1/admin/pathology-preparations', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = preparePathologyCasesRequestSchema.parse(await context.req.json())
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(await preparation.prepareBatch({
          caseIds: body.input.caseIds,
          context: session.actor,
          idempotencyKey,
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The pathology preparation request is invalid')
      }
    })
    app.get('/api/sim/v1/admin/pathology-coverage', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(await preparation.coverage(session.actor))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/sim/v1/admin/synthetic-cases/:caseId/pathology-preparation', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const caseId = z.string().min(1).max(128).parse(context.req.param('caseId'))
        return context.json(preparation.getCasePreparation(session.actor, caseId))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
  }
  if (options.identity !== undefined && options.patientPersona !== undefined) {
    const identity = options.identity
    const patientPersona = options.patientPersona
    app.get('/api/sim/v1/synthetic-cases/:caseId/patient-persona-revisions', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(patientPersona.listRevisions(
          session.actor,
          context.req.param('caseId'),
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/sim/v1/synthetic-cases/:caseId/patient-persona-revisions', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = createPatientPersonaRevisionFromEditRequestSchema.parse(await context.req.json())
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(patientPersona.createRevisionFromEdit({
          caseId: context.req.param('caseId'),
          content: body.input.content,
          context: session.actor,
          forceDiagnosisLeakOverride: body.input.forceDiagnosisLeakOverride ?? false,
          idempotencyKey,
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Patient Persona edit is invalid')
      }
    })
    app.put('/api/sim/v1/synthetic-cases/:caseId/patient-persona-revisions/active', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = selectPatientPersonaRevisionRequestSchema.parse(await context.req.json())
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(patientPersona.selectRevision({
          personaRevision: body.personaRevision,
          caseId: context.req.param('caseId'),
          context: session.actor,
          expectedCaseRevision: body.expectedCaseRevision,
          idempotencyKey,
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Patient Persona revision selection is invalid')
      }
    })
  }

  if (options.identity !== undefined && options.caseVisits !== undefined) {
    const identity = options.identity
    const caseVisits = options.caseVisits
    app.get('/api/his/v1/registration/synthetic-cases', async (context) => {
      try {
        const query = syntheticCaseRegistrationListInputSchema.parse(context.req.query())
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(caseVisits.listReadyForRegistration({
          context: actor,
          page: query.page,
          pageSize: query.pageSize,
          ...(query.search === undefined ? {} : { search: query.search }),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/synthetic-cases/:caseId/actions/start-outpatient-visit', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const request = startSyntheticCaseRequestSchema.parse(await context.req.json())
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        return context.json(caseVisits.start({
          caseId: context.req.param('caseId'),
          context: actor,
          idempotencyKey,
          request,
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Synthetic Case visit request is invalid')
      }
    })
    app.post('/api/his/v1/synthetic-cases/:caseId/actions/start-inpatient-visit', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const request = startSyntheticInpatientCaseRequestSchema.parse(await context.req.json())
        const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
        return context.json(caseVisits.startInpatient({ caseId: context.req.param('caseId'), context: actor, request,
          idempotencyKey: z.string().min(8).max(128).parse(context.req.header('idempotency-key')) }))
      } catch (error) { return apiErrorResponse(context, error) }
    })
  }

  if (options.identity !== undefined && options.inpatient !== undefined) {
    const identity = options.identity
    const inpatient = options.inpatient
    const actor = (context: Context) => identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
    app.get('/api/his/v1/inpatient/catalog-search', async context => {
      try { return context.json(inpatient.catalogSearch.search(await actor(context), context.req.query())) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/pci-data', async context => {
      try { return context.json(inpatient.pciData.read(await actor(context))) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/pci-data/prepare', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = inpatientPciDataPrepareRequestSchema.parse(await context.req.json())
        return context.json(inpatient.pciData.prepare(await actor(context), body.input,
          z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/record', async context => {
      try { return context.json(inpatient.records.read(await actor(context), context.req.param('admissionId'))) } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/record/submit', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers); const body=z.object({input:inpatientRecordSubmitInputSchema.omit({admissionId:true})}).strict().parse(await context.req.json())
        return context.json(inpatient.records.submit(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/record/review', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers); const body=z.object({input:z.object(inpatientRecordReviewInputSchema.shape).omit({admissionId:true})}).strict().parse(await context.req.json())
        return context.json(inpatient.records.review(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/record/archive', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers); const body=z.object({input:inpatientRecordArchiveInputSchema.omit({admissionId:true})}).strict().parse(await context.req.json())
        return context.json(inpatient.records.archive(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/discharge', async context => {
      try { return context.json(inpatient.discharge.read(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    const dischargeAction = (action: 'issue' | 'depart' | 'recall' | 'clear') => async (context: Context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const schema = action === 'depart' ? inpatientDepartInputSchema : action === 'issue' ? inpatientDischargeIssueInputSchema : inpatientDischargeInputSchema
        const body = z.object({ input: schema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.discharge.action(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key')), action))
      } catch (error) { return apiErrorResponse(context, error) }
    }
    app.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/issue', dischargeAction('issue'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/depart', dischargeAction('depart'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/recall', dischargeAction('recall'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/clear', dischargeAction('clear'))
    app.get('/api/his/v1/inpatient/admissions/:admissionId/discharge/preview', async context => {
      try { return context.json(inpatient.discharge.preview(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/settle', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSettleInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.discharge.settle(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/pci-selection', async context => {
      try { return context.json(inpatient.pciSelection.read(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/pci-selection/save', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientPciSelectionSaveInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.pciSelection.save(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/pci-selection/confirm', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientPciSelectionConfirmInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.pciSelection.confirm(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/surgery-catalog', async context => {
      try { return context.json(inpatient.surgery.catalog(await actor(context))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/surgeries', async context => {
      try { return context.json(inpatient.surgery.read(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason', async context => {
      try { return context.json(inpatient.surgeryRequestReasons.read(await actor(context), context.req.param('admissionId'))) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        z.object({ input: z.object({}).strict() }).strict().parse(await context.req.json())
        return context.json(inpatient.surgeryRequestReasons.request(await actor(context), { admissionId: context.req.param('admissionId') },
          z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/request', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: z.union([inpatientSurgeryRequestBodySchema, inpatientLegacySurgeryRequestBodySchema]) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.request(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    const surgeryPreparation = (action: 'check-preop' | 'cancel') => async (context: Context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.prepare(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key')), action))
      } catch (error) { return apiErrorResponse(context, error) }
    }
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/check-preop', surgeryPreparation('check-preop'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/confirm-consent', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: z.union([inpatientSurgeryConfirmConsentBodySchema, inpatientSurgeryActionInputSchema.omit({ admissionId: true })]) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.confirmConsent(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/cancel', surgeryPreparation('cancel'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/start', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryStartInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.start(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/record-material', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryRecordMaterialInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.recordMaterial(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/record-medication', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryRecordMedicationInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.recordMedication(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/supplement-material', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgerySupplementMaterialInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.supplementMaterial(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/correct-material', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryCorrectMaterialInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.correctMaterial(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/preview-completion', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryCompletionReviewInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatientSurgeryCompletionPreviewSchema.parse(inpatient.surgery.previewCompletion(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') })))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/complete', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryCompleteInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.complete(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/execute', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryExecuteInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.execute(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/convert-to-pci', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryConvertToPciInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.convertToPci(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/finalize-standby', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientSurgeryFinalizeStandbyInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.surgery.finalizeStandby(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/transfer-catalog', async context=>{
      try { return context.json(inpatient.transfers.catalog(await actor(context))) } catch(error) { return apiErrorResponse(context,error) }
    })
    app.get('/api/his/v1/inpatient/transfers/incoming', async context=>{
      try { return context.json(inpatient.transfers.incoming(await actor(context))) } catch(error) { return apiErrorResponse(context,error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/transfers', async context=>{
      try { return context.json(inpatient.transfers.read(await actor(context),context.req.param('admissionId'))) } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/request', async context=>{
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body=z.object({input:inpatientTransferRequestInputSchema.omit({admissionId:true})}).strict().parse(await context.req.json())
        return context.json(inpatient.transfers.request(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    const transferAction=(action:'handover'|'receive'|'cancel')=>async(context:Context)=>{
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const schema=action==='receive'?inpatientTransferReceiveInputSchema:inpatientTransferActionInputSchema
        const body=z.object({input:schema.omit({admissionId:true})}).strict().parse(await context.req.json())
        return context.json(inpatient.transfers.action(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key')),action))
      } catch(error) { return apiErrorResponse(context,error) }
    }
    app.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/handover',transferAction('handover'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/receive',transferAction('receive'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/cancel',transferAction('cancel'))
    app.get('/api/his/v1/inpatient/pharmacy/admissions', async context => {
      try { return context.json(inpatient.orders.pharmacyList(await actor(context))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/pharmacy', async context => {
      try { return context.json(inpatient.orders.pharmacy(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/charges', async context => {
      try { return context.json(inpatient.orders.charges(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/clinical-catalog', async context => {
      try { return context.json(inpatient.orders.catalog(await actor(context))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/clinical', async context => {
      try { return context.json(inpatient.orders.read(await actor(context), context.req.param('admissionId'))) } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId/order-set-drafts', async context => {
      try {
        const query = inpatientOrderSetDraftQuerySchema.parse(context.req.query())
        return context.json(inpatient.workflow.orderSets.readInpatient(inpatient, await actor(context), context.req.param('admissionId'), {
          ...(query.surgeryExecutionId === undefined ? {} : { surgeryExecutionId: query.surgeryExecutionId }),
          ...(query.templateId === undefined ? {} : { templateId: query.templateId }),
        }))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/diagnoses/confirm', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: z.object(inpatientDiagnosisConfirmInputSchema.shape).omit({ admissionId: true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.orders.confirmDiagnosis(await actor(context), { ...body.input, admissionId: context.req.param('admissionId') }, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/orders/issue', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientOrderIssueInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        const input = { ...body.input, admissionId: context.req.param('admissionId') }, bound = await actor(context), key = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
        return context.json(inpatient.orders.issue(bound,input,key))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/orders/verify', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientOrderActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        const input = { ...body.input, admissionId: context.req.param('admissionId') }, bound = await actor(context), key = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
        return context.json(inpatient.orders.action(bound,input,key,'verify'))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/orders/request-stop', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientOrderReasonInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        const input = { ...body.input, admissionId: context.req.param('admissionId') }, bound = await actor(context), key = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
        return context.json(inpatient.orders.action(bound,input,key,'request-stop'))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/orders/verify-stop', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientOrderActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
        const input = { ...body.input, admissionId: context.req.param('admissionId') }, bound = await actor(context), key = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
        return context.json(inpatient.orders.action(bound,input,key,'verify-stop'))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/executions/dispense', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers)
        const body=z.object({ input: inpatientDispenseInputSchema.omit({ admissionId:true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.orders.dispense(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/executions/administer', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers)
        const body=z.object({ input: inpatientExecutionActionInputSchema.omit({ admissionId:true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.orders.administer(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/executions/complete', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers)
        const body=z.object({ input: inpatientExecutionActionInputSchema.omit({ admissionId:true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.orders.completeService(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/charges/reverse', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers)
        const body=z.object({ input: inpatientChargeReverseInputSchema.omit({ admissionId:true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.orders.reverseCharge(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.post('/api/his/v1/inpatient/admissions/:admissionId/executions/request-prn', async context => {
      try { identity.assertTrustedMutation(context.req.raw.headers)
        const body=z.object({ input: inpatientOrderReasonInputSchema.omit({ admissionId:true }) }).strict().parse(await context.req.json())
        return context.json(inpatient.orders.requestPrn(await actor(context),{...body.input,admissionId:context.req.param('admissionId')},z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch(error) { return apiErrorResponse(context,error) }
    })
    app.get('/api/his/v1/inpatient/catalog', async context => {
      try { return context.json(inpatient.catalog(await actor(context))) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/referrals', async context => {
      try { return context.json(inpatient.referrals(await actor(context))) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/referrals', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientReferralInputSchema }).strict().parse(await context.req.json())
        return context.json(inpatient.issueReferral(await actor(context), body.input, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions', async context => {
      try { return context.json(inpatient.list(await actor(context))) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/inpatient/admissions/:admissionId', async context => {
      try { return context.json(inpatient.detail(await actor(context), context.req.param('admissionId'))) }
      catch (error) { return apiErrorResponse(context, error) }
    })
    const bedAction = (action: 'receive' | 'move-bed' | 'swap-bed') => async (context: Context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const schema = action === 'swap-bed' ? inpatientSwapInputSchema.omit({ admissionId: true }) : inpatientBedInputSchema.omit({ admissionId: true })
        const body = z.object({ input: schema }).strict().parse(await context.req.json())
        const input = { ...body.input, admissionId: context.req.param('admissionId') }
        const bound = await actor(context)
        const key = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
        return context.json(action === 'swap-bed' ? inpatient.swapBeds(bound, input, key) : inpatient.assignBed(bound, input, key, action))
      } catch (error) { return apiErrorResponse(context, error) }
    }
    app.post('/api/his/v1/inpatient/admissions/:admissionId/receive', bedAction('receive'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/move-bed', bedAction('move-bed'))
    app.post('/api/his/v1/inpatient/admissions/:admissionId/swap-bed', bedAction('swap-bed'))
    app.post('/api/sim/v1/scenario-runs/:scenarioRunId/actions/advance-time', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const bound = await actor(context)
        if (bound.scenarioRunId !== context.req.param('scenarioRunId')) throw new InpatientError('SCENARIO_RUN_MISMATCH', '场景轮次已变化')
        const body = z.object({ input: advanceVirtualTimeInputSchema }).strict().parse(await context.req.json())
        return context.json(inpatient.advanceTime(bound, body.input, z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/inpatient/admissions', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({ input: inpatientRegistrationInputSchema }).strict().parse(await context.req.json())
        return context.json(inpatient.register(await actor(context), body.input,
          z.string().min(8).max(128).parse(context.req.header('idempotency-key'))))
      } catch (error) { return apiErrorResponse(context, error) }
    })
  }

  if (options.identity !== undefined && options.workflow !== undefined) {
    const identity = options.identity
    const workflow = options.workflow
    const actor = async (context: Context) => identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    const idempotencyKey = (context: Context) => z.string().min(8).max(128).parse(
      context.req.header('idempotency-key'),
    )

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

    app.get('/api/his/v1/catalogs/registration', async (context) => {
      try {
        return context.json(workflow.registrationCatalog(await actor(context)))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/catalogs/clinical', async (context) => {
      try {
        return context.json(workflow.clinicalCatalog(await actor(context)))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/catalogs/services', async (context) => {
      try {
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          query: z.string().trim().min(1).max(200).optional(),
        }).parse(context.req.query())
        return context.json(workflow.serviceCatalog(await actor(context), {
          page: query.page,
          pageSize: query.pageSize,
          ...(query.query === undefined ? {} : { query: query.query }),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/catalogs/order-set-templates', async (context) => {
      try {
        const query = orderSetTemplateListQuerySchema.parse(context.req.query())
        return context.json(workflow.orderSets.listTemplates(await actor(context), query.scope))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/services/:serviceId/actions/order', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const request = orderHospitalServiceRequestSchema.parse(await context.req.json())
        return context.json(workflow.orderHospitalService({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: request.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          serviceId: context.req.param('serviceId'),
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Hospital Service order request is invalid')
      }
    })
    app.post('/api/his/v1/service-requests/:serviceRequestId/actions/complete', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const request = completeHospitalServiceRequestSchema.parse(await context.req.json())
        return context.json(workflow.completeHospitalService({
          context: await actor(context),
          expectedVersions: request.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          serviceRequestId: context.req.param('serviceRequestId'),
        }))
      } catch (error) {
        return apiErrorResponse(context, error, 'The Hospital Service completion request is invalid')
      }
    })
    app.get('/api/his/v1/patients', async (context) => {
      try {
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          query: z.string().trim().default(''),
        }).parse(context.req.query())
        return context.json(workflow.searchPatients({
          context: await actor(context),
          page: query.page,
          pageSize: query.pageSize,
          query: query.query,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/registrations', async (context) => {
      try {
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
        }).parse(context.req.query())
        return context.json(workflow.registrationQueue(
          await actor(context),
          query.pageSize,
          query.page,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/patients', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            birthDate: z.iso.date(),
            gender: z.enum(['female', 'male', 'other', 'unknown']),
            identifier: z.string().trim().min(3).max(64),
            name: z.string().trim().min(2).max(80),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.createPatient({
          context: await actor(context),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          patient: body.input,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/registrations/actions/register', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            departmentId: z.string().min(1),
            locationId: z.string().min(1),
            patientId: z.string().min(1),
            visitDate: z.iso.date(),
            visitTypeId: z.string().min(1),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.register({
          context: await actor(context),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          registration: body.input,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/triage/queue', async (context) => {
      try {
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          status: z.enum(['completed', 'exception', 'pending']).default('pending'),
        }).parse(context.req.query())
        return context.json(workflow.triageQueue(
          await actor(context),
          query.pageSize,
          query.status,
          query.page,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/record-triage', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            acuityCode: z.enum(['level-1', 'level-2', 'level-3', 'level-4']),
            bloodPressure: z.object({
              diastolicMmHg: z.number().int().min(30).max(180),
              systolicMmHg: z.number().int().min(50).max(260),
            }).refine(value => value.systolicMmHg > value.diastolicMmHg, {
              message: 'Systolic blood pressure must exceed diastolic blood pressure',
              path: ['systolicMmHg'],
            }),
            chiefComplaint: z.string().trim().min(2).max(500),
            heightCm: z.number().finite().min(30).max(260).optional(),
            oxygenSaturationPct: z.number().min(50).max(100),
            pulseBpm: z.number().int().min(20).max(250),
            respirationBpm: z.number().int().min(5).max(80),
            temperatureC: z.number().min(30).max(45),
            weightKg: z.number().finite().min(1).max(400).optional(),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.recordTriage({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          triage: body.input,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/doctor/queue', async (context) => {
      try {
        const query = z.object({
          view: doctorQueueViewSchema.optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
        }).parse(context.req.query())
        return context.json(workflow.doctorQueue(
          await actor(context),
          query.pageSize,
          query.page,
          query.view,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/doctor/cases/:caseId/history', async context => {
      try {
        const input = doctorCaseHistoryInputSchema.extend({
          page: z.coerce.number().int().positive().default(1),
          pageSize: z.coerce.number().int().positive().max(20).default(10),
        }).parse(context.req.query())
        return context.json(workflow.doctorCaseHistory(await actor(context), context.req.param('caseId'), input))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/doctor/cases/:caseId/history/detail', async context => {
      try {
        return context.json(workflow.doctorCaseHistoryDetail(await actor(context), context.req.param('caseId'),
          doctorCaseHistoryDetailInputSchema.parse(context.req.query())))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.get('/api/his/v1/doctor/completed-cases', async (context) => {
      try {
        const query = z.object({
          completedFrom: z.iso.date().optional(),
          completedTo: z.iso.date().optional(),
          diagnosisCatalogItemId: referenceDataItemIdSchema.optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          patientId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).optional(),
        }).refine(value => (
          value.completedFrom === undefined
          || value.completedTo === undefined
          || value.completedFrom <= value.completedTo
        ), {
          message: 'completedFrom must not be after completedTo',
          path: ['completedFrom'],
        }).parse(context.req.query())
        return context.json(workflow.doctorCompletedCases(
          await actor(context),
          query,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/doctor/completed-cases/:caseId', async (context) => {
      try {
        const caseId = z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).parse(
          context.req.param('caseId'),
        )
        return context.json(workflow.doctorCompletedCaseDetail(
          await actor(context),
          caseId,
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    if (options.doctorRecommendations !== undefined) {
      app.get('/api/his/v1/doctor/cases/:caseId/recommendations/:kind/confirmations/:idempotencyKey', async (context) => {
        try {
          return context.json(options.doctorRecommendations!.confirmationReceipt(
            await actor(context), context.req.param('caseId'), doctorRecommendationKindSchema.parse(context.req.param('kind')),
            z.string().min(8).max(128).parse(context.req.param('idempotencyKey')),
          ))
        } catch (error) { return apiErrorResponse(context, error) }
      })
      app.post('/api/his/v1/doctor/cases/:caseId/recommendations/:kind/actions/confirm', async (context) => {
        try {
          identity.assertTrustedMutation(context.req.raw.headers)
          return context.json(await options.doctorRecommendations!.confirm(
            await actor(context), context.req.param('caseId'), doctorRecommendationKindSchema.parse(context.req.param('kind')),
            confirmDoctorPreparationRequestSchema.parse(await context.req.json()), requestIdempotencyKey(context),
          ))
        } catch (error) { return apiErrorResponse(context, error) }
      })
    }
    app.get('/api/his/v1/doctor/cases/:caseId', async (context) => {
      try {
        return context.json(workflow.doctorCaseDetail(
          await actor(context),
          context.req.param('caseId'),
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/doctor/cases/:caseId/order-set-drafts', async (context) => {
      try {
        const query = orderSetDraftQuerySchema.parse(context.req.query())
        return context.json(workflow.orderSets.readOutpatient(await actor(context), context.req.param('caseId'), query.templateId))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/encounters/:encounterId/completion', async (context) => {
      try {
        return context.json(workflow.encounterCompletionPreview(
          await actor(context),
          context.req.param('encounterId'),
        ))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/complete', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = completeEncounterRequestSchema.parse(await context.req.json())
        return context.json(workflow.completeEncounter({
          clinicalOverride: body.input.clinicalOverride,
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/ask-consultation-question', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            expectedConsultationVersion: z.number().int().positive(),
            message: z.string().trim().min(1).max(2_000),
          }).strict(),
        }).strict().parse(await context.req.json())
        const dialogue = requireConsultationDialogue()
        return context.json(await dialogue.ask({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedConsultationVersion: body.input.expectedConsultationVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          message: body.input.message,
          llmHeaders: context.req.raw.headers,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/retry-consultation-reply', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.object({}).strict(),
          input: z.object({
            expectedConsultationVersion: z.number().int().positive(),
          }).strict(),
        }).strict().parse(await context.req.json())
        const dialogue = requireConsultationDialogue()
        return context.json(await dialogue.retryReply({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedConsultationVersion: body.input.expectedConsultationVersion,
          idempotencyKey: idempotencyKey(context),
          llmHeaders: context.req.raw.headers,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.put('/api/his/v1/encounters/:encounterId/diagnosis/draft', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = saveDiagnosisDraftRequestSchema.parse(await context.req.json())
        return context.json(workflow.saveDiagnosisDraft({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          entries: body.input.entries,
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/diagnosis/actions/confirm', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = confirmDiagnosisRequestSchema.parse(await context.req.json())
        return context.json(workflow.confirmDiagnosis({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.put('/api/his/v1/encounters/:encounterId/prescription/draft', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = savePrescriptionDraftRequestSchema.parse(await context.req.json())
        return context.json(workflow.savePrescriptionDraft({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          items: body.input.items,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.delete('/api/his/v1/encounters/:encounterId/prescription/draft', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = deletePrescriptionDraftRequestSchema.parse(await context.req.json())
        return context.json(workflow.deletePrescriptionDraft({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/prescription/actions/issue', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = issuePrescriptionRequestSchema.parse(await context.req.json())
        return context.json(workflow.issuePrescription({
          clinicalOverride: body.input.clinicalOverride,
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/medication-conclusion/actions/confirm-no-medication', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = confirmNoMedicationRequestSchema.parse(await context.req.json())
        return context.json(workflow.confirmNoMedication({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.put('/api/his/v1/encounters/:encounterId/clinical-document/visit-kind', async context => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        return context.json(workflow.confirmClinicalVisitKind({
          context: await actor(context), encounterId: context.req.param('encounterId'),
          request: confirmClinicalVisitKindRequestSchema.parse(await context.req.json()), idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.put('/api/his/v1/encounters/:encounterId/clinical-document/draft', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = saveClinicalDocumentDraftRequestSchema.parse(await context.req.json())
        return context.json(workflow.saveClinicalDocumentDraft({
          context: await actor(context),
          document: body.input.document,
          ...(body.input.agentGenerated === undefined ? {} : { agentGenerated: body.input.agentGenerated }),
          ...(body.input.agentFacts === undefined ? {} : { agentFacts: body.input.agentFacts }),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/clinical-document/actions/preview-sign', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = previewClinicalDocumentSignRequestSchema.parse(await context.req.json())
        return context.json(workflow.previewStructuredClinicalDocumentSign({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/clinical-document/actions/cancel-sign', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = cancelClinicalDocumentSignRequestSchema.parse(await context.req.json())
        return context.json(workflow.cancelStructuredClinicalDocumentSign({
          context: await actor(context), encounterId: context.req.param('encounterId'),
          previewId: body.input.previewId, expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) { return apiErrorResponse(context, error) }
    })
    app.post('/api/his/v1/encounters/:encounterId/clinical-document/actions/sign', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = signClinicalDocumentRequestSchema.parse(await context.req.json())
        return context.json(workflow.signStructuredClinicalDocument({
          commitToken: body.input.commitToken,
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          previewId: body.input.previewId,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/start-first-visit', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({}),
        }).parse(await context.req.json())
        return context.json(workflow.startFirstVisit({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/start-revisit', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({}),
        }).parse(await context.req.json())
        return context.json(workflow.startRevisit({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.put('/api/his/v1/encounters/:encounterId/drafts/first-visit', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            assessment: z.string().trim().min(2).max(2_000),
            expectedDraftVersion: z.number().int().min(0),
            historyOfPresentIllness: z.string().trim().min(2).max(5_000),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.saveFirstVisitDraft({
          context: await actor(context),
          draft: body.input,
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.put('/api/his/v1/encounters/:encounterId/drafts/revisit', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            diagnosis: z.object({
              code: z.string().trim().min(2).max(24),
              display: z.string().trim().min(2).max(240),
            }),
            document: z.object({
              assessment: z.string().trim().min(2).max(4_000),
              plan: z.string().trim().min(2).max(4_000),
            }),
            expectedVersions: z.object({
              documentDraft: z.number().int().min(0),
              prescription: z.number().int().min(0),
              revisitDraft: z.number().int().min(0),
            }),
            medications: z.array(z.object({
              catalogItemId: z.string().min(1),
              doseText: z.string().trim().min(1).max(120),
              frequencyCode: z.string().trim().min(1).max(32),
              quantity: z.number().int().min(1).max(1_000),
              routeCode: medicationRouteSchema,
            })).min(1).max(8),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.saveRevisitDraft({
          context: await actor(context),
          draft: body.input,
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/preview-sign', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            expectedDraftVersions: z.object({
              documentDraft: z.number().int().min(1),
              prescription: z.number().int().min(1),
              revisitDraft: z.number().int().min(1),
            }),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.previewClinicalSign({
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedDraftVersions: body.input.expectedDraftVersions,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/encounters/:encounterId/actions/sign-and-complete', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            commitToken: z.string().min(16).max(256),
            previewId: z.string().min(1).max(128),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.signAndComplete({
          commitToken: body.input.commitToken,
          context: await actor(context),
          encounterId: context.req.param('encounterId'),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          previewId: body.input.previewId,
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/clinical-documents/:compositionId/actions/revise', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = reviseClinicalDocumentRequestSchema.parse(await context.req.json())
        return context.json(workflow.reviseClinicalDocument({
          compositionId: context.req.param('compositionId'),
          context: await actor(context),
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          reason: body.input.reason,
          revision: 'document' in body.input
            ? { document: body.input.document }
            : { assessment: body.input.assessment, plan: body.input.plan },
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.get('/api/his/v1/pharmacy/queue', async (context) => {
      try {
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          status: z.enum(['completed', 'exception', 'pending']).default('pending'),
        }).parse(context.req.query())
        return context.json(workflow.pharmacyQueue({
          ...query,
          context: await actor(context),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/prescriptions/:prescriptionId/actions/dispense', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            expectedPrescriptionVersion: z.number().int().min(1),
            lotSelections: z.array(z.object({
              expectedVersion: z.number().int().min(1),
              lotId: z.string().min(1).max(128),
              quantity: z.number().int().min(1).max(100_000),
            })).min(1).max(32),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.dispensePrescription({
          context: await actor(context),
          expectedPrescriptionVersion: body.input.expectedPrescriptionVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          lotSelections: body.input.lotSelections,
          prescriptionId: context.req.param('prescriptionId'),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/prescriptions/:prescriptionId/actions/withdraw', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = withdrawPrescriptionRequestSchema.parse(await context.req.json())
        return context.json(workflow.withdrawPrescription({
          context: await actor(context),
          expectedPrescriptionVersion: body.input.expectedPrescriptionVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          prescriptionId: context.req.param('prescriptionId'),
        }))
      } catch (error) {
        return apiErrorResponse(context, error)
      }
    })
    app.post('/api/his/v1/prescriptions/:prescriptionId/actions/review', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = z.object({
          expectedVersions: z.record(z.string(), z.string()),
          input: z.object({
            expectedPrescriptionVersion: z.number().int().min(1),
            note: z.string().trim().min(2).max(500),
          }),
        }).parse(await context.req.json())
        return context.json(workflow.reviewPrescription({
          context: await actor(context),
          expectedPrescriptionVersion: body.input.expectedPrescriptionVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          note: body.input.note,
          prescriptionId: context.req.param('prescriptionId'),
        }))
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
