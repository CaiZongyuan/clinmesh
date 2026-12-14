import { inpatientDrgExplainInputSchema } from '@clinmesh/contracts/inpatient-drg-explanation'
import { inpatientDrgPayerReviewCreateInputSchema } from '@clinmesh/contracts/inpatient-drg-payer'
import {
  inpatientDrgReviewHandoffInputSchema,
  inpatientDrgReviewTodoActionInputSchema,
} from '@clinmesh/contracts/inpatient-drg-review'
import {
  inpatientDrgSimulationInputSchema,
  inpatientMaterialReservationBatchInputSchema,
  inpatientMaterialReservationCreateInputSchema,
  inpatientMaterialReservationReleaseInputSchema,
} from '@clinmesh/contracts/inpatient-drg-simulation'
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
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { DrgCnError, type DrgCnPort } from '../ports.ts'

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

function drgCnErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage, error)
  }
  if (error instanceof DrgCnError || error instanceof BillingError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, error.reason),
      error.status,
    )
  }
  if (error instanceof IdentityError) {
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

export interface DrgCnRouterDeps {
  readonly identity: IdentityPort
  readonly drgCn: DrgCnPort
}

export function createDrgCnRouter(deps: DrgCnRouterDeps): Hono {
  const router = new Hono()
  const { identity, drgCn } = deps

  const actor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/review/todos/act', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientDrgReviewTodoActionInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.actReviewTodo(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/review/handoff', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientDrgReviewHandoffInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.handoffReview(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/record-checks/explanation', async (context) => {
    try {
      return context.json(drgCn.readExplanation(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/record-checks/explain', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientDrgExplainInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.requestExplanation(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/review', async (context) => {
    try {
      return context.json(drgCn.readReview(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/record-checks', async (context) => {
    try {
      return context.json(drgCn.readRecordChecks(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/pregroup', async (context) => {
    try {
      return context.json(drgCn.readPregroup(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/simulation', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientDrgSimulationInputSchema.optional(),
      }).strict().parse(await context.req.json().catch(() => ({})))
      return context.json(drgCn.readSimulation(await actor(context), context.req.param('admissionId'), body.input))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/reservations', async (context) => {
    try {
      return context.json(drgCn.readReservations(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/reservations', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientMaterialReservationCreateInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.createReservation(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/reservations/replace-batch', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientMaterialReservationBatchInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.batchReservations(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/reservations/:reservationId/release', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientMaterialReservationReleaseInputSchema.omit({ admissionId: true, reservationId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.releaseReservation(
        await actor(context),
        {
          ...body.input,
          admissionId: context.req.param('admissionId'),
          reservationId: context.req.param('reservationId'),
        },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/payer-review-preview', async (context) => {
    try {
      return context.json(drgCn.readPayerReviewPreview(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/drg/payer-review', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientDrgPayerReviewCreateInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      return context.json(drgCn.payerReview(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/drg/payer-reviews', async (context) => {
    try {
      return context.json(drgCn.readPayerReviews(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return drgCnErrorResponse(context, error)
    }
  })

  return router
}
