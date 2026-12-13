import { DiagnosticsError } from '../../diagnostics/ports.ts'
import { ReviewError, type ClosureQuery } from '../ports.ts'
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
) => Promise<z.infer<typeof reviewResponseSchema>>) {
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
  router.post('/api/his/v1/longitudinal/closures/:closureId/actions/review', async c => {
    c.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(c.req.raw.headers)
      const actor = await identity.resolveRequestActor(c.req.raw.headers, c.req.raw.method, c.req.path)
      const { input } = reviewRequestSchema.parse(await c.req.json())
      const target = reviewOperationSchema.parse({ ...input, ...c.req.param() })
      return c.json(reviewResponseSchema.parse(await review(actor, target, requestIdempotencyKey(c))))
    } catch (error) {
      if (error instanceof DiagnosticsError || error instanceof ReviewError || error instanceof IdentityError) return c.json(apiErrorBody(c, error.code, error.message), error.status)
      if (error instanceof CommandConflictError || error instanceof ExpectedVersionConflictError
        || error instanceof FhirRepositoryError || error instanceof WorkspaceContextError) return c.json(apiErrorBody(c, error.code, error.message), 409)
      if (error instanceof z.ZodError || error instanceof SyntaxError) return invalidInputResponse(c)
      throw error
    }
  })
  return router
}
