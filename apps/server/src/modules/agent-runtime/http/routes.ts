import { buildRoleAgentCapabilitiesManifest } from '@clinmesh/contracts/agent-capabilities'
import {
  AGENT_ATTACHMENT_IMAGE_MIME_TYPES,
  AGENT_ATTACHMENT_LIMITS,
  compactAgentSessionRequestSchema,
  createAgentSessionRequestSchema,
  createClinicianMemoryRequestSchema,
  forkAgentSessionRequestSchema,
  renameAgentSessionRequestSchema,
  resetAgentSessionRequestSchema,
  resolveAccessibleDoctorSessionRoles,
  resolveAgentApprovalRequestSchema,
  resolveAgentDevReflectionRequestSchema,
  sendAgentMessageRequestSchema,
  sideChatRequestSchema,
  submitAgentUiBridgeResultRequestSchema,
  testLlmProviderRequestSchema,
  updateAgentDevReflectionSettingsRequestSchema,
  updateClinicianMemoryRequestSchema,
  type AgentSessionSseEvent,
} from '@clinmesh/contracts/agent-sessions'
import {
  artifactIdSchema,
  artifactKindSchema,
  artifactVersionIdSchema,
  promoteWidgetToArtifactRequestSchema,
  restoreArtifactVersionRequestSchema,
} from '@clinmesh/contracts/artifacts'
import {
  modelUsageControlUpdateSchema,
  modelUsageFilterSchema,
  modelUsageReconcileSchema,
  modelUsageRepriceSchema,
  modelUsageRetentionUpdateSchema,
} from '@clinmesh/contracts/model-usage'
import {
  updateOpenArtifactConfigRequestSchema,
  updateOpenArtifactMetadataRequestSchema,
  type OpenArtifactSseEvent,
  type OpenArtifactStatusResponse,
  type OpenArtifactSummary,
} from '@clinmesh/contracts/open-artifact'
import { AgentOutputScorerError } from '@clinmesh/core/agent-output-scorer'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/index.ts'
import { InpatientError } from '../../inpatient/ports.ts'
import { WorkflowError } from '../../outpatient/ports.ts'
import { AgentOutputScorerServiceError } from '../application/agent-output-scorer-service.ts'
import {
  AgentSessionError,
  ArtifactServiceError,
  ConsultationDialogueError,
  ModelUsagePolicyError,
  OpenArtifactServiceError,
  type AgentRuntimePort,
  type AgentSessionActor,
} from '../ports.ts'

const devReflectionStatusQuerySchema = z.enum(['all', 'pending', 'saved', 'dismissed']).default('all')

const artifactListQuerySchema = z.object({
  encounterId: z.string().trim().max(128).optional(),
  caseId: z.string().trim().max(128).optional(),
  kind: artifactKindSchema.optional(),
  search: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().trim().max(256).optional(),
}).strict()

const artifactVersionListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().trim().regex(/^(?:rev:[1-9]\d*|\d+)$/).max(24).optional(),
  offset: z.coerce.number().int().min(0).optional(),
}).strict()

const openArtifactIdParamSchema = z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9._-]+$/)

function normalizeOptionalQueryParam(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

function agentRuntimeErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof AgentOutputScorerError) {
    const status = error.code === 'LIVE_MODEL_SCORING_PERMISSION_REQUIRED' ? 403 : 400
    return context.json(apiErrorBody(context, error.code, error.message), status)
  }
  if (
    error instanceof IdentityError
    || error instanceof AgentOutputScorerServiceError
    || error instanceof AgentSessionError
    || error instanceof ArtifactServiceError
    || error instanceof OpenArtifactServiceError
    || error instanceof ConsultationDialogueError
    || error instanceof ModelUsagePolicyError
    || error instanceof InpatientError
    || error instanceof WorkflowError
    || error instanceof CommandReceiptNotFoundError
  ) {
    return context.json(
      apiErrorBody(
        context,
        error.code,
        error.message,
        error instanceof WorkflowError ? error.conflict : undefined,
        error instanceof AgentOutputScorerServiceError || error instanceof WorkflowError || error instanceof InpatientError
          ? error.reason
          : undefined,
        error instanceof WorkflowError || error instanceof InpatientError ? error.clinicalQuality : undefined,
      ),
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

export interface AgentRuntimeRouterDeps {
  readonly identity: IdentityPort
  readonly agentRuntime: AgentRuntimePort
}

export function createAgentRuntimeRouter(deps: AgentRuntimeRouterDeps): Hono {
  const router = new Hono()
  const { identity, agentRuntime } = deps
  const { agentSessions, artifacts, openArtifact, modelUsage, agentOutputScorer } = agentRuntime

  if (agentOutputScorer !== undefined) {
    router.post('/api/his/v1/evaluation/agent-output-score', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const rawBody: unknown = await context.req.json()
        return context.json(agentOutputScorer.evaluateHttp({
          context: actor,
          rawBody,
        }))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })
  }

  async function resolveAgentActor(context: Context): Promise<AgentSessionActor> {
    const session = await identity.resolveSessionContext(context.req.raw.headers)
    const accessibleRoleCodes = resolveAccessibleDoctorSessionRoles(
      session.actor.roleCode,
      session.availableRoles.map(role => role.code),
    )
    return {
      ...session.actor,
      accessibleRoleCodes,
    }
  }

  // ── Model Usage Routes (/api/model-usage/*) ────────────────────────────────
  if (modelUsage !== undefined) {
    router.get('/api/model-usage/retention', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(modelUsage.retention(session.actor.workspaceId))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.put('/api/model-usage/retention', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(
          modelUsage.updateRetention(
            session.actor,
            modelUsageRetentionUpdateSchema.parse(await context.req.json()),
            requestIdempotencyKey(context),
          ),
        )
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.get('/api/model-usage/pricing', async (context) => {
      try {
        await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(modelUsage.pricing())
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    for (const operation of ['reconcile', 'reprice'] as const) {
      router.post(`/api/model-usage/requests/:attemptId/${operation}`, async (context) => {
        try {
          identity.assertTrustedMutation(context.req.raw.headers)
          const administrator = await identity.resolveAdministratorActor(
            context.req.raw.headers,
            context.req.raw.method,
            context.req.path,
          )
          const id = z.uuid().parse(context.req.param('attemptId'))
          const body: unknown = await context.req.json()
          return context.json(operation === 'reconcile'
            ? modelUsage.reconcile(administrator, id, modelUsageReconcileSchema.parse(body), requestIdempotencyKey(context), true)
            : modelUsage.reprice(administrator, id, modelUsageRepriceSchema.parse(body), requestIdempotencyKey(context), true))
        } catch (error) {
          return agentRuntimeErrorResponse(context, error)
        }
      })
    }

    router.get('/api/model-usage/control', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(modelUsage.controlFor(session.actor))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.put('/api/model-usage/control', async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(
          modelUsage.updateControl(
            session.actor,
            modelUsageControlUpdateSchema.parse(await context.req.json()),
            requestIdempotencyKey(context),
          ),
        )
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.get('/api/model-usage/overview', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(modelUsage.overview(session.actor, modelUsageFilterSchema.parse(context.req.query())))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.get('/api/model-usage/requests', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(modelUsage.list(session.actor, modelUsageFilterSchema.parse(context.req.query())))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.get('/api/model-usage/requests/:attemptId', async (context) => {
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        const record = modelUsage.detail(session.actor, z.string().uuid().parse(context.req.param('attemptId')))
        return record === undefined
          ? context.json(apiErrorBody(context, 'NOT_FOUND', 'The model request was not found'), 404)
          : context.json(record)
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })
  }

  // ── Agent Session Routes (/api/agents/*) ───────────────────────────────────
  router.get('/api/agents/capabilities', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      return context.json(buildRoleAgentCapabilitiesManifest(actor.roleCode))
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/providers/status', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      await resolveAgentActor(context)
      return context.json(agentSessions.providers.serverDefaultStatus)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/providers/catalog', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      await resolveAgentActor(context)
      const refresh = context.req.query('refresh') === '1' || context.req.query('refresh') === 'true'
      return context.json(agentSessions.providers.getCatalog({
        force: refresh,
      }))
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/providers/test', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await resolveAgentActor(context)
      const body = testLlmProviderRequestSchema.parse(await context.req.json())
      if (body.mode === 'local' && !agentSessions.providers.localProvidersEnabled) {
        throw new AgentSessionError(
          'AGENT_SESSION_FORBIDDEN',
          '当前服务实例未开启宿主机本地 CLI 服务商发现（需设置 CLINMESH_LOCAL_CLI_PROVIDERS=true）。',
          403,
        )
      }
      const result = await agentSessions.providers.testConnection(
        body,
        context.req.raw.headers,
        context.req.raw.signal,
      )
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The provider connection test payload is invalid')
    }
  })

  router.get('/api/agents/sessions', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const encounterParam = context.req.query('encounterId')
      const filter = encounterParam === undefined
        ? {}
        : { encounterId: encounterParam === '__none__' || encounterParam === '' ? null : encounterParam }
      const sessions = await agentSessions.listClinicianSessions(actor, filter)
      return context.json({ sessions })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/sessions/search', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const q = context.req.query('q') ?? ''
      const encounterParam = context.req.query('encounterId')
      const filter = encounterParam === undefined
        ? {}
        : { encounterId: encounterParam === '__none__' || encounterParam === '' ? null : encounterParam }
      const result = await agentSessions.searchClinicianSessions(actor, q, filter)
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/clinical-entities', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const encounterParam = context.req.query('encounterId')
      const caseParam = context.req.query('caseId')
      const entities = agentSessions.listClinicalEntitiesForScope(actor, {
        encounterId: encounterParam && encounterParam !== '__none__' ? encounterParam : null,
        caseId: caseParam && caseParam !== '__none__' ? caseParam : null,
      })
      return context.json(entities)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/side-question', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = sideChatRequestSchema.parse(await context.req.json())
      const result = await agentSessions.runStandaloneSideChatQuestion(
        actor,
        body,
        context.req.raw.headers,
        context.req.raw.signal,
      )
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The side question payload is invalid')
    }
  })

  router.get('/api/agents/memory', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const items = await agentSessions.listClinicianMemories(actor)
      return context.json({ items })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/memory', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = createClinicianMemoryRequestSchema.parse(await context.req.json())
      const items = await agentSessions.createClinicianMemory(actor, body)
      return context.json({ items }, 201)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The clinician memory payload is invalid')
    }
  })

  router.patch('/api/agents/memory/:memoryId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = updateClinicianMemoryRequestSchema.parse(await context.req.json())
      const items = await agentSessions.updateClinicianMemory(actor, context.req.param('memoryId'), body)
      return context.json({ items })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The clinician memory update payload is invalid')
    }
  })

  router.delete('/api/agents/memory/:memoryId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const items = await agentSessions.deleteClinicianMemory(actor, context.req.param('memoryId'))
      return context.json({ items })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

const ATTACHMENT_ALLOWED_INLINE_MIMES = new Set<string>(AGENT_ATTACHMENT_IMAGE_MIME_TYPES)
const MAX_UPLOAD_WIRE_BYTES = AGENT_ATTACHMENT_LIMITS.maxDocumentBytes + 512 * 1024

async function readStreamWithinLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array(0)
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new AgentSessionError(
          'ATTACHMENT_TOO_LARGE',
          `上传体积超出上限（最大 ${Math.round(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes / (1024 * 1024))} MB）。`,
          413,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function encodeContentDispositionFilename(name: string): string {
  const asciiFallback = name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'attachment'
  const utf8Encoded = encodeURIComponent(name)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`
}

  router.post('/api/agents/attachments', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const rawContentLength = Number(context.req.header('content-length') ?? '')
      if (Number.isFinite(rawContentLength) && rawContentLength > MAX_UPLOAD_WIRE_BYTES) {
        throw new AgentSessionError(
          'ATTACHMENT_TOO_LARGE',
          `上传体积超出上限（最大 ${Math.round(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes / (1024 * 1024))} MB）。`,
          413,
        )
      }
      const contentType = (context.req.header('content-type') ?? '').toLowerCase()
      let fileName = context.req.query('name')?.trim() || ''
      let declaredMimeType: string | undefined
      let bytes: Uint8Array

      if (contentType.includes('multipart/form-data')) {
        const rawBytes = await readStreamWithinLimit(context.req.raw.body, MAX_UPLOAD_WIRE_BYTES)
        const syntheticReq = new Request(context.req.url, {
          method: 'POST',
          headers: { 'content-type': context.req.header('content-type') ?? '' },
          body: Buffer.from(rawBytes),
        })
        const form = await syntheticReq.formData()
        const entry = form.get('file')
        if (!(entry instanceof File)) {
          return invalidInputResponse(context, 'Missing file field in multipart upload')
        }
        fileName = fileName || entry.name || 'attachment'
        declaredMimeType = entry.type || undefined
        bytes = new Uint8Array(await entry.arrayBuffer())
      } else {
        bytes = await readStreamWithinLimit(context.req.raw.body, MAX_UPLOAD_WIRE_BYTES)
        declaredMimeType = contentType.split(';')[0]?.trim() || undefined
        fileName = fileName || 'attachment'
      }

      const attachment = await agentSessions.uploadClinicianAttachment(actor, {
        fileName,
        declaredMimeType,
        bytes,
      })
      return context.json({ attachment }, 201)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The attachment upload is invalid')
    }
  })

  router.get('/api/agents/attachments/:attachmentId', async (context) => {
    try {
      const actor = await resolveAgentActor(context)
      const attachment = agentSessions.readClinicianAttachment(actor, context.req.param('attachmentId'))
      const forceDownload = context.req.query('download') === '1'
      const allowInlineImage = !forceDownload && attachment.kind === 'image' && ATTACHMENT_ALLOWED_INLINE_MIMES.has(attachment.mimeType)
      const headers = new Headers({
        'Content-Type': allowInlineImage ? attachment.mimeType : 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, max-age=3600',
      })
      if (!allowInlineImage) {
        headers.set('Content-Disposition', encodeContentDispositionFilename(attachment.name))
      }
      return new Response(Buffer.from(attachment.bytes), { status: 200, headers })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/sessions/:sessionId/entries/:entryId/images/:index', async (context) => {
    try {
      const actor = await resolveAgentActor(context)
      const entryId = Number(context.req.param('entryId'))
      const imageIndex = Number(context.req.param('index'))
      if (!Number.isInteger(entryId) || entryId <= 0 || !Number.isInteger(imageIndex) || imageIndex < 0) {
        return invalidInputResponse(context, 'Invalid entry image coordinates')
      }
      const image = await agentSessions.readSessionEntryImage(
        actor,
        context.req.param('sessionId'),
        entryId,
        imageIndex,
      )
      return new Response(Buffer.from(image.bytes), {
        status: 200,
        headers: {
          'Content-Type': image.mimeType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'Cache-Control': 'private, max-age=31536000, immutable',
        },
      })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const rawBody = await context.req.text()
      const body = createAgentSessionRequestSchema.parse(rawBody.trim().length > 0 ? JSON.parse(rawBody) : {})
      const detail = await agentSessions.createClinicianSession(actor, body)
      return context.json(detail, 201)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The agent session payload is invalid')
    }
  })

  router.get('/api/agents/sessions/:sessionId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const detail = await agentSessions.getClinicianSession(actor, context.req.param('sessionId'))
      return context.json(detail)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/sessions/:sessionId/context', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const snapshot = await agentSessions.getClinicianSessionContext(actor, context.req.param('sessionId'))
      return context.json(snapshot)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/sessions/:sessionId/model-calls/:callId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const modelCall = await agentSessions.getClinicianModelCallDetail(
        actor,
        context.req.param('sessionId'),
        context.req.param('callId'),
      )
      return context.json({ modelCall })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/sessions/:sessionId/widgets/:callId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const widget = await agentSessions.getCompletedWidgetContent(
        actor,
        context.req.param('sessionId'),
        context.req.param('callId'),
      )
      return context.json(widget)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.patch('/api/agents/sessions/:sessionId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = renameAgentSessionRequestSchema.parse(await context.req.json())
      const summary = await agentSessions.updateClinicianSession(actor, context.req.param('sessionId'), body)
      return context.json({ session: summary })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The session update payload is invalid')
    }
  })

  router.delete('/api/agents/sessions/:sessionId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      await agentSessions.deleteClinicianSession(actor, context.req.param('sessionId'))
      return context.json({ deleted: true })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions/:sessionId/messages', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = sendAgentMessageRequestSchema.parse(await context.req.json())
      const detail = await agentSessions.sendClinicianMessage(
        actor,
        context.req.param('sessionId'),
        body,
        context.req.raw.headers,
      )
      return context.json(detail, 202)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The message payload is invalid')
    }
  })

  router.delete('/api/agents/sessions/:sessionId/queue/:submissionId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const submissionId = Number(context.req.param('submissionId'))
      if (!Number.isInteger(submissionId) || submissionId <= 0) {
        return invalidInputResponse(context, 'Invalid queued submission ID')
      }
      const result = await agentSessions.recallQueuedClinicianInput(
        actor,
        context.req.param('sessionId'),
        submissionId,
      )
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions/:sessionId/compact', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const rawBody = await context.req.text()
      const body = compactAgentSessionRequestSchema.parse(rawBody.trim().length > 0 ? JSON.parse(rawBody) : {})
      const detail = await agentSessions.compactClinicianSession(
        actor,
        context.req.param('sessionId'),
        body,
        context.req.raw.headers,
      )
      return context.json(detail)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The compact payload is invalid')
    }
  })

  router.post('/api/agents/sessions/:sessionId/reset', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const rawBody = await context.req.text()
      const body = resetAgentSessionRequestSchema.parse(rawBody.trim().length > 0 ? JSON.parse(rawBody) : {})
      const detail = await agentSessions.resetClinicianSession(
        actor,
        context.req.param('sessionId'),
        body,
      )
      return context.json(detail)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The reset payload is invalid')
    }
  })

  router.post('/api/agents/sessions/:sessionId/side-question', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = sideChatRequestSchema.parse(await context.req.json())
      const result = await agentSessions.runSideChatQuestion(
        actor,
        context.req.param('sessionId'),
        body,
        context.req.raw.headers,
        context.req.raw.signal,
      )
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The side question payload is invalid')
    }
  })

  router.get('/api/agents/sessions/:sessionId/clinical-entities', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const entities = await agentSessions.listClinicalEntities(actor, context.req.param('sessionId'))
      return context.json(entities)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/sessions/:sessionId/export', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const exported = await agentSessions.exportClinicianSessionMarkdown(actor, context.req.param('sessionId'))
      return context.json(exported)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions/:sessionId/stop', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const detail = await agentSessions.stopClinicianSession(actor, context.req.param('sessionId'))
      return context.json(detail)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions/:sessionId/retry', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const detail = await agentSessions.retryLatestClinicianMessage(
        actor,
        context.req.param('sessionId'),
        context.req.raw.headers,
      )
      return context.json(detail, 202)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions/:sessionId/approvals/:approvalId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = resolveAgentApprovalRequestSchema.parse(await context.req.json())
      const detail = await agentSessions.resolveClinicianApproval(
        actor,
        context.req.param('sessionId'),
        context.req.param('approvalId'),
        body,
        context.req.raw.headers,
      )
      return context.json(detail)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The approval decision payload is invalid')
    }
  })

  router.post('/api/agents/sessions/:sessionId/ui-bridge/:requestId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = submitAgentUiBridgeResultRequestSchema.parse(await context.req.json())
      const result = await agentSessions.submitUiBridgeResult(
        actor,
        context.req.param('sessionId'),
        context.req.param('requestId'),
        body,
        context.req.raw.headers,
      )
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The UI bridge result payload is invalid')
    }
  })

  router.get('/api/agents/dev-reflections', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const status = devReflectionStatusQuerySchema.parse(context.req.query('status') || undefined)
      const result = await agentSessions.listDevReflections(actor, { status })
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The dev reflections query is invalid')
    }
  })

  router.patch('/api/agents/dev-reflections/settings', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = updateAgentDevReflectionSettingsRequestSchema.parse(await context.req.json())
      const settings = await agentSessions.updateDevReflectionSettings(actor, body)
      return context.json({ settings })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The dev reflection settings payload is invalid')
    }
  })

  router.post('/api/agents/dev-reflections/settings/reset', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const settings = await agentSessions.resetDevReflectionSettings(actor)
      return context.json({ settings })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.post('/api/agents/sessions/:sessionId/dev-reflections/:reflectionId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = resolveAgentDevReflectionRequestSchema.parse(await context.req.json())
      const result = await agentSessions.resolveDevReflection(
        actor,
        context.req.param('sessionId'),
        context.req.param('reflectionId'),
        body,
      )
      return context.json(result)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The dev reflection action payload is invalid')
    }
  })

  router.post('/api/agents/sessions/:sessionId/fork', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const rawBody = await context.req.text()
      const body = forkAgentSessionRequestSchema.parse(rawBody.trim().length > 0 ? JSON.parse(rawBody) : {})
      const detail = await agentSessions.forkClinicianSession(actor, context.req.param('sessionId'), body)
      return context.json(detail, 201)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The fork payload is invalid')
    }
  })

  router.get('/api/agents/sessions/:sessionId/events', async (context) => {
    let actor: AgentSessionActor
    const sessionId = context.req.param('sessionId')
    try {
      actor = await resolveAgentActor(context)
      // Verify session access before opening the SSE response stream without double-projecting detail.
      await agentSessions.assertClinicianSessionAccess(actor, sessionId)
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }

    context.header('Cache-Control', 'no-cache, no-transform')
    context.header('X-Accel-Buffering', 'no')
    return streamSSE(context, async (stream) => {
      const controller = new AbortController()
      const onRequestAbort = () => controller.abort()
      context.req.raw.signal.addEventListener('abort', onRequestAbort, { once: true })
      stream.onAbort(() => controller.abort())

      let writeChain = Promise.resolve()
      const enqueueEvent = (payload: AgentSessionSseEvent) => {
        if (controller.signal.aborted) return
        writeChain = writeChain.then(async () => {
          if (controller.signal.aborted) return
          await stream.writeSSE({
            event: payload.type,
            data: JSON.stringify(payload),
          })
        }).catch(() => {
          controller.abort()
        })
      }

      const heartbeat = setInterval(() => {
        enqueueEvent({ type: 'heartbeat', timestamp: new Date().toISOString() })
      }, 15_000)

      try {
        await agentSessions.watchClinicianSession(actor, sessionId, controller.signal, (event) => {
          enqueueEvent(event)
        })
        await writeChain
      } finally {
        clearInterval(heartbeat)
        context.req.raw.signal.removeEventListener('abort', onRequestAbort)
      }
    })
  })

  // ── Artifact Routes (/api/artifacts/*) ─────────────────────────────────────
  if (artifacts !== undefined) {
    router.get('/api/artifacts', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        const encounterRaw = context.req.query('encounterId')
        const caseRaw = context.req.query('caseId')
        const query = artifactListQuerySchema.parse({
          encounterId: encounterRaw,
          caseId: caseRaw,
          kind: normalizeOptionalQueryParam(context.req.query('kind')),
          search: normalizeOptionalQueryParam(context.req.query('search')),
          limit: normalizeOptionalQueryParam(context.req.query('limit')),
          cursor: normalizeOptionalQueryParam(context.req.query('cursor')),
        })

        const result = artifacts.listArtifacts(actor, {
          ...(encounterRaw === undefined
            ? {}
            : { encounterId: query.encounterId === '__none__' || query.encounterId === '' ? null : query.encounterId }),
          ...(caseRaw === undefined
            ? {}
            : { caseId: query.caseId === '__none__' || query.caseId === '' ? null : query.caseId }),
          kind: query.kind,
          search: query.search,
          limit: query.limit,
          cursor: query.cursor,
        })
        return context.json(result)
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The artifact list query is invalid')
      }
    })

    router.get('/api/artifacts/:artifactId', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
        return context.json(artifacts.getArtifactDetail(actor, artifactId))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The artifact identifier is invalid')
      }
    })

    router.get('/api/artifacts/:artifactId/versions', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
        const query = artifactVersionListQuerySchema.parse({
          limit: normalizeOptionalQueryParam(context.req.query('limit')),
          cursor: normalizeOptionalQueryParam(context.req.query('cursor')),
          offset: normalizeOptionalQueryParam(context.req.query('offset')),
        })
        return context.json(artifacts.listArtifactVersions(actor, artifactId, {
          limit: query.limit,
          cursor: query.cursor,
          offset: query.offset,
        }))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The artifact versions query is invalid')
      }
    })

    router.get('/api/artifacts/:artifactId/versions/:versionId', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
        const versionId = artifactVersionIdSchema.parse(context.req.param('versionId'))
        return context.json(artifacts.getArtifactVersion(actor, artifactId, versionId))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The artifact version identifier is invalid')
      }
    })

    router.post('/api/artifacts/from-widget', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const body = promoteWidgetToArtifactRequestSchema.parse(await context.req.json())
        const widget = await agentSessions.getCompletedWidgetForPromotion(
          actor,
          body.sessionId,
          body.callId,
        )
        const mutation = artifacts.promoteWidgetToArtifact({
          actor,
          roleCode: widget.roleCode,
          sessionId: widget.sessionId,
          callId: widget.callId,
          scope: widget.scope,
          title: body.title ?? widget.title,
          html: widget.html,
          sources: widget.sources,
          runtimeVersion: widget.runtimeVersion,
          idempotencyKey: body.idempotencyKey,
        })
        return context.json(mutation, mutation.replayed ? 200 : 201)
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The widget promotion payload is invalid')
      }
    })

    router.post('/api/artifacts/:artifactId/versions/:versionId/restore', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
        const versionId = artifactVersionIdSchema.parse(context.req.param('versionId'))
        const body = restoreArtifactVersionRequestSchema.parse(await context.req.json())
        const mutation = artifacts.restoreArtifactVersion(actor, artifactId, versionId, body)
        return context.json(mutation, mutation.replayed ? 200 : 201)
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The artifact restore payload is invalid')
      }
    })
  }

  // ── Open Artifact Routes (/api/open-artifact/*) ────────────────────────────
  if (openArtifact !== undefined) {
    const filterOwnedArtifacts = async (
      actor: AgentSessionActor,
      list: readonly OpenArtifactSummary[],
    ): Promise<OpenArtifactSummary[]> => {
      const accessCache = new Map<string, boolean>()
      const owned: OpenArtifactSummary[] = []
      for (const item of list) {
        const sessionId = item.sessionId?.trim() ?? ''
        if (sessionId.length === 0) continue
        let allowed = accessCache.get(sessionId)
        if (allowed === undefined) {
          allowed = await agentSessions.canAccessClinicianSession(actor, sessionId)
          accessCache.set(sessionId, allowed)
        }
        if (allowed) owned.push(item)
      }
      return owned
    }

    const scopeStatus = async (
      actor: AgentSessionActor,
      status: OpenArtifactStatusResponse,
    ): Promise<OpenArtifactStatusResponse> => ({
      ...status,
      artifacts: await filterOwnedArtifacts(actor, status.artifacts),
    })

    const assertArtifactOwned = async (
      actor: AgentSessionActor,
      artifactId: string,
      options: { startIfStopped?: boolean } = {},
    ): Promise<void> => {
      const summary = await openArtifact.getArtifactSummary(artifactId, options)
      if (summary === null) {
        throw new OpenArtifactServiceError('OPEN_ARTIFACT_NOT_FOUND', '未找到指定的协作画布产物。', 404)
      }
      const sessionId = summary.sessionId?.trim() ?? ''
      if (sessionId.length === 0 || !(await agentSessions.canAccessClinicianSession(actor, sessionId))) {
        throw new OpenArtifactServiceError('OPEN_ARTIFACT_FORBIDDEN', '无权访问其他账号或未归属当前会话的协作画布产物。', 403)
      }
    }

    router.get('/api/open-artifact/status', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        const status = await openArtifact.getStatus()
        return context.json(await scopeStatus(actor, status))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.patch('/api/open-artifact/config', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const patch = updateOpenArtifactConfigRequestSchema.parse(await context.req.json())
        const status = await agentSessions.updateOpenArtifactConfig(actor, patch)
        return context.json(await scopeStatus(actor, status))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The Open Artifact configuration payload is invalid')
      }
    })

    router.post('/api/open-artifact/config/reset', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const status = await agentSessions.resetOpenArtifactConfig(actor)
        return context.json(await scopeStatus(actor, status))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.post('/api/open-artifact/daemon/start', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const status = await agentSessions.startOpenArtifactDaemon(actor)
        return context.json(await scopeStatus(actor, status))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.post('/api/open-artifact/daemon/stop', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const status = await agentSessions.stopOpenArtifactDaemon(actor)
        return context.json(await scopeStatus(actor, status))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.post('/api/open-artifact/daemon/restart', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const status = await agentSessions.restartOpenArtifactDaemon(actor)
        return context.json(await scopeStatus(actor, status))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.get('/api/open-artifact/artifacts', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        const list = await openArtifact.listArtifactsAndTypes()
        return context.json({
          ...list,
          artifacts: await filterOwnedArtifacts(actor, list.artifacts),
        })
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.post('/api/open-artifact/artifacts/:id/open', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const id = openArtifactIdParamSchema.parse(context.req.param('id'))
        await assertArtifactOwned(actor, id, { startIfStopped: true })
        return context.json(await openArtifact.openArtifact(id))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The Open Artifact identifier is invalid')
      }
    })

    router.patch('/api/open-artifact/artifacts/:id', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const id = openArtifactIdParamSchema.parse(context.req.param('id'))
        const patch = updateOpenArtifactMetadataRequestSchema.parse(await context.req.json())
        await assertArtifactOwned(actor, id, { startIfStopped: true })
        const artifact = await openArtifact.updateArtifactMetadata(id, patch)
        return context.json({ artifact })
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The Open Artifact update payload is invalid')
      }
    })

    router.delete('/api/open-artifact/artifacts/:id', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const id = openArtifactIdParamSchema.parse(context.req.param('id'))
        await assertArtifactOwned(actor, id, { startIfStopped: true })
        return context.json(await openArtifact.deleteArtifact(id))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The Open Artifact identifier is invalid')
      }
    })

    router.get('/api/open-artifact/artifacts/:id/thumbnail', async (context) => {
      try {
        const actor = await resolveAgentActor(context)
        const id = openArtifactIdParamSchema.parse(context.req.param('id'))
        const version = context.req.query('v')
        await assertArtifactOwned(actor, id, { startIfStopped: false })
        const thumb = await openArtifact.fetchArtifactThumbnail(id, version)
        if (!thumb) {
          return context.json({ error: 'No thumbnail available' }, 404)
        }
        return new Response(Buffer.from(thumb.bytes), {
          status: 200,
          headers: {
            'content-type': thumb.contentType,
            'cache-control': 'private, max-age=60',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          },
        })
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.post('/api/open-artifact/sessions/:sessionId/wakes/:wakeId/dismiss', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await resolveAgentActor(context)
        const detail = await agentSessions.dismissPendingOpenArtifactWake(
          actor,
          context.req.param('sessionId'),
          context.req.param('wakeId'),
        )
        return context.json(detail)
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.get('/api/open-artifact/events', async (context) => {
      let actor: AgentSessionActor
      try {
        actor = await resolveAgentActor(context)
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }

      context.header('Cache-Control', 'no-cache, no-transform')
      context.header('X-Accel-Buffering', 'no')
      return streamSSE(context, async (stream) => {
        const controller = new AbortController()
        const onAbort = () => controller.abort()
        context.req.raw.signal.addEventListener('abort', onAbort, { once: true })
        stream.onAbort(onAbort)

        let writeChain = Promise.resolve()
        const enqueue = (event: OpenArtifactSseEvent) => {
          if (controller.signal.aborted) return
          writeChain = writeChain.then(async () => {
            if (controller.signal.aborted) return
            if (event.type === 'host-open' || event.type === 'artifact-changed') {
              const sessionId = event.sessionId?.trim() ?? ''
              if (sessionId.length === 0) return
              const allowed = await agentSessions.canAccessClinicianSession(actor, sessionId)
              if (!allowed || controller.signal.aborted) return
            }
            await stream.writeSSE({
              event: event.type,
              data: JSON.stringify(event),
            })
          }).catch(() => undefined)
        }

        const initialStatus = await openArtifact.getStatus()
        enqueue({
          type: 'state',
          daemonState: initialStatus.daemonState,
          daemonUrl: initialStatus.daemonUrl,
          daemonError: initialStatus.daemonError,
          embedOrigins: initialStatus.embedOrigins,
        })

        const unsubscribe = openArtifact.subscribe(enqueue)
        const ping = setInterval(() => {
          if (controller.signal.aborted) return
          writeChain = writeChain.then(async () => {
            if (controller.signal.aborted) return
            await stream.writeSSE({ event: 'ping', data: '{}' })
          }).catch(() => undefined)
        }, 20_000)

        await new Promise<void>((resolveDone) => {
          if (controller.signal.aborted) {
            resolveDone()
            return
          }
          controller.signal.addEventListener('abort', () => resolveDone(), { once: true })
        })
        clearInterval(ping)
        unsubscribe()
      })
    })
  }

  return router
}
