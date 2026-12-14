import { recordClinicalFactVerificationBodySchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalPromptDismissBodySchema } from '@clinmesh/contracts/clinical-prompt-cards'
import {
  consultationCluesRecordBodySchema,
  diseasePackPreloadDismissBodySchema,
} from '@clinmesh/contracts/consultation-clues'
import {
  diseasePackSlugSchema,
  diseasePackToggleBodySchema,
  diseasePackToolAuthorizeBodySchema,
} from '@clinmesh/contracts/disease-pack'
import {
  adminDiseasePackActivateBodySchema,
  adminDiseasePackExamRunInputSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import {
  confirmIdentityQuarantineMergeBodySchema,
  ingestLocalSourceBatchRequestSchema,
  listIdentityQuarantineQuerySchema,
} from '@clinmesh/contracts/local-source-ingestion'
import { ConceptVocabularyError } from '@clinmesh/core/concept-vocabulary'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { KnowledgeClaimError } from '@clinmesh/core/knowledge-claims'
import { KnowledgePipelineError as CoreKnowledgePipelineError } from '@clinmesh/core/knowledge-pipeline'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
  type ActorContext,
} from '../../../kernel/index.ts'
import { ClinicalQualityError, ClinicalQualityReadError } from '../../cds/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { InpatientError } from '../../inpatient/ports.ts'
import { WorkflowError } from '../../outpatient/ports.ts'
import {
  ClinicalFactLedgerError,
  buildFactQueryFromHttp,
} from '../application/clinical-fact-ledger-service.ts'
import { ClinicalPromptCardError } from '../application/clinical-prompt-card-service.ts'
import { DiseasePackExamGateError } from '../application/disease-pack-exam-service.ts'
import { DiseasePackRuntimeError } from '../application/disease-pack-runtime-service.ts'
import { KnowledgePipelineError } from '../application/knowledge-pipeline-service.ts'
import { KnowledgeSemanticError } from '../application/knowledge-semantic-service.ts'
import { LocalSourceIngestionError } from '../application/local-source-ingestion-service.ts'

export interface CaseSimulationDsapRouterPort {
  readOutpatientClinicalFactLedger(
    context: ActorContext,
    caseId: string,
    filter: ReturnType<typeof buildFactQueryFromHttp>,
  ): unknown
  recordOutpatientClinicalFactVerification(input: {
    context: ActorContext
    caseId: string
    body: z.infer<typeof recordClinicalFactVerificationBodySchema>
    idempotencyKey: string
  }): unknown
  readInpatientClinicalFactLedger(
    context: ActorContext,
    admissionId: string,
    filter: ReturnType<typeof buildFactQueryFromHttp>,
  ): unknown
  recordInpatientClinicalFactVerification(
    context: ActorContext,
    admissionId: string,
    body: z.infer<typeof recordClinicalFactVerificationBodySchema>,
    idempotencyKey: string,
  ): unknown
  ingestLocalBatch(input: {
    context: ActorContext
    body: z.infer<typeof ingestLocalSourceBatchRequestSchema>
    idempotencyKey: string
  }): unknown
  listIdentityQuarantine(
    context: ActorContext,
    query: z.infer<typeof listIdentityQuarantineQuerySchema>,
  ): unknown
  confirmIdentityQuarantineMerge(input: {
    context: ActorContext
    candidateId: string
    body: z.infer<typeof confirmIdentityQuarantineMergeBodySchema>
    idempotencyKey: string
  }): unknown
  listDiseasePackCatalog(context: ActorContext): unknown
  runDiseasePackExamSuite(
    administrator: ActorContext,
    input: z.infer<typeof adminDiseasePackExamRunInputSchema>,
  ): Promise<unknown>
  activateDiseasePackWithGate(
    administrator: ActorContext,
    input: z.infer<typeof adminDiseasePackActivateBodySchema> & { packId: string },
    idempotencyKey: string,
  ): unknown
  readOutpatientDiseasePacks(context: ActorContext, caseId: string): unknown
  recordOutpatientConsultationClues(
    context: ActorContext,
    caseId: string,
    body: z.infer<typeof consultationCluesRecordBodySchema>,
    idempotencyKey: string,
  ): unknown
  dismissOutpatientPreload(
    context: ActorContext,
    caseId: string,
    packId: string,
    body: z.infer<typeof diseasePackPreloadDismissBodySchema>,
    idempotencyKey: string,
  ): unknown
  toggleOutpatientDiseasePack(
    context: ActorContext,
    caseId: string,
    packId: string,
    body: z.infer<typeof diseasePackToggleBodySchema>,
    idempotencyKey: string,
  ): unknown
  readOutpatientDiseasePackTaskReadiness(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ): unknown
  readOutpatientDiseasePackTaskFacts(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ): unknown
  authorizeOutpatientDiseasePackTool(input: {
    context: ActorContext
    caseId: string
    packId: string
    rawBody: z.infer<typeof diseasePackToolAuthorizeBodySchema>
  }): unknown
  readOutpatientDiseasePackKnowledge(
    context: ActorContext,
    caseId: string,
    packId: string,
    query: Record<string, string>,
  ): unknown
  readInpatientDiseasePacks(context: ActorContext, admissionId: string): unknown
  toggleInpatientDiseasePack(
    context: ActorContext,
    admissionId: string,
    packId: string,
    body: z.infer<typeof diseasePackToggleBodySchema>,
    idempotencyKey: string,
  ): unknown
  readInpatientDiseasePackTaskReadiness(
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ): unknown
  readInpatientDiseasePackTaskFacts(
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ): unknown
  authorizeInpatientDiseasePackTool(input: {
    context: ActorContext
    admissionId: string
    packId: string
    rawBody: z.infer<typeof diseasePackToolAuthorizeBodySchema>
  }): unknown
  readInpatientDiseasePackKnowledge(
    context: ActorContext,
    admissionId: string,
    packId: string,
    query: Record<string, string>,
  ): unknown
  readOutpatientClinicalPrompts(
    context: ActorContext,
    caseId: string,
    query: Record<string, string>,
  ): unknown
  dismissOutpatientClinicalPrompt(
    context: ActorContext,
    input: z.infer<typeof clinicalPromptDismissBodySchema> & { cardId: string; caseId: string },
    idempotencyKey: string,
  ): unknown
  readInpatientClinicalPrompts(
    context: ActorContext,
    admissionId: string,
    query: Record<string, string>,
  ): unknown
  dismissInpatientClinicalPrompt(
    context: ActorContext,
    input: z.infer<typeof clinicalPromptDismissBodySchema> & { admissionId: string; cardId: string },
    idempotencyKey: string,
  ): unknown
  readConceptVocabularyCatalog(context: ActorContext, query: Record<string, string>): unknown
  runKnowledgeClaimDraftPipeline(context: ActorContext, rawBody: unknown): unknown
  buildGuidelineDiffReport(context: ActorContext, rawBody: unknown): unknown
  adjudicateGuidelineConflict(context: ActorContext, rawBody: unknown): unknown
  buildConceptMappingImpactReport(context: ActorContext, rawBody: unknown): unknown
  searchGuidelinesWithSynonyms(context: ActorContext, rawBody: unknown): unknown
}

export interface CaseSimulationDsapRouterDeps {
  readonly identity: IdentityPort
  readonly dsap: CaseSimulationDsapRouterPort
}

const verificationRequestBodySchema = z.union([
  z.object({
    input: recordClinicalFactVerificationBodySchema,
  }).strict().transform(body => body.input),
  recordClinicalFactVerificationBodySchema,
])

const confirmQuarantineMergeRequestBodySchema = z.union([
  z.object({
    input: confirmIdentityQuarantineMergeBodySchema,
  }).strict().transform(body => body.input),
  confirmIdentityQuarantineMergeBodySchema,
])

const ingestLocalBatchRequestBodySchema = z.union([
  z.object({
    input: ingestLocalSourceBatchRequestSchema,
  }).strict().transform(body => body.input),
  ingestLocalSourceBatchRequestSchema,
])

const diseasePackToggleRequestBodySchema = z.union([
  z.object({
    input: diseasePackToggleBodySchema,
  }).strict().transform(body => body.input),
  diseasePackToggleBodySchema,
])

const diseasePackToolAuthorizeRequestBodySchema = z.union([
  z.object({
    input: diseasePackToolAuthorizeBodySchema,
  }).strict().transform(body => body.input),
  diseasePackToolAuthorizeBodySchema,
])

function unwrapOfflineBody(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'input' in raw) {
    return z.object({ input: z.unknown() }).strict().parse(raw).input
  }
  return raw
}

function dsapErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage, error)
  }
  if (error instanceof DiseasePackValidationError || error instanceof ConceptVocabularyError) {
    return context.json(apiErrorBody(context, error.code, error.message), 400)
  }
  if (error instanceof KnowledgeClaimError) {
    const status = error.code === 'KNOWLEDGE_SNAPSHOT_NOT_FOUND'
      ? 404
      : error.code === 'KNOWLEDGE_CLINICIAN_REVIEWER_REQUIRED'
        ? 403
        : 400
    return context.json(apiErrorBody(context, error.code, error.message), status)
  }
  if (error instanceof CoreKnowledgePipelineError) {
    const status = error.code === 'CONFLICT_NOT_FOUND'
      ? 404
      : error.code === 'CONFLICT_ALREADY_ADJUDICATED'
        ? 409
        : 400
    return context.json(apiErrorBody(context, error.code, error.message), status)
  }
  if (error instanceof ClinicalQualityError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, error.check),
      error.status,
    )
  }
  if (error instanceof DiseasePackExamGateError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  if (
    error instanceof IdentityError
    || error instanceof ClinicalFactLedgerError
    || error instanceof ClinicalPromptCardError
    || error instanceof LocalSourceIngestionError
    || error instanceof DiseasePackRuntimeError
    || error instanceof KnowledgePipelineError
    || error instanceof KnowledgeSemanticError
    || error instanceof ClinicalQualityReadError
    || error instanceof InpatientError
    || error instanceof WorkflowError
    || error instanceof CommandReceiptNotFoundError
  ) {
    return context.json(apiErrorBody(
      context,
      error.code,
      error.message,
      error instanceof WorkflowError ? error.conflict : undefined,
      error instanceof WorkflowError
        || error instanceof InpatientError
        || error instanceof DiseasePackRuntimeError
        || error instanceof KnowledgePipelineError
        || error instanceof KnowledgeSemanticError
        ? error.reason
        : undefined,
      error instanceof WorkflowError || error instanceof InpatientError ? error.clinicalQuality : undefined,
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

export function createCaseSimulationDsapRouter(deps: CaseSimulationDsapRouterDeps): Hono {
  const router = new Hono()
  const { identity, dsap } = deps
  const resolveActor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  // ── Inpatient DSAP Routes ──────────────────────────────────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical-fact-ledger', async (context) => {
    try {
      const filter = buildFactQueryFromHttp({
        single: context.req.query(),
        multi: key => context.req.queries(key),
      })
      return context.json(dsap.readInpatientClinicalFactLedger(
        await resolveActor(context),
        context.req.param('admissionId'),
        filter,
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/clinical-fact-verifications', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = verificationRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.recordInpatientClinicalFactVerification(
        await resolveActor(context),
        context.req.param('admissionId'),
        body,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs', async (context) => {
    try {
      return context.json(dsap.readInpatientDiseasePacks(
        await resolveActor(context),
        context.req.param('admissionId'),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical-prompts', async (context) => {
    try {
      return context.json(dsap.readInpatientClinicalPrompts(
        await resolveActor(context),
        context.req.param('admissionId'),
        context.req.query(),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/clinical-prompts/:cardId/dismiss', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: clinicalPromptDismissBodySchema }).strict().parse(await context.req.json())
      return context.json(dsap.dismissInpatientClinicalPrompt(
        await resolveActor(context),
        {
          ...body.input,
          admissionId: context.req.param('admissionId'),
          cardId: context.req.param('cardId'),
        },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/toggle', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToggleRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.toggleInpatientDiseasePack(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        body,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tasks/:taskId/readiness', async (context) => {
    try {
      return context.json(dsap.readInpatientDiseasePackTaskReadiness(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tasks/:taskId/facts', async (context) => {
    try {
      return context.json(dsap.readInpatientDiseasePackTaskFacts(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tools/authorize', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToolAuthorizeRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.authorizeInpatientDiseasePackTool({
        context: await resolveActor(context),
        admissionId: context.req.param('admissionId'),
        packId: diseasePackSlugSchema.parse(context.req.param('packId')),
        rawBody: body,
      }))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/knowledge', async (context) => {
    try {
      return context.json(dsap.readInpatientDiseasePackKnowledge(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.query(),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  // ── Catalog, Admin Exam Gate & Offline Knowledge Pipeline ──────────────────

  router.get('/api/his/v1/catalogs/disease-packs', async (context) => {
    try {
      return context.json(dsap.listDiseasePackCatalog(await resolveActor(context)))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/disease-packs/exam/run', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const administrator = await identity.resolveAdministratorActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      const rawText = await context.req.text()
      const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      const parsed = adminDiseasePackExamRunInputSchema.parse(unwrapOfflineBody(rawBody))
      return context.json(await dsap.runDiseasePackExamSuite(administrator, parsed))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/disease-packs/:packId/activate', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const administrator = await identity.resolveAdministratorActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      const packId = diseasePackSlugSchema.parse(context.req.param('packId'))
      const rawText = await context.req.text()
      const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      const body = adminDiseasePackActivateBodySchema.parse(unwrapOfflineBody(rawBody))
      return context.json(dsap.activateDiseasePackWithGate(
        administrator,
        { ...body, packId },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/catalogs/concept-vocabulary', async (context) => {
    try {
      return context.json(dsap.readConceptVocabularyCatalog(
        await resolveActor(context),
        context.req.query(),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/knowledge-claims/draft-pipeline', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(dsap.runKnowledgeClaimDraftPipeline(await resolveActor(context), rawBody))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/guidelines/diff-report', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(dsap.buildGuidelineDiffReport(await resolveActor(context), rawBody))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/guidelines/adjudicate-conflict', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(dsap.adjudicateGuidelineConflict(await resolveActor(context), rawBody))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/concept-mappings/impact-report', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(dsap.buildConceptMappingImpactReport(await resolveActor(context), rawBody))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/guidelines/search', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(dsap.searchGuidelinesWithSynonyms(await resolveActor(context), rawBody))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  // ── Outpatient Fact Ledger, Local Ingestion, Disease Packs & Prompts ───────

  router.get('/api/his/v1/outpatient/cases/:caseId/clinical-fact-ledger', async (context) => {
    try {
      const filter = buildFactQueryFromHttp({
        single: context.req.query(),
        multi: key => context.req.queries(key),
      })
      return context.json(dsap.readOutpatientClinicalFactLedger(
        await resolveActor(context),
        context.req.param('caseId'),
        filter,
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/outpatient/cases/:caseId/clinical-fact-verifications', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = verificationRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.recordOutpatientClinicalFactVerification({
        context: await resolveActor(context),
        caseId: context.req.param('caseId'),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/sim/v1/local-ingestion/batches', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = ingestLocalBatchRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.ingestLocalBatch({
        context: await resolveActor(context),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/identity-quarantine', async (context) => {
    try {
      const query = listIdentityQuarantineQuerySchema.parse(context.req.query())
      return context.json(dsap.listIdentityQuarantine(await resolveActor(context), query))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/identity-quarantine/:candidateId/confirm-merge', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = confirmQuarantineMergeRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.confirmIdentityQuarantineMerge({
        context: await resolveActor(context),
        candidateId: context.req.param('candidateId'),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs', async (context) => {
    try {
      return context.json(dsap.readOutpatientDiseasePacks(
        await resolveActor(context),
        context.req.param('caseId'),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/doctor/cases/:caseId/consultation-clues', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: consultationCluesRecordBodySchema }).strict().parse(await context.req.json())
      return context.json(dsap.recordOutpatientConsultationClues(
        await resolveActor(context), context.req.param('caseId'), body.input, requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/doctor/cases/:caseId/disease-packs/:packId/preload-dismiss', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: diseasePackPreloadDismissBodySchema }).strict().parse(await context.req.json())
      return context.json(dsap.dismissOutpatientPreload(
        await resolveActor(context), context.req.param('caseId'), diseasePackSlugSchema.parse(context.req.param('packId')), body.input, requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/toggle', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToggleRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.toggleOutpatientDiseasePack(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        body,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tasks/:taskId/readiness', async (context) => {
    try {
      return context.json(dsap.readOutpatientDiseasePackTaskReadiness(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tasks/:taskId/facts', async (context) => {
    try {
      return context.json(dsap.readOutpatientDiseasePackTaskFacts(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tools/authorize', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToolAuthorizeRequestBodySchema.parse(await context.req.json())
      return context.json(dsap.authorizeOutpatientDiseasePackTool({
        context: await resolveActor(context),
        caseId: context.req.param('caseId'),
        packId: diseasePackSlugSchema.parse(context.req.param('packId')),
        rawBody: body,
      }))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/knowledge', async (context) => {
    try {
      return context.json(dsap.readOutpatientDiseasePackKnowledge(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.query(),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/doctor/cases/:caseId/clinical-prompts', async (context) => {
    try {
      return context.json(dsap.readOutpatientClinicalPrompts(
        await resolveActor(context),
        context.req.param('caseId'),
        context.req.query(),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/doctor/cases/:caseId/clinical-prompts/:cardId/dismiss', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: clinicalPromptDismissBodySchema }).strict().parse(await context.req.json())
      return context.json(dsap.dismissOutpatientClinicalPrompt(
        await resolveActor(context),
        {
          ...body.input,
          cardId: context.req.param('cardId'),
          caseId: context.req.param('caseId'),
        },
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return dsapErrorResponse(context, error)
    }
  })

  return router
}
