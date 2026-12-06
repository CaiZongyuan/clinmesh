import {
  approveSkillRegressionPatchRequestSchema,
  createClinicalBenchmarkRunRequestSchema,
  createSkillRegressionPatchRequestSchema,
  runSkillRegressionExamRequestSchema,
} from '@clinmesh/contracts/clinical-benchmark'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import type { ClinicalBenchmarkService } from '../application/clinical-benchmark-service.ts'
import { ClinicalBenchmarkError } from '../domain/errors.ts'

export interface ClinicalBenchmarkRouterDeps {
  readonly benchmarks: ClinicalBenchmarkService
  readonly identity: IdentityPort
}

const idParamSchema = z.string().trim().min(1).max(128)

async function readOptionalJsonBody(context: Context): Promise<unknown> {
  const rawText = await context.req.text()
  if (rawText.trim().length === 0) return {}
  return JSON.parse(rawText)
}

function clinicalBenchmarkErrorResponse(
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
  if (error instanceof ClinicalBenchmarkError) {
    return context.json(
      apiErrorBody(
        context,
        error.code,
        error.message,
        undefined,
        undefined,
        undefined,
        error.details,
      ),
      error.status,
    )
  }
  return context.json(
    apiErrorBody(context, 'INTERNAL_ERROR', 'The clinical benchmark request could not be completed'),
    500,
  )
}

export function createClinicalBenchmarkRouter(deps: ClinicalBenchmarkRouterDeps): Hono {
  const router = new Hono()
  const { benchmarks, identity } = deps

  const resolveActor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  router.get('/api/sim/v1/benchmarks/runs', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      return context.json(benchmarks.listRuns(actor))
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/benchmarks/runs', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createClinicalBenchmarkRunRequestSchema.parse(await context.req.json())
      return context.json(benchmarks.runBenchmark(actor, body), 201)
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error, 'The clinical benchmark run request is invalid')
    }
  })

  router.get('/api/sim/v1/benchmarks/runs/:runId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const runId = idParamSchema.parse(context.req.param('runId'))
      return context.json(benchmarks.getRun(actor, runId))
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/benchmarks/patches', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      return context.json(benchmarks.listPatches(actor))
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/benchmarks/patches', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createSkillRegressionPatchRequestSchema.parse(await context.req.json())
      return context.json(benchmarks.createPatch(actor, body), 201)
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error, 'The skill regression patch request is invalid')
    }
  })

  router.post('/api/sim/v1/benchmarks/patches/:patchId/regression-exam', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const patchId = idParamSchema.parse(context.req.param('patchId'))
      const body = runSkillRegressionExamRequestSchema.parse(await readOptionalJsonBody(context))
      return context.json(benchmarks.runRegressionExam(actor, patchId, body))
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error, 'The skill regression exam request is invalid')
    }
  })

  router.post('/api/sim/v1/benchmarks/patches/:patchId/approve', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const patchId = idParamSchema.parse(context.req.param('patchId'))
      const body = approveSkillRegressionPatchRequestSchema.parse(await context.req.json())
      return context.json(benchmarks.approvePatch(actor, patchId, body))
    } catch (error) {
      return clinicalBenchmarkErrorResponse(context, error, 'The skill patch approval request is invalid')
    }
  })

  return router
}
