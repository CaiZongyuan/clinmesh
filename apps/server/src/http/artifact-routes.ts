import type { Context, Hono } from 'hono'
import { resolveAccessibleDoctorSessionRoles } from '@clinmesh/contracts/agent-sessions'
import {
  artifactIdSchema,
  artifactKindSchema,
  artifactVersionIdSchema,
  promoteWidgetToArtifactRequestSchema,
  restoreArtifactVersionRequestSchema,
} from '@clinmesh/contracts/artifacts'
import { z } from 'zod'
import type { AgentSessionActor, AgentSessionService } from '../application/agent-session-service.ts'
import type { ArtifactService } from '../application/artifact-service.ts'
import type { IdentityService } from '../application/identity-service.ts'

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

export function registerArtifactRoutes(
  app: Hono,
  options: {
    identity: IdentityService
    artifacts: ArtifactService
    agentSessions: AgentSessionService
    apiErrorResponse: (context: Context, error: unknown, invalidInputMessage?: string) => Response
  },
): void {
  const { identity, artifacts, agentSessions, apiErrorResponse } = options

  async function resolveActor(context: Context): Promise<AgentSessionActor> {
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

  app.get('/api/artifacts', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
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
      return apiErrorResponse(context, error, 'The artifact list query is invalid')
    }
  })

  app.get('/api/artifacts/:artifactId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
      const detail = artifacts.getArtifactDetail(actor, artifactId)
      return context.json(detail)
    } catch (error) {
      return apiErrorResponse(context, error, 'The artifact identifier is invalid')
    }
  })

  app.get('/api/artifacts/:artifactId/versions', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
      const query = artifactVersionListQuerySchema.parse({
        limit: normalizeOptionalQueryParam(context.req.query('limit')),
        cursor: normalizeOptionalQueryParam(context.req.query('cursor')),
        offset: normalizeOptionalQueryParam(context.req.query('offset')),
      })
      const result = artifacts.listArtifactVersions(actor, artifactId, {
        limit: query.limit,
        cursor: query.cursor,
        offset: query.offset,
      })
      return context.json(result)
    } catch (error) {
      return apiErrorResponse(context, error, 'The artifact versions query is invalid')
    }
  })

  app.get('/api/artifacts/:artifactId/versions/:versionId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
      const versionId = artifactVersionIdSchema.parse(context.req.param('versionId'))
      const result = artifacts.getArtifactVersion(actor, artifactId, versionId)
      return context.json(result)
    } catch (error) {
      return apiErrorResponse(context, error, 'The artifact version identifier is invalid')
    }
  })

  app.post('/api/artifacts/from-widget', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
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
      return apiErrorResponse(context, error, 'The widget promotion payload is invalid')
    }
  })

  app.post('/api/artifacts/:artifactId/versions/:versionId/restore', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const artifactId = artifactIdSchema.parse(context.req.param('artifactId'))
      const versionId = artifactVersionIdSchema.parse(context.req.param('versionId'))
      const body = restoreArtifactVersionRequestSchema.parse(await context.req.json())
      const mutation = artifacts.restoreArtifactVersion(actor, artifactId, versionId, body)
      return context.json(mutation, mutation.replayed ? 200 : 201)
    } catch (error) {
      return apiErrorResponse(context, error, 'The artifact restore payload is invalid')
    }
  })
}
