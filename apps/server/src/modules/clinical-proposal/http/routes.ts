import {
  acknowledgeClinicalDirectiveRequestSchema,
  adoptClinicalChangesetRequestSchema,
  dismissClinicalChangesetRequestSchema,
  restoreClinicalChangesetRequestSchema,
  editClinicalChangesetRequestSchema,
  previewClinicalChangesetSignRequestSchema,
  proposeClinicalChangesetRequestSchema,
  readClinicalChangesetQuerySchema,
  personalItemsQuerySchema,
  recoverClinicalChangesetRequestSchema,
  signClinicalChangesetRequestSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  demoProfileCapabilityErrorResponse,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  CommandNotPreviewableError,
  DemoProfileCapabilityError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
  assertDemoProfileCapabilityAllowed,
  type DemoProfileId,
} from '../../../kernel/index.ts'
import { ClinicalQualityError } from '../../cds/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { ChangesetSignHardBlockError } from '../domain/errors.ts'
import { ClinicalProposalError, type ClinicalProposalPort } from '../ports.ts'

export interface ClinicalProposalRouterDeps {
  readonly identity: IdentityPort
  readonly clinicalProposal: ClinicalProposalPort
  readonly demoProfile?: DemoProfileId | undefined
}

function assertChangesetSubjectAllowed(
  demoProfile: DemoProfileId | undefined,
  subjectKind: string,
  detail: string,
): void {
  if (subjectKind === 'inpatient') {
    assertDemoProfileCapabilityAllowed(demoProfile, 'inpatient', detail)
  }
  if (subjectKind === 'care-plan' || subjectKind === 'patient') {
    assertDemoProfileCapabilityAllowed(demoProfile, 'care-plan', detail)
  }
}

interface CodedHttpErrorLike {
  readonly clinicalQuality?: unknown
  readonly code: string
  readonly conflict?: unknown
  readonly details?: unknown
  readonly message: string
  readonly reason?: string | undefined
  readonly status: 400 | 403 | 404 | 409 | 422
}

function isCodedHttpErrorLike(error: unknown): error is CodedHttpErrorLike {
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<CodedHttpErrorLike>
  return (
    typeof candidate.code === 'string'
    && candidate.code.length > 0
    && (
      candidate.status === 400
      || candidate.status === 403
      || candidate.status === 404
      || candidate.status === 409
      || candidate.status === 422
    )
  )
}

function clinicalProposalErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof DemoProfileCapabilityError) {
    return demoProfileCapabilityErrorResponse(context, error)
  }
  if (error instanceof ClinicalProposalError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  if (error instanceof ChangesetSignHardBlockError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  if (error instanceof ClinicalQualityError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, error.check),
      error.status,
    )
  }
  if (error instanceof CommandNotPreviewableError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof IdentityError) {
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
  if (isCodedHttpErrorLike(error)) {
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
  throw error
}

export function createClinicalProposalRouter(deps: ClinicalProposalRouterDeps): Hono {
  const router = new Hono()

  const actor = async (context: Context) => deps.identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  router.get('/api/his/v1/clinical-changesets/my-items', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const current = await actor(context)
      const query = personalItemsQuerySchema.parse(context.req.query())
      return context.json(deps.clinicalProposal.personalItems(current, query.key))
    } catch (error) {
      return clinicalProposalErrorResponse(context, error, '本人事项查询参数无效')
    }
  })

  router.get('/api/his/v1/clinical-changesets', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      const actorContext = await actor(c)
      const query = readClinicalChangesetQuerySchema.parse({
        subjectKind: c.req.query('subjectKind'),
        subjectId: c.req.query('subjectId'),
      })
      return c.json(deps.clinicalProposal.readChangeset(actorContext, query))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '待签批变更查询参数无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/propose', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = proposeClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.propose:${input.subjectKind}`)
      if (input.subjectKind !== 'diagnostic-closure' && input.proposals.some(item => item.groupKind === 'longitudinal-action')) {
        assertDemoProfileCapabilityAllowed(deps.demoProfile, 'care-plan', 'changeset.propose:longitudinal-action')
      }
      if (input.proposals.some(item => item.investigationKind === 'pathology')) {
        assertDemoProfileCapabilityAllowed(deps.demoProfile, 'pathology-consultation', 'changeset.propose:pathology')
      }
      return c.json(deps.clinicalProposal.propose({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '智能体草稿提出输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/edit', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = editClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.edit:${input.subjectKind}`)
      if (input.subjectKind !== 'diagnostic-closure' && input.edits.some(item => item.groupKind === 'longitudinal-action')) {
        assertDemoProfileCapabilityAllowed(deps.demoProfile, 'care-plan', 'changeset.edit:longitudinal-action')
      }
      if (input.edits.some(item => 'investigationKind' in item && item.investigationKind === 'pathology')) {
        assertDemoProfileCapabilityAllowed(deps.demoProfile, 'pathology-consultation', 'changeset.edit:pathology')
      }
      return c.json(deps.clinicalProposal.edit({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '医生编辑待签批变更输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/adopt', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = adoptClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.adopt:${input.subjectKind}`)
      return c.json(deps.clinicalProposal.adopt({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '采纳智能体草稿输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/dismiss', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = dismissClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.dismiss:${input.subjectKind}`)
      return c.json(deps.clinicalProposal.dismiss({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '丢弃智能体草稿输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/restore', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = restoreClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.restore:${input.subjectKind}`)
      return c.json(deps.clinicalProposal.restore({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '恢复智能体草稿输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/preview-sign', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const { input } = previewClinicalChangesetSignRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.preview-sign:${input.subjectKind}`)
      return c.json(await deps.clinicalProposal.previewSign({
        context: actorContext,
        body: input,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '签批前预演输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/sign', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = signClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.sign:${input.subjectKind}`)
      return c.json(await deps.clinicalProposal.sign({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '签批待签批变更输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/actions/recover', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = recoverClinicalChangesetRequestSchema.parse(await c.req.json())
      assertChangesetSubjectAllowed(deps.demoProfile, input.subjectKind, `changeset.recover:${input.subjectKind}`)
      return c.json(await deps.clinicalProposal.recover({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '恢复待签批变更失败组输入无效')
    }
  })

  router.post('/api/his/v1/clinical-changesets/directives/actions/acknowledge', async (c) => {
    try {
      deps.identity.assertTrustedMutation(c.req.raw.headers)
      const actorContext = await actor(c)
      const idempotencyKey = requestIdempotencyKey(c)
      const { input } = acknowledgeClinicalDirectiveRequestSchema.parse(await c.req.json())
      return c.json(deps.clinicalProposal.acknowledgeDirective({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '确认结构化指令录入输入无效')
    }
  })

  return router
}
