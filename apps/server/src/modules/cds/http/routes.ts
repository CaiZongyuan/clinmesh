import { clinicalPromptDismissReplayBodySchema } from '@clinmesh/contracts/clinical-prompt-cards'
import {
  inpatientClinicalQualityInputSchema,
  outpatientClinicalQualityInputSchema,
} from '@clinmesh/contracts/clinical-quality'
import {
  inpatientBedsideQuestionnaireRecordInputSchema,
  inpatientRiskAssessmentInputSchema,
  inpatientVitalSignsInputSchema,
  outpatientBedsideQuestionnaireRecordInputSchema,
  outpatientRiskAssessmentInputSchema,
} from '@clinmesh/contracts/clinical-scores'
import { guidelineTopicQuerySchema } from '@clinmesh/contracts/guideline-topics'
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
import { UnknownGuidelineTopicError } from '../domain/guideline-topic-rules.ts'
import {
  CdsDomainError,
  ClinicalPromptCardError,
  ClinicalQualityError,
  ClinicalQualityReadError,
  type CdsPort,
} from '../ports.ts'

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

function cdsErrorResponse(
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
  if (
    error instanceof IdentityError
    || error instanceof ClinicalPromptCardError
    || error instanceof ClinicalQualityReadError
    || error instanceof CdsDomainError
    || error instanceof UnknownGuidelineTopicError
  ) {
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

export interface CdsRouterDeps {
  readonly identity: IdentityPort
  readonly cds: CdsPort
}

export function createCdsRouter(deps: CdsRouterDeps): Hono {
  const router = new Hono()
  const { identity, cds } = deps

  const actor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Inpatient CDS routes ────────────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/guideline-topics', async (context) => {
    try {
      const query = guidelineTopicQuerySchema.parse(context.req.query())
      return context.json(cds.readInpatientGuidelineTopics(
        await actor(context),
        context.req.param('admissionId'),
        query.topicId,
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/vital-signs', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: z.record(z.string(), z.unknown()) }).strict().parse(await context.req.json())
      const input = inpatientVitalSignsInputSchema.parse({
        ...body.input,
        admissionId: context.req.param('admissionId'),
      })
      return context.json(cds.recordInpatientVitalSigns(
        await actor(context),
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/inpatient/admissions/:admissionId/risk-assessment', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientRiskAssessmentInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      const input = { ...body.input, admissionId: context.req.param('admissionId') }
      return context.json(cds.recordInpatientRiskAssessment(
        await actor(context),
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical-scores', async (context) => {
    try {
      z.object({}).strict().parse(context.req.query())
      return context.json(cds.readInpatientClinicalScores(
        await actor(context),
        context.req.param('admissionId'),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/bedside-questionnaire', async (context) => {
    try {
      z.object({}).strict().parse(context.req.query())
      return context.json(cds.readInpatientBedsideQuestionnaire(
        await actor(context),
        context.req.param('admissionId'),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/inpatient/admissions/:admissionId/bedside-questionnaire', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: inpatientBedsideQuestionnaireRecordInputSchema.omit({ admissionId: true }),
      }).strict().parse(await context.req.json())
      const input = { ...body.input, admissionId: context.req.param('admissionId') }
      return context.json(cds.recordInpatientBedsideQuestionnaire(
        await actor(context),
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical-quality', async (context) => {
    try {
      const rawQuery = context.req.query()
      z.object({ admissionId: z.never().optional() }).loose().parse(rawQuery)
      const input = inpatientClinicalQualityInputSchema.parse({
        ...rawQuery,
        admissionId: context.req.param('admissionId'),
      })
      return context.json(cds.readInpatientClinicalQuality(await actor(context), input))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical-prompts', async (context) => {
    try {
      return context.json(await cds.readInpatientClinicalPrompts(
        await actor(context),
        context.req.param('admissionId'),
        context.req.query(),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/clinical-prompts/:cardId/dismiss', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: clinicalPromptDismissReplayBodySchema }).strict().parse(await context.req.json())
      return context.json(cds.dismissInpatientClinicalPrompt(
        await actor(context),
        {
          ...body.input,
          admissionId: context.req.param('admissionId'),
          cardId: context.req.param('cardId'),
        },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  // ── Outpatient CDS routes ───────────────────────────────────────────────────

  router.get('/api/his/v1/doctor/cases/:caseId/clinical-scores', async (context) => {
    try {
      z.object({}).strict().parse(context.req.query())
      return context.json(cds.readOutpatientClinicalScores(
        await actor(context),
        context.req.param('caseId'),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/bedside-questionnaire', async (context) => {
    try {
      z.object({}).strict().parse(context.req.query())
      return context.json(cds.readOutpatientBedsideQuestionnaire(
        await actor(context),
        context.req.param('caseId'),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/outpatient/cases/:caseId/bedside-questionnaire', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        input: outpatientBedsideQuestionnaireRecordInputSchema.omit({ caseId: true }),
      }).strict().parse(await context.req.json())
      return context.json(cds.recordOutpatientBedsideQuestionnaire(
        await actor(context),
        { ...body.input, caseId: context.req.param('caseId') },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/guideline-topics', async (context) => {
    try {
      const query = guidelineTopicQuerySchema.parse(context.req.query())
      return context.json(cds.readOutpatientGuidelineTopics(
        await actor(context),
        context.req.param('caseId'),
        query.topicId,
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/guideline-sources/:sourceId/pdf', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    context.header('X-Content-Type-Options', 'nosniff')
    context.header('Cross-Origin-Resource-Policy', 'same-origin')
    try {
      const resolvedActor = await actor(context)
      const result = await cds.readOutpatientGuidelineSourcePdf(
        resolvedActor,
        context.req.param('caseId'),
        context.req.param('sourceId'),
      )
      return context.body(Uint8Array.from(result.bytes), 200, {
        'Cache-Control': 'private, no-store',
        'Content-Disposition': 'inline',
        'Content-Type': 'application/pdf',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      })
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'OPERATION_NOT_ALLOWED') {
        return context.json(apiErrorBody(context, 'ROLE_NOT_ALLOWED', '仅限人类临床责任医生只读查阅指南原件 PDF'), 403)
      }
      return cdsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/risk-assessment', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: outpatientRiskAssessmentInputSchema,
      }).strict().parse(await context.req.json())
      return context.json(cds.recordOutpatientRiskAssessment({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedVersions: body.expectedVersions,
        idempotencyKey: requestIdempotencyKey(context),
        payload: body.input,
      }))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/encounters/:encounterId/clinical-quality', async (context) => {
    try {
      const query = outpatientClinicalQualityInputSchema.omit({ encounterId: true }).parse(context.req.query())
      const input = outpatientClinicalQualityInputSchema.parse({
        ...query,
        encounterId: context.req.param('encounterId'),
      })
      return context.json(cds.readOutpatientClinicalQuality(await actor(context), input))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/clinical-prompts', async (context) => {
    try {
      return context.json(await cds.readOutpatientClinicalPrompts(
        await actor(context),
        context.req.param('caseId'),
        context.req.query(),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/doctor/cases/:caseId/clinical-prompts/:cardId/dismiss', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: clinicalPromptDismissReplayBodySchema }).strict().parse(await context.req.json())
      return context.json(cds.dismissOutpatientClinicalPrompt(
        await actor(context),
        {
          ...body.input,
          cardId: context.req.param('cardId'),
          caseId: context.req.param('caseId'),
        },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return cdsErrorResponse(context, error)
    }
  })

  return router
}
