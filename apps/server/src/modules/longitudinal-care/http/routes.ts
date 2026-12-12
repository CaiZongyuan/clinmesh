import { Hono, type Context } from 'hono'
import { closureListQuerySchema, closureListResponseSchema, closureReadQuerySchema, closureReadResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { z } from 'zod'
import type { ActorContext } from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'

export function closureRoutes(identity: IdentityPort, query: (
  actor: ActorContext, patientId?: string, closureId?: string,
) => Promise<z.infer<typeof closureListResponseSchema>['closures']>) {
  const router = new Hono()
  async function read(c: Context, detail: boolean) {
    c.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(c.req.raw.headers, c.req.raw.method, c.req.path)
      if (detail) {
        const { closureId } = closureReadQuerySchema.parse(c.req.param())
        const [closure] = await query(actor, undefined, closureId)
        if (!closure) return c.json(apiErrorBody(c, 'ROLE_NOT_ALLOWED', '无权读取该闭环'), 403)
        return c.json(closureReadResponseSchema.parse({ closure }))
      }
      const { patientId } = closureListQuerySchema.parse(c.req.query())
      return c.json(closureListResponseSchema.parse({ closures: await query(actor, patientId) }))
    } catch (error) {
      if (error instanceof IdentityError) return c.json(apiErrorBody(c, error.code, error.message), error.status)
      if (error instanceof z.ZodError) return invalidInputResponse(c, '检查结果闭环查询参数无效')
      throw error
    }
  }
  router.get('/api/his/v1/longitudinal/closures', c => read(c, false))
  router.get('/api/his/v1/longitudinal/closures/:closureId', c => read(c, true))
  return router
}
