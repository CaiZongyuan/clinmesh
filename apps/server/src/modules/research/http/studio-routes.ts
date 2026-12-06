import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  checkStudyFeasibilityRequestSchema,
  createResearchExperimentRequestSchema,
  createResearchProjectRequestSchema,
  registerResearchModelRequestSchema,
  researchModelRegistryStatusSchema,
  updateResearchProjectRequestSchema,
  verifyAndBundleExperimentRequestSchema,
} from '@clinmesh/contracts/research-studio'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { IdentityPort } from '../../identity/ports.ts'
import type { ResearchActorContext, ResearchPort } from '../ports.ts'

const listModelsQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  status: researchModelRegistryStatusSchema.optional(),
})

function nonEmptyQueryParam(context: Context, key: string): string | undefined {
  const val = context.req.query(key)
  return val !== undefined && val.length > 0 ? val : undefined
}

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

export function registerResearchStudioRoutes(options: {
  readonly router: Hono
  readonly identity: IdentityPort
  readonly research: ResearchPort
  readonly resolveActor: (context: Context) => Promise<ResearchActorContext>
  readonly handleError: (context: Context, error: unknown) => Response
}): void {
  const { router, identity, research, resolveActor, handleError } = options

  // ── Projects ──────────────────────────────────────────────────────────────

  router.get('/api/research/v1/projects', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const projects = research.listProjects(actor)
      return context.json({
        projects,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/projects', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createResearchProjectRequestSchema.parse(await parseJsonBody(context))
      const project = research.createProject(actor, body)
      return context.json(project, 201)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/research/v1/projects/:projectId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const detail = research.getProjectDetail(actor, context.req.param('projectId'))
      return context.json(detail)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.patch('/api/research/v1/projects/:projectId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateResearchProjectRequestSchema.parse(await parseJsonBody(context))
      const updated = research.updateProject(actor, context.req.param('projectId'), body)
      return context.json(updated)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.delete('/api/research/v1/projects/:projectId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const deleted = research.deleteProject(actor, context.req.param('projectId'))
      return context.json(deleted)
    } catch (error) {
      return handleError(context, error)
    }
  })

  // ── Feasibility ───────────────────────────────────────────────────────────

  router.post('/api/research/v1/projects/:projectId/feasibility', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = checkStudyFeasibilityRequestSchema.parse(await parseJsonBody(context))
      const report = await research.checkProjectFeasibility(actor, context.req.param('projectId'), body)
      return context.json(report)
    } catch (error) {
      return handleError(context, error)
    }
  })

  // ── Experiments & Two-Layer Independent Verifier + Research Bundle ────────

  router.get('/api/research/v1/projects/:projectId/experiments', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const experiments = research.listExperiments(actor, context.req.param('projectId'))
      return context.json({
        experiments,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/projects/:projectId/experiments', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createResearchExperimentRequestSchema.parse(await parseJsonBody(context))
      const created = research.createExperiment(actor, context.req.param('projectId'), body)
      return context.json(created, 201)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/research/v1/experiments/:experimentId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const experiment = research.getExperiment(actor, context.req.param('experimentId'))
      return context.json(experiment)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/experiments/:experimentId/verify-and-bundle', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = verifyAndBundleExperimentRequestSchema.parse(await parseJsonBody(context))
      const result = await research.verifyAndBundleExperiment(
        actor,
        context.req.param('experimentId'),
        body,
      )
      return context.json(result)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/research/v1/experiments/:experimentId/bundle', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const archive = await research.getExperimentBundle(actor, context.req.param('experimentId'))
      return context.json(archive)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/experiments/:experimentId/handoff/app-draft', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const handoff = await research.handoffAppDraft(actor, context.req.param('experimentId'))
      return context.json(handoff)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/experiments/:experimentId/handoff/open-artifact', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const handoff = await research.handoffOpenArtifact(actor, context.req.param('experimentId'))
      return context.json(handoff)
    } catch (error) {
      return handleError(context, error)
    }
  })

  // ── Experimental Model Registry ───────────────────────────────────────────

  router.get('/api/research/v1/models', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const query = listModelsQuerySchema.parse({
        projectId: nonEmptyQueryParam(context, 'projectId'),
        status: nonEmptyQueryParam(context, 'status'),
      })
      const models = research.listModels(actor, query)
      return context.json({
        models,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/models', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = registerResearchModelRequestSchema.parse(await parseJsonBody(context))
      const model = research.registerModel(actor, body)
      return context.json(model, 201)
    } catch (error) {
      return handleError(context, error)
    }
  })
}
