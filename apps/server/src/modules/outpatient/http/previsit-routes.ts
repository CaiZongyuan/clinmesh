import { previsitIntakeSubmitInputSchema } from '@clinmesh/contracts/patient-channel'
import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort } from '../../identity/ports.ts'
import { PrevisitConflictError, containsForbiddenScopeOverride } from '../domain/previsit.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientPrevisitChannelPort } from '../ports.ts'

function assertNoScopeOverride(value: unknown): void {
  if (containsForbiddenScopeOverride(value)) {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '禁止篡改患者通道作用域参数')
  }
}

function previsitHttpErrorResponse(context: Context, error: unknown) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, undefined, error)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof PrevisitConflictError || error instanceof WorkflowError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  throw error
}

export function createPrevisitRouter(deps: {
  readonly identity: IdentityPort
  readonly channel: PatientChannelPort
  readonly previsit: OutpatientPrevisitChannelPort
}): Hono {
  const { identity, channel, previsit } = deps
  const router = new Hono()

  router.get('/api/patient-channel/previsit', (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      assertNoScopeOverride(context.req.query())
      const session = channel.authenticate(
        getCookie(context, 'cm_patient') ?? '',
        context.req.header('x-patient-page') ?? '',
      )
      if (session.scopeKind !== 'previsit') {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      return context.json(previsit.read(session))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  router.post('/api/patient-channel/previsit', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
      assertNoScopeOverride(context.req.query())
      const body: unknown = await context.req.json()
      assertNoScopeOverride(body)
      const parsed = previsitIntakeSubmitInputSchema.safeParse(body)
      if (!parsed.success) return invalidInputResponse(context, undefined, parsed.error)
      const session = channel.authenticate(
        getCookie(context, 'cm_patient') ?? '',
        context.req.header('x-patient-page') ?? '',
        'write',
      )
      if (session.scopeKind !== 'previsit') {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      return context.json(previsit.write(session, parsed.data))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  return router
}
