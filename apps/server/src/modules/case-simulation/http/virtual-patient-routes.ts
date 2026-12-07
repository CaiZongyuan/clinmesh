import {
  createVirtualPatientRequestSchema,
  draftAssistRequestSchema,
  exportCasePackRequestSchema,
  exportVirtualPatientRecordRequestSchema,
  listVirtualPatientsQuerySchema,
  localizePreviewRequestSchema,
  updateVirtualPatientRequestSchema,
  validatePersonaRequestSchema,
} from '@clinmesh/contracts/virtual-patient'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  ExpectedVersionConflictError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import type { VirtualPatientService } from '../application/virtual-patient-service.ts'
import { VirtualPatientError } from '../domain/errors.ts'

export interface VirtualPatientRouterDeps {
  readonly identity: IdentityPort
  readonly virtualPatients: VirtualPatientService
}

const idParamSchema = z.string().trim().min(1).max(128)

function virtualPatientErrorResponse(context: Context, error: unknown, invalidInputMessage?: string) {
  if (error instanceof z.ZodError) {
    const missingAttestation = error.issues.some(issue => issue.path.includes('deidentificationAttestationRef'))
    if (missingAttestation) {
      return context.json(
        apiErrorBody(
          context,
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '去标识化真实病例骨架必须提供 deidentificationAttestationRef',
        ),
        400,
      )
    }
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof SyntaxError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof IdentityError || error instanceof VirtualPatientError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (
    error instanceof CommandConflictError
    || error instanceof ExpectedVersionConflictError
    || error instanceof WorkspaceContextError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

async function readOptionalJsonBody(context: Context): Promise<unknown> {
  const rawText = await context.req.text()
  if (rawText.trim().length === 0) return {}
  return JSON.parse(rawText)
}

export function createVirtualPatientRouter(deps: VirtualPatientRouterDeps): Hono {
  const router = new Hono()
  const { identity, virtualPatients } = deps

  const resolveActor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  router.get('/api/sim/v1/virtual-patients', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const query = listVirtualPatientsQuerySchema.parse(context.req.query())
      return context.json(virtualPatients.list(actor, {
        ...(query.origin !== undefined ? { origin: query.origin } : {}),
        ...(query.specialty !== undefined ? { specialty: query.specialty } : {}),
        ...(query.readiness !== undefined ? { readiness: query.readiness } : {}),
        ...(query.minCoverage !== undefined ? { minCoverage: query.minCoverage } : {}),
        ...(query.maxCoverage !== undefined ? { maxCoverage: query.maxCoverage } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      }))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'Invalid virtual patient query parameters')
    }
  })

  router.post('/api/sim/v1/virtual-patients', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createVirtualPatientRequestSchema.parse(await context.req.json())
      return context.json(virtualPatients.create(actor, body), 201)
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The Virtual Patient creation request is invalid')
    }
  })

  router.post('/api/sim/v1/virtual-patients/bootstrap-starters', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      return context.json(virtualPatients.bootstrapStarterCases(actor), 201)
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'Failed to bootstrap starter virtual patients')
    }
  })

  router.post('/api/sim/v1/virtual-patients/localize-preview', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = localizePreviewRequestSchema.parse(await context.req.json())
      return context.json(virtualPatients.localizePreview(actor, body))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The CN localization preview request is invalid')
    }
  })

  router.post('/api/sim/v1/virtual-patients/draft-assist', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = draftAssistRequestSchema.parse(await context.req.json())
      return context.json(virtualPatients.draftAssist(actor, body))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The Data Agent draft-assist request is invalid')
    }
  })

  router.get('/api/sim/v1/virtual-patients/:id', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      return context.json(virtualPatients.get(actor, id))
    } catch (error) {
      return virtualPatientErrorResponse(context, error)
    }
  })

  router.put('/api/sim/v1/virtual-patients/:id', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      const body = updateVirtualPatientRequestSchema.parse(await context.req.json())
      return context.json(virtualPatients.update(actor, id, body))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The Virtual Patient update request is invalid')
    }
  })

  router.delete('/api/sim/v1/virtual-patients/:id', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      return context.json(virtualPatients.delete(actor, id))
    } catch (error) {
      return virtualPatientErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/virtual-patients/:id/validate-persona', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      const body = validatePersonaRequestSchema.parse(await readOptionalJsonBody(context))
      return context.json(virtualPatients.validatePersona(actor, id, body))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The Patient Persona validation request is invalid')
    }
  })

  router.post('/api/sim/v1/virtual-patients/:id/compile', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      return context.json(virtualPatients.compile(actor, id))
    } catch (error) {
      return virtualPatientErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/virtual-patients/:id/materialize', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      const rawKey = context.req.header('idempotency-key')
      const idempotencyKey = rawKey !== undefined && rawKey.trim().length > 0
        ? z.string().min(8).max(128).parse(rawKey)
        : undefined
      return context.json(await virtualPatients.materialize(actor, id, idempotencyKey))
    } catch (error) {
      return virtualPatientErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/virtual-patients/:id/export-case-pack', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      const body = exportCasePackRequestSchema.parse(await readOptionalJsonBody(context))
      return context.json(await virtualPatients.exportCasePack(actor, id, body))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The Case Pack export request is invalid')
    }
  })

  router.post('/api/sim/v1/virtual-patients/:id/export-patient-record', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = idParamSchema.parse(context.req.param('id'))
      const body = exportVirtualPatientRecordRequestSchema.parse(await readOptionalJsonBody(context))
      return context.json(await virtualPatients.exportPatientRecordSnapshot(actor, id, body))
    } catch (error) {
      return virtualPatientErrorResponse(context, error, 'The Patient Record Snapshot export request is invalid')
    }
  })

  return router
}
