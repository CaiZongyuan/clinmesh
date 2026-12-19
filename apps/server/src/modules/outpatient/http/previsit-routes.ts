import { modelCallDetailResponseSchema, previsitChatRowSchema, previsitChatDetailSchema } from '@clinmesh/contracts/agent-sessions'
import {
  PREVISIT_MAX_ATTACHMENT_BYTES,
  previsitAssistEventSchema,
  previsitAssistInputSchema,
  type PrevisitAssistInput,
  previsitIntakeSubmitInputSchema,
  type PrevisitIntakeView,
  previsitRecognitionInputSchema,
  previsitTrialIssueInputSchema,
  previsitTrialIssueResponseSchema,
  previsitUploadableAttachmentKindSchema,
} from '@clinmesh/contracts/patient-channel'
import { getConnInfo } from '@hono/node-server/conninfo'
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
import {
  PrevisitAttachmentError,
  PrevisitConflictError,
  containsForbiddenScopeOverride,
} from '../domain/previsit.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import { extensionForPrevisitAttachmentMime } from '../infra/previsit-attachment-store.ts'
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
  if (error instanceof PrevisitAttachmentError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof PrevisitConflictError || error instanceof WorkflowError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  throw error
}

function safeRemoteAddress(context: Context): string {
  try {
    return context.env ? (getConnInfo(context).remote.address ?? 'unknown') : 'unknown'
  } catch {
    return 'unknown'
  }
}

function authenticatePrevisitSession(
  context: Context,
  channel: PatientChannelPort,
  mode?: 'write',
): PatientChannelSession {
  const pageId = context.req.header('x-patient-page') ?? ''
  const session = channel.authenticateCookieHeader !== undefined
    ? channel.authenticateCookieHeader(context.req.header('cookie') ?? '', pageId, mode)
    : channel.authenticate(getCookie(context, 'cm_patient') ?? '', pageId, mode)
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

  async function monitor(context: Context) {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(context.req.raw.headers, context.req.method, context.req.path)
      if (actor.agentGrantId || !['administrator', 'outpatient-doctor'].includes(actor.roleCode)) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权查看预问诊')
      }
      const id = context.req.param('sessionId')
      if (!id) {
        const query = z.strictObject({ q: z.string().max(500).default('') }).parse(context.req.query())
        return context.json(previsitChatRowSchema.array().parse(previsit.chat.list(actor, query.q)))
      }
      const callId = context.req.param('callId')
      const data = previsit.chat.read(actor, z.uuid().parse(id), callId)
      if (!data) return context.json(apiErrorBody(context, 'NOT_FOUND', '会话或调用不可用'), 404)
      return context.json(callId ? modelCallDetailResponseSchema.parse(data) : previsitChatDetailSchema.parse(data))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  }
  router.get('/api/agents/previsit', monitor)
  router.get('/api/agents/previsit/:sessionId', monitor)
  router.get('/api/agents/previsit/:sessionId/:callId', monitor)

  // Keep the JSON compatible with older clients that validate the view with a strict schema.
  function intakeResponse(context: Context, view: PrevisitIntakeView) {
    const ids = previsit.visionAllowedAttachmentIds(view)
    context.header('X-Previsit-Vision-Ids', ids.join(',') || 'none')
    return context.json(view)
  }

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
      const result = await execute(session, parsed.data)
      return result instanceof Response ? result : context.json(result)
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  }

  router.post('/api/patient-channel/previsit/trial', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
      assertNoScopeOverride(context.req.query())
      const rawText = await context.req.text()
      const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      assertNoScopeOverride(rawBody)
      const parsed = previsitTrialIssueInputSchema.safeParse(rawBody)
      if (!parsed.success) return invalidInputResponse(context, undefined, parsed.error)
      if (channel.issueTrial === undefined) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '当前环境未启用免挂号预问诊试用入口')
      }
      return context.json(previsitTrialIssueResponseSchema.parse(
        channel.issueTrial({
          ...(parsed.data.profile === undefined ? {} : { profile: parsed.data.profile }),
          source: safeRemoteAddress(context),
        }),
      ))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  router.get('/api/patient-channel/previsit', (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      assertNoScopeOverride(context.req.query())
      const session = authenticatePrevisitSession(context, channel)
      return intakeResponse(context, previsit.read(session))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  router.post('/api/patient-channel/previsit', context => (
    handlePrevisitPost(context, previsitIntakeSubmitInputSchema, (session, input) => (
      previsit.write(session, input)
    ))
  ))

  function streamTurn(context: Context, session: PatientChannelSession, input: PrevisitAssistInput) {
    const cancellation = new AbortController()
    const signal = AbortSignal.any([context.req.raw.signal, cancellation.signal])
    const encoder = new TextEncoder()
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: unknown) => {
          const data = previsitAssistEventSchema.parse(event)
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`))
        }
        try {
          const result = await previsit.assist(session, input, {
            signal,
            onPreview(text) {
              if (signal.aborted) return
              try {
                authenticatePrevisitSession(context, channel)
                send({ type: 'preview', text })
              } catch (error) {
                cancellation.abort(error)
              }
            },
          }, response => {
            signal.throwIfAborted()
            authenticatePrevisitSession(context, channel)
            previsitAssistEventSchema.parse({ type: 'final', response })
          })
          send({ type: 'final', response: result })
        } catch (error) {
          if (!cancelled && !context.req.raw.signal.aborted) {
            send({ type: 'error', expired: error instanceof IdentityError })
          }
        } finally {
          if (!cancelled) controller.close()
        }
      },
      cancel() {
        cancelled = true
        cancellation.abort()
      },
    })
    context.header('Content-Type', 'text/event-stream; charset=utf-8')
    context.header('X-Accel-Buffering', 'no')
    return context.body(body)
  }

  router.post('/api/patient-channel/previsit/assist', context => (
    handlePrevisitPost(context, previsitAssistInputSchema, (session, input) => (
      input.mode === 'turn' && context.req.header('accept')?.includes('text/event-stream')
        ? streamTurn(context, session, input)
        : previsit.assist(session, input, undefined, () => {
            context.req.raw.signal.throwIfAborted()
            authenticatePrevisitSession(context, channel)
          })
    ))
  ))

  router.post('/api/patient-channel/previsit/attachments/recognize', context => (
    handlePrevisitPost(context, previsitRecognitionInputSchema, (session, input) => (
      previsit.recognizeAttachment(
        session, input, () => authenticatePrevisitSession(context, channel), context.req.raw.signal,
      )
    ))
  ))

  router.post('/api/patient-channel/previsit/attachments', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
      assertNoScopeOverride(context.req.query())
      const session = authenticatePrevisitSession(context, channel, 'write')
      const body = await context.req.parseBody()
      assertNoScopeOverride(body)
      const fileField = body.file
      if (!(fileField instanceof File)) {
        return invalidInputResponse(context, '请选择要上传的图片或 PDF 文件')
      }
      if (fileField.size === 0) {
        return invalidInputResponse(context, '上传文件不能为空')
      }
      if (fileField.size > PREVISIT_MAX_ATTACHMENT_BYTES) {
        return context.json(apiErrorBody(context, 'PAYLOAD_TOO_LARGE', '单个附件不能超过 5 MB，请压缩后重试'), 413)
      }
      const rawKind = typeof body.kind === 'string' && body.kind.trim().length > 0 ? body.kind.trim() : 'other'
      const kindParsed = previsitUploadableAttachmentKindSchema.safeParse(rawKind)
      if (!kindParsed.success) {
        return invalidInputResponse(context, '仅支持上传外院报告、化验单或药盒/处方资料', kindParsed.error)
      }
      const rawLabel = typeof body.label === 'string' && body.label.trim().length > 0
        ? body.label.trim()
        : fileField.name
      const bytes = new Uint8Array(await fileField.arrayBuffer())
      return intakeResponse(context, previsit.uploadAttachment(session, {
        kind: kindParsed.data,
        label: rawLabel,
        bytes,
      }))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  router.get('/api/patient-channel/previsit/attachments/:attachmentId', (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      assertNoScopeOverride(context.req.query())
      const session = authenticatePrevisitSession(context, channel)
      const attachmentId = z.uuid().parse(context.req.param('attachmentId'))
      const binary = previsit.readAttachment(session, attachmentId)
      const ext = extensionForPrevisitAttachmentMime(binary.mimeType)
      return new Response(new Uint8Array(binary.bytes), {
        status: 200,
        headers: {
          ...(binary.visionAllowed ? { 'X-Previsit-Vision': 'allowed' } : {}),
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `inline; filename="previsit-${attachmentId}.${ext}"`,
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Type': binary.mimeType,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  router.delete('/api/patient-channel/previsit/attachments/:attachmentId', (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
      assertNoScopeOverride(context.req.query())
      const session = authenticatePrevisitSession(context, channel, 'write')
      const attachmentId = z.uuid().parse(context.req.param('attachmentId'))
      return intakeResponse(context, previsit.deleteAttachment(session, attachmentId))
    } catch (error) {
      return previsitHttpErrorResponse(context, error)
    }
  })

  return router
}
