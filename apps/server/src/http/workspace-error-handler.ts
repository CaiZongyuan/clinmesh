import { workspaceErrorSchema } from '@clinmesh/contracts/workspace-error'
import type { Context } from 'hono'
import { IdentityError } from '../modules/identity/index.ts'
import type { IdentityPort } from '../modules/identity/ports.ts'
import { apiErrorBody, invalidInputResponse } from './http-helpers.ts'

export function createWorkspaceErrorHandler(identity: IdentityPort) {
  return async (context: Context) => {
    const { headers } = context.req.raw
    try {
      identity.assertTrustedMutation(headers)
      await identity.resolveSessionContext(headers, { requirePractitionerRoleHeader: true })
    } catch (error) {
      if (error instanceof IdentityError) {
        return context.json(apiErrorBody(context, error.code, error.message), error.status)
      }
      throw error
    }
    const report = workspaceErrorSchema.safeParse(await context.req.json().catch(() => null))
    if (!report.success) return invalidInputResponse(context)
    console.error(JSON.stringify({
      event: 'runtime.error', scope: 'workspace', timestamp: new Date().toISOString(), ...report.data,
    }))
    return context.body(null, 204)
  }
}
