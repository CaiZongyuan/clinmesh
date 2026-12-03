import { Hono, type Context } from 'hono'
import { FhirRepositoryError } from '../../../kernel/index.ts'
import { IdentityError } from '../../identity/index.ts'
import {
  createCapabilityStatement,
  fhirErrorStatus,
  fhirIssueCode,
  isSupportedResourceType,
  operationOutcome,
} from '../domain/capabilities.ts'
import type { FhirInteropRuntime } from '../ports.ts'

function fhirErrorResponse(context: Context, error: unknown) {
  if (error instanceof IdentityError) {
    const code = error.status === 401 ? 'login' : 'forbidden'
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

export interface FhirInteropRouterDeps {
  readonly fhir?: FhirInteropRuntime | undefined
}

export function createFhirInteropRouter(deps: FhirInteropRouterDeps = {}): Hono {
  const router = new Hono()
  const fhirRuntime = deps.fhir

  router.get('/fhir/R5/metadata', async (context) => {
    try {
      await fhirRuntime?.resolveContext(context.req.raw)
      return context.json(
        createCapabilityStatement({ includeResources: fhirRuntime !== undefined }),
        200,
        { 'Content-Type': 'application/fhir+json' },
      )
    } catch (error) {
      return fhirErrorResponse(context, error)
    }
  })

  if (fhirRuntime === undefined) {
    return router
  }

  router.put('/fhir/R5/:resourceType/:resourceId', (context) => {
    const resourceType = context.req.param('resourceType')
    const diagnostic = isSupportedResourceType(resourceType)
      ? `Direct update of ${resourceType} is not supported; use the owning business command`
      : `Resource type ${resourceType} is not supported`
    return context.json(operationOutcome('not-supported', diagnostic), 405, {
      Allow: 'GET',
      'Content-Type': 'application/fhir+json',
    })
  })

  router.get('/fhir/R5/:resourceType/:resourceId/_history/:versionId', async (context) => {
    try {
      const resourceType = context.req.param('resourceType')
      if (!isSupportedResourceType(resourceType)) {
        throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
      }
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resource = fhirRuntime.repository.vread(
        repositoryContext,
        resourceType,
        context.req.param('resourceId'),
        context.req.param('versionId'),
      )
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
      const resourceType = context.req.param('resourceType')
      if (!isSupportedResourceType(resourceType)) {
        throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
      }
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resources = fhirRuntime.repository.history(
        repositoryContext,
        resourceType,
        context.req.param('resourceId'),
      )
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
      const resourceType = context.req.param('resourceType')
      if (!isSupportedResourceType(resourceType)) {
        throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
      }
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const resource = fhirRuntime.repository.read(
        repositoryContext,
        resourceType,
        context.req.param('resourceId'),
      )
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
      const resourceType = context.req.param('resourceType')
      if (!isSupportedResourceType(resourceType)) {
        throw new FhirRepositoryError('NOT_SUPPORTED', `Resource type ${resourceType} is not supported`)
      }
      const repositoryContext = await fhirRuntime.resolveContext(context.req.raw)
      const url = new URL(context.req.url)
      const page = fhirRuntime.repository.search(repositoryContext, resourceType, url.searchParams)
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
