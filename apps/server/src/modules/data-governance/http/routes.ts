import { agentWriteApprovalUpdateInputSchema } from '@clinmesh/contracts/agent-actions'
import { safeSingleSegmentIdSchema } from '@clinmesh/contracts/data-foundation'
import {
  confirmIntegrationAssessmentInputSchema,
  probeIntegrationEndpointInputSchema,
  proposeIntegrationAssessmentInputSchema,
} from '@clinmesh/contracts/integration-assessment'
import {
  credentialProviderKindSchema,
  llmCredentialUpsertRequestSchema,
  updateDeploymentPolicyRequestSchema,
  voiceCredentialUpsertRequestSchema,
} from '@clinmesh/contracts/runtime-assembly'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  deploymentPolicyErrorResponse,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  ByokSsrfError,
  assertSafeClientLlmUrl,
} from '../../../infrastructure/agents/byok-ssrf-guard.ts'
import {
  CommandConflictError,
  CredentialStoreError,
  DeploymentPolicyError,
  type DeploymentPolicyGuard,
  type ServerCredentialStorePort,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import {
  assemblyProfileUpdateRequestSchema,
  assetInspectQuerySchema,
  catalogAssetsQuerySchema,
  packActivateRequestSchema,
  packExportRequestSchema,
  packImportRequestSchema,
  packListQuerySchema,
  packRollbackRequestSchema,
  packSwitchRequestSchema,
  packVerifyRequestSchema,
} from '../domain/schemas.ts'
import { DataGovernanceError, type DataGovernancePort } from '../ports.ts'

async function requireAdministrator(
  identity: IdentityPort,
  context: Context,
) {
  const actor = await identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )
  if (actor.roleCode !== 'administrator') {
    throw new DataGovernanceError(
      'ROLE_NOT_ALLOWED',
      'Only an administrator can access data governance and assembly endpoints',
      403,
    )
  }
  return actor
}

function dataGovernanceErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof DeploymentPolicyError) {
    return deploymentPolicyErrorResponse(context, error)
  }
  if (error instanceof ByokSsrfError) {
    return context.json(apiErrorBody(context, error.code, error.message), 400)
  }
  if (error instanceof CredentialStoreError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof CommandConflictError) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  if (error instanceof DataGovernanceError) {
    const base = apiErrorBody(context, error.code, error.message)
    return context.json(
      error.details === undefined
        ? base
        : {
            ...base,
            error: {
              ...base.error,
              details: error.details,
            },
          },
      error.status,
    )
  }
  throw error
}

export interface DataGovernanceRouterDeps {
  readonly identity: IdentityPort
  readonly dataGovernance: DataGovernancePort
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly credentials?: ServerCredentialStorePort | undefined
}

export function createDataGovernanceRouter(deps: DataGovernanceRouterDeps): Hono {
  const router = new Hono()
  const { identity, dataGovernance, deploymentPolicy, credentials } = deps

  // ── Catalog APIs ────────────────────────────────────────────────────────────

  router.get('/api/data/v1/catalog/assets', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const query = catalogAssetsQuerySchema.parse(context.req.query())
      const items = dataGovernance.listAssets(query)
      return context.json({ items, total: items.length })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/catalog/assets/:id', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const assetId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const query = assetInspectQuerySchema.parse(context.req.query())
      return context.json(dataGovernance.inspectAsset(assetId, query.version))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/catalog/assets/:id/schema', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const assetId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const query = assetInspectQuerySchema.parse(context.req.query())
      return context.json(dataGovernance.getAssetSchema(assetId, query.version))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/catalog/sync', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const result = dataGovernance.syncCatalog()
      return context.json({
        registeredCount: result.registeredCount,
        assets: result.assets,
        missingRuntimeFiles: result.missingRuntimeFiles,
      })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  // ── Pack Lifecycle APIs ─────────────────────────────────────────────────────

  router.get('/api/data/v1/packs', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const query = packListQuerySchema.parse(context.req.query())
      return context.json(await dataGovernance.listPacks(query))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/packs/verify', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = packVerifyRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.verifyPack(body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack verification request is invalid')
    }
  })

  router.post('/api/data/v1/packs/activate', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = packActivateRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.activatePack(actor.actorId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack activation request is invalid')
    }
  })

  router.post('/api/data/v1/packs/switch', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = packSwitchRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.switchPack(actor.actorId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack switch request is invalid')
    }
  })

  router.post('/api/data/v1/packs/rollback', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = packRollbackRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.rollbackPack(actor.actorId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack rollback request is invalid')
    }
  })

  router.post('/api/data/v1/packs/export', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = packExportRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.exportPack(body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack export request is invalid')
    }
  })

  router.post('/api/data/v1/packs/import', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = packImportRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.importPack(body), 201)
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack import request is invalid')
    }
  })

  // ── Runtime Assembly Profile APIs ───────────────────────────────────────────

  router.get('/api/assembly/v1/capabilities', async (context) => {
    try {
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      return context.json(dataGovernance.getCapabilities({
        roleCode: actor.roleCode,
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
      }))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/admin/deployment-policy', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      await requireAdministrator(identity, context)
      return context.json(dataGovernance.getDeploymentPolicy())
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/admin/deployment-policy', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = updateDeploymentPolicyRequestSchema.parse(await context.req.json())
      const idempotencyKey = requestIdempotencyKey(context)
      return context.json(dataGovernance.updateDeploymentPolicy(actor, body, idempotencyKey))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The deployment policy update payload is invalid')
    }
  })

  router.get('/api/his/v1/admin/agent-write-approval', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'agent-write-approval.read',
      )
      return context.json(dataGovernance.getAgentWriteApproval(actor))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/admin/agent-write-approval', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'agent-write-approval.update',
      )
      const body = agentWriteApprovalUpdateInputSchema.parse(await context.req.json())
      const idempotencyKey = requestIdempotencyKey(context)
      return context.json(dataGovernance.updateAgentWriteApproval(actor, body, idempotencyKey))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The Tier-2 agent write approval update payload is invalid')
    }
  })

  // ── Hospital Integration Assessment & Guarded Read-Only Probe APIs ─────────

  router.get('/api/his/v1/admin/integration-assessment', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await requireAdministrator(identity, context)
      return context.json(dataGovernance.getIntegrationAssessment(actor))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/integration-assessment/proposals', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = proposeIntegrationAssessmentInputSchema.parse(await context.req.json())
      const idempotencyKey = requestIdempotencyKey(context)
      return context.json(dataGovernance.proposeIntegrationAssessment(actor, body, idempotencyKey))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The integration assessment proposal payload is invalid')
    }
  })

  router.post('/api/his/v1/admin/integration-assessment/probe', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = probeIntegrationEndpointInputSchema.parse(await context.req.json())
      const idempotencyKey = requestIdempotencyKey(context)
      return context.json(await dataGovernance.probeIntegrationEndpoint(actor, body, idempotencyKey))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The integration endpoint probe payload is invalid')
    }
  })

  router.post('/api/his/v1/admin/integration-assessment/actions/confirm', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = confirmIntegrationAssessmentInputSchema.parse(await context.req.json())
      const idempotencyKey = requestIdempotencyKey(context)
      return context.json(dataGovernance.confirmIntegrationAssessment(actor, body, idempotencyKey))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The integration assessment confirmation payload is invalid')
    }
  })

  // ── Server-Side Encrypted Credential APIs ──────────────────────────────────

  router.get('/api/settings/v1/credentials', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      if (credentials === undefined) {
        throw new CredentialStoreError('CREDENTIAL_MASTER_KEY_REQUIRED', 'Server credential store is not configured')
      }
      return context.json(credentials.getActorCredentialStatus(actor.actorId))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.put('/api/settings/v1/credentials/llm', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      deploymentPolicy?.assertAllowed('byok-model-keys')
      if (credentials === undefined) {
        throw new CredentialStoreError('CREDENTIAL_MASTER_KEY_REQUIRED', 'Server credential store is not configured')
      }
      const body = llmCredentialUpsertRequestSchema.parse(await context.req.json())
      deploymentPolicy?.assertClientEndpointAllowed(body.baseUrl)
      if (body.baseUrl) assertSafeClientLlmUrl(body.baseUrl)
      const status = credentials.setLlmCredential(actor.actorId, body)
      return context.json({ credential: status })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The LLM credential payload is invalid')
    }
  })

  router.delete('/api/settings/v1/credentials/llm/:provider', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      if (credentials === undefined) {
        throw new CredentialStoreError('CREDENTIAL_MASTER_KEY_REQUIRED', 'Server credential store is not configured')
      }
      const provider = credentialProviderKindSchema.parse(context.req.param('provider'))
      const deleted = credentials.deleteLlmCredential(actor.actorId, provider)
      return context.json({ deleted, provider })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The LLM credential provider is invalid')
    }
  })

  router.put('/api/settings/v1/credentials/voice', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      deploymentPolicy?.assertAllowed('cloud-and-browser-voice')
      deploymentPolicy?.assertAllowed('byok-model-keys')
      if (credentials === undefined) {
        throw new CredentialStoreError('CREDENTIAL_MASTER_KEY_REQUIRED', 'Server credential store is not configured')
      }
      const body = voiceCredentialUpsertRequestSchema.parse(await context.req.json())
      deploymentPolicy?.assertClientEndpointAllowed(body.workspace)
      const status = credentials.setVoiceCredential(actor.actorId, body)
      return context.json({ credential: status })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The voice credential payload is invalid')
    }
  })

  router.delete('/api/settings/v1/credentials/voice', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      if (credentials === undefined) {
        throw new CredentialStoreError('CREDENTIAL_MASTER_KEY_REQUIRED', 'Server credential store is not configured')
      }
      const deleted = credentials.deleteVoiceCredential(actor.actorId)
      return context.json({ deleted })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.get('/api/assembly/v1/profile', async (context) => {
    try {
      const actor = await requireAdministrator(identity, context)
      return context.json(dataGovernance.getAssemblyProfile({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
      }))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.put('/api/assembly/v1/profile', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = assemblyProfileUpdateRequestSchema.parse(await context.req.json())
      return context.json(dataGovernance.updateAssemblyProfile(actor.actorId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The runtime assembly profile update is invalid')
    }
  })

  router.post('/api/assembly/v1/restart', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      return context.json(await dataGovernance.requestRestart(actor.actorId))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  return router
}
