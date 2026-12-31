import {
  isAllowedMedicalSpatialCoreProxyPath,
  isMedicalSpatialParentOrigin,
  medicalSpatialClinicalAiAdvisoryRequestSchema,
  medicalSpatialCreateSessionRequestSchema,
  medicalSpatialCreateStudySessionRequestSchema,
  medicalSpatialSafeIdSchema,
  medicalSpatialStudyResearchHandoffRequestSchema,
  sanitizeMedicalSpatialPublicMessage,
} from '@clinmesh/contracts/medical-spatial'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  deploymentPolicyErrorResponse,
  invalidInputResponse,
} from '../../../http/http-helpers.ts'
import {
  DeploymentPolicyError,
  type ActorContext,
} from '../../../kernel/index.ts'
import {
  DiagnosticsError,
  ImagingStudyReadError,
} from '../../diagnostics/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import {
  MedicalSpatialError,
  type MedicalSpatialPort,
} from '../ports.ts'

export interface MedicalSpatialRouterDeps {
  readonly identity: IdentityPort
  readonly medicalSpatial: MedicalSpatialPort
  readonly trustedOrigins: readonly string[]
}

function extractRequestOrigin(headers: Headers): string | undefined {
  const originHeader = headers.get('origin')
  if (originHeader !== null) {
    const trimmed = originHeader.trim()
    return trimmed && isMedicalSpatialParentOrigin(trimmed) ? trimmed : undefined
  }
  const referer = headers.get('referer')?.trim()
  if (referer) {
    try {
      const parsed = new URL(referer)
      if (isMedicalSpatialParentOrigin(parsed.origin)) {
        return parsed.origin
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractGetRequestOrigin(headers: Headers, requestUrl: string): string | undefined {
  // If Origin or Referer is explicitly provided, validate strictly without silent fallback
  // (e.g. `Origin: null` must be rejected instead of falling back to the server URL origin).
  if (headers.get('origin') !== null || headers.get('referer') !== null) {
    return extractRequestOrigin(headers)
  }
  try {
    const fallback = new URL(requestUrl).origin
    return isMedicalSpatialParentOrigin(fallback) ? fallback : undefined
  } catch {
    return undefined
  }
}

async function readOptionalJsonBody(context: Context): Promise<unknown> {
  const contentLength = context.req.header('content-length')
  const contentType = context.req.header('content-type') ?? ''
  if (contentLength === '0' || !contentType.toLowerCase().includes('application/json')) {
    return {}
  }
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function medicalSpatialErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof IdentityError) {
    return context.json(
      apiErrorBody(context, error.code, sanitizeMedicalSpatialPublicMessage(error.message, '身份或权限校验失败。')),
      error.status,
    )
  }
  if (error instanceof DeploymentPolicyError) {
    return deploymentPolicyErrorResponse(context, error)
  }
  if (error instanceof ImagingStudyReadError) {
    return context.json(
      apiErrorBody(context, error.code, sanitizeMedicalSpatialPublicMessage(error.message, '影像检查不可用。')),
      error.status,
    )
  }
  if (error instanceof DiagnosticsError) {
    return context.json(
      apiErrorBody(context, error.code, sanitizeMedicalSpatialPublicMessage(error.message, '影像访问权限校验失败。')),
      error.status,
    )
  }
  if (error instanceof MedicalSpatialError) {
    const body = apiErrorBody(
      context,
      error.code,
      sanitizeMedicalSpatialPublicMessage(error.message, 'Medical Spatial 服务暂不可用。'),
      undefined,
      error.degradedReasonCode,
    )
    return context.json(body, error.status)
  }
  throw error
}

export function createMedicalSpatialRouter(deps: MedicalSpatialRouterDeps): Hono {
  const router = new Hono()
  const { identity, medicalSpatial } = deps

  const resolveHumanActor = async (context: Context): Promise<ActorContext> => {
    // Reject Agent Bearer tokens and delegated agent sessions first via resolveRequestActor,
    // then require explicit X-ClinMesh-Practitioner-Role header for all Medical Spatial endpoints.
    await identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path)
    const session = await identity.resolveSessionContext(context.req.raw.headers, {
      requirePractitionerRoleHeader: true,
    })
    if (session.actor.actorKind !== undefined && session.actor.actorKind !== 'human') {
      throw new MedicalSpatialError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Medical Spatial 仅允许已登录人类职工直接访问。',
        403,
      )
    }
    return session.actor
  }

  router.get('/api/medical-spatial/v1/status', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveHumanActor(context)
      return context.json(await medicalSpatial.getStatus(actor))
    } catch (error) {
      return medicalSpatialErrorResponse(context, error)
    }
  })

  router.post('/api/medical-spatial/v1/sessions', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveHumanActor(context)
      const parentOrigin = extractRequestOrigin(context.req.raw.headers)
      if (parentOrigin === undefined) {
        throw new MedicalSpatialError('UNTRUSTED_ORIGIN', '缺少有效的请求 Origin 头。', 403)
      }
      const body = medicalSpatialCreateSessionRequestSchema.parse(await readOptionalJsonBody(context))
      const session = await medicalSpatial.createResearchSession({
        actor,
        parentOrigin,
        request: body,
      })
      return context.json(session, 201)
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The Medical Spatial session payload is invalid')
    }
  })

  router.post('/api/medical-spatial/v1/leases/:leaseId/renew', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveHumanActor(context)
      const leaseId = medicalSpatialSafeIdSchema.parse(context.req.param('leaseId'))
      return context.json(medicalSpatial.renewLease({ actor, leaseId }))
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The Medical Spatial lease identifier is invalid')
    }
  })

  router.post('/api/medical-spatial/v1/leases/:leaseId/release', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveHumanActor(context)
      const leaseId = medicalSpatialSafeIdSchema.parse(context.req.param('leaseId'))
      return context.json(medicalSpatial.releaseLease({ actor, leaseId }))
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The Medical Spatial lease identifier is invalid')
    }
  })

  const resolveClinicalStudyActorAndOrigin = async (
    context: Context,
    operationId:
      | 'medical-spatial.study-session.create'
      | 'medical-spatial.study-research-handoff.create'
      | 'medical-spatial.study-ai-advisory.run',
    nonHumanMessage: string,
  ): Promise<{ readonly actor: ActorContext; readonly parentOrigin: string; readonly studyId: string }> => {
    identity.assertTrustedMutation(context.req.raw.headers)
    // Explicitly resolve via HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS catalog entry + strict human check.
    const actor = await identity.resolveActorContext(
      context.req.raw.headers,
      operationId,
      { requirePractitionerRoleHeader: true },
    )
    if (actor.actorKind !== undefined && actor.actorKind !== 'human') {
      throw new MedicalSpatialError('OPERATION_IDENTITY_NOT_ALLOWED', nonHumanMessage, 403)
    }
    const studyId = medicalSpatialSafeIdSchema.parse(context.req.param('studyId'))
    const parentOrigin = extractRequestOrigin(context.req.raw.headers)
    if (parentOrigin === undefined) {
      throw new MedicalSpatialError('UNTRUSTED_ORIGIN', '缺少有效的请求 Origin 头。', 403)
    }
    return { actor, parentOrigin, studyId }
  }

  router.post('/api/medical-spatial/v1/studies/:studyId/sessions', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const { actor, parentOrigin, studyId } = await resolveClinicalStudyActorAndOrigin(
        context,
        'medical-spatial.study-session.create',
        '临床三维 MPR 阅片会话仅允许人类职工访问，禁止智能体调用。',
      )
      medicalSpatialCreateStudySessionRequestSchema.parse(await readOptionalJsonBody(context))
      const session = await medicalSpatial.createClinicalStudySession({
        actor,
        parentOrigin,
        studyId,
      })
      return context.json(session, 201)
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The clinical imaging study identifier is invalid')
    }
  })

  router.post('/api/medical-spatial/v1/studies/:studyId/research-handoff', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const { actor, parentOrigin, studyId } = await resolveClinicalStudyActorAndOrigin(
        context,
        'medical-spatial.study-research-handoff.create',
        '临床影像桥接至三维科研工作台仅允许人类职工访问，禁止智能体调用。',
      )
      const body = medicalSpatialStudyResearchHandoffRequestSchema.parse(await readOptionalJsonBody(context))
      const handoff = await medicalSpatial.handoffClinicalStudyToResearch({
        actor,
        parentOrigin,
        studyId,
        ...(body.title === undefined ? {} : { title: body.title }),
      })
      return context.json(handoff, 200)
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The clinical research handoff request is invalid')
    }
  })

  router.get('/api/medical-spatial/v1/studies/:studyId/ai-advisory', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'medical-spatial.study-ai-advisory.run',
        { requirePractitionerRoleHeader: true },
      )
      if (actor.actorKind !== undefined && actor.actorKind !== 'human') {
        throw new MedicalSpatialError(
          'OPERATION_IDENTITY_NOT_ALLOWED',
          '临床 AI 3D 辅助重建建议仅允许人类职工访问，禁止智能体调用。',
          403,
        )
      }
      const studyId = medicalSpatialSafeIdSchema.parse(context.req.param('studyId'))
      const rawModelId = context.req.query('modelId')
      const modelId = rawModelId ? medicalSpatialSafeIdSchema.parse(rawModelId) : undefined
      const parentOrigin = extractGetRequestOrigin(context.req.raw.headers, context.req.raw.url)
      if (parentOrigin === undefined) {
        throw new MedicalSpatialError('UNTRUSTED_ORIGIN', '缺少有效的请求 Origin 头。', 403)
      }
      const result = await medicalSpatial.getClinicalStudyAiAdvisory({
        actor,
        parentOrigin,
        studyId,
        ...(modelId === undefined ? {} : { modelId }),
      })
      return context.json(result, 200)
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The clinical AI advisory query is invalid')
    }
  })

  router.post('/api/medical-spatial/v1/studies/:studyId/ai-advisory', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const { actor, parentOrigin, studyId } = await resolveClinicalStudyActorAndOrigin(
        context,
        'medical-spatial.study-ai-advisory.run',
        '临床 AI 3D 辅助重建建议仅允许人类职工访问，禁止智能体调用。',
      )
      const body = medicalSpatialClinicalAiAdvisoryRequestSchema.parse(await readOptionalJsonBody(context))
      const result = await medicalSpatial.runClinicalStudyAiAdvisory({
        actor,
        parentOrigin,
        studyId,
        request: body,
      })
      return context.json(result, 200)
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The clinical AI advisory request is invalid')
    }
  })

  router.on(['GET', 'POST'], '/api/medical-spatial/v1/leases/:leaseId/core/*', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const method = context.req.raw.method.toUpperCase()
      if (method !== 'GET' && method !== 'POST') {
        return context.json(apiErrorBody(context, 'METHOD_NOT_ALLOWED', '不支持的 HTTP 方法。'), 405)
      }
      if (method === 'POST') {
        identity.assertTrustedMutation(context.req.raw.headers)
      }
      const actor = await resolveHumanActor(context)
      const leaseId = medicalSpatialSafeIdSchema.parse(context.req.param('leaseId'))
      const parsedUrl = new URL(context.req.raw.url)
      const marker = `/api/medical-spatial/v1/leases/${encodeURIComponent(leaseId)}/core`
      const rawPrefix = `/api/medical-spatial/v1/leases/${context.req.param('leaseId')}/core`
      const corePath = parsedUrl.pathname.startsWith(rawPrefix)
        ? parsedUrl.pathname.slice(rawPrefix.length)
        : parsedUrl.pathname.startsWith(marker)
          ? parsedUrl.pathname.slice(marker.length)
          : ''
      if (!isAllowedMedicalSpatialCoreProxyPath(method, corePath)) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_PROXY_PATH_FORBIDDEN', '不允许访问该三维影像核心接口路径。', 403)
      }
      const body = method === 'POST' ? await context.req.raw.arrayBuffer() : null
      return await medicalSpatial.proxyCoreRequest({
        actor,
        leaseId,
        method,
        corePath,
        search: parsedUrl.search,
        headers: context.req.raw.headers,
        body,
        signal: context.req.raw.signal,
      })
    } catch (error) {
      return medicalSpatialErrorResponse(context, error, 'The Medical Spatial proxy request is invalid')
    }
  })

  return router
}
