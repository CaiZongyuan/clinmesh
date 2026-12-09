import {
  adoptClinicalChangesetRequestSchema,
  dismissClinicalChangesetRequestSchema,
  editClinicalChangesetRequestSchema,
  proposeClinicalChangesetRequestSchema,
  readClinicalChangesetQuerySchema,
} from '@clinmesh/contracts/clinical-proposal'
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
import { ClinicalProposalError, type ClinicalProposalPort } from '../ports.ts'

export interface ClinicalProposalRouterDeps {
  readonly identity: IdentityPort
  readonly clinicalProposal: ClinicalProposalPort
}

function clinicalProposalErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof ClinicalProposalError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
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
  throw error
}

export function createClinicalProposalRouter(deps: ClinicalProposalRouterDeps): Hono {
  const router = new Hono()

  const actor = async (context: Context) => deps.identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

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
      return c.json(deps.clinicalProposal.dismiss({
        context: actorContext,
        body: input,
        idempotencyKey,
      }))
    } catch (error) {
      return clinicalProposalErrorResponse(c, error, '丢弃智能体草稿输入无效')
    }
  })

  return router
}
