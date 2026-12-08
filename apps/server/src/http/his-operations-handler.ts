import {
  activeHisOperationsResponseSchema,
  listActiveHisOperations,
} from '@clinmesh/contracts/his-operations'
import type { Context } from 'hono'
import type { ModuleHost } from '../kernel/index.ts'
import { IdentityError } from '../modules/identity/index.ts'
import type { IdentityPort } from '../modules/identity/ports.ts'
import { apiErrorBody } from './http-helpers.ts'

export function createHisOperationsListHandler(
  identity: IdentityPort,
  moduleHost: ModuleHost | undefined,
) {
  return async (context: Context) => {
    try {
      const headers = context.req.raw.headers
      const authHeader = headers.get('authorization')
      const isBearer = authHeader !== null && /^\s*bearer\s+/i.test(authHeader)
      let allowedGrantOps: Set<string> | undefined
      if (isBearer) {
        const agentCtx = await identity.resolveAgentCapabilityContext(headers)
        allowedGrantOps = new Set(agentCtx.grant.operationIds)
      } else {
        await identity.resolveSessionContext(headers)
      }
      const bootedModules = moduleHost !== undefined ? [...moduleHost.bootedModules] : []
      const worldMode = moduleHost?.worldMode ?? 'sandbox'
      const activeOps = listActiveHisOperations({ enabledModules: bootedModules, worldMode })
      const filtered = allowedGrantOps === undefined
        ? activeOps
        : activeOps.filter(operation => allowedGrantOps.has(operation.id))
      return context.json(activeHisOperationsResponseSchema.parse({
        bootedModules,
        worldMode,
        operations: filtered.map(operation => ({
          cliPath: [...operation.cliPath],
          handlerOwner: operation.handlerOwner,
          id: operation.id,
          identities: [...operation.identities],
          mode: operation.mode,
          ownerModule: operation.ownerModule,
          previewToken: operation.previewToken,
          risk: operation.risk,
          roles: [...operation.roles],
          skill: operation.skill,
          summary: operation.summary,
          version: operation.version,
          worlds: [...operation.worlds],
        })),
      }))
    } catch (error) {
      if (error instanceof IdentityError) {
        return context.json(apiErrorBody(context, error.code, error.message), error.status)
      }
      throw error
    }
  }
}
