import { workspaceClockSchema } from '@clinmesh/contracts/his'
import type { Context } from 'hono'
import {
  BusinessClockError,
  CommandConflictError,
  WorkspaceContextError,
  type BusinessClock,
} from '../kernel/index.ts'
import { IdentityError } from '../modules/identity/index.ts'
import type { IdentityPort } from '../modules/identity/ports.ts'
import { apiErrorBody } from './http-helpers.ts'

export function createWorkspaceClockHandler(
  identity: IdentityPort,
  businessClock: BusinessClock,
) {
  return async (context: Context) => {
    try {
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      const clockContext = { workspaceId: actor.workspaceId, epoch: actor.epoch }
      return context.json(workspaceClockSchema.parse({
        mode: businessClock.mode,
        now: businessClock.now(clockContext),
        revision: businessClock.revision(clockContext),
      }))
    } catch (error) {
      if (error instanceof IdentityError) {
        return context.json(apiErrorBody(context, error.code, error.message), error.status)
      }
      if (
        error instanceof BusinessClockError
        || error instanceof CommandConflictError
        || error instanceof WorkspaceContextError
      ) {
        return context.json(apiErrorBody(context, error.code, error.message), 409)
      }
      throw error
    }
  }
}
