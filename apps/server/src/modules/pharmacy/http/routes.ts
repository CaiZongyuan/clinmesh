import {
  confirmNoMedicationRequestSchema,
  deletePrescriptionDraftRequestSchema,
  issuePrescriptionRequestSchema,
  returnPrescriptionRequestSchema,
  savePrescriptionDraftRequestSchema,
  withdrawNoMedicationRequestSchema,
  withdrawPrescriptionRequestSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientDispenseReturnInputSchema,
  inpatientOrderReturnInputSchema,
  inpatientDispenseInputSchema,
  inpatientExecutionActionInputSchema,
  inpatientOrderActionInputSchema,
  inpatientOrderIssueInputSchema,
  inpatientOrderReasonInputSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientOrderSetDraftQuerySchema,
  orderSetDraftQuerySchema,
  orderSetTemplateListQuerySchema,
} from '@clinmesh/contracts/order-set-templates'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { BillingError } from '../../billing/ports.ts'
import { ClinicalQualityError } from '../../cds/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { UnknownOrderSetTemplateError } from '../domain/order-set-template-registry.ts'
import { PharmacyError, type PharmacyPort } from '../ports.ts'

export interface PharmacyRouterDeps {
  readonly identity: IdentityPort
  readonly pharmacy: PharmacyPort
}

type HttpErrorStatus = 400 | 403 | 404 | 409 | 503

interface CodedHttpError extends Error {
  readonly clinicalQuality?: unknown
  readonly code: string
  readonly conflict?: unknown
  readonly details?: unknown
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

function pharmacyErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof ClinicalQualityError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, error.check),
      error.status,
    )
  }
  if (error instanceof PharmacyError) {
    return context.json(
      apiErrorBody(
        context,
        error.code,
        error.message,
        error.conflict,
        error.reason,
        error.clinicalQuality,
        error.details,
      ),
      error.status,
    )
  }
  if (error instanceof IdentityError || error instanceof UnknownOrderSetTemplateError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof BillingError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, error.reason),
      error.status,
    )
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
        error.details,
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

export function createPharmacyRouter(deps: PharmacyRouterDeps): Hono {
  const { identity, pharmacy } = deps
  const router = new Hono()

  const actor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Outpatient prescriptions & pharmacy queue ─────────────────────────────

  router.put('/api/his/v1/encounters/:encounterId/prescription/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = savePrescriptionDraftRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.savePrescriptionDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        items: body.input.items,
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.delete('/api/his/v1/encounters/:encounterId/prescription/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = deletePrescriptionDraftRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.deletePrescriptionDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/prescription/actions/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = issuePrescriptionRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.issuePrescription({
        clinicalOverride: body.input.clinicalOverride,
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/medication-conclusion/actions/confirm-no-medication', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = confirmNoMedicationRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.confirmNoMedication({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/medication-conclusion/actions/withdraw-no-medication', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = withdrawNoMedicationRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.withdrawNoMedication({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        ...body.input,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/pharmacy/queue', async (context) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        status: z.enum(['completed', 'exception', 'pending']).default('pending'),
      }).parse(context.req.query())
      return context.json(pharmacy.pharmacyQueue({
        ...query,
        context: await actor(context),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/prescriptions/:prescriptionId/actions/return', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = returnPrescriptionRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.returnPrescription({
        context: await actor(context), prescriptionId: context.req.param('prescriptionId'),
        ...body.input, expectedVersions: body.expectedVersions, idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/prescriptions/:prescriptionId/actions/dispense', async (context) => {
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
      return context.json(pharmacy.dispensePrescription({
        context: await actor(context),
        expectedPrescriptionVersion: body.input.expectedPrescriptionVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        lotSelections: body.input.lotSelections,
        prescriptionId: context.req.param('prescriptionId'),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/prescriptions/:prescriptionId/actions/withdraw', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = withdrawPrescriptionRequestSchema.parse(await context.req.json())
      return context.json(pharmacy.withdrawPrescription({
        context: await actor(context),
        expectedPrescriptionVersion: body.input.expectedPrescriptionVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        prescriptionId: context.req.param('prescriptionId'),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/prescriptions/:prescriptionId/actions/review', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({
          expectedPrescriptionVersion: z.number().int().min(1),
          note: z.string().trim().min(2).max(500),
        }),
      }).parse(await context.req.json())
      return context.json(pharmacy.reviewPrescription({
        context: await actor(context),
        expectedPrescriptionVersion: body.input.expectedPrescriptionVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        note: body.input.note,
        prescriptionId: context.req.param('prescriptionId'),
      }))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  // ── Order-set templates & drafts ──────────────────────────────────────────

  router.get('/api/his/v1/catalogs/order-set-templates', async (context) => {
    try {
      const query = orderSetTemplateListQuerySchema.parse(context.req.query())
      return context.json(pharmacy.listOrderSetTemplates(await actor(context), query.scope))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/order-set-drafts', async (context) => {
    try {
      const query = orderSetDraftQuerySchema.parse(context.req.query())
      return context.json(pharmacy.readOutpatientOrderSetDrafts(
        await actor(context),
        context.req.param('caseId'),
        query.templateId,
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/order-set-drafts', async (context) => {
    try {
      const query = inpatientOrderSetDraftQuerySchema.parse(context.req.query())
      return context.json(pharmacy.readInpatientOrderSetDrafts(
        await actor(context),
        context.req.param('admissionId'),
        {
          ...(query.surgeryExecutionId === undefined ? {} : { surgeryExecutionId: query.surgeryExecutionId }),
          ...(query.templateId === undefined ? {} : { templateId: query.templateId }),
        },
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  // ── Inpatient pharmacy, clinical catalog, orders, executions & PRN ────────

  router.get('/api/his/v1/inpatient/pharmacy/admissions', async (context) => {
    try {
      return context.json(pharmacy.inpatientPharmacyList(await actor(context)))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/pharmacy', async (context) => {
    try {
      return context.json(pharmacy.readInpatientPharmacy(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/clinical-catalog', async (context) => {
    try {
      return context.json(pharmacy.inpatientClinicalCatalog(await actor(context)))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical', async (context) => {
    try {
      return context.json(pharmacy.readInpatientClinical(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/orders/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientOrderIssueInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.issueInpatientOrder(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/orders/return', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientOrderReturnInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.returnInpatientOrder(await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') }, requestIdempotencyKey(context), 'return'))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/executions/return', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientDispenseReturnInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.returnInpatientOrder(await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') }, requestIdempotencyKey(context), 'dispense-return'))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/orders/verify', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientOrderActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.actionInpatientOrder(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
        'verify',
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/orders/request-stop', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientOrderReasonInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.actionInpatientOrder(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
        'request-stop',
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/orders/verify-stop', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientOrderActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.actionInpatientOrder(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
        'verify-stop',
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/executions/dispense', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientDispenseInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.dispenseInpatientExecution(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/executions/administer', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientExecutionActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.administerInpatientExecution(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/executions/complete', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientExecutionActionInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.completeInpatientServiceExecution(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/executions/request-prn', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientOrderReasonInputSchema.omit({ admissionId: true }) }).strict().parse(await context.req.json())
      return context.json(pharmacy.requestInpatientPrnExecution(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return pharmacyErrorResponse(context, error)
    }
  })

  return router
}
