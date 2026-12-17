import {
  inpatientBedInputSchema,
  inpatientReferralInputSchema,
  inpatientRegistrationInputSchema,
  inpatientSwapInputSchema,
} from '@clinmesh/contracts/inpatient'
import { inpatientDiagnosisConfirmInputSchema } from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientDailyCareInputSchema,
  inpatientFluidIoInputSchema,
  inpatientGlucoseInputSchema,
  inpatientWardMonitoringReadInputSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import {
  inpatientDepartInputSchema,
  inpatientDischargeInputSchema,
  inpatientDischargeIssueInputSchema,
  inpatientSettleInputSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import { inpatientPciDataPrepareRequestSchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  inpatientPciSelectionConfirmInputSchema,
  inpatientPciSelectionSaveInputSchema,
} from '@clinmesh/contracts/inpatient-pci-selection'
import {
  inpatientRecordArchiveInputSchema,
  inpatientRecordReviewInputSchema,
  inpatientRecordSubmitInputSchema,
} from '@clinmesh/contracts/inpatient-record'
import {
  inpatientLegacySurgeryRequestBodySchema,
  inpatientSurgeryActionInputSchema,
  inpatientSurgeryCompleteInputSchema,
  inpatientSurgeryCompletionPreviewSchema,
  inpatientSurgeryCompletionReviewInputSchema,
  inpatientSurgeryConfirmConsentBodySchema,
  inpatientSurgeryConvertToPciInputSchema,
  inpatientSurgeryCorrectMaterialInputSchema,
  inpatientSurgeryExecuteInputSchema,
  inpatientSurgeryFinalizeStandbyInputSchema,
  inpatientSurgeryRecordMaterialInputSchema,
  inpatientSurgeryRecordMedicationInputSchema,
  inpatientSurgeryRequestBodySchema,
  inpatientSurgeryStartInputSchema,
  inpatientSurgerySupplementMaterialInputSchema,
} from '@clinmesh/contracts/inpatient-surgery'
import {
  inpatientTransferActionInputSchema,
  inpatientTransferReceiveInputSchema,
  inpatientTransferRequestInputSchema,
} from '@clinmesh/contracts/inpatient-transfer'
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
import { InpatientError, type InpatientPort } from '../ports.ts'

export interface InpatientRouterDeps {
  readonly identity: IdentityPort
  readonly inpatient: InpatientPort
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

function inpatientErrorResponse(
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
  if (error instanceof InpatientError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, error.reason, error.clinicalQuality),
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

export function createInpatientRouter(deps: InpatientRouterDeps): Hono {
  const { identity, inpatient } = deps
  const router = new Hono()

  const actor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Catalog, Search & PCI Data Preparation ────────────────────────────────

  router.get('/api/his/v1/inpatient/catalog', async (context) => {
    try {
      return context.json(inpatient.catalog(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/catalog-search', async (context) => {
    try {
      return context.json(inpatient.searchCatalog(await actor(context), context.req.query()))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/pci-data', async (context) => {
    try {
      return context.json(inpatient.readPciData(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/pci-data/prepare', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = inpatientPciDataPrepareRequestSchema.parse(await context.req.json())
      return context.json(inpatient.preparePciData(await actor(context), body.input, requestIdempotencyKey(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  // ── Referrals & Admissions & Bed Management ───────────────────────────────

  router.get('/api/his/v1/inpatient/referrals', async (context) => {
    try {
      return context.json(inpatient.referrals(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/referrals', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientReferralInputSchema }).strict().parse(await context.req.json())
      return context.json(inpatient.issueReferral(await actor(context), body.input, requestIdempotencyKey(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions', async (context) => {
    try {
      return context.json(inpatient.list(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientRegistrationInputSchema }).strict().parse(await context.req.json())
      return context.json(inpatient.register(await actor(context), body.input, requestIdempotencyKey(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId', async (context) => {
    try {
      return context.json(inpatient.detail(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  const bedAction = (action: 'receive' | 'move-bed' | 'swap-bed') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'swap-bed'
        ? inpatientSwapInputSchema.omit({ admissionId: true })
        : inpatientBedInputSchema.omit({ admissionId: true })
      const body = z.object({ input: schema }).strict().parse(await context.req.json())
      const input = { ...body.input, admissionId: context.req.param('admissionId') }
      const bound = await actor(context)
      const key = requestIdempotencyKey(context)
      return context.json(
        action === 'swap-bed'
          ? inpatient.swapBeds(bound, input, key)
          : inpatient.assignBed(bound, input, key, action),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/receive', bedAction('receive'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/move-bed', bedAction('move-bed'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/swap-bed', bedAction('swap-bed'))

  router.post('/api/his/v1/inpatient/admissions/:admissionId/diagnoses/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: z.object(inpatientDiagnosisConfirmInputSchema.shape).omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.confirmDiagnosis(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  // ── Daily Care & Health Monitoring ─────────────────────────────────────────

  router.get('/api/his/v1/inpatient/ward-monitoring', async (context) => {
    try {
      const rawWardId = context.req.query('wardId')
      const query = inpatientWardMonitoringReadInputSchema.parse(
        rawWardId === undefined || rawWardId.length === 0 ? {} : { wardId: rawWardId },
      )
      return context.json(inpatient.readWardMonitoringOverview(await actor(context), query.wardId))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/monitoring', async (context) => {
    try {
      return context.json(inpatient.readMonitoring(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/monitoring/fluid-io', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: z.record(z.string(), z.unknown()) }).strict().parse(await context.req.json())
      const input = inpatientFluidIoInputSchema.parse({
        ...body.input,
        admissionId: context.req.param('admissionId'),
      })
      return context.json(inpatient.recordFluidIo(await actor(context), input, requestIdempotencyKey(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/monitoring/glucose', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: z.record(z.string(), z.unknown()) }).strict().parse(await context.req.json())
      const input = inpatientGlucoseInputSchema.parse({
        ...body.input,
        admissionId: context.req.param('admissionId'),
      })
      return context.json(inpatient.recordGlucose(await actor(context), input, requestIdempotencyKey(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/monitoring/daily-care', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: z.record(z.string(), z.unknown()) }).strict().parse(await context.req.json())
      const input = inpatientDailyCareInputSchema.parse({
        ...body.input,
        admissionId: context.req.param('admissionId'),
      })
      return context.json(inpatient.recordDailyCare(await actor(context), input, requestIdempotencyKey(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  // ── Transfers ──────────────────────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/transfer-catalog', async (context) => {
    try {
      return context.json(inpatient.transferCatalog(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/transfers/incoming', async (context) => {
    try {
      return context.json(inpatient.incomingTransfers(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/transfers', async (context) => {
    try {
      return context.json(inpatient.readTransfers(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/request', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientTransferRequestInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.requestTransfer(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  const transferAction = (action: 'handover' | 'receive' | 'cancel') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'receive' ? inpatientTransferReceiveInputSchema : inpatientTransferActionInputSchema
      const body = z.object({ input: schema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(
        inpatient.actionTransfer(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
          action,
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/handover', transferAction('handover'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/receive', transferAction('receive'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/transfers/cancel', transferAction('cancel'))

  // ── Surgery & PCI Selection ───────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/surgery-catalog', async (context) => {
    try {
      return context.json(inpatient.surgeryCatalog(await actor(context)))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/surgeries', async (context) => {
    try {
      return context.json(inpatient.readSurgery(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason', async (context) => {
    try {
      return context.json(inpatient.readSurgeryRequestReason(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      z.object({ input: z.object({}).strict() }).strict().parse(await context.req.json())
      return context.json(
        inpatient.requestSurgeryRequestReason(
          await actor(context),
          { admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/request', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: z.union([inpatientSurgeryRequestBodySchema, inpatientLegacySurgeryRequestBodySchema]),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.requestSurgery(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  const surgeryPreparation = (action: 'check-preop' | 'cancel') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryActionInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.prepareSurgery(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
          action,
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/check-preop', surgeryPreparation('check-preop'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/cancel', surgeryPreparation('cancel'))

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/confirm-consent', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: z.union([
          inpatientSurgeryConfirmConsentBodySchema,
          inpatientSurgeryActionInputSchema.omit({ admissionId: true }),
        ]),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.confirmSurgeryConsent(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/start', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryStartInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.startSurgery(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/record-material', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryRecordMaterialInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.recordSurgeryMaterial(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/record-medication', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryRecordMedicationInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.recordSurgeryMedication(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/supplement-material', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgerySupplementMaterialInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.supplementSurgeryMaterial(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/correct-material', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryCorrectMaterialInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.correctSurgeryMaterial(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/preview-completion', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryCompletionReviewInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatientSurgeryCompletionPreviewSchema.parse(
          inpatient.previewSurgeryCompletion(
            await actor(context),
            { ...body.input, admissionId: context.req.param('admissionId') },
          ),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/complete', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryCompleteInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.completeSurgery(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/execute', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryExecuteInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.executeSurgery(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/convert-to-pci', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryConvertToPciInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.convertSurgeryToPci(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/surgeries/finalize-standby', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSurgeryFinalizeStandbyInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.finalizeSurgeryStandby(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/pci-selection', async (context) => {
    try {
      return context.json(inpatient.readPciSelection(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/pci-selection/save', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientPciSelectionSaveInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.savePciSelection(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/pci-selection/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientPciSelectionConfirmInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.confirmPciSelection(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  // ── Discharge & Settlement ────────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/discharge', async (context) => {
    try {
      return context.json(inpatient.readDischarge(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  const dischargeAction = (action: 'issue' | 'depart' | 'recall' | 'clear') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'depart'
        ? inpatientDepartInputSchema
        : action === 'issue'
          ? inpatientDischargeIssueInputSchema
          : inpatientDischargeInputSchema
      const body = z.object({ input: schema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(
        inpatient.actionDischarge(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
          action,
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/issue', dischargeAction('issue'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/depart', dischargeAction('depart'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/recall', dischargeAction('recall'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/clear', dischargeAction('clear'))

  router.get('/api/his/v1/inpatient/admissions/:admissionId/discharge/preview', async (context) => {
    try {
      return context.json(inpatient.previewDischargeSettlement(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/discharge/settle', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientSettleInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.settleDischarge(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  // ── Medical Record Front Page & Archive ───────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/record', async (context) => {
    try {
      return context.json(inpatient.readRecord(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/record/submit', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientRecordSubmitInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.submitRecord(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/record/review', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: z.object(inpatientRecordReviewInputSchema.shape).omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.reviewRecord(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/record/archive', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientRecordArchiveInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(
        inpatient.archiveRecord(
          await actor(context),
          { ...body.input, admissionId: context.req.param('admissionId') },
          requestIdempotencyKey(context),
        ),
      )
    } catch (error) {
      return inpatientErrorResponse(context, error)
    }
  })

  return router
}
