import { DiagnosticsError } from '../../diagnostics/ports.ts'
import { ClosureResolutionError } from '../domain/resolution.ts'
import { closureCommandSchema, closureCommandResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { ReviewError, type ClosureActionPort, type ClosureQuery } from '../ports.ts'
import { Hono, type Context } from 'hono'
import {
  reviewOperationSchema, reviewRequestSchema, reviewResponseSchema,
  abnormalFollowupSchema, claimOrphanSchema, closureListQuerySchema, closureListResponseSchema,
  closureReadQuerySchema, closureReadResponseSchema, issueExternalSchema, returnVisitSchema,
} from '@clinmesh/contracts/longitudinal-care'
import { WorkflowError } from '../../outpatient/ports.ts'
import { apiErrorBody, invalidInputResponse, requestIdempotencyKey } from '../../../http/http-helpers.ts'
import { CommandConflictError, ExpectedVersionConflictError, FhirRepositoryError, WorkspaceContextError, type ActorContext } from '../../../kernel/index.ts'
import { z } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'

export class ClosureConflict extends Error {}

type Action<Input> = (actor: ActorContext, key: string, input: Input) => object

export function closureRoutes(identity: IdentityPort, query: (
  actor: ActorContext, filter: ClosureQuery,
) => Promise<z.infer<typeof closureListResponseSchema>['closures']>, claim: Action<z.infer<typeof claimOrphanSchema>>,
  returnVisit: Action<z.infer<typeof returnVisitSchema>>, issueExternal: Action<z.infer<typeof issueExternalSchema>>,
  followup: Action<z.infer<typeof abnormalFollowupSchema>>, review: (
  actor: ActorContext, input: z.infer<typeof reviewOperationSchema>, key: string,
) => Promise<z.infer<typeof reviewResponseSchema>>, action: ClosureActionPort['execute']) {
  const router = new Hono()
  async function writeClosure<Input>(context: Context, schema: z.ZodType<Input>, action: Action<Input>) {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
      const { input } = z.object({ input: schema }).strict().parse(await context.req.json())
      return context.json(action(actor, requestIdempotencyKey(context), input))
    } catch (error) {
      if (error instanceof IdentityError || error instanceof WorkflowError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
      if (error instanceof ClosureConflict) return context.json(apiErrorBody(context, 'WORKFLOW_CONFLICT', error.message), 409)
      if (error instanceof WorkspaceContextError || error instanceof CommandConflictError) return context.json(apiErrorBody(context, error.code, error.message), 409)
      if (error instanceof z.ZodError || error instanceof SyntaxError) return invalidInputResponse(context, '检查结果闭环命令参数无效')
      throw error
    }
  }
  router.post('/api/his/v1/longitudinal/closures/claim-orphan', context => writeClosure(context, claimOrphanSchema, claim))
  router.post('/api/his/v1/longitudinal/closures/return-visit', context => writeClosure(context, returnVisitSchema, returnVisit))
  router.post('/api/his/v1/longitudinal/closures/issue-external', context => writeClosure(context, issueExternalSchema, issueExternal))
  router.post('/api/his/v1/longitudinal/closures/abnormal-followup', context => writeClosure(context, abnormalFollowupSchema, followup))
  async function read(c: Context, detail: boolean) {
    c.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(c.req.raw.headers, c.req.raw.method, c.req.path)
      if (detail) {
        const [closure] = await query(actor, closureReadQuerySchema.parse(c.req.param()))
        if (!closure) return c.json(apiErrorBody(c, 'ROLE_NOT_ALLOWED', '无权读取该闭环'), 403)
        return c.json(closureReadResponseSchema.parse({ closure }))
      }
      const filter = closureListQuerySchema.parse(c.req.query())
      return c.json(closureListResponseSchema.parse({ closures: await query(actor, filter) }))
    } catch (error) {
      if (error instanceof IdentityError || error instanceof ReviewError || error instanceof DiagnosticsError) return c.json(apiErrorBody(c, error.code, error.message), error.status)
      if (error instanceof z.ZodError) return invalidInputResponse(c, '检查结果闭环查询参数无效')
      throw error
    }
  }
  router.get('/api/his/v1/longitudinal/closures', c => read(c, false))
  router.get('/api/his/v1/longitudinal/closures/:closureId', c => read(c, true))
  async function write(c: Context, operation: 'review' | 'edit' | 'preview' | 'apply') {
    c.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(c.req.raw.headers)
      const actor = await identity.resolveRequestActor(c.req.raw.headers, c.req.raw.method, c.req.path)
      if (operation !== 'review') {
        const body = z.record(z.string(), z.unknown()).parse(await c.req.json())
        if ('stage' in body) return invalidInputResponse(c)
        return c.json(closureCommandResponseSchema.parse(action(actor, closureReadQuerySchema.parse(c.req.param()).closureId,
          closureCommandSchema.parse({ ...body, stage: operation === 'apply' ? 'sign' : operation }), requestIdempotencyKey(c))))
      }
      const { input } = reviewRequestSchema.parse(await c.req.json())
      const target = reviewOperationSchema.parse({ ...input, closureId: c.req.param('closureId') })
      return c.json(reviewResponseSchema.parse(await review(actor, target, requestIdempotencyKey(c))))
    } catch (error) {
      if (error instanceof ClosureResolutionError || error instanceof DiagnosticsError || error instanceof ReviewError || error instanceof IdentityError) return c.json(apiErrorBody(c, error.code, error.message), error.status)
      if (error instanceof CommandConflictError || error instanceof ExpectedVersionConflictError
        || error instanceof FhirRepositoryError || error instanceof WorkspaceContextError) return c.json(apiErrorBody(c, error.code, error.message), 409)
      if (error instanceof z.ZodError || error instanceof SyntaxError) return invalidInputResponse(c)
      throw error
    }
  }
  router.post('/api/his/v1/longitudinal/closures/:closureId/actions/review', c => write(c, 'review'))
  router.post('/api/his/v1/longitudinal/closures/:closureId/actions/edit', c => write(c, 'edit'))
  router.post('/api/his/v1/longitudinal/closures/:closureId/actions/preview', c => write(c, 'preview'))
  router.post('/api/his/v1/longitudinal/closures/:closureId/actions/apply', c => write(c, 'apply'))
  return router
}
