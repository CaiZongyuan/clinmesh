import {
  exportTrajectoryRequestSchema,
  stagedDraftEditDiffInputSchema,
} from '@clinmesh/contracts/clinical-trajectory'
import { exportPatientRecordRequestSchema } from '@clinmesh/contracts/patient-record'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { ZodError } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { ClinicalDataError } from '../application/clinical-data-service.ts'
import type { ClinicalDataActorContext, ClinicalDataPort } from '../ports.ts'

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function handleClinicalDataError(context: Context, error: unknown) {
  if (error instanceof ClinicalDataError) {
    return context.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
      error.status,
    )
  }
  if (error instanceof IdentityError) {
    return context.json(
      { error: { code: error.code, message: error.message } },
      error.status,
    )
  }
  if (error instanceof SyntaxError) {
    return context.json(
      { error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON 格式。' } },
      400,
    )
  }
  if (error instanceof ZodError) {
    return context.json(
      {
        error: {
          code: 'INVALID_REQUEST',
          message: error.issues
            .slice(0, 3)
            .map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`)
            .join('; '),
        },
      },
      400,
    )
  }
  return context.json(
    {
      error: {
        code: 'CLINICAL_DATA_ERROR',
        message: '临床数据投影服务发生内部错误，请稍后重试。',
      },
    },
    500,
  )
}

function optionalQuery(context: Context, key: string): string | undefined {
  const raw = context.req.query(key)?.trim()
  return raw !== undefined && raw.length > 0 ? raw : undefined
}

export function createClinicalDataRouter(options: {
  readonly identity: IdentityPort
  readonly clinicalData: ClinicalDataPort
}): Hono {
  const router = new Hono()
  const { identity, clinicalData } = options

  async function resolveActor(context: Context): Promise<ClinicalDataActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (!resolved) {
      throw new ClinicalDataError('UNAUTHORIZED', '请先登录后访问临床数据投影服务。', 401)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
      ...(resolved.practitionerId !== undefined ? { practitionerId: resolved.practitionerId } : {}),
      ...(resolved.practitionerRoleId !== undefined ? { practitionerRoleId: resolved.practitionerRoleId } : {}),
    }
  }

  router.post('/api/clinical-data/v1/draft-edits', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = stagedDraftEditDiffInputSchema.parse(await parseJsonBody(context))
      const created = clinicalData.recordStagedDraftEditDiff(actor, body)
      return context.json(created, 201)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  router.get('/api/clinical-data/v1/records', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const result = clinicalData.listPatientRecords(actor, {
        patientId: optionalQuery(context, 'patientId'),
        encounterId: optionalQuery(context, 'encounterId'),
        sourceEpoch: optionalQuery(context, 'sourceEpoch'),
      })
      return context.json(result)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  router.post('/api/clinical-data/v1/records/export', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = exportPatientRecordRequestSchema.parse(await parseJsonBody(context))
      const exported = await clinicalData.exportPatientRecord(actor, body)
      return context.json(exported, 201)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  router.get('/api/clinical-data/v1/records/:exportId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const detail = await clinicalData.inspectPatientRecord(
        actor,
        context.req.param('exportId'),
      )
      return context.json(detail)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  router.get('/api/clinical-data/v1/trajectories', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const result = clinicalData.listTrajectories(actor, {
        runId: optionalQuery(context, 'runId'),
        patientId: optionalQuery(context, 'patientId'),
        encounterId: optionalQuery(context, 'encounterId'),
        sourceEpoch: optionalQuery(context, 'sourceEpoch'),
      })
      return context.json(result)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  router.post('/api/clinical-data/v1/trajectories/export', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = exportTrajectoryRequestSchema.parse(await parseJsonBody(context))
      const exported = await clinicalData.exportTrajectory(actor, body)
      return context.json(exported, 201)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  router.get('/api/clinical-data/v1/trajectories/:exportId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const detail = await clinicalData.inspectTrajectory(
        actor,
        context.req.param('exportId'),
      )
      return context.json(detail)
    } catch (error) {
      return handleClinicalDataError(context, error)
    }
  })

  return router
}
