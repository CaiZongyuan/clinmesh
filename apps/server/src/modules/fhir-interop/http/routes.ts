import { Hono, type Context } from 'hono'
import {
  FhirRepositoryError,
  isActorContext,
  type FhirAccessFilter,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import { IdentityError } from '../../identity/index.ts'
import {
  createCapabilityStatement,
  createFhirExposurePolicy,
  fhirErrorStatus,
  fhirIssueCode,
  isSignedFhirComposition,
  isSupportedResourceType,
  operationOutcome,
  type FhirExposurePolicy,
} from '../domain/capabilities.ts'
import type { FhirInteropRuntime } from '../ports.ts'

function fhirErrorResponse(context: Context, error: unknown) {
  if (error instanceof IdentityError) {
    const code = error.status === 400 ? 'required' : error.status === 401 ? 'login' : 'forbidden'
    return context.json(operationOutcome(code, error.message), error.status, {
      'Content-Type': 'application/fhir+json',
    })
  }
  if (error instanceof FhirRepositoryError) {
    return context.json(
      operationOutcome(fhirIssueCode(error.code), error.message),
      fhirErrorStatus(error.code),
      { 'Content-Type': 'application/fhir+json' },
    )
  }
  throw error
}

function assertExposedResourceType(policy: FhirExposurePolicy, resourceType: string): void {
  if (policy.isExposedResourceType(resourceType)) return
  if (isSupportedResourceType(resourceType)) {
    throw new FhirRepositoryError(
      'NOT_SUPPORTED',
      `Resource type ${resourceType} is not exposed in the active runtime assembly slice`,
    )
  }
  throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
}

export interface FhirInteropRouterDeps {
  readonly fhir?: FhirInteropRuntime | undefined
}

export function createFhirInteropRouter(deps: FhirInteropRouterDeps = {}): Hono {
  const router = new Hono()
  const fhirRuntime = deps.fhir
  const fallbackPolicy = createFhirExposurePolicy(fhirRuntime?.exposure)
  const resolvePolicy = (): FhirExposurePolicy => fhirRuntime?.getExposurePolicy?.() ?? fallbackPolicy

  router.get('/fhir/R5/metadata', async (context) => {
    try {
      await fhirRuntime?.resolveContext(context.req.raw)
      const statement = fhirRuntime !== undefined
        ? (fhirRuntime.capabilityStatement?.({ includeResources: true })
          ?? resolvePolicy().capabilityStatement({ includeResources: true }))
        : createCapabilityStatement({ includeResources: false })
      return context.json(statement, 200, {
        'Content-Type': 'application/fhir+json',
      })
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  if (fhirRuntime === undefined) {
    return router
  }

  const resolveAccessFilter = (
    repositoryContext: RepositoryContext,
  ): FhirAccessFilter | undefined => {
    const predicatePort = fhirRuntime.getAccessPredicatePort?.()
    if (predicatePort !== undefined && isActorContext(repositoryContext)) {
      return { actor: repositoryContext, predicatePort }
    }
    if (isActorContext(repositoryContext) || fhirRuntime.getAccessPredicatePort !== undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'FHIR 访问裁决服务未就绪，拒绝读取临床资源')
    }
    return undefined
  }

  router.put('/fhir/R5/:resourceType/:resourceId', async (context) => {
    try {
      await fhirRuntime.resolveContext(context.req.raw)
      return context.json(
        operationOutcome(
          'not-supported',
          'Direct FHIR PUT update is not supported; use the owning business command',
        ),
        405,
        {
          Allow: 'GET',
          'Content-Type': 'application/fhir+json',
        },
      )
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  router.get('/fhir/R5/:resourceType/:resourceId/_history/:versionId', async (context) => {
    try {
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resourceType = context.req.param('resourceType')
      assertExposedResourceType(resolvePolicy(), resourceType)
      const resourceId = context.req.param('resourceId')
      const versionId = context.req.param('versionId')
      const resource = fhirRuntime.repository.vread(
        repositoryContext,
        resourceType,
        resourceId,
        versionId,
        { accessFilter: resolveAccessFilter(repositoryContext) },
      )
      if (!isSignedFhirComposition(resource)) {
        throw new FhirRepositoryError(
          'NOT_FOUND',
          `${resourceType}/${resourceId}/_history/${versionId} was not found`,
        )
      }
      return context.json(resource, 200, {
        'Content-Type': 'application/fhir+json',
        ETag: `W/"${resource.meta?.versionId}"`,
      })
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  router.get('/fhir/R5/:resourceType/:resourceId/_history', async (context) => {
    try {
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resourceType = context.req.param('resourceType')
      assertExposedResourceType(resolvePolicy(), resourceType)
      const resources = fhirRuntime.repository
        .history(
          repositoryContext,
          resourceType,
          context.req.param('resourceId'),
          { accessFilter: resolveAccessFilter(repositoryContext) },
        )
        .filter(isSignedFhirComposition)
      const baseUrl = new URL(context.req.url)
      const body = {
        resourceType: 'Bundle' as const,
        type: 'history' as const,
        total: resources.length,
        link: [{ relation: 'self', url: baseUrl.toString() }],
        entry: resources.map(resource => ({
          fullUrl: new URL(`/fhir/R5/${resource.resourceType}/${resource.id}`, baseUrl).toString(),
          resource,
        })),
      }
      return context.json(body, 200, { 'Content-Type': 'application/fhir+json' })
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  router.get('/fhir/R5/:resourceType/:resourceId', async (context) => {
    try {
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resourceType = context.req.param('resourceType')
      assertExposedResourceType(resolvePolicy(), resourceType)
      const resourceId = context.req.param('resourceId')
      const resource = fhirRuntime.repository.read(
        repositoryContext,
        resourceType,
        resourceId,
        { accessFilter: resolveAccessFilter(repositoryContext) },
      )
      if (!isSignedFhirComposition(resource)) {
        throw new FhirRepositoryError('NOT_FOUND', `${resourceType}/${resourceId} was not found`)
      }
      return context.json(resource, 200, {
        'Content-Type': 'application/fhir+json',
        ETag: `W/"${resource.meta?.versionId}"`,
      })
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  router.get('/fhir/R5/:resourceType', async (context) => {
    try {
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resourceType = context.req.param('resourceType')
      const policy = resolvePolicy()
      assertExposedResourceType(policy, resourceType)
      const url = new URL(context.req.url)
      const validation = policy.validateSearchParameters(resourceType, url.searchParams)
      if (!validation.ok) {
        throw new FhirRepositoryError(validation.code, validation.message)
      }
      const page = fhirRuntime.repository.search(
        repositoryContext,
        resourceType,
        url.searchParams,
        {
          excludeUnsignedCompositions: true,
          accessFilter: resolveAccessFilter(repositoryContext),
        },
      )
      const links = [{ relation: 'self', url: url.toString() }]
      if (page.nextCursor !== undefined) {
        const nextUrl = new URL(url)
        nextUrl.searchParams.set('_cursor', page.nextCursor)
        links.push({ relation: 'next', url: nextUrl.toString() })
      }
      const body = {
        resourceType: 'Bundle' as const,
        type: 'searchset' as const,
        ...(page.total === undefined ? {} : { total: page.total }),
        link: links,
        entry: page.resources.map(resource => ({
          fullUrl: new URL(`/fhir/R5/${resource.resourceType}/${resource.id}`, url).toString(),
          resource,
        })),
      }
      return context.json(body, 200, { 'Content-Type': 'application/fhir+json' })
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  router.all('/fhir/R5/*', (context) => {
    if (context.req.method === 'GET') {
      return context.json(operationOutcome('not-found', 'The requested FHIR endpoint was not found'), 404, {
        'Content-Type': 'application/fhir+json',
      })
    }
    return context.json(operationOutcome(
      'not-supported',
      `FHIR ${context.req.method} is not supported; use the owning business command`,
    ), 405, {
      Allow: 'GET',
      'Content-Type': 'application/fhir+json',
    })
  })

  return router
}
