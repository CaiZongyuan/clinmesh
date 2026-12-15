import {
  governanceExamRunRequestSchema,
  governanceGuidelineRetractRequestSchema,
  governanceOverlayDryRunRequestSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse, requestCorrelationId } from '../../../http/http-helpers.ts'
import type { ActorContext } from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/index.ts'
import { PreviewDemoError, type PreviewDemoService } from '../application/preview-demo-service.ts'
import {
  PreviewGovernanceError,
  type PreviewGovernanceService,
} from '../application/preview-governance-service.ts'

export interface CaseSimulationPreviewRouterDeps {
  readonly identity: IdentityPort
  readonly previewDemo?: PreviewDemoService | undefined
  readonly previewGovernance?: PreviewGovernanceService | undefined
}

function handlePreviewRouteError(context: Context, error: unknown) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, undefined, error)
  }
  if (
    error instanceof IdentityError
    || error instanceof PreviewDemoError
    || error instanceof PreviewGovernanceError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  throw error
}

export function createCaseSimulationPreviewRouter(deps: CaseSimulationPreviewRouterDeps): Hono {
  const router = new Hono()

  if (deps.previewDemo !== undefined) {
    const previewDemo = deps.previewDemo

    router.get('/api/sim/v1/preview/status', async (context) => {
      try {
        const session = await deps.identity.resolveSessionContext(context.req.raw.headers)
        return context.json(previewDemo.status(session))
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })

    router.post('/api/sim/v1/preview/reset', async (context) => {
      try {
        deps.identity.assertTrustedMutation(context.req.raw.headers)
        const session = await deps.identity.resolveSessionContext(context.req.raw.headers)
        const idempotencyKey = z.string().min(8).max(128).parse(
          context.req.header('idempotency-key'),
        )
        const result = await previewDemo.resetDemo({
          idempotencyKey,
          requestId: requestCorrelationId(context),
          session,
        })
        return context.json(result)
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })
  }

  if (deps.previewGovernance !== undefined) {
    const governance = deps.previewGovernance

    const requireGovernanceActor = async (context: Context): Promise<ActorContext> => {
      if (context.req.raw.headers.get('authorization') !== null) {
        return deps.identity.resolveAdministratorActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
      }
      const session = await deps.identity.resolveSessionContext(context.req.raw.headers)
      if (session.actor.roleCode === 'administrator') {
        return session.actor
      }
      const adminRole = session.availableRoles.find(role => role.code === 'administrator')
      if (adminRole === undefined) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '当前操作仅限具备专病管理权限的主任医师或管理员执行。')
      }
      return {
        ...session.actor,
        locationId: adminRole.locationId,
        organizationId: adminRole.organizationId,
        practitionerId: adminRole.practitionerId,
        practitionerRoleId: adminRole.id,
        roleCode: 'administrator',
      }
    }

    router.post('/api/sim/v1/admin/governance/overlay-dry-run', async (context) => {
      try {
        deps.identity.assertTrustedMutation(context.req.raw.headers)
        const admin = await requireGovernanceActor(context)
        const body = governanceOverlayDryRunRequestSchema.parse(await context.req.json())
        return context.json(governance.runOverlayDryRun(admin, body))
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })

    router.post('/api/sim/v1/admin/governance/exam/run', async (context) => {
      try {
        deps.identity.assertTrustedMutation(context.req.raw.headers)
        const admin = await requireGovernanceActor(context)
        const rawText = await context.req.text()
        const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
        const body = governanceExamRunRequestSchema.parse(rawBody)
        return context.json(await governance.runExam(admin, body))
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })

    router.get('/api/sim/v1/admin/governance/guidelines', async (context) => {
      try {
        const admin = await requireGovernanceActor(context)
        return context.json(governance.listGuidelines(admin))
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })

    router.post('/api/sim/v1/admin/governance/guidelines/simulate-retract', async (context) => {
      try {
        deps.identity.assertTrustedMutation(context.req.raw.headers)
        const admin = await requireGovernanceActor(context)
        const body = governanceGuidelineRetractRequestSchema.parse(await context.req.json())
        return context.json(governance.setGuidelineRetracted(admin, body))
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })

    router.get('/api/sim/v1/admin/governance/audit-trail', async (context) => {
      try {
        const admin = await requireGovernanceActor(context)
        const query = z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(30),
        }).strict().parse(context.req.query())
        return context.json(governance.listAuditTrail(admin, query))
      } catch (error) {
        return handlePreviewRouteError(context, error)
      }
    })
  }

  return router
}
