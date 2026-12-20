import { Hono, type Context } from 'hono'
import { z } from 'zod'
import {
  workItemClaimBodySchema,
  workItemEscalateBodySchema,
  workItemListInput,
  workItemReadInput,
  workItemRecordContactBodySchema,
  workItemResolveBodySchema,
} from '@clinmesh/contracts/care-work-item'
import {
  CommandConflictError,
  ExpectedVersionConflictError,
  WorkspaceContextError,
  type ModuleRegistrationContext,
} from '../../../kernel/index.ts'
import { apiErrorBody, invalidInputResponse, requestIdempotencyKey } from '../../../http/http-helpers.ts'
import { ClinicalFactLedgerError } from '../../clinical-evidence/ports.ts'
import { IDENTITY_PORT, IdentityError } from '../../identity/ports.ts'
import { WorkItemError } from '../domain/work-item-rules.ts'
import type { WorkItemService } from '../infra/work-item-service.ts'

async function parseCommandInput<T>(request: Context, schema: z.ZodType<T>): Promise<T> {
  const raw = await request.req.json()
  return z.strictObject({ input: schema }).parse(raw).input
}

function handleWorkItemRouteError(request: Context, error: unknown): Response {
  if (error instanceof IdentityError) {
    return request.json(apiErrorBody(request, error.code, error.message), error.status)
  }
  if (error instanceof WorkItemError || error instanceof ClinicalFactLedgerError) {
    return request.json(apiErrorBody(request, error.code, error.message), error.status)
  }
  if (
    error instanceof CommandConflictError
    || error instanceof ExpectedVersionConflictError
    || error instanceof WorkspaceContextError
  ) {
    return request.json(apiErrorBody(request, error.code, error.message), 409)
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return invalidInputResponse(request, '随访工作项请求参数无效')
  }
  throw error
}

export function mountWorkItemRoutes(context: ModuleRegistrationContext, service: WorkItemService) {
  const identity = context.ports.resolve(IDENTITY_PORT)
  const router = new Hono()

  router.get('/api/his/v1/longitudinal/work-items', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const query = workItemListInput.parse(request.req.query())
      return request.json(service.list(actor, query))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  router.get('/api/his/v1/longitudinal/work-items/:workItemId', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const { workItemId } = workItemReadInput.parse(request.req.param())
      return request.json(service.read(actor, workItemId))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  router.get('/api/his/v1/longitudinal/work-items/:workItemId/outreach-attempts', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const { workItemId } = workItemReadInput.parse(request.req.param())
      return request.json(service.listOutreachAttempts(actor, workItemId))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  router.post('/api/his/v1/longitudinal/work-items/:workItemId/claim', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(request.req.raw.headers)
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const { workItemId } = workItemReadInput.parse(request.req.param())
      const body = await parseCommandInput(request, workItemClaimBodySchema)
      return request.json(service.claim(actor, workItemId, body, requestIdempotencyKey(request)))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  router.post('/api/his/v1/longitudinal/work-items/:workItemId/record-contact', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(request.req.raw.headers)
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const { workItemId } = workItemReadInput.parse(request.req.param())
      const body = await parseCommandInput(request, workItemRecordContactBodySchema)
      return request.json(service.recordContact(actor, workItemId, body, requestIdempotencyKey(request)))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  router.post('/api/his/v1/longitudinal/work-items/:workItemId/escalate', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(request.req.raw.headers)
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const { workItemId } = workItemReadInput.parse(request.req.param())
      const body = await parseCommandInput(request, workItemEscalateBodySchema)
      return request.json(service.escalate(actor, workItemId, body, requestIdempotencyKey(request)))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  router.post('/api/his/v1/longitudinal/work-items/:workItemId/resolve', async (request) => {
    request.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(request.req.raw.headers)
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const { workItemId } = workItemReadInput.parse(request.req.param())
      const body = await parseCommandInput(request, workItemResolveBodySchema)
      return request.json(service.resolve(actor, workItemId, body, requestIdempotencyKey(request)))
    } catch (error) {
      return handleWorkItemRouteError(request, error)
    }
  })

  context.mountRoutes('/', router)
}
