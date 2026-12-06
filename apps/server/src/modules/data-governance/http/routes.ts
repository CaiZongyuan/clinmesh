import { safeSingleSegmentIdSchema } from '@clinmesh/contracts/data-foundation'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  invalidInputResponse,
} from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import {
  assemblyProfileUpdateRequestSchema,
  assetInspectQuerySchema,
  catalogAssetsQuerySchema,
  dataSourceListQuerySchema,
  dataSourceSyncRequestSchema,
  packActivateRequestSchema,
  packExportRequestSchema,
  packImportRequestSchema,
  packListQuerySchema,
  packRollbackRequestSchema,
  packSwitchRequestSchema,
  packVerifyRequestSchema,
  policyAuditQuerySchema,
  policyEvaluationRequestSchema,
  profileAssetQuerySchema,
  profileAssetRequestSchema,
  remotePullRequestSchema,
  remotePushRequestSchema,
  remoteUpsertRequestSchema,
  updateWorkspacePolicyRequestSchema,
  upsertDataSourceRequestSchema,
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
}

export function createDataGovernanceRouter(deps: DataGovernanceRouterDeps): Hono {
  const router = new Hono()
  const { identity, dataGovernance } = deps

  router.use('/api/data/v1/*', async (context, next) => {
    const path = context.req.path
    const isSensitiveDataRoute =
      path === '/api/data/v1/sources'
      || path.startsWith('/api/data/v1/sources/')
      || path === '/api/data/v1/profile'
      || path.startsWith('/api/data/v1/profile/')
    if (isSensitiveDataRoute) {
      context.header('Cache-Control', 'private, no-store')
    }
    await next()
    if (isSensitiveDataRoute) {
      context.header('Cache-Control', 'private, no-store')
    }
  })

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

  // ── Artifact Remote APIs ────────────────────────────────────────────────────

  router.get('/api/data/v1/remotes', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const items = await dataGovernance.listRemotes()
      return context.json({ items, total: items.length })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/remotes', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = remoteUpsertRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.upsertRemote(body), 201)
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The artifact remote configuration is invalid')
    }
  })

  router.delete('/api/data/v1/remotes/:id', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      return context.json(await dataGovernance.deleteRemote(remoteId))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/remotes/:id/test', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      return context.json(await dataGovernance.testRemote(remoteId))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/remotes/:id/packs', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const items = await dataGovernance.listRemotePacks(remoteId)
      return context.json({ items, total: items.length })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/remotes/:id/push', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const body = remotePushRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.pushPack(remoteId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack push request is invalid')
    }
  })

  router.post('/api/data/v1/remotes/:id/pull', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const body = remotePullRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.pullPack(remoteId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The pack pull request is invalid')
    }
  })

  // ── Data Policy Gateway APIs ────────────────────────────────────────────────

  router.get('/api/data/v1/policy', async (context) => {
    try {
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      const query = policyAuditQuerySchema.parse(context.req.query())
      const isAdministrator = actor.roleCode === 'administrator'
      return context.json(
        dataGovernance.getWorkspacePolicy(actor.workspaceId, {
          includeAuditEvents: isAdministrator,
          ...(query.limit === undefined ? {} : { auditLimit: query.limit }),
        }),
      )
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.put('/api/data/v1/policy', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = updateWorkspacePolicyRequestSchema.parse(await context.req.json())
      return context.json(
        dataGovernance.updateWorkspacePolicy(actor.workspaceId, body.enforcementMode, actor.actorId),
      )
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The workspace policy update is invalid')
    }
  })

  router.post('/api/data/v1/policy/evaluate', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const body = policyEvaluationRequestSchema.parse(await context.req.json())
      return context.json(dataGovernance.evaluatePolicy(actor, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The policy evaluation request is invalid')
    }
  })

  // ── Data Sources APIs ───────────────────────────────────────────────────────

  router.get('/api/data/v1/sources', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const query = dataSourceListQuerySchema.parse(context.req.query())
      const items = await dataGovernance.listDataSources(query)
      return context.json({ items, total: items.length })
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/sources', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = upsertDataSourceRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.upsertDataSource(body), 201)
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The data source configuration is invalid')
    }
  })

  router.delete('/api/data/v1/sources/:sourceId', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const sourceId = safeSingleSegmentIdSchema.parse(context.req.param('sourceId'))
      return context.json(await dataGovernance.deleteDataSource(sourceId))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/sources/:sourceId/sync', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await requireAdministrator(identity, context)
      const sourceId = safeSingleSegmentIdSchema.parse(context.req.param('sourceId'))
      const body = dataSourceSyncRequestSchema.parse(await context.req.json())
      return context.json(await dataGovernance.syncDataSource(actor, sourceId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The data source sync request is invalid')
    }
  })

  // ── Dataset Profiler APIs ───────────────────────────────────────────────────

  router.get('/api/data/v1/profile/:assetId', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const assetId = safeSingleSegmentIdSchema.parse(context.req.param('assetId'))
      const query = profileAssetQuerySchema.parse(context.req.query())
      return context.json(dataGovernance.getAssetProfile(assetId, query.version))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/profile/:assetId', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const assetId = safeSingleSegmentIdSchema.parse(context.req.param('assetId'))
      const rawText = await context.req.text()
      const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      const body = profileAssetRequestSchema.parse(rawBody)
      return context.json(await dataGovernance.profileAsset(assetId, body))
    } catch (error) {
      return dataGovernanceErrorResponse(context, error, 'The dataset profile request is invalid')
    }
  })

  // ── Runtime Assembly Profile APIs ───────────────────────────────────────────

  router.get('/api/assembly/v1/profile', async (context) => {
    try {
      await requireAdministrator(identity, context)
      return context.json(dataGovernance.getAssemblyProfile())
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
