import { resetScenarioRequestSchema } from '@clinmesh/contracts/his'
import { syntheticCaseRegistrationListInputSchema } from '@clinmesh/contracts/his-operations'
import { prepareImagingCasesRequestSchema } from '@clinmesh/contracts/imaging'
import { advanceVirtualTimeInputSchema } from '@clinmesh/contracts/inpatient'
import {
  authoredCasePackPrepareRequestSchema,
  goldenCasePackEndRequestSchema,
  goldenCasePackPrepareRequestSchema,
  coronarySelectionSchema,
  inpatientMonitoringDemoPrepareRequestSchema,
  pciCaseSourcePrepareRequestSchema,
  startSyntheticInpatientCaseRequestSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import { preparePathologyCasesRequestSchema } from '@clinmesh/contracts/pathology'
import {
  createPatientPersonaRevisionFromEditRequestSchema,
  selectPatientPersonaRevisionRequestSchema,
  startSyntheticCaseRequestSchema,
  updateSyntheticPatientProfileRequestSchema,
} from '@clinmesh/contracts/scenario'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { RegistrationNumberError } from '../../../infrastructure/sqlite/registration-numbering.ts'
import {
  CommandConflictError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { DataGovernanceError } from '../../data-governance/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { InpatientError } from '../../inpatient/ports.ts'
import { WorkflowError } from '../../outpatient/ports.ts'
import { materializeCasePackRequestSchema } from '../application/case-pack-materializer-service.ts'
import { isChestCt3dGoldenCase } from '../domain/coronary-golden-cases.ts'
import {
  AuthoredCasePackError,
  ImagingPreparationError,
  PathologyPreparationError,
  PatientPersonaError,
  PciCaseSourceError,
  ScenarioDataError,
  ScenarioError,
  SyntheticCaseVisitError,
} from '../domain/errors.ts'
import type { CaseSimulationPort } from '../ports.ts'

export interface CaseSimulationRouterDeps {
  readonly caseSimulation: CaseSimulationPort
  readonly identity: IdentityPort
}

function caseSimulationErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (
    error instanceof IdentityError
    || error instanceof DataGovernanceError
    || error instanceof ScenarioError
    || error instanceof ScenarioDataError
    || error instanceof AuthoredCasePackError
    || error instanceof PciCaseSourceError
    || error instanceof PatientPersonaError
    || error instanceof ImagingPreparationError
    || error instanceof PathologyPreparationError
    || error instanceof SyntheticCaseVisitError
    || error instanceof InpatientError
    || error instanceof WorkflowError
    || error instanceof RegistrationNumberError
  ) {
    return context.json(apiErrorBody(
      context,
      error.code,
      error.message,
      error instanceof WorkflowError ? error.conflict : undefined,
      error instanceof WorkflowError || error instanceof InpatientError ? error.reason : undefined,
      error instanceof WorkflowError || error instanceof InpatientError ? error.clinicalQuality : undefined,
      error instanceof AuthoredCasePackError ? error.details : undefined,
    ), error.status)
  }
  if (
    error instanceof CommandConflictError
    || error instanceof ExpectedVersionConflictError
    || error instanceof FhirRepositoryError
    || error instanceof WorkspaceContextError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export function createCaseSimulationRouter(deps: CaseSimulationRouterDeps): Hono {
  const router = new Hono()
  const { caseSimulation, identity } = deps
  const resolveActor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Scenario Lifecycle & Virtual Time (/api/sim/v1/scenario*) ───────────────

  router.get('/api/sim/v1/scenario-runs/current', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(caseSimulation.currentScenario(session.actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/scenario-runs/:scenarioRunId/actions/reset', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const request = resetScenarioRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(caseSimulation.resetScenario({
        clearPatientLibrary: request.clearPatientLibrary,
        context: session.actor,
        idempotencyKey,
        scenarioRunId: context.req.param('scenarioRunId'),
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/scenario-runs/:scenarioRunId/actions/advance-time', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const bound = await resolveActor(context)
      if (bound.scenarioRunId !== context.req.param('scenarioRunId')) {
        throw new InpatientError('SCENARIO_RUN_MISMATCH', '场景轮次已变化')
      }
      const body = z.object({ input: advanceVirtualTimeInputSchema }).strict().parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      return context.json(caseSimulation.advanceVirtualTime(bound, body.input, idempotencyKey))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/scenarios/actions/install', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const input = z.object({
        kind: z.enum(['candidate', 'density']),
      }).parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(caseSimulation.installScenario({
        context: session.actor,
        idempotencyKey,
        kind: input.kind,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The Scenario installation request is invalid')
    }
  })

  // ── Authored Case Pack, PCI Source, Synthetic Patients & Case Truth ─────────

  router.post('/api/sim/v1/synthetic-cases/pci/prepare', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = pciCaseSourcePrepareRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      return context.json(caseSimulation.preparePciCaseSource(actor, body.input, idempotencyKey))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/authored-pack', async (context) => {
    try {
      const actor = await resolveActor(context)
      context.header('cache-control', 'private, no-store')
      return context.json(caseSimulation.readAuthoredCasePack(actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/synthetic-cases/authored-pack/prepare', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = authoredCasePackPrepareRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      return context.json(caseSimulation.prepareAuthoredCasePack(actor, body.input, idempotencyKey))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = inpatientMonitoringDemoPrepareRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      if (!caseSimulation.prepareInpatientMonitoringDemo) return invalidInputResponse(context)
      return context.json(await caseSimulation.prepareInpatientMonitoringDemo(actor, body.input, idempotencyKey))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/golden-pack', async (context) => {
    try {
      const actor = await resolveActor(context)
      context.header('cache-control', 'private, no-store')
      const query = context.req.query()
      return context.json(caseSimulation.readGoldenCasePack(actor, Object.keys(query).length ? coronarySelectionSchema.parse(query) : undefined))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/golden-pack/unfinished', async (context) => {
    try {
      const actor = await resolveActor(context)
      context.header('cache-control', 'private, no-store')
      if (!caseSimulation.unfinishedGoldenCases) return invalidInputResponse(context)
      return context.json(caseSimulation.unfinishedGoldenCases(actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/golden-pack/active', async (context) => {
    try {
      const actor = await resolveActor(context)
      context.header('cache-control', 'private, no-store')
      if (!caseSimulation.activeGoldenCases) return invalidInputResponse(context)
      return context.json(caseSimulation.activeGoldenCases(actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/golden-pack/archived', async (context) => {
    try {
      const actor = await resolveActor(context)
      context.header('cache-control', 'private, no-store')
      if (!caseSimulation.archivedGoldenCases) return invalidInputResponse(context)
      return context.json(caseSimulation.archivedGoldenCases(actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/synthetic-cases/golden-pack/end', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const { input } = goldenCasePackEndRequestSchema.parse(await context.req.json())
      const key = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      if (!caseSimulation.endGoldenCase) return invalidInputResponse(context)
      return context.json(caseSimulation.endGoldenCase(actor, input.selection, input.expectedEpoch, key, {
        archiveOtherCaseIds: input.archiveOtherCaseIds,
        confirmPending: input.confirmPending,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/synthetic-cases/golden-pack/prepare', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = goldenCasePackPrepareRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      const result = await caseSimulation.prepareGoldenCasePack(actor, body.input, idempotencyKey)
      const caseId = result.data.cases[0]?.case?.caseId
      const effectivePrevisitMode = body.input.selection?.previsitMode ?? body.input.selection?.participation
      if (caseId && !isChestCt3dGoldenCase(body.input.selection?.draftId) && effectivePrevisitMode === 'ai' && caseSimulation.waitForPrevisit) {
        // Bound synchronous wait well below the 30s browser request timeout so multi-turn real-LLM previsit
        // never times out the HTTP response; remaining rounds continue asynchronously in the background.
        let waitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            caseSimulation.waitForPrevisit(caseId),
            new Promise<void>((resolve) => {
              waitTimer = setTimeout(resolve, 10_000)
              waitTimer.unref?.()
            }),
          ])
        } finally {
          if (waitTimer !== undefined) clearTimeout(waitTimer)
        }
      }
      context.header('cache-control', 'private, no-store')
      return context.json(result)
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/case-packs/materialize', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      if (actor.roleCode !== 'administrator') {
        throw new AuthoredCasePackError(
          'ROLE_NOT_ALLOWED',
          '只有管理员可以从已拉取的 Case Pack 物化病例',
          403,
        )
      }
      const body = materializeCasePackRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      return context.json(await caseSimulation.materializeCasePack({
        context: actor,
        request: body,
        idempotencyKey,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The Case Pack materialization request is invalid')
    }
  })

  router.get('/api/sim/v1/synthetic-patients', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        search: z.string().trim().min(1).max(120).optional(),
      }).parse(context.req.query())
      return context.json(caseSimulation.listSyntheticPatients(session.actor, {
        page: query.page,
        pageSize: query.pageSize,
        ...(query.search === undefined ? {} : { search: query.search }),
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/admin/synthetic-cases/:caseId/truth', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const caseId = z.string().min(1).max(128).parse(context.req.param('caseId'))
      return context.json(caseSimulation.getAdministratorCaseTruth(session.actor, caseId))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/:caseId/history/detail', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const query = z.object({
        sourceReference: z.string().min(1).max(512),
      }).parse(context.req.query())
      return context.json(caseSimulation.getSyntheticCaseHistoryDetail(
        session.actor,
        context.req.param('caseId'),
        query.sourceReference,
      ))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/:caseId/history', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(20).default(20),
      }).parse(context.req.query())
      return context.json(caseSimulation.listSyntheticCaseHistory(session.actor, {
        caseId: context.req.param('caseId'),
        page: query.page,
        pageSize: query.pageSize,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-cases/:caseId', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(caseSimulation.getSyntheticCase(
        session.actor,
        context.req.param('caseId'),
      ))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/synthetic-patients/:profileId', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(caseSimulation.getSyntheticPatient(
        session.actor,
        context.req.param('profileId'),
      ))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.put('/api/sim/v1/synthetic-patients/:profileId', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = updateSyntheticPatientProfileRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(caseSimulation.updateSyntheticPatient({
        context: session.actor,
        expectedRevision: body.expectedRevision,
        idempotencyKey,
        identity: body.input,
        profileId: context.req.param('profileId'),
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The Synthetic Patient Profile update is invalid')
    }
  })

  // ── Admin-Only Imaging & Pathology Preparations ─────────────────────────────
  // 影像/病理准备与覆盖清单只面向管理员：不进入 Operation Catalog、CLI、Page Context 或 Agent Tools。

  router.post('/api/sim/v1/admin/imaging-preparations', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = prepareImagingCasesRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(await caseSimulation.prepareImagingBatch({
        caseIds: body.input.caseIds,
        context: session.actor,
        idempotencyKey,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The imaging preparation request is invalid')
    }
  })

  router.get('/api/sim/v1/admin/imaging-coverage', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(await caseSimulation.imagingCoverage(session.actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/admin/synthetic-cases/:caseId/imaging-preparation', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const caseId = z.string().min(1).max(128).parse(context.req.param('caseId'))
      return context.json(caseSimulation.getImagingCasePreparation(session.actor, caseId))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/admin/pathology-preparations', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = preparePathologyCasesRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(await caseSimulation.preparePathologyBatch({
        caseIds: body.input.caseIds,
        context: session.actor,
        idempotencyKey,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The pathology preparation request is invalid')
    }
  })

  router.get('/api/sim/v1/admin/pathology-coverage', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(await caseSimulation.pathologyCoverage(session.actor))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.get('/api/sim/v1/admin/synthetic-cases/:caseId/pathology-preparation', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const caseId = z.string().min(1).max(128).parse(context.req.param('caseId'))
      return context.json(caseSimulation.getPathologyCasePreparation(session.actor, caseId))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  // ── Patient Persona Revisions ───────────────────────────────────────────────

  router.get('/api/sim/v1/synthetic-cases/:caseId/patient-persona-revisions', async (context) => {
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(caseSimulation.listPersonaRevisions(
        session.actor,
        context.req.param('caseId'),
      ))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/synthetic-cases/:caseId/patient-persona-revisions', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = createPatientPersonaRevisionFromEditRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(caseSimulation.createPersonaRevisionFromEdit({
        caseId: context.req.param('caseId'),
        content: body.input.content,
        context: session.actor,
        forceDiagnosisLeakOverride: body.input.forceDiagnosisLeakOverride ?? false,
        idempotencyKey,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The Patient Persona edit is invalid')
    }
  })

  router.put('/api/sim/v1/synthetic-cases/:caseId/patient-persona-revisions/active', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = selectPatientPersonaRevisionRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      return context.json(caseSimulation.selectPersonaRevision({
        personaRevision: body.personaRevision,
        caseId: context.req.param('caseId'),
        context: session.actor,
        expectedCaseRevision: body.expectedCaseRevision,
        idempotencyKey,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The Patient Persona revision selection is invalid')
    }
  })

  // ── L3 Synthetic-Case HIS Registration & Start-Visit Routes ─────────────────

  router.get('/api/his/v1/registration/synthetic-cases', async (context) => {
    try {
      const actor = await resolveActor(context)
      const query = syntheticCaseRegistrationListInputSchema.parse(context.req.query())
      return context.json(caseSimulation.listReadyForRegistration({
        context: actor,
        page: query.page,
        pageSize: query.pageSize,
        ...(query.search === undefined ? {} : { search: query.search }),
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/synthetic-cases/:caseId/actions/start-outpatient-visit', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const request = startSyntheticCaseRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      const result = caseSimulation.startOutpatientVisit({
        caseId: context.req.param('caseId'),
        context: actor,
        idempotencyKey,
        request,
      })
      await caseSimulation.waitForPrevisit?.(context.req.param('caseId'))
      return context.json(result)
    } catch (error) {
      return caseSimulationErrorResponse(context, error, 'The Synthetic Case visit request is invalid')
    }
  })

  router.post('/api/his/v1/synthetic-cases/:caseId/actions/start-inpatient-visit', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const request = startSyntheticInpatientCaseRequestSchema.parse(await context.req.json())
      const idempotencyKey = z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
      return context.json(caseSimulation.startInpatientVisit({
        caseId: context.req.param('caseId'),
        context: actor,
        idempotencyKey,
        request,
      }))
    } catch (error) {
      return caseSimulationErrorResponse(context, error)
    }
  })

  return router
}
