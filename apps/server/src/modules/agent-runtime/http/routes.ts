import { ByokSsrfError } from '../../../infrastructure/agents/byok-ssrf-guard.ts'
import { buildRoleAgentCapabilitiesManifest } from '@clinmesh/contracts/agent-capabilities'
import {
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
  updateAgentExecutionPolicyRequestSchema,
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
  ambientTriggerPauseRequestSchema,
  ambientTriggerRetryRequestSchema,
} from '@clinmesh/contracts/encounter-review'
import {
  modelUsageControlUpdateSchema,
  modelUsageFeatureQuotaUpdateBodySchema,
  modelUsageFeatureSchema,
  modelUsageFilterSchema,
  modelUsageReconcileSchema,
  modelUsageRepriceSchema,
  modelUsageRetentionUpdateSchema,
} from '@clinmesh/contracts/model-usage'
import { AgentOutputScorerError } from '@clinmesh/core/agent-output-scorer'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import {
  apiErrorBody,
  deploymentPolicyErrorResponse,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  CredentialStoreError,
  DeploymentPolicyError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  OutboundProxyError,
  WorkspaceContextError,
  type DeploymentPolicyGuard,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/index.ts'
import { InpatientError } from '../../inpatient/ports.ts'
import { WorkflowError } from '../../outpatient/ports.ts'
import { AgentOutputScorerServiceError } from '../application/agent-output-scorer-service.ts'
import {
  AgentSessionError,
  ArtifactServiceError,
  ConsultationDialogueError,
  ModelUsageControlError,
  ModelUsagePolicyError,
  OpenArtifactServiceError,
  type AgentRuntimePort,
  type AgentSessionActor,
} from '../ports.ts'

const IS_PRODUCTION_BUILD = typeof __CLINMESH_PRODUCTION_BUILD__ !== 'undefined' && __CLINMESH_PRODUCTION_BUILD__ === true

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
  if (error instanceof DeploymentPolicyError) {
    return deploymentPolicyErrorResponse(context, error)
  }
  if (error instanceof ByokSsrfError) {
    return context.json(apiErrorBody(context, error.code, error.message), 400)
  }
  if (error instanceof OutboundProxyError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof CredentialStoreError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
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
    || error instanceof ModelUsageControlError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export interface AgentRuntimeRouterDeps {
  readonly identity: IdentityPort
  readonly agentRuntime: AgentRuntimePort
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
}

export function createAgentRuntimeRouter(deps: AgentRuntimeRouterDeps): Hono {
  const router = new Hono()
  const { identity, agentRuntime, deploymentPolicy } = deps
  const { agentSessions, artifacts, modelUsage, agentOutputScorer } = agentRuntime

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
    const binding = identity.resolveDelegatedSessionBinding !== undefined
      ? await identity.resolveDelegatedSessionBinding(context.req.raw.headers)
      : { authSessionId: undefined, session: await identity.resolveSessionContext(context.req.raw.headers) }
    const { session, authSessionId } = binding
    const availableRoleCodes = session.availableRoles.map(role => role.code)
    const accessibleRoleCodes = resolveAccessibleDoctorSessionRoles(
      session.actor.roleCode,
      availableRoleCodes,
    )
    return {
      ...session.actor,
      accessibleRoleCodes,
      availableRoleCodes,
      ...(authSessionId === undefined ? {} : { delegatedSessionId: authSessionId }),
    }
  }

  const askPatient = agentRuntime.consultationDialogue?.askPatient
  if (askPatient) {
    router.on(['GET', 'POST'], '/api/agents/consultation/:encounterId/grant', async context => {
      context.header('Cache-Control', 'no-store')
      try {
        const write = context.req.method === 'POST'
        if (write) identity.assertTrustedMutation(context.req.raw.headers)
        const { actor } = await identity.resolveSessionContext(context.req.raw.headers)
        const change = write ? {
          enabled: z.object({ enabled: z.boolean() }).strict().parse(await context.req.json()).enabled,
          key: requestIdempotencyKey(context),
        } : undefined
        return context.json(askPatient.state(actor, context.req.param('encounterId')!, change))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })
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
          // Preserve the non-catalog model-usage dual-permission contract: administrator membership + active inpatient clinical read role.
          const session = await identity.resolveSessionContext(context.req.raw.headers)
          if (!session.availableRoles.some(role => role.code === 'administrator')) {
            throw new IdentityError('ROLE_NOT_ALLOWED', 'An administrator account is required')
          }
          const id = z.uuid().parse(context.req.param('attemptId'))
          const body: unknown = await context.req.json()
          return context.json(operation === 'reconcile'
            ? modelUsage.reconcile(session.actor, id, modelUsageReconcileSchema.parse(body), requestIdempotencyKey(context), true)
            : modelUsage.reprice(session.actor, id, modelUsageRepriceSchema.parse(body), requestIdempotencyKey(context), true))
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

    router.get('/api/his/v1/admin/model-usage/feature-quotas', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(modelUsage.featureQuotas(actor))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.put('/api/his/v1/admin/model-usage/feature-quotas/:feature', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const feature = modelUsageFeatureSchema.parse(context.req.param('feature'))
        const body = modelUsageFeatureQuotaUpdateBodySchema.parse(await context.req.json())
        const idempotencyKey = requestIdempotencyKey(context)
        return context.json(
          modelUsage.updateFeatureQuota(
            actor,
            { feature, ...body },
            idempotencyKey,
          ),
        )
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The model usage feature quota update payload is invalid')
      }
    })
  }

  // ── Agent Session Routes (/api/agents/*) ───────────────────────────────────
  router.get('/api/agents/capabilities', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const assemblyFilter = agentSessions.getActiveAssemblyFilter?.()
      return context.json(buildRoleAgentCapabilitiesManifest(actor.roleCode, {
        codeExecutionEnabled: agentSessions.isCodeExecutionEnabled(actor.workspaceId),
        ...(assemblyFilter?.enabledModules === undefined ? {} : { enabledModules: assemblyFilter.enabledModules }),
        ...(assemblyFilter?.worldMode === undefined ? {} : { worldMode: assemblyFilter.worldMode }),
      }))
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.get('/api/agents/execution-policy', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      return context.json({
        policy: agentSessions.getExecutionPolicy(actor),
      })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error)
    }
  })

  router.patch('/api/agents/execution-policy', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const body = updateAgentExecutionPolicyRequestSchema.parse(await context.req.json())
      const policy = await agentSessions.updateExecutionPolicy(actor, body)
      return context.json({ policy })
    } catch (error) {
      return agentRuntimeErrorResponse(context, error, 'The agent execution policy payload is invalid')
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
      const actor = await resolveAgentActor(context)
      const body = testLlmProviderRequestSchema.parse(await context.req.json())
      if (body.mode === 'local') {
        deploymentPolicy?.assertAllowed('local-cli-credentials')
        if (!agentSessions.providers.localProvidersEnabled) {
          throw new AgentSessionError(
            'AGENT_SESSION_FORBIDDEN',
            '当前服务实例未开启宿主机本地 CLI 服务商发现（需设置 CLINMESH_LOCAL_CLI_PROVIDERS=true）。',
            403,
          )
        }
      }
      const result = await agentSessions.providers.testConnection(
        body,
        context.req.raw.headers,
        context.req.raw.signal,
        { usageActor: actor },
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

  if (!IS_PRODUCTION_BUILD && agentSessions.isDevReflectionMounted?.() === true) {
    const devReflectionStatusQuerySchema = z.enum(['all', 'pending', 'saved', 'dismissed']).default('all')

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
  }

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

    router.get('/api/artifacts/:artifactId/export', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await resolveAgentActor(context)
        deploymentPolicy?.assertAllowed('local-file-export', { roleCode: actor.roleCode })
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

  if (agentRuntime.ambientTrigger !== undefined) {
    const ambientTrigger = agentRuntime.ambientTrigger

    router.get('/api/his/v1/doctor/cases/:caseId/encounter-review', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await identity.resolveActorContext(context.req.raw.headers, 'doctor.case.encounter-review.read')
        const caseId = context.req.param('caseId')
        return context.json(await ambientTrigger.readEncounterReview(actor, caseId))
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) {
          const body = apiErrorBody(context, 'INTERNAL_ERROR', '诊疗回顾数据读取失败')
          console.error('诊疗回顾数据读取失败', body.error.correlationId, error instanceof z.ZodError
            ? error.issues.map(({ path, code }) => ({ path, code })) : error.name)
          return context.json(body, 500)
        }
        return agentRuntimeErrorResponse(context, error)
      }
    })

    router.post('/api/his/v1/doctor/cases/:caseId/ambient-trigger/retry', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const { actor } = await identity.resolveSessionContext(context.req.raw.headers)
        const caseId = context.req.param('caseId')
        const rawBody = await context.req.text()
        const body = ambientTriggerRetryRequestSchema.parse(rawBody.trim().length > 0 ? JSON.parse(rawBody) : {})
        return context.json(ambientTrigger.retry(actor, caseId, body.turnId ? { turnId: body.turnId } : undefined))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The ambient trigger retry payload is invalid')
      }
    })

    router.post('/api/his/v1/doctor/cases/:caseId/ambient-trigger/pause', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const { actor } = await identity.resolveSessionContext(context.req.raw.headers)
        const caseId = context.req.param('caseId')
        const body = ambientTriggerPauseRequestSchema.parse(await context.req.json())
        return context.json(ambientTrigger.setPaused(actor, caseId, body.paused))
      } catch (error) {
        return agentRuntimeErrorResponse(context, error, 'The ambient trigger pause payload is invalid')
      }
    })
  }

  return router
}
