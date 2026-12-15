import {
  previsitAssistInputSchema,
  previsitIntakeSubmitInputSchema,
} from '@clinmesh/contracts/patient-channel'
import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import {
  IdentityError,
  type IdentityPort,
  type PatientChannelPort,
  type PatientChannelSession,
} from '../../identity/ports.ts'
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

function authenticatePrevisitSession(
  context: Context,
  channel: PatientChannelPort,
  mode?: 'write',
): PatientChannelSession {
  const session = channel.authenticate(
    getCookie(context, 'cm_patient') ?? '',
    context.req.header('x-patient-page') ?? '',
    mode,
  )
  if (session.scopeKind !== 'previsit') {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
  }
  return session
}

export function createPrevisitRouter(deps: {
  readonly identity: IdentityPort
  readonly channel: PatientChannelPort
  readonly previsit: OutpatientPrevisitChannelPort
}): Hono {
  const { identity, channel, previsit } = deps
  const router = new Hono()

  async function handlePrevisitPost<TInput>(
    context: Context,
    schema: z.ZodType<TInput>,
    execute: (session: PatientChannelSession, input: TInput) => Promise<unknown> | unknown,
  ) {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
      assertNoScopeOverride(context.req.query())
      const body: unknown = await context.req.json()
      assertNoScopeOverride(body)
      const parsed = schema.safeParse(body)
      if (!parsed.success) return invalidInputResponse(context, undefined, parsed.error)
      const session = authenticatePrevisitSession(context, channel, 'write')
      return context.json(await execute(session, parsed.data))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  }

  router.get('/api/patient-channel/previsit', (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      assertNoScopeOverride(context.req.query())
      const session = authenticatePrevisitSession(context, channel)
      return context.json(previsit.read(session))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  router.post('/api/patient-channel/previsit', context => (
    handlePrevisitPost(context, previsitIntakeSubmitInputSchema, (session, input) => (
      previsit.write(session, input)
    ))
  ))

  router.post('/api/patient-channel/previsit/assist', context => (
    handlePrevisitPost(context, previsitAssistInputSchema, (session, input) => (
      previsit.assist(session, input)
    ))
  ))

  return router
}
