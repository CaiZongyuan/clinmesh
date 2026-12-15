import {
  doctorCaseHistoryDetailInputSchema,
  doctorCaseHistoryInputSchema,
} from '@clinmesh/contracts/agent'
import {
  confirmDoctorPreparationRequestSchema,
  doctorRecommendationKindSchema,
} from '@clinmesh/contracts/doctor-recommendations'
import {
  cancelClinicalDocumentSignRequestSchema,
  completeEncounterRequestSchema,
  completeHospitalServiceRequestSchema,
  confirmClinicalVisitKindRequestSchema,
  confirmDiagnosisRequestSchema,
  doctorQueueViewSchema,
  orderHospitalServiceRequestSchema,
  previewClinicalDocumentSignRequestSchema,
  reviseClinicalDocumentRequestSchema,
  saveClinicalDocumentDraftRequestSchema,
  saveDiagnosisDraftRequestSchema,
  signClinicalDocumentRequestSchema,
} from '@clinmesh/contracts/his'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { referenceDataItemIdSchema } from '@clinmesh/contracts/reference-data'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { ClinicalQualityError } from '../../cds/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { extensionForPrevisitAttachmentMime } from '../infra/previsit-attachment-store.ts'
import { WorkflowError, type OutpatientPort } from '../ports.ts'

export interface OutpatientRouterDeps {
  readonly identity: IdentityPort
  readonly outpatient: OutpatientPort
}

type HttpErrorStatus = 400 | 403 | 404 | 409 | 503

interface CodedHttpError extends Error {
  readonly clinicalQuality?: unknown
  readonly code: string
  readonly conflict?: unknown
  readonly reason?: string
  readonly status: HttpErrorStatus
}

function isCodedHttpError(error: unknown): error is CodedHttpError {
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<CodedHttpError>
  return (
    typeof candidate.code === 'string'
    && (
      candidate.status === 400
      || candidate.status === 403
      || candidate.status === 404
      || candidate.status === 409
      || candidate.status === 503
    )
  )
}

function outpatientErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage, error)
  }
  if (error instanceof ClinicalQualityError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, error.check),
      error.status,
    )
  }
  if (error instanceof WorkflowError) {
    return context.json(
      apiErrorBody(
        context,
        error.code,
        error.message,
        error.conflict,
        error.reason,
        error.clinicalQuality,
      ),
      error.status,
    )
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof CommandReceiptNotFoundError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (isCodedHttpError(error)) {
    return context.json(
      apiErrorBody(
        context,
        error.code,
        error.message,
        error.conflict,
        error.reason,
        error.clinicalQuality,
      ),
      error.status,
    )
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

export function createOutpatientRouter(deps: OutpatientRouterDeps): Hono {
  const { identity, outpatient } = deps
  const router = new Hono()

  const actor = async (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Catalogs & General Hospital Services ───────────────────────────────────

  router.get('/api/his/v1/catalogs/registration', async (context) => {
    try {
      return context.json(outpatient.registrationCatalog(await actor(context)))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/catalogs/clinical', async (context) => {
    try {
      return context.json(outpatient.clinicalCatalog(await actor(context)))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/catalogs/services', async (context) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        query: z.string().trim().min(1).max(200).optional(),
      }).parse(context.req.query())
      return context.json(outpatient.serviceCatalog(await actor(context), {
        page: query.page,
        pageSize: query.pageSize,
        ...(query.query === undefined ? {} : { query: query.query }),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/services/:serviceId/actions/order', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const request = orderHospitalServiceRequestSchema.parse(await context.req.json())
      return context.json(outpatient.orderHospitalService({
        ...(request.input.clinicalOverride === undefined ? {} : { clinicalOverride: request.input.clinicalOverride }),
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: request.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        serviceId: context.req.param('serviceId'),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error, 'The Hospital Service order request is invalid')
    }
  })

  router.post('/api/his/v1/service-requests/:serviceRequestId/actions/complete', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const request = completeHospitalServiceRequestSchema.parse(await context.req.json())
      return context.json(outpatient.completeHospitalService({
        context: await actor(context),
        expectedVersions: request.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        serviceRequestId: context.req.param('serviceRequestId'),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error, 'The Hospital Service completion request is invalid')
    }
  })

  // ── Patients & Registration ────────────────────────────────────────────────

  router.get('/api/his/v1/patients', async (context) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        query: z.string().trim().default(''),
      }).parse(context.req.query())
      return context.json(outpatient.searchPatients({
        context: await actor(context),
        page: query.page,
        pageSize: query.pageSize,
        query: query.query,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/registrations', async (context) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
      }).parse(context.req.query())
      return context.json(outpatient.registrationQueue(
        await actor(context),
        query.pageSize,
        query.page,
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/patients', async (context) => {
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
      return context.json(outpatient.createPatient({
        context: await actor(context),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        patient: body.input,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/registrations/actions/register', async (context) => {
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
      return context.json(outpatient.register({
        context: await actor(context),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        registration: body.input,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Triage ─────────────────────────────────────────────────────────────────

  router.get('/api/his/v1/triage/queue', async (context) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        status: z.enum(['completed', 'exception', 'pending']).default('pending'),
      }).parse(context.req.query())
      return context.json(outpatient.triageQueue(
        await actor(context),
        query.pageSize,
        query.status,
        query.page,
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/actions/record-triage', async (context) => {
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
      return context.json(outpatient.recordTriage({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        triage: body.input,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Doctor Workbench, Queue, History & Recommendations ─────────────────────

  router.get('/api/his/v1/doctor/queue', async (context) => {
    try {
      const query = z.object({
        view: doctorQueueViewSchema.optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
      }).parse(context.req.query())
      return context.json(outpatient.doctorQueue(
        await actor(context),
        query.pageSize,
        query.page,
        query.view,
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/history', async (context) => {
    try {
      const input = doctorCaseHistoryInputSchema.extend({
        page: z.coerce.number().int().positive().default(1),
        pageSize: z.coerce.number().int().positive().max(20).default(10),
      }).parse(context.req.query())
      return context.json(outpatient.doctorCaseHistory(await actor(context), context.req.param('caseId'), input))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/history/detail', async (context) => {
    try {
      return context.json(outpatient.doctorCaseHistoryDetail(
        await actor(context),
        context.req.param('caseId'),
        doctorCaseHistoryDetailInputSchema.parse(context.req.query()),
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/completed-cases', async (context) => {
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
      return context.json(outpatient.doctorCompletedCases(
        await actor(context),
        query,
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/completed-cases/:caseId', async (context) => {
    try {
      const caseId = z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).parse(
        context.req.param('caseId'),
      )
      return context.json(outpatient.doctorCompletedCaseDetail(
        await actor(context),
        caseId,
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/recommendations/:kind/confirmations/:idempotencyKey', async (context) => {
    try {
      return context.json(outpatient.doctorRecommendationsConfirmationReceipt(
        await actor(context),
        context.req.param('caseId'),
        doctorRecommendationKindSchema.parse(context.req.param('kind')),
        z.string().min(8).max(128).parse(context.req.param('idempotencyKey')),
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/doctor/cases/:caseId/recommendations/:kind/actions/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      return context.json(await outpatient.confirmDoctorRecommendations(
        await actor(context),
        context.req.param('caseId'),
        doctorRecommendationKindSchema.parse(context.req.param('kind')),
        confirmDoctorPreparationRequestSchema.parse(await context.req.json()),
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/previsit', async (context) => {
    try {
      return context.json(outpatient.previsitSummary(
        await actor(context),
        context.req.param('caseId'),
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/previsit/attachments/:attachmentId', async (context) => {
    try {
      const attachmentId = z.uuid().parse(context.req.param('attachmentId'))
      if (outpatient.previsitAttachment === undefined) {
        return context.json(apiErrorBody(context, 'NOT_FOUND', '未找到对应预问诊附件'), 404)
      }
      const binary = outpatient.previsitAttachment(
        await actor(context),
        context.req.param('caseId'),
        attachmentId,
      )
      const ext = extensionForPrevisitAttachmentMime(binary.mimeType)
      return new Response(new Uint8Array(binary.bytes), {
        status: 200,
        headers: {
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `inline; filename="previsit-${attachmentId}.${ext}"`,
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Type': binary.mimeType,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId', async (context) => {
    try {
      return context.json(outpatient.doctorCaseDetail(
        await actor(context),
        context.req.param('caseId'),
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Encounter Completion (7-Point Gate) ────────────────────────────────────

  router.get('/api/his/v1/encounters/:encounterId/completion', async (context) => {
    try {
      return context.json(outpatient.encounterCompletionPreview(
        await actor(context),
        context.req.param('encounterId'),
      ))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/actions/complete', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = completeEncounterRequestSchema.parse(await context.req.json())
      return context.json(outpatient.completeEncounter({
        clinicalOverride: body.input.clinicalOverride,
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Consultation Dialogue ──────────────────────────────────────────────────

  router.post('/api/his/v1/encounters/:encounterId/actions/ask-consultation-question', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({
          expectedConsultationVersion: z.number().int().positive(),
          message: z.string().trim().min(1).max(2_000),
        }).strict(),
      }).strict().parse(await context.req.json())
      return context.json(await outpatient.askConsultationQuestion({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedConsultationVersion: body.input.expectedConsultationVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        message: body.input.message,
        llmHeaders: context.req.raw.headers,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/actions/retry-consultation-reply', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.object({}).strict(),
        input: z.object({
          expectedConsultationVersion: z.number().int().positive(),
        }).strict(),
      }).strict().parse(await context.req.json())
      return context.json(await outpatient.retryConsultationReply({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedConsultationVersion: body.input.expectedConsultationVersion,
        idempotencyKey: requestIdempotencyKey(context),
        llmHeaders: context.req.raw.headers,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Diagnosis ──────────────────────────────────────────────────────────────

  router.put('/api/his/v1/encounters/:encounterId/diagnosis/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = saveDiagnosisDraftRequestSchema.parse(await context.req.json())
      return context.json(outpatient.saveDiagnosisDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        entries: body.input.entries,
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/diagnosis/actions/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = confirmDiagnosisRequestSchema.parse(await context.req.json())
      return context.json(outpatient.confirmDiagnosis({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Structured Clinical Documents ──────────────────────────────────────────

  router.put('/api/his/v1/encounters/:encounterId/clinical-document/visit-kind', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      return context.json(outpatient.confirmClinicalVisitKind({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        request: confirmClinicalVisitKindRequestSchema.parse(await context.req.json()),
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/clinical-document/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = saveClinicalDocumentDraftRequestSchema.parse(await context.req.json())
      return context.json(outpatient.saveClinicalDocumentDraft({
        context: await actor(context),
        document: body.input.document,
        ...(body.input.agentGenerated === undefined ? {} : { agentGenerated: body.input.agentGenerated }),
        ...(body.input.agentFacts === undefined ? {} : { agentFacts: body.input.agentFacts }),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/clinical-document/actions/preview-sign', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = previewClinicalDocumentSignRequestSchema.parse(await context.req.json())
      return context.json(outpatient.previewStructuredClinicalDocumentSign({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/clinical-document/actions/cancel-sign', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = cancelClinicalDocumentSignRequestSchema.parse(await context.req.json())
      return context.json(outpatient.cancelStructuredClinicalDocumentSign({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        previewId: body.input.previewId,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/clinical-document/actions/sign', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = signClinicalDocumentRequestSchema.parse(await context.req.json())
      return context.json(outpatient.signStructuredClinicalDocument({
        commitToken: body.input.commitToken,
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        previewId: body.input.previewId,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  // ── Legacy First-Visit / Revisit Draft & Sign Flow ─────────────────────────

  router.post('/api/his/v1/encounters/:encounterId/actions/start-first-visit', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({}),
      }).parse(await context.req.json())
      return context.json(outpatient.startFirstVisit({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/actions/start-revisit', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({}),
      }).parse(await context.req.json())
      return context.json(outpatient.startRevisit({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/drafts/first-visit', async (context) => {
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
      return context.json(outpatient.saveFirstVisitDraft({
        context: await actor(context),
        draft: body.input,
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/drafts/revisit', async (context) => {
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
      return context.json(outpatient.saveRevisitDraft({
        context: await actor(context),
        draft: body.input,
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/actions/preview-sign', async (context) => {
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
      return context.json(outpatient.previewClinicalSign({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersions: body.input.expectedDraftVersions,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/actions/sign-and-complete', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({
          commitToken: z.string().min(16).max(256),
          previewId: z.string().min(1).max(128),
        }),
      }).parse(await context.req.json())
      return context.json(outpatient.signAndComplete({
        commitToken: body.input.commitToken,
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        previewId: body.input.previewId,
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/clinical-documents/:compositionId/actions/revise', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = reviseClinicalDocumentRequestSchema.parse(await context.req.json())
      return context.json(outpatient.reviseClinicalDocument({
        compositionId: context.req.param('compositionId'),
        context: await actor(context),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        reason: body.input.reason,
        revision: 'document' in body.input
          ? { document: body.input.document }
          : { assessment: body.input.assessment, plan: body.input.plan },
      }))
    } catch (error) {
      return outpatientErrorResponse(context, error)
    }
  })

  return router
}
