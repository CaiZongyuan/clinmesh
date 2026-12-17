import type { PatientPackBindingService } from '../application/patient-pack-binding-service.ts'
import { exitImpactInputSchema, exitPatientPackBindingBodySchema, subjectPackKeySchema, subjectPackWriteBodySchema, confirmPatientPackBindingBodySchema, readPatientPackBindingsInputSchema } from '@clinmesh/contracts/patient-pack-binding'
import type { DiseasePackInstallService } from '../application/disease-pack-install-service.ts'
import { patientClinicalFactVerificationInputSchema } from '@clinmesh/contracts/clinical-reported-fact'
import {
  patientClinicalFactSubjectKindSchema,
  recordClinicalFactVerificationBodySchema,
} from '@clinmesh/contracts/clinical-fact-ledger'
import {
  ingestExternalReportInputSchema,
  listClinicalFindingLinksQuerySchema,
  listExternalReportReceiptsQuerySchema,
  recordClinicalFindingLinkBodySchema,
  revokeClinicalFindingLinkBodySchema,
} from '@clinmesh/contracts/external-reports'
import {
  diseasePackCatalogQuerySchema,
  diseasePackRuntimeBundleSchema,
  adminDiseasePackEnableBodySchema,
  adminDiseasePackDisableBodySchema,
  diseasePackSlugSchema,
  diseasePackToggleBodySchema,
  diseasePackToolAuthorizeBodySchema,
} from '@clinmesh/contracts/disease-pack'
import {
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
  demoProfileCapabilityErrorResponse,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  DemoProfileCapabilityError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
  assertDemoProfileCapabilityAllowed,
  isDemoProfileCapabilityDisabled,
  type DemoProfileId,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { buildFactQueryFromHttp } from '../application/clinical-fact-ledger-service.ts'
import {
  ClinicalFactLedgerError,
  ClinicalFindingLinkError,
  DiseasePackRuntimeError,
  ExternalReportIdempotencyConflictError,
  ExternalReportIngestionError,
  ExternalReportPatientUnmatchedError,
  KnowledgePipelineError,
  KnowledgeSemanticError,
  LocalSourceIngestionError,
} from '../domain/errors.ts'
import type { DiseasePackTrustStore } from '../infra/disease-pack-trust.ts'
import type { ClinicalEvidenceRouterPort } from '../ports.ts'

export interface ClinicalEvidenceRouterDeps {
  readonly patientPackBindings?: PatientPackBindingService | undefined
  readonly packInstall?: DiseasePackInstallService | undefined
  readonly diseasePackTrustStore?: DiseasePackTrustStore | undefined
  readonly demoProfile?: DemoProfileId | undefined
  readonly identity: IdentityPort
  readonly clinicalEvidence: ClinicalEvidenceRouterPort
}

type HttpErrorStatus = 400 | 403 | 404 | 409 | 422 | 503

interface CodedHttpError extends Error {
  readonly check?: unknown
  readonly clinicalQuality?: unknown
  readonly code: string
  readonly conflict?: unknown
  readonly reason?: string
  readonly status: HttpErrorStatus
}

function isCodedHttpError(error: unknown): error is CodedHttpError {
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<CodedHttpError>
  return (
    typeof candidate.code === 'string'
    && (
      candidate.status === 400
      || candidate.status === 403
      || candidate.status === 404
      || candidate.status === 409
      || candidate.status === 422
      || candidate.status === 503
    )
  )
}

function parseOptionalBooleanQuery(raw: string | undefined, paramName: string): boolean | undefined {
  if (raw === undefined) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1') return true
  if (normalized === 'false' || normalized === '0') return false
  throw new ClinicalFactLedgerError('INVALID_INPUT', `Invalid ${paramName} boolean value`, 400)
}

function parseOptionalIntQuery(raw: string | undefined, paramName: string): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new ClinicalFactLedgerError('INVALID_INPUT', `Invalid ${paramName} integer value`, 400)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) {
    throw new ClinicalFactLedgerError('INVALID_INPUT', `Invalid ${paramName} integer value`, 400)
  }
  return parsed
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

const ingestExternalReportRequestBodySchema = z.union([
  z.object({
    input: ingestExternalReportInputSchema,
  }).strict().transform(body => body.input),
  ingestExternalReportInputSchema,
])

const recordClinicalFindingLinkRequestBodySchema = z.union([
  z.object({
    input: recordClinicalFindingLinkBodySchema,
  }).strict().transform(body => body.input),
  recordClinicalFindingLinkBodySchema,
])

const revokeClinicalFindingLinkRequestBodySchema = z.union([
  z.object({
    input: revokeClinicalFindingLinkBodySchema,
  }).strict().transform(body => body.input),
  revokeClinicalFindingLinkBodySchema,
])

function unwrapOfflineBody(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'input' in raw) {
    return z.object({ input: z.unknown() }).strict().parse(raw).input
  }
  return raw
}

function clinicalEvidenceErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof DemoProfileCapabilityError) {
    return demoProfileCapabilityErrorResponse(context, error)
  }
  if (error instanceof DiseasePackValidationError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof ConceptVocabularyError) {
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
  if (
    error instanceof ExternalReportIdempotencyConflictError
    || error instanceof ExternalReportPatientUnmatchedError
  ) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  if (
    error instanceof IdentityError
    || error instanceof ClinicalFactLedgerError
    || error instanceof ClinicalFindingLinkError
    || error instanceof ExternalReportIngestionError
    || error instanceof LocalSourceIngestionError
    || error instanceof DiseasePackRuntimeError
    || error instanceof KnowledgePipelineError
    || error instanceof KnowledgeSemanticError
    || error instanceof CommandReceiptNotFoundError
  ) {
    return context.json(apiErrorBody(
      context,
      error.code,
      error.message,
      undefined,
      error instanceof DiseasePackRuntimeError
        || error instanceof KnowledgePipelineError
        || error instanceof KnowledgeSemanticError
        ? error.reason
        : undefined,
    ), error.status)
  }
  if (isCodedHttpError(error)) {
    return context.json(
      apiErrorBody(
        context,
        error.code,
        error.message,
        error.conflict,
        error.reason,
        error.clinicalQuality ?? error.check,
      ),
      error.status,
    )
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

export function createClinicalEvidenceRouter(deps: ClinicalEvidenceRouterDeps): Hono {
  const router = new Hono()
  const { identity, clinicalEvidence } = deps
  const resolveActor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  router.get('/api/his/v1/patients/:patientId/disease-pack-bindings', async (context) => {
    try {
      if (deps.patientPackBindings === undefined) throw new DiseasePackRuntimeError('MODULE_DISABLED', '患者入组能力未装配', 503)
      const { patientId } = readPatientPackBindingsInputSchema.parse(context.req.param())
      return context.json(deps.patientPackBindings.read(await resolveActor(context), patientId))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/patients/:patientId/disease-pack-bindings/subjects/:subjectKind/:subjectId', async (context) => {
    try {
      if (!deps.patientPackBindings) throw new DiseasePackRuntimeError('MODULE_DISABLED', '主体采用能力未装配', 503)
      return context.json(deps.patientPackBindings.readSubject(await resolveActor(context), subjectPackKeySchema.parse(context.req.param())))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  const writeSubject = async (context: Context, action: 'adopt' | 'disable') => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      if (!deps.patientPackBindings) throw new DiseasePackRuntimeError('MODULE_DISABLED', '主体采用能力未装配', 503)
      const body = subjectPackWriteBodySchema.parse(unwrapOfflineBody(await context.req.json()))
      const { patientId } = readPatientPackBindingsInputSchema.parse(context.req.param())
      return context.json(deps.patientPackBindings.writeSubject(await resolveActor(context), { patientId, ...body }, action, requestIdempotencyKey(context)))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  }
  router.post('/api/his/v1/patients/:patientId/disease-pack-bindings/adopt', context => writeSubject(context, 'adopt'))
  router.post('/api/his/v1/patients/:patientId/disease-pack-bindings/disable', context => writeSubject(context, 'disable'))

  router.get('/api/his/v1/patients/:patientId/disease-pack-bindings/:packId/exit-impact', async (context) => {
    try {
      if (!deps.patientPackBindings) throw new DiseasePackRuntimeError('MODULE_DISABLED', '患者入组能力未装配', 503)
      if (Object.keys(context.req.query()).length) throw new DiseasePackRuntimeError('INVALID_INPUT', '影响集合不允许筛选或分页', 400)
      const { patientId, packId } = exitImpactInputSchema.parse(context.req.param())
      return context.json(deps.patientPackBindings.exitImpact(await resolveActor(context), patientId, packId))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/patients/:patientId/disease-pack-bindings/exit', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      if (!deps.patientPackBindings) throw new DiseasePackRuntimeError('MODULE_DISABLED', '患者入组能力未装配', 503)
      const { patientId } = readPatientPackBindingsInputSchema.parse(context.req.param())
      const body = exitPatientPackBindingBodySchema.parse(unwrapOfflineBody(await context.req.json()))
      return context.json(deps.patientPackBindings.exit(await resolveActor(context), patientId, body, requestIdempotencyKey(context)))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/patients/:patientId/disease-pack-bindings/confirm', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = confirmPatientPackBindingBodySchema.parse(unwrapOfflineBody(await context.req.json()))
      if (deps.patientPackBindings === undefined) throw new DiseasePackRuntimeError('MODULE_DISABLED', '患者入组能力未装配', 503)
      const { patientId } = readPatientPackBindingsInputSchema.parse(context.req.param())
      return context.json(deps.patientPackBindings.confirm(await resolveActor(context), patientId, body, requestIdempotencyKey(context)))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  // ── External Report Ingestion, Patient Fact Ledger & Finding Links ───────

  router.post('/api/his/v1/evidence/external-reports/ingest', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = ingestExternalReportRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.ingestExternalReport({
        context: await resolveActor(context),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/evidence/external-reports', async (context) => {
    try {
      const rawQuery = context.req.query()
      const {
        orphanOnly: rawOrphanOnly,
        includeSuperseded: rawIncludeSuperseded,
        limit: rawLimit,
        offset: rawOffset,
        ...rest
      } = rawQuery
      const orphanOnly = parseOptionalBooleanQuery(rawOrphanOnly, 'orphanOnly')
      const includeSuperseded = parseOptionalBooleanQuery(rawIncludeSuperseded, 'includeSuperseded')
      const limit = parseOptionalIntQuery(rawLimit, 'limit')
      const offset = parseOptionalIntQuery(rawOffset, 'offset')
      const query = listExternalReportReceiptsQuerySchema.parse({
        ...rest,
        ...(orphanOnly === undefined ? {} : { orphanOnly }),
        ...(includeSuperseded === undefined ? {} : { includeSuperseded }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      })
      return context.json(clinicalEvidence.listExternalReportReceipts(await resolveActor(context), query))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/patients/:patientId/clinical-fact-ledger', async (context) => {
    try {
      const rawSingle = context.req.query()
      const { subjectKind: rawSubjectKind, subjectId: rawSubjectId, ...restSingle } = rawSingle
      const subjectKind = rawSubjectKind === undefined
        ? undefined
        : patientClinicalFactSubjectKindSchema.parse(rawSubjectKind)
      const subjectId = rawSubjectId === undefined
        ? undefined
        : z.string().trim().min(1).parse(rawSubjectId)
      const filter = buildFactQueryFromHttp({
        single: restSingle,
        multi: key => context.req.queries(key),
      })
      return context.json(clinicalEvidence.readPatientClinicalFactLedger(
        await resolveActor(context),
        context.req.param('patientId'),
        {
          ...filter,
          ...(subjectKind === undefined ? {} : { subjectKind }),
          ...(subjectId === undefined ? {} : { subjectId }),
        },
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/patients/:patientId/clinical-fact-verifications', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const requestSchema = z.object({ input: patientClinicalFactVerificationInputSchema.omit({ patientId: true }) }).strict()
      const request = requestSchema.parse(await context.req.json())
      if (clinicalEvidence.reportedFacts === undefined) throw new ClinicalFactLedgerError('MODULE_DISABLED', '临床事实核验端口未启用', 503)
      return context.json(clinicalEvidence.reportedFacts.recordPatientVerification({
        context: await resolveActor(context),
        body: { ...request.input, patientId: context.req.param('patientId') },
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/patients/:patientId/finding-links', async (context) => {
    try {
      const rawQuery = context.req.query()
      const { limit: rawLimit, offset: rawOffset, ...rest } = rawQuery
      const limit = parseOptionalIntQuery(rawLimit, 'limit')
      const offset = parseOptionalIntQuery(rawOffset, 'offset')
      const query = listClinicalFindingLinksQuerySchema.parse({
        ...rest,
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      })
      return context.json(clinicalEvidence.listClinicalFindingLinks(
        await resolveActor(context),
        context.req.param('patientId'),
        query,
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/patients/:patientId/finding-links', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = recordClinicalFindingLinkRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.recordClinicalFindingLink({
        context: await resolveActor(context),
        patientId: context.req.param('patientId'),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/patients/:patientId/finding-links/:linkId/revoke', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawText = await context.req.text()
      const rawJson: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      const body = revokeClinicalFindingLinkRequestBodySchema.parse(rawJson)
      return context.json(clinicalEvidence.revokeClinicalFindingLink({
        context: await resolveActor(context),
        patientId: context.req.param('patientId'),
        linkId: context.req.param('linkId'),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  // ── Inpatient Clinical Evidence & Disease Pack Routes ─────────────────────

  router.get('/api/his/v1/inpatient/admissions/:admissionId/clinical-fact-ledger', async (context) => {
    try {
      const filter = buildFactQueryFromHttp({
        single: context.req.query(),
        multi: key => context.req.queries(key),
      })
      return context.json(clinicalEvidence.readInpatientClinicalFactLedger(
        await resolveActor(context),
        context.req.param('admissionId'),
        filter,
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/clinical-fact-verifications', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = verificationRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.recordInpatientClinicalFactVerification(
        await resolveActor(context),
        context.req.param('admissionId'),
        body,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs', async (context) => {
    try {
      return context.json(await clinicalEvidence.readInpatientDiseasePacks(
        await resolveActor(context),
        context.req.param('admissionId'),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/toggle', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToggleRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.toggleInpatientDiseasePack(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        body,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tasks/:taskId/readiness', async (context) => {
    try {
      return context.json(clinicalEvidence.readInpatientDiseasePackTaskReadiness(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tasks/:taskId/facts', async (context) => {
    try {
      return context.json(clinicalEvidence.readInpatientDiseasePackTaskFacts(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tools/authorize', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToolAuthorizeRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.authorizeInpatientDiseasePackTool({
        context: await resolveActor(context),
        admissionId: context.req.param('admissionId'),
        packId: diseasePackSlugSchema.parse(context.req.param('packId')),
        rawBody: body,
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/knowledge', async (context) => {
    try {
      return context.json(clinicalEvidence.readInpatientDiseasePackKnowledge(
        await resolveActor(context),
        context.req.param('admissionId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.query(),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  // ── Catalog, Admin Exam Gate & Offline Knowledge Pipeline ─────────────────

  router.get('/api/his/v1/catalogs/disease-packs', async (context) => {
    try {
      return context.json(clinicalEvidence.listDiseasePackCatalog(await resolveActor(context), diseasePackCatalogQuerySchema.parse(context.req.query())))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/disease-packs/:packId/enable', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const administrator = await identity.resolveAdministratorActor(context.req.raw.headers, context.req.raw.method, context.req.path)
      if (deps.packInstall === undefined) throw new DiseasePackRuntimeError('PACK_INSTALL_UNAVAILABLE', '未装配正式制品能力', 503)
      const body = await context.req.json() as unknown
      const parsed = adminDiseasePackEnableBodySchema.parse(unwrapOfflineBody(body))
      return context.json(deps.packInstall.changeEnablement(administrator, { ...parsed, packId: context.req.param('packId') }, 'enable', requestIdempotencyKey(context)))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/disease-packs/:packId/disable', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const administrator = await identity.resolveAdministratorActor(context.req.raw.headers, context.req.raw.method, context.req.path)
      if (deps.packInstall === undefined) throw new DiseasePackRuntimeError('PACK_INSTALL_UNAVAILABLE', '未装配正式制品能力', 503)
      const body = await context.req.json() as unknown
      const parsed = adminDiseasePackDisableBodySchema.parse(unwrapOfflineBody(body))
      return context.json(deps.packInstall.changeEnablement(administrator, { ...parsed, packId: context.req.param('packId') }, 'disable', requestIdempotencyKey(context)))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/disease-packs/dev-reload', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const administrator = await resolveActor(context)
      if (deps.packInstall === undefined || !deps.packInstall.isDevReloadAllowed(administrator.workspaceId)) {
        throw new DiseasePackRuntimeError('PACK_DEV_RELOAD_NOT_ALLOWED', '当前进程不具备 sandbox 开发目录重载能力', 403)
      }
      return context.json(await deps.packInstall.devReload(administrator, await context.req.json(), requestIdempotencyKey(context)))
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'OPERATION_WORLD_NOT_ALLOWED') {
        return clinicalEvidenceErrorResponse(context, new DiseasePackRuntimeError('PACK_DEV_RELOAD_NOT_ALLOWED', '当前运行世界不允许开发目录重载', 403))
      }
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/admin/disease-packs/install', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const administrator = await identity.resolveAdministratorActor(context.req.raw.headers, context.req.raw.method, context.req.path)
      if (deps.packInstall === undefined) throw new DiseasePackRuntimeError('PACK_INSTALL_UNAVAILABLE', '未装配正式制品安装能力', 503)
      return context.json(await deps.packInstall.install(administrator, await context.req.json(), requestIdempotencyKey(context)))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/admin/disease-packs/versions', async (context) => {
    try {
      const administrator = await identity.resolveAdministratorActor(context.req.raw.headers, context.req.raw.method, context.req.path)
      if (deps.packInstall === undefined) throw new DiseasePackRuntimeError('PACK_INSTALL_UNAVAILABLE', '未装配正式制品版本查询能力', 503)
      return context.json(deps.packInstall.list(administrator, context.req.query()))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/admin/disease-packs/trusted-publishers', async (context) => {
    try {
      await identity.resolveAdministratorActor(context.req.raw.headers, context.req.raw.method, context.req.path)
      return context.json({ publishers: deps.diseasePackTrustStore?.list() ?? [] })
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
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
      return context.json(await clinicalEvidence.runDiseasePackExamSuite(administrator, parsed))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/catalogs/concept-vocabulary', async (context) => {
    try {
      return context.json(clinicalEvidence.readConceptVocabularyCatalog(
        await resolveActor(context),
        context.req.query(),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/knowledge-claims/draft-pipeline', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(clinicalEvidence.runKnowledgeClaimDraftPipeline(await resolveActor(context), rawBody))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/guidelines/diff-report', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(clinicalEvidence.buildGuidelineDiffReport(await resolveActor(context), rawBody))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/guidelines/adjudicate-conflict', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(clinicalEvidence.adjudicateGuidelineConflict(await resolveActor(context), rawBody))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/concept-mappings/impact-report', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(clinicalEvidence.buildConceptMappingImpactReport(await resolveActor(context), rawBody))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/offline/guidelines/search', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const rawBody = unwrapOfflineBody(await context.req.json())
      return context.json(clinicalEvidence.searchGuidelinesWithSynonyms(await resolveActor(context), rawBody))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  // ── Outpatient Fact Ledger, Local Ingestion, Quarantine & Disease Packs ───

  router.get('/api/his/v1/outpatient/cases/:caseId/clinical-fact-ledger', async (context) => {
    try {
      const filter = buildFactQueryFromHttp({
        single: context.req.query(),
        multi: key => context.req.queries(key),
      })
      return context.json(clinicalEvidence.readOutpatientClinicalFactLedger(
        await resolveActor(context),
        context.req.param('caseId'),
        filter,
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/outpatient/cases/:caseId/clinical-fact-verifications', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = verificationRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.recordOutpatientClinicalFactVerification({
        context: await resolveActor(context),
        caseId: context.req.param('caseId'),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/local-ingestion/batches', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = ingestLocalBatchRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.ingestLocalBatch({
        context: await resolveActor(context),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/identity-quarantine', async (context) => {
    try {
      const query = listIdentityQuarantineQuerySchema.parse(context.req.query())
      return context.json(clinicalEvidence.listIdentityQuarantine(await resolveActor(context), query))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/identity-quarantine/:candidateId/confirm-merge', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = confirmQuarantineMergeRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.confirmIdentityQuarantineMerge({
        context: await resolveActor(context),
        candidateId: context.req.param('candidateId'),
        body,
        idempotencyKey: requestIdempotencyKey(context),
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs', async (context) => {
    try {
      return context.json(await clinicalEvidence.readOutpatientDiseasePacks(
        await resolveActor(context),
        context.req.param('caseId'),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/toggle', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToggleRequestBodySchema.parse(await context.req.json())
      const actor = await resolveActor(context)
      const caseId = context.req.param('caseId')
      const packId = diseasePackSlugSchema.parse(context.req.param('packId'))
      if (
        body.overrideMode === 'enabled'
        && isDemoProfileCapabilityDisabled(deps.demoProfile, 'longitudinal-enrollment-and-multi-pack')
      ) {
        const current = diseasePackRuntimeBundleSchema.parse(
          await clinicalEvidence.readOutpatientDiseasePacks(actor, caseId),
        )
        const hasOtherActivePack = current.packs.some(
          entry => entry.packId !== packId && entry.activationStatus === 'active',
        )
        if (hasOtherActivePack) {
          assertDemoProfileCapabilityAllowed(
            deps.demoProfile,
            'longitudinal-enrollment-and-multi-pack',
            'multi-pack-toggle',
          )
        }
      }
      return context.json(clinicalEvidence.toggleOutpatientDiseasePack(
        actor,
        caseId,
        packId,
        body,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tasks/:taskId/readiness', async (context) => {
    try {
      return context.json(clinicalEvidence.readOutpatientDiseasePackTaskReadiness(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tasks/:taskId/facts', async (context) => {
    try {
      return context.json(clinicalEvidence.readOutpatientDiseasePackTaskFacts(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.param('taskId'),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tools/authorize', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = diseasePackToolAuthorizeRequestBodySchema.parse(await context.req.json())
      return context.json(clinicalEvidence.authorizeOutpatientDiseasePackTool({
        context: await resolveActor(context),
        caseId: context.req.param('caseId'),
        packId: diseasePackSlugSchema.parse(context.req.param('packId')),
        rawBody: body,
      }))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/knowledge', async (context) => {
    try {
      return context.json(clinicalEvidence.readOutpatientDiseasePackKnowledge(
        await resolveActor(context),
        context.req.param('caseId'),
        diseasePackSlugSchema.parse(context.req.param('packId')),
        context.req.query(),
      ))
    } catch (error) {
      return clinicalEvidenceErrorResponse(context, error)
    }
  })

  return router
}
