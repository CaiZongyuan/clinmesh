import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { confirmResultSchema, patientResultsSchema, resultConfirmationSchema, type ConfirmResult, type PatientResults } from '@clinmesh/contracts/patient-channel'
import type { ActorContext } from '../../../kernel/index.ts'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort, type PatientChannelSession } from '../../identity/ports.ts'
import { ReviewError } from '../ports.ts'

export function resultRoutes(identity: IdentityPort, channel: PatientChannelPort,
  read: (actor: ActorContext, session: PatientChannelSession) => PatientResults,
  confirm: (actor: ActorContext, session: PatientChannelSession, input: ConfirmResult) => { releaseId: string }) {
  const router = new Hono()
  router.onError((error, context) => {
    if (error instanceof IdentityError || error instanceof ReviewError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
    if (error instanceof SyntaxError || error instanceof z.ZodError) return invalidInputResponse(context)
    throw error
  })
  router.get('/api/patient-channel/results', context => {
    context.header('Cache-Control', 'no-store')
    return context.json(channel.withClosureResult(getCookie(context, 'cm_patient') ?? '', 'longitudinal.result.read', (actor, session) => {
      if (context.req.header('x-patient-page') !== session.sessionId) throw new ReviewError(403)
      return patientResultsSchema.parse(read(actor, session))
    }))
  })
  router.post('/api/patient-channel/results/confirm', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    const input = confirmResultSchema.safeParse(await context.req.json())
    if (!input.success) return invalidInputResponse(context)
    return context.json(channel.withClosureResult(getCookie(context, 'cm_patient') ?? '', 'longitudinal.result.confirm',
      (actor, session) => {
        if (context.req.header('x-patient-page') !== session.sessionId) throw new ReviewError(403)
        return resultConfirmationSchema.parse({ ...confirm(actor, session, input.data), confirmed: true })
      }))
  })
  return router
}
