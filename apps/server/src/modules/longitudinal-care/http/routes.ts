import { DiagnosticsError } from '../../diagnostics/ports.ts'
import { ClosureResolutionError } from '../domain/resolution.ts'
import { closureCommandSchema, closureCommandResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { ReviewError, type ClosureActionPort, type ClosureQuery } from '../ports.ts'
import { Hono, type Context } from 'hono'
import { reviewOperationSchema, reviewRequestSchema, reviewResponseSchema, closureListQuerySchema, closureListResponseSchema, closureReadQuerySchema, closureReadResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { requestIdempotencyKey, apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { z } from 'zod'
import { CommandConflictError, ExpectedVersionConflictError, WorkspaceContextError, FhirRepositoryError, type ActorContext } from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'

export function closureRoutes(identity: IdentityPort, query: (
  actor: ActorContext, filter: ClosureQuery,
) => Promise<z.infer<typeof closureListResponseSchema>['closures']>, review: (
  actor: ActorContext, input: z.infer<typeof reviewOperationSchema>, key: string,
) => Promise<z.infer<typeof reviewResponseSchema>>, action: ClosureActionPort['execute']) {
  const router = new Hono()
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
