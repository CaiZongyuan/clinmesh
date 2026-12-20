import { IntakeConflict, InvalidAnswer } from '../domain/previsit.ts'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { intakeInputSchema } from '@clinmesh/contracts/patient-channel'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { CommandConflictError } from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort } from '../../identity/ports.ts'
import type { PrevisitIntakePort } from '../ports.ts'

function rejectScopeOverrides(value: unknown) {
  if (value && typeof value === 'object' && ['workspaceId', 'epoch', 'patientId', 'scopeKind', 'scopeId', 'visitId', 'visitKind',
    'registrationId', 'appointmentId', 'sessionId', 'channelSessionId', 'caseId', 'actorId', 'verified'].some(field => Object.hasOwn(value, field))) {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
  }
}

export function previsitRoutes(identity: IdentityPort, channel: PatientChannelPort, intake: PrevisitIntakePort) {
  const router = new Hono()
  router.onError((error, context) => {
    if (error instanceof IdentityError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
    if (error instanceof CommandConflictError || error instanceof IntakeConflict) {
      return context.json(apiErrorBody(context, error.code, '请刷新后重新填写'), 409)
    }
    if (error instanceof SyntaxError || error instanceof InvalidAnswer) return invalidInputResponse(context)
    throw error
  })
  router.get('/api/patient-channel/previsit', context => {
    context.header('Cache-Control', 'no-store')
    rejectScopeOverrides(context.req.query())
    const session = channel.authenticate(getCookie(context, 'cm_patient') ?? '', context.req.header('x-patient-page') ?? '')
    if (session.scopeKind !== 'previsit' || context.req.header('x-patient-page') !== session.sessionId) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
    }
    return context.json(intake.read(session))
  })
  router.post('/api/patient-channel/previsit', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    rejectScopeOverrides(context.req.query())
    const body: unknown = await context.req.json()
    rejectScopeOverrides(body)
    const input = intakeInputSchema.safeParse(body)
    if (!input.success) return invalidInputResponse(context)
    const cookie = getCookie(context, 'cm_patient') ?? ''
    const page = context.req.header('x-patient-page') ?? ''
    const session = channel.authenticate(cookie, page)
    if (session.scopeKind !== 'previsit' || page !== session.sessionId) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
    }
    // Do not hold a clinical write lock during inference. Revalidate session,
    // registration and revision in the original synchronous write transaction.
    const suggestion = await intake.suggest(session, input.data)
    return context.json(channel.withPrevisitAnswer(cookie, page,
      (raw, recorder, current) => intake.write(raw, recorder, current, input.data, suggestion)))
  })
  return router
}
