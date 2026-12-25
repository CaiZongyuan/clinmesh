import { exchangeEntrySchema, previsitTrialIssueInputSchema, verifyBirthDateSchema } from '@clinmesh/contracts/patient-channel'
import { getConnInfo } from '@hono/node-server/conninfo'
import { issueEntryRequestSchema } from '@clinmesh/contracts/patient-channel-issue'
import { getCookie, setCookie } from 'hono/cookie'
import type { PatientChannelService } from '../application/patient-channel-service.ts'
import {
  listDutyRosterQuerySchema, setDutyRosterRequestSchema, revokeDutyRosterRequestSchema,
} from '@clinmesh/contracts/duty-roster'
import {
  createAgentCapabilityGrantInputSchema,
  createAgentClientInputSchema,
} from '@clinmesh/contracts/agent'
import {
  listCareTeamAssignmentsQuerySchema,
  transferCareTeamRequestSchema,
} from '@clinmesh/contracts/care-team'
import {
  createStaffAccountRequestSchema,
  staffActivationCompleteInputSchema,
} from '@clinmesh/contracts/staff-accounts'
import {
  launchContextExchangeRequestSchema,
  type LaunchRoleSelectionResponse,
} from '@clinmesh/contracts/launch'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  DemoProfileCapabilityError,
  DeploymentPolicyError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
  assertDemoProfileCapabilityAllowed,
  type DemoProfileId,
} from '../../../kernel/index.ts'
import {
  apiErrorBody,
  demoProfileCapabilityErrorResponse,
  deploymentPolicyErrorResponse,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import { requiresPractitionerRoleHeader } from '../domain/request-practitioner-role.ts'
import {
  IdentityError,
  type CareTeamServicePort,
  type DutyRosterServicePort,
  type IdentityPort,
} from '../ports.ts'

function staffAccountValidationErrorResponse(context: Context, error: z.ZodError) {
  for (const issue of error.issues) {
    if (issue.message.startsWith('STAFF_WARD_REQUIRED')) {
      return context.json(
        apiErrorBody(context, 'STAFF_WARD_REQUIRED', '住院医生与病区护士岗位必须选定所属病区'),
        400,
      )
    }
    if (
      issue.message.startsWith('STAFF_DEPARTMENT_REQUIRED')
      || issue.path.at(-1) === 'departmentId'
    ) {
      return context.json(
        apiErrorBody(context, 'STAFF_DEPARTMENT_REQUIRED', '所有岗位均必须选定所属科室或医院本级机构'),
        400,
      )
    }
  }
  return invalidInputResponse(context)
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function renderRoleSelectionHtml(payload: LaunchRoleSelectionResponse): string {
  const items = payload.candidates.map((candidate) => {
    const labelParts = [
      candidate.practitionerName,
      candidate.roleCode,
      candidate.departmentId,
      candidate.locationName ?? candidate.wardId,
    ]
    return `<li><button type="submit" name="selectedPractitionerRoleId" value="${escapeHtml(candidate.practitionerRoleId)}">${escapeHtml(labelParts.join(' · '))}</button></li>`
  }).join('')
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>选择执业岗位</title></head>
<body>
  <main>
    <h1>请选择本次诊间拉起使用的执业岗位</h1>
    <form method="POST" action="/api/his/v1/launch/context-exchange">
      <input type="hidden" name="selectionToken" value="${escapeHtml(payload.selectionToken)}" />
      <input type="hidden" name="displayMode" value="${escapeHtml(payload.displayMode)}" />
      <ul>${items}</ul>
    </form>
  </main>
</body>
</html>`
}

async function parseLaunchExchangeRequestBody(context: Context): Promise<{
  readonly isForm: boolean
  readonly rawBody: Record<string, unknown>
}> {
  const contentType = context.req.header('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const text = await context.req.text()
    const params = new URLSearchParams(text)
    const rawBody: Record<string, unknown> = {}
    for (const [key, value] of params.entries()) {
      if (value.trim().length > 0) {
        rawBody[key] = value
      }
    }
    return { isForm: true, rawBody }
  }
  const parsed: unknown = await context.req.json()
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SyntaxError('Launch context-exchange request body must be a JSON object')
  }
  return { isForm: false, rawBody: parsed as Record<string, unknown> }
}

function prefersHtmlResponse(headers: Headers): boolean {
  const accept = headers.get('accept')?.toLowerCase() ?? ''
  if (!accept.includes('text/html')) return false
  return !accept.includes('application/json')
}

type CodedHttpErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 422 | 503

interface CodedHttpError extends Error {
  readonly code: string
  readonly conflict?: unknown
  readonly reason?: string
  readonly status: CodedHttpErrorStatus
}

function isCodedHttpError(error: unknown): error is CodedHttpError {
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<CodedHttpError>
  return (
    typeof candidate.code === 'string'
    && candidate.code.length > 0
    && (
      candidate.status === 400
      || candidate.status === 401
      || candidate.status === 403
      || candidate.status === 404
      || candidate.status === 409
      || candidate.status === 410
      || candidate.status === 422
      || candidate.status === 503
    )
  )
}

function identityErrorResponse(context: Context, error: unknown) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context)
  }
  if (error instanceof IdentityError || error instanceof CommandReceiptNotFoundError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof DemoProfileCapabilityError) {
    return demoProfileCapabilityErrorResponse(context, error)
  }
  if (error instanceof DeploymentPolicyError) {
    return deploymentPolicyErrorResponse(context, error)
  }
  if (isCodedHttpError(error)) {
    return context.json(
      apiErrorBody(context, error.code, error.message, error.conflict, error.reason),
      error.status,
    )
  }
  if (
    error instanceof CommandConflictError
    || error instanceof ExpectedVersionConflictError
    || error instanceof FhirRepositoryError
    || error instanceof WorkspaceContextError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export function createIdentityRouter(deps: {
  readonly identity: IdentityPort
  readonly careTeam?: CareTeamServicePort
  readonly demoProfile?: DemoProfileId
  readonly dutyRoster?: DutyRosterServicePort
  readonly channel?: PatientChannelService
}): Hono {
  const { identity, careTeam, dutyRoster } = deps
  const router = new Hono()
  const channel = () => {
    if (!deps.channel) throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '患者通道不可用')
    return deps.channel
  }
  router.post('/api/his/v1/identity/patient-channel/entries', async context => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'identity.patient-channel.entry.issue')
      const { input } = issueEntryRequestSchema.parse(await context.req.json())
      if (input.scopeKind === 'followup' || input.scopeKind === 'result') {
        assertDemoProfileCapabilityAllowed(deps.demoProfile, 'patient-followup-and-results', `patient-channel:${input.scopeKind}`)
      }
      context.header('Cache-Control', 'no-store')
      return context.json(channel().issue(actor, input, requestIdempotencyKey(context)))
    } catch (error) { return identityErrorResponse(context, error) }
  })
  const patientWrite = <T>(schema: z.core.$ZodType<T>, handle: (context: Context, input: T, source: string) => Response) => async (context: Context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(new Headers({ origin: context.req.header('origin') ?? '' }))
      const body = z.safeParse(schema, await context.req.json())
      if (!body.success) return invalidInputResponse(context)
      const source = context.env ? getConnInfo(context).remote.address ?? 'unknown' : 'unknown'
      return handle(context, body.data, source)
    } catch (error) { return identityErrorResponse(context, error) }
  }
  router.post('/api/patient-channel/consent/opt-out', patientWrite(z.strictObject({}), context => {
    return context.json(channel().optOut(getCookie(context, 'cm_patient') ?? ''))
  }))
  router.get('/api/patient-channel/consent', context => {
    context.header('Cache-Control', 'no-store')
    try {
      return context.json(channel().consent(getCookie(context, 'cm_patient') ?? ''))
    } catch (error) { return identityErrorResponse(context, error) }
  })
  router.post('/api/patient-channel/verify', patientWrite(verifyBirthDateSchema, (context, input, source) => {
    return context.json(channel().verify(getCookie(context, 'cm_patient') ?? '', input.birthDate, source, context.req.header('x-patient-page')))
  }))
  router.post('/api/patient-channel/previsit/trial', async context => {
    context.header('Cache-Control', 'no-store')
    try {
      const origin = context.req.header('origin') ?? ''
      identity.assertTrustedMutation(new Headers({ origin }))
      const rawText = await context.req.text()
      const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      const parsed = previsitTrialIssueInputSchema.safeParse(rawBody)
      if (!parsed.success) return invalidInputResponse(context)
      const source = context.env ? getConnInfo(context).remote.address ?? 'unknown' : 'unknown'
      const { cookie, cookieName, pageId, secure, data } = channel().issueTrial({
        profile: parsed.data.profile,
        source,
      })
      context.header('X-Patient-Page', pageId)
      setCookie(context, cookieName, cookie, {
        path: '/api/patient-channel',
        httpOnly: true,
        sameSite: 'Strict',
        secure: secure || origin.startsWith('https://'),
      })
      return context.json(data)
    } catch (error) { return identityErrorResponse(context, error) }
  })
  const handleTrialDocument = async (context: Context, next: () => Promise<void>) => {
    const pageId = context.req.header('x-patient-page') ?? ''
    if (!pageId || !deps.channel?.isTrialSession(pageId)) {
      await next()
      return
    }
    context.header('Cache-Control', 'no-store')
    try {
      const origin = context.req.header('origin')
      if (context.req.method === 'POST' || origin) {
        identity.assertTrustedMutation(new Headers({ origin: origin ?? '' }))
      }
      if (new URL(context.req.url).search) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      const session = deps.channel.authenticateCookieHeader(context.req.header('cookie') ?? '', pageId)
      if (session.scopeKind !== 'previsit' || session.sessionId !== pageId || session.trial === undefined) {
        throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
      }
      const handler = deps.channel.getTrialDocumentHandler()
      if (!handler) {
        return context.json(apiErrorBody(context, 'DOCUMENT_UNAVAILABLE', '资料暂时不可用'), 503)
      }
      return await handler({
        method: context.req.method,
        pathname: context.req.path,
        request: context.req.raw,
        session,
      })
    } catch (error) { return identityErrorResponse(context, error) }
  }
  router.use('/api/patient-channel/documents', handleTrialDocument)
  router.use('/api/patient-channel/documents/*', handleTrialDocument)
  router.post('/api/patient-channel/exchange', patientWrite(exchangeEntrySchema, (context, input, source) => {
    const { cookie, pageId, secure, data } = channel().exchange(input.entryToken, source, input.birthDate)
    if (data.scopeKind === 'result' || data.scopeKind === 'previsit' || data.scopeKind === 'followup' || data.scopeKind === 'roleplay') context.header('X-Patient-Page', pageId)
    setCookie(context, 'cm_patient', cookie, { path: '/api/patient-channel', httpOnly: true, sameSite: 'Strict', secure })
    return context.json(data)
  }))

  router.post('/api/auth/sign-up/email', context => context.json(apiErrorBody(
    context,
    'PUBLIC_SIGN_UP_DISABLED',
    'Public account registration is disabled',
  ), 403))

  router.get('/api/auth/context', async (context) => {
    try {
      return context.json(await identity.resolveSessionContext(context.req.raw.headers, {
        requirePractitionerRoleHeader: false,
      }))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/auth/role', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      // Explicitly strip untrusted extra fields (e.g. client-forged actorId/workspaceId)
      // while validating practitionerRoleId, matching auth-scenario-http.test.ts contract.
      const input = z.object({
        practitionerRoleId: z.string().min(1),
      }).strip().parse(await context.req.json())
      return context.json(await identity.selectRole(
        context.req.raw.headers,
        input.practitionerRoleId,
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/clients', async (context) => {
    try {
      return context.json(await identity.listAgentClients(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/clients/:agentClientId', async (context) => {
    try {
      const agentClientId = z.string().uuid().parse(context.req.param('agentClientId'))
      return context.json(await identity.getAgentClient(context.req.raw.headers, agentClientId))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/clients', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const input = createAgentClientInputSchema.parse(await context.req.json())
      return context.json(await identity.createAgentClient(
        context.req.raw.headers,
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/clients/:agentClientId/actions/disable', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      z.object({}).strict().parse(await context.req.json())
      const agentClientId = z.string().uuid().parse(context.req.param('agentClientId'))
      return context.json(await identity.disableAgentClient(
        context.req.raw.headers,
        agentClientId,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/grants', async (context) => {
    try {
      return context.json(await identity.listAgentGrants(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/grants/:grantId', async (context) => {
    try {
      const grantId = z.string().uuid().parse(context.req.param('grantId'))
      return context.json(await identity.getAgentGrant(context.req.raw.headers, grantId))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/grants', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const input = createAgentCapabilityGrantInputSchema.parse(await context.req.json())
      return context.json(await identity.createAgentGrant(
        context.req.raw.headers,
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/grants/:grantId/actions/revoke', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      z.object({}).strict().parse(await context.req.json())
      const grantId = z.string().uuid().parse(context.req.param('grantId'))
      return context.json(await identity.revokeAgentGrant(
        context.req.raw.headers,
        grantId,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/context', async (context) => {
    try {
      return context.json(await identity.resolveAgentCapabilityContext(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/identity/staff-accounts', async (context) => {
    try {
      return context.json(await identity.listStaffAccounts(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/identity/staff-accounts', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'identity.staff-account.create')
      const body = createStaffAccountRequestSchema.parse(await context.req.json())
      return context.json(await identity.createStaffAccount(
        context.req.raw.headers,
        body.input,
        requestIdempotencyKey(context),
        actor,
      ))
    } catch (error) {
      if (error instanceof z.ZodError) {
        return staffAccountValidationErrorResponse(context, error)
      }
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/admin/duty-roster', async (context) => {
    try {
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'admin.duty-roster.list')
      if (dutyRoster === undefined) throw new IdentityError('DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE', '值班服务不可用')
      const query = listDutyRosterQuerySchema.parse(Object.fromEntries(new URL(context.req.url).searchParams))
      return context.json(dutyRoster.list(actor, query))
    } catch (error) { return identityErrorResponse(context, error) }
  })

  router.post('/api/his/v1/admin/duty-roster', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'admin.duty-roster.set')
      if (dutyRoster === undefined) throw new IdentityError('DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE', '值班服务不可用')
      const body = setDutyRosterRequestSchema.parse(await context.req.json())
      return context.json(dutyRoster.set(actor, body.input, requestIdempotencyKey(context)))
    } catch (error) { return identityErrorResponse(context, error) }
  })

  router.post('/api/his/v1/admin/duty-roster/:rosterEntryId/actions/revoke', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'admin.duty-roster.revoke')
      if (dutyRoster === undefined) throw new IdentityError('DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE', '值班服务不可用')
      const body = revokeDutyRosterRequestSchema.parse(await context.req.json())
      return context.json(dutyRoster.revoke(actor, {
        rosterEntryId: context.req.param('rosterEntryId'), reason: body.input.reason,
      }, requestIdempotencyKey(context)))
    } catch (error) { return identityErrorResponse(context, error) }
  })

  router.get('/api/his/v1/care-team/assignments', async (context) => {
    try {
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'care-team.list')
      if (careTeam === undefined) {
        return context.json(
          apiErrorBody(context, 'CARE_TEAM_UNAVAILABLE', '照护团队服务当前不可用'),
          503,
        )
      }
      const searchParams = Object.fromEntries(new URL(context.req.url).searchParams.entries())
      const query = listCareTeamAssignmentsQuerySchema.parse(searchParams)
      return context.json(careTeam.listAssignments(actor, query))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/care-team/actions/transfer', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'care-team.transfer')
      if (careTeam === undefined) {
        return context.json(
          apiErrorBody(context, 'CARE_TEAM_UNAVAILABLE', '照护团队服务当前不可用'),
          503,
        )
      }
      const body = transferCareTeamRequestSchema.parse(await context.req.json())
      return context.json(careTeam.transferOutpatientAttending({
        actor,
        idempotencyKey: requestIdempotencyKey(context),
        transfer: body.input,
      }))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/auth/staff-activation/complete', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const input = staffActivationCompleteInputSchema.parse(await context.req.json())
      return context.json(await identity.completeStaffActivation(context.req.raw.headers, input))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/launch/context-exchange', async (context) => {
    context.header('Cache-Control', 'no-store')
    context.header('Pragma', 'no-cache')
    try {
      const { isForm, rawBody } = await parseLaunchExchangeRequestBody(context)
      const request = launchContextExchangeRequestSchema.parse(rawBody)
      const result = await identity.exchangeLaunchContext({
        headers: context.req.raw.headers,
        request,
        requestUrl: context.req.url,
      })
      context.header('Content-Security-Policy', result.cspFrameAncestors)
      if (result.kind === 'role-selection-required') {
        if (isForm && prefersHtmlResponse(context.req.raw.headers)) {
          return context.html(renderRoleSelectionHtml(result.body), 200)
        }
        return context.json(result.body, 200)
      }
      context.header('Set-Cookie', result.setCookie)
      context.header('Location', result.location)
      return context.body(null, 303)
    } catch (error) {
      context.header('Content-Security-Policy', "frame-ancestors 'none'")
      return identityErrorResponse(context, error)
    }
  })

  router.all('/api/auth/*', async (context) => {
    if (requiresPractitionerRoleHeader(context.req.raw.method, context.req.path)) {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        await identity.resolveSessionContext(context.req.raw.headers, {
          requirePractitionerRoleHeader: true,
        })
      } catch (error) {
        return identityErrorResponse(context, error)
      }
    }
    return identity.handle(context.req.raw)
  })

  return router
}
