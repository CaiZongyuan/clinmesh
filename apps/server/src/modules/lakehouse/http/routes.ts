import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import {
  LakehouseModuleError,
  lakehouseFhirToGoldenCaseRequestSchema,
  lakehouseQueryBodySchema,
  lakehouseQueryParamsSchema,
  lakehouseTableNameParamSchema,
} from '../domain/schemas.ts'
import type { LakehousePort } from '../ports.ts'

async function requireAdministrator(identity: IdentityPort, context: Context) {
  const actor = await identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )
  if (actor.roleCode !== 'administrator') {
    throw new LakehouseModuleError(
      'ROLE_NOT_ALLOWED',
      'Only an administrator can access analytical lakehouse endpoints',
      403,
    )
  }
  return actor
}

function lakehouseErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage, error)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof LakehouseModuleError) {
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

export interface LakehouseRouterDeps {
  readonly identity: IdentityPort
  readonly lakehouse: LakehousePort
}

export function createLakehouseRouter(deps: LakehouseRouterDeps): Hono {
  const router = new Hono()
  const { identity, lakehouse } = deps

  router.get('/api/data/v1/lakehouse/status', async (context) => {
    try {
      await requireAdministrator(identity, context)
      return context.json(await lakehouse.getStatus())
    } catch (error) {
      return lakehouseErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/lakehouse/tables', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const items = lakehouse.listTables()
      return context.json({ items, total: items.length })
    } catch (error) {
      return lakehouseErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/lakehouse/tables/:tableName/snapshots', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const tableName = lakehouseTableNameParamSchema.parse(context.req.param('tableName'))
      const items = lakehouse.listSnapshots(tableName)
      return context.json({ tableName, items, total: items.length })
    } catch (error) {
      return lakehouseErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/lakehouse/tables/:tableName/query', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const tableName = lakehouseTableNameParamSchema.parse(context.req.param('tableName'))
      const params = lakehouseQueryParamsSchema.parse(context.req.query())
      return context.json(await lakehouse.queryTable(tableName, params))
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The lakehouse table query parameters are invalid')
    }
  })

  router.post('/api/data/v1/lakehouse/tables/:tableName/query', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const tableName = lakehouseTableNameParamSchema.parse(context.req.param('tableName'))
      const body = lakehouseQueryBodySchema.parse(await context.req.json())
      return context.json(await lakehouse.queryTable(tableName, body))
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The lakehouse table query payload is invalid')
    }
  })

  router.post('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = lakehouseFhirToGoldenCaseRequestSchema.parse(await context.req.json())
      return context.json(await lakehouse.runFhirToGoldenCasePipeline(body), 201)
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The FHIR-to-Golden-Case pipeline payload is invalid')
    }
  })

  return router
}
