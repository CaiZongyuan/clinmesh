import { clinicianParticipationInputSchema, type ClinicianParticipationInput, consultationModeInputSchema, type consultationModeResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import {
  roleplayAnswerSchema,
  roleplayReceiptSchema,
  roleplaySnapshotSchema,
  type RoleplayAnswer,
} from '@clinmesh/contracts/patient-channel'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import { invalidInputResponse, requestIdempotencyKey } from '../../../http/http-helpers.ts'
import type { ActorContext, CommandResponse } from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort, type PatientChannelSession } from '../../identity/ports.ts'
import type { OutpatientPort } from '../ports.ts'
import { outpatientErrorResponse } from './routes.ts'

export interface OutpatientRoleplayService extends Pick<OutpatientPort, 'retryConsultationReply'> {
  readonly consultation: {
    roleplayQuestion(session: PatientChannelSession): z.infer<typeof roleplaySnapshotSchema>
    answerRoleplay(
      context: ActorContext,
      session: PatientChannelSession,
      input: RoleplayAnswer,
      consume: () => void,
    ): z.infer<typeof roleplayReceiptSchema>
    switchMode(
      context: ActorContext,
      input: z.infer<typeof consultationModeInputSchema> | ClinicianParticipationInput,
      idempotencyKey: string,
      channel: PatientChannelPort,
      doctorForRole: (roleId: string, previousActor: string | null) => ActorContext | undefined,
      resume: (actor: ActorContext, encounterId: string, version: number) => void,
    ): CommandResponse<z.infer<typeof consultationModeResponseSchema>['data']>
  }
}

export function roleplayRoutes(identity: IdentityPort, channel: PatientChannelPort, outpatient: OutpatientRoleplayService, fullHospital: boolean,
  roleCard: (session: PatientChannelSession) => import('@clinmesh/contracts/patient-channel').PatientRoleCard | undefined) {
  const router = new Hono()
  const service = outpatient.consultation
  router.onError((error, context) => outpatientErrorResponse(context, error))
  router.post('/api/his/v1/admin/consultation-mode', async context => {
    identity.assertTrustedMutation(context.req.raw.headers)
    const actor = await identity.resolveAdministratorActor(context.req.raw.headers, context.req.method, context.req.path)
    const { input } = z.strictObject({ input: consultationModeInputSchema }).parse(await context.req.json())
    return context.json(service.switchMode(actor, input, requestIdempotencyKey(context), channel,
      (roleId, previousActor) => identity.responsibleDoctor(actor, roleId, previousActor),
      (doctor, encounterId, version) => {
        void outpatient.retryConsultationReply({
          context: doctor, encounterId, expectedConsultationVersion: version,
          idempotencyKey: 'roleplay-resume:' + input.caseId + ':' + version, llmHeaders: new Headers(),
        }).catch(() => undefined)
      }))
  })
  if (fullHospital) router.post('/api/his/v1/doctor/consultation-participation', async context => {
    identity.assertTrustedMutation(context.req.raw.headers)
    const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.method, context.req.path)
    const parsed = z.strictObject({ input: clinicianParticipationInputSchema }).safeParse(await context.req.json())
    if (!parsed.success) return invalidInputResponse(context)
    const { input } = parsed.data
    return context.json(service.switchMode(actor, input, requestIdempotencyKey(context), channel,
      () => actor, (doctor, encounterId, version) => {
        void outpatient.retryConsultationReply({
          context: doctor, encounterId, expectedConsultationVersion: version,
          idempotencyKey: 'roleplay-resume:' + input.caseId + ':' + version, llmHeaders: context.req.raw.headers,
        }).catch(() => undefined)
      }))
  })
  router.get('/api/patient-channel/roleplay', context => {
    context.header('Cache-Control', 'no-store')
    const session = channel.authenticate(getCookie(context, 'cm_patient') ?? '')
    if (session.scopeKind !== 'roleplay' || session.sessionId !== context.req.header('x-patient-page')) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '对讲入口失效')
    }
    return context.json(roleplaySnapshotSchema.parse({ ...service.roleplayQuestion(session), roleCard: roleCard(session) }))
  })
  router.post('/api/patient-channel/roleplay', async context => {
    context.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
    const input = roleplayAnswerSchema.safeParse(await context.req.json())
    if (!input.success) return invalidInputResponse(context)
    return context.json(channel.withRoleplayAnswer(getCookie(context, 'cm_patient') ?? '',
      context.req.header('x-patient-page') ?? '', (actor, session, consume) =>
        roleplayReceiptSchema.parse(service.answerRoleplay(actor, session, input.data, consume))))
  })
  return router
}
