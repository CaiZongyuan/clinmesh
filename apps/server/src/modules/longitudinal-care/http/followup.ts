import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import {
  channelConsentSchema,
  patientFollowupConsentRequestSchema,
  patientFollowupHandoffRequestSchema,
  patientFollowupHandoffResponseSchema,
  patientFollowupReplyRequestSchema,
  patientFollowupReplyResponseSchema,
  patientFollowupSchema,
  patientFollowupWithdrawPlanRequestSchema,
  patientFollowupWithdrawPlanResponseSchema,
} from '@clinmesh/contracts/patient-channel'
import {
  CommandConflictError,
  ExpectedVersionConflictError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { ClinicalFactLedgerError } from '../../clinical-evidence/ports.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort } from '../../identity/ports.ts'
import { WorkItemError } from '../domain/work-item-rules.ts'
import type { PatientFollowupService } from '../infra/patient-followup.ts'

function assertPageMatches(headerValue: string | undefined, sessionId: string) {
  if (headerValue !== sessionId) {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '患者页面标识与会话不匹配')
  }
}

export function followupRoutes(
  identity: IdentityPort,
  channel: PatientChannelPort,
  service: PatientFollowupService,
) {
  const router = new Hono()

  router.onError((error, context) => {
    if (error instanceof IdentityError || error instanceof WorkItemError || error instanceof ClinicalFactLedgerError) {
      return context.json(apiErrorBody(context, error.code, error.message), error.status)
    }
    if (
      error instanceof CommandConflictError
      || error instanceof ExpectedVersionConflictError
      || error instanceof WorkspaceContextError
    ) {
      return context.json(apiErrorBody(context, error.code, error.message), 409)
    }
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return invalidInputResponse(context, '患者随访请求参数无效')
    }
    throw error
  })

  router.get('/api/patient-channel/followup', context => {
    context.header('Cache-Control', 'no-store')
    return context.json(channel.withFollowup(getCookie(context, 'cm_patient') ?? '', 'longitudinal.followup.read', (actor, session) => {
      assertPageMatches(context.req.header('x-patient-page'), session.sessionId)
      return patientFollowupSchema.parse(service.readFollowup(actor, session))
    }))
  })

  router.post('/api/patient-channel/followup/consent', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    const parsed = patientFollowupConsentRequestSchema.safeParse(await context.req.json())
    if (!parsed.success) return invalidInputResponse(context, '同意请求参数无效')
    return context.json(channel.withFollowup(getCookie(context, 'cm_patient') ?? '', 'longitudinal.followup.consent', (actor, session) => {
      assertPageMatches(context.req.header('x-patient-page'), session.sessionId)
      return channelConsentSchema.parse(service.consentFollowup(actor, session))
    }))
  })

  router.post('/api/patient-channel/followup/reply', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    const parsed = patientFollowupReplyRequestSchema.safeParse(await context.req.json())
    if (!parsed.success) return invalidInputResponse(context, '随访回复参数无效')
    return context.json(channel.withFollowup(getCookie(context, 'cm_patient') ?? '', 'longitudinal.followup.reply', (actor, session) => {
      assertPageMatches(context.req.header('x-patient-page'), session.sessionId)
      return patientFollowupReplyResponseSchema.parse(service.replyFollowup(actor, session, parsed.data))
    }))
  })

  router.post('/api/patient-channel/followup/handoff', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    const parsed = patientFollowupHandoffRequestSchema.safeParse(await context.req.json())
    if (!parsed.success) return invalidInputResponse(context, '转人工请求参数无效')
    return context.json(channel.withFollowup(getCookie(context, 'cm_patient') ?? '', 'longitudinal.followup.handoff', (actor, session) => {
      assertPageMatches(context.req.header('x-patient-page'), session.sessionId)
      return patientFollowupHandoffResponseSchema.parse(service.handoffFollowup(actor, session, parsed.data))
    }))
  })

  router.post('/api/patient-channel/followup/withdraw-plan', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    const parsed = patientFollowupWithdrawPlanRequestSchema.safeParse(await context.req.json())
    if (!parsed.success) return invalidInputResponse(context, '退出本专病随访请求参数无效')
    return context.json(channel.withFollowup(getCookie(context, 'cm_patient') ?? '', 'longitudinal.followup.withdraw-plan', (actor, session) => {
      assertPageMatches(context.req.header('x-patient-page'), session.sessionId)
      return patientFollowupWithdrawPlanResponseSchema.parse(service.withdrawPlanFollowup(actor, session, parsed.data))
    }))
  })

  return router
}
