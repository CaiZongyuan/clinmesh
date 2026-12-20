import {
  multiChargePaymentConfirmInputSchema,
  multiChargePaymentPreviewInputSchema,
  multiChargePaymentRecoverInputSchema,
  paymentSimulatorRuleSchema,
  paymentTendersSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientChargeReverseInputSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientPaymentConfirmInputSchema,
  inpatientPaymentInputSchema,
  inpatientPaymentRecoverInputSchema,
  inpatientRefundConfirmInputSchema,
  inpatientRefundInputSchema,
  inpatientRefundRecoverInputSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import {
  inpatientFinancialAdjustmentInputSchema,
  inpatientFinancialInsuranceCancelInputSchema,
  inpatientFinancialInsuranceConfirmInputSchema,
  inpatientFinancialInsurancePreviewInputSchema,
  inpatientFinancialPaymentPreviewInputSchema,
  inpatientFinancialRefundConfirmInputSchema,
  inpatientFinancialRefundPreviewInputSchema,
  inpatientFinancialRefundRecoverInputSchema,
} from '@clinmesh/contracts/inpatient-finance'
import {
  inpatientMaterialReservationBatchInputSchema,
  inpatientMaterialReservationCreateInputSchema,
  inpatientMaterialReservationReleaseInputSchema,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import {
  inpatientMaterialEstimateConfirmInputSchema,
  inpatientMaterialEstimateRequestInputSchema,
  inpatientMaterialEstimateSaveInputSchema,
} from '@clinmesh/contracts/inpatient-material-estimate'
import {
  insuranceCancelInputSchema,
  insuranceConfirmInputSchema,
  insurancePreviewInputSchema,
  insuranceTargetSchema,
} from '@clinmesh/contracts/insurance'
import {
  chargeAdjustmentInputSchema,
  refundAllocationPreviewInputSchema,
  refundConfirmInputSchema,
  refundPreviewInputSchema,
  refundRecoverInputSchema,
} from '@clinmesh/contracts/refunds'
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
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { BillingError, InsuranceError, type BillingPort } from '../ports.ts'

type HttpErrorStatus = 400 | 403 | 404 | 409 | 503

interface CodedHttpError extends Error {
  readonly check?: unknown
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

function billingErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof BillingError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, error.reason),
      error.status,
    )
  }
  if (error instanceof InsuranceError || error instanceof IdentityError) {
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
        error.clinicalQuality ?? error.check,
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

export interface BillingRouterDeps {
  readonly identity: IdentityPort
  readonly billing: BillingPort
}

export function createBillingRouter(deps: BillingRouterDeps): Hono {
  const router = new Hono()
  const { identity, billing } = deps

  const actor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Shared insurance routes ─────────────────────────────────────────────────

  router.get('/api/his/v1/insurance/:kind/:id', async (context) => {
    try {
      const target = insuranceTargetSchema.parse({
        kind: context.req.param('kind'),
        id: context.req.param('id'),
      })
      return context.json(billing.readInsuranceState(await actor(context), target))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  const insuranceAction = (action: 'preview' | 'confirm' | 'cancel') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: z.record(z.string(), z.unknown()),
        expectedVersions: z.record(z.string(), z.string()),
      }).strict().parse(await context.req.json())
      const target = insuranceTargetSchema.parse({
        kind: context.req.param('kind'),
        id: context.req.param('id'),
      })
      const raw = { ...body.input, target }
      const acting = await actor(context)
      const key = requestIdempotencyKey(context)
      if (action === 'preview') {
        return context.json(billing.previewInsurance(acting, insurancePreviewInputSchema.parse(raw), key))
      }
      if (action === 'confirm') {
        return context.json(billing.confirmInsurance(acting, insuranceConfirmInputSchema.parse(raw), key))
      }
      return context.json(billing.cancelInsurance(acting, insuranceCancelInputSchema.parse(raw), key))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/insurance/:kind/:id/preview', insuranceAction('preview'))
  router.post('/api/his/v1/insurance/:kind/:id/confirm', insuranceAction('confirm'))
  router.post('/api/his/v1/insurance/:kind/:id/cancel', insuranceAction('cancel'))

  // ── Outpatient billing, payments & refunds ──────────────────────────────────

  router.get('/api/his/v1/billing/cases/:caseId', async (context) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
      }).parse(context.req.query())
      return context.json(billing.billingCase({
        context: await actor(context),
        caseId: context.req.param('caseId'),
        ...query,
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/billing/queue', async (context) => {
    try {
      const query = z.object({
        category: z.enum(['laboratory', 'imaging', 'pathology', 'examination', 'medication']),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        status: z.enum(['ambiguous', 'declined', 'paid', 'pending']).default('pending'),
      }).parse(context.req.query())
      return context.json(billing.billingQueue({
        ...query,
        context: await actor(context),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/payments/actions/preview-multi-charge', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: multiChargePaymentPreviewInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.previewMultiChargePayment({
        ...body,
        context: await actor(context),
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/payments/:previewId/actions/confirm-multi-charge', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: multiChargePaymentConfirmInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.confirmMultiChargePayment({
        ...body.input,
        expectedVersions: body.expectedVersions,
        context: await actor(context),
        idempotencyKey: requestIdempotencyKey(context),
        previewId: context.req.param('previewId'),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/payments/:paymentId/actions/recover-multi-charge', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: multiChargePaymentRecoverInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.recoverMultiChargePayment({
        ...body.input,
        expectedVersions: body.expectedVersions,
        context: await actor(context),
        idempotencyKey: requestIdempotencyKey(context),
        paymentId: context.req.param('paymentId'),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/payments/actions/preview', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({
          caseId: z.string().min(1),
          category: z.enum(['laboratory', 'imaging', 'pathology', 'examination', 'medication']),
          chargeItemId: z.string().min(1).optional(),
          simulatorRule: paymentSimulatorRuleSchema,
          tenders: paymentTendersSchema.optional(),
        }),
      }).parse(await context.req.json())
      return context.json(billing.previewPayment({
        ...body.input,
        context: await actor(context),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/billing/cases/:caseId/refunds', async (context) => {
    try {
      return context.json(billing.readOutpatientRefunds(await actor(context), context.req.param('caseId')))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/billing/cases/:caseId/adjustments', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: chargeAdjustmentInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.adjustOutpatientCharge(
        await actor(context),
        context.req.param('caseId'),
        body.input,
        body.expectedVersions,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/refunds/actions/preview-allocation', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: refundAllocationPreviewInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.previewOutpatientRefundAllocation(
        await actor(context),
        body.input,
        body.expectedVersions,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/refunds/actions/preview', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: refundPreviewInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.previewOutpatientRefund(
        await actor(context),
        body.input,
        body.expectedVersions,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/refunds/:previewId/actions/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: refundConfirmInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.confirmOutpatientRefund(
        await actor(context),
        context.req.param('previewId'),
        body.input,
        body.expectedVersions,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/refunds/:refundId/actions/recover', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: refundRecoverInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(billing.recoverOutpatientRefund(
        await actor(context),
        context.req.param('refundId'),
        body.input,
        body.expectedVersions,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/payments/:paymentId/actions/recover', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({ expectedPaymentVersion: z.number().int().positive() }).strict(),
      }).strict().parse(await context.req.json())
      return context.json(billing.recoverPayment({
        ...body.input,
        context: await actor(context),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        paymentId: context.req.param('paymentId'),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/payments/:previewId/actions/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({ commitToken: z.string().min(16).max(256) }),
      }).parse(await context.req.json())
      return context.json(billing.confirmPayment({
        commitToken: body.input.commitToken,
        context: await actor(context),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        previewId: context.req.param('previewId'),
      }))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  // ── Inpatient charges & charge reversal ─────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/charges', async (context) => {
    try {
      return context.json(billing.readInpatientCharges(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/charges/reverse', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientChargeReverseInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.reverseInpatientChargeCommand(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  // ── Inpatient payments & refunds ────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/payments', async (context) => {
    try {
      return context.json(billing.readInpatientPayments(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/payments/preview', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: z.object(inpatientPaymentInputSchema.shape).omit({ admissionId: true }).strict(),
      }).strict().parse(await context.req.json())
      return context.json(billing.previewInpatientPayment(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/payments/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientPaymentConfirmInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.confirmInpatientPayment(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/payments/recover', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientPaymentRecoverInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.recoverInpatientPayment(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/refunds/preview', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientRefundInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.previewInpatientRefund(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/refunds/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientRefundConfirmInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.confirmInpatientRefund(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/refunds/recover', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientRefundRecoverInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.recoverInpatientRefund(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  // ── Inpatient financial & insurance adjustments ─────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments', async (context) => {
    try {
      return context.json(billing.readInpatientFinancialAdjustments(
        await actor(context),
        context.req.param('admissionId'),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  const financialInsurance = (action: 'cancel' | 'preview' | 'confirm') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'cancel'
        ? inpatientFinancialInsuranceCancelInputSchema.omit({ admissionId: true, adjustmentId: true })
        : action === 'preview'
          ? inpatientFinancialInsurancePreviewInputSchema.omit({ admissionId: true, adjustmentId: true })
          : inpatientFinancialInsuranceConfirmInputSchema.omit({ admissionId: true, adjustmentId: true })
      const body = z.object({ input: schema }).strict().parse(await context.req.json())
      const input = {
        ...body.input,
        admissionId: context.req.param('admissionId'),
        adjustmentId: context.req.param('adjustmentId'),
      }
      const currentActor = await actor(context)
      const key = requestIdempotencyKey(context)
      if (action === 'cancel') return context.json(billing.cancelInpatientFinancialInsurance(currentActor, input, key))
      if (action === 'preview') return context.json(billing.previewInpatientFinancialInsurance(currentActor, input, key))
      return context.json(billing.confirmInpatientFinancialInsurance(currentActor, input, key))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/:adjustmentId/insurance/cancel', financialInsurance('cancel'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/:adjustmentId/insurance/preview', financialInsurance('preview'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/:adjustmentId/insurance/confirm', financialInsurance('confirm'))

  const financialRefund = (action: 'preview' | 'confirm' | 'recover') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'preview'
        ? inpatientFinancialRefundPreviewInputSchema.omit({ admissionId: true })
        : action === 'confirm'
          ? inpatientFinancialRefundConfirmInputSchema.omit({ admissionId: true })
          : inpatientFinancialRefundRecoverInputSchema.omit({ admissionId: true })
      const body = z.object({ input: schema }).strict().parse(await context.req.json())
      const input = { ...body.input, admissionId: context.req.param('admissionId') }
      const currentActor = await actor(context)
      const key = requestIdempotencyKey(context)
      if (action === 'preview') return context.json(billing.previewInpatientFinancialRefund(currentActor, input, key))
      if (action === 'confirm') return context.json(billing.confirmInpatientFinancialRefund(currentActor, input, key))
      return context.json(billing.recoverInpatientFinancialRefund(currentActor, input, key))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/refunds/preview', financialRefund('preview'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/refunds/confirm', financialRefund('confirm'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/refunds/recover', financialRefund('recover'))

  const financialPayment = (action: 'preview' | 'confirm' | 'recover') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'preview'
        ? z.object(inpatientFinancialPaymentPreviewInputSchema.shape).omit({ admissionId: true }).strict()
        : action === 'confirm'
          ? inpatientPaymentConfirmInputSchema.omit({ admissionId: true })
          : inpatientPaymentRecoverInputSchema.omit({ admissionId: true })
      const body = z.object({ input: schema }).strict().parse(await context.req.json())
      const input = { ...body.input, admissionId: context.req.param('admissionId') }
      const currentActor = await actor(context)
      const key = requestIdempotencyKey(context)
      if (action === 'preview') return context.json(billing.previewInpatientFinancialPayment(currentActor, input, key))
      if (action === 'confirm') return context.json(billing.confirmInpatientFinancialPayment(currentActor, input, key))
      return context.json(billing.recoverInpatientFinancialPayment(currentActor, input, key))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/payments/preview', financialPayment('preview'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/payments/confirm', financialPayment('confirm'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments/payments/recover', financialPayment('recover'))

  router.post('/api/his/v1/inpatient/admissions/:admissionId/financial-adjustments', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientFinancialAdjustmentInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.adjustInpatientFinancial(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  // ── Inpatient material estimates ────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/material-estimates', async (context) => {
    try {
      return context.json(billing.listMaterialEstimates(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  const materialEstimateHandler = (action: 'request' | 'cancel' | 'save' | 'confirm') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const schema = action === 'save'
        ? inpatientMaterialEstimateSaveInputSchema.omit({ admissionId: true })
        : action === 'confirm'
          ? inpatientMaterialEstimateConfirmInputSchema.omit({ admissionId: true })
          : inpatientMaterialEstimateRequestInputSchema.omit({ admissionId: true })
      const body = z.object({ input: schema }).strict().parse(await context.req.json())
      const input = { ...body.input, admissionId: context.req.param('admissionId') }
      const key = requestIdempotencyKey(context)
      const binding = await actor(context)
      if (action === 'save') return context.json(billing.saveMaterialEstimate(binding, input, key))
      if (action === 'confirm') return context.json(billing.confirmMaterialEstimate(binding, input, key))
      return context.json(billing.requestMaterialEstimate(binding, input, key, action === 'cancel'))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-estimates/request', materialEstimateHandler('request'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-estimates/cancel', materialEstimateHandler('cancel'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-estimates/save', materialEstimateHandler('save'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-estimates/confirm', materialEstimateHandler('confirm'))

  // ── Inpatient material reservations ────────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/material-reservations', async (context) => {
    try {
      return context.json(billing.readReservations(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-reservations', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientMaterialReservationCreateInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.createReservation(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-reservations/replace-batch', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientMaterialReservationBatchInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.batchReservations(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/material-reservations/:reservationId/release', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientMaterialReservationReleaseInputSchema.omit({ admissionId: true, reservationId: true }),
      }).strict().parse(await context.req.json())
      return context.json(billing.releaseReservation(
        await actor(context),
        {
          ...body.input,
          admissionId: context.req.param('admissionId'),
          reservationId: context.req.param('reservationId'),
        },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return billingErrorResponse(context, error)
    }
  })

  return router
}
