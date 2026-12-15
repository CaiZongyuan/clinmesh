import {
  acknowledgeExaminationReportRequestSchema,
  acknowledgeImagingReportRequestSchema,
  acknowledgeLaboratoryReportRequestSchema, sameVisitReportViewSchema,
  acknowledgePathologyReportRequestSchema,
  cancelExaminationRequestRequestSchema,
  cancelImagingRequestRequestSchema,
  cancelLaboratoryRequestRequestSchema,
  cancelPathologyRequestRequestSchema,
  correctExaminationReportRequestSchema,
  correctImagingReportRequestSchema,
  correctLaboratoryReportRequestSchema,
  correctPathologyReportRequestSchema,
  deleteExaminationRequestDraftRequestSchema,
  deleteImagingRequestDraftRequestSchema,
  deleteLaboratoryRequestDraftRequestSchema,
  deletePathologyRequestDraftRequestSchema,
  issueExaminationRequestRequestSchema,
  issueImagingRequestRequestSchema,
  issueLaboratoryRequestRequestSchema,
  issuePathologyRequestRequestSchema,
  retryExaminationRequestRequestSchema,
  retryImagingRequestRequestSchema,
  retryLaboratoryResultGenerationRequestSchema,
  retryPathologyRequestRequestSchema,
  saveExaminationRequestDraftRequestSchema,
  saveImagingRequestDraftRequestSchema,
  saveLaboratoryRequestDraftRequestSchema,
  savePathologyRequestDraftRequestSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientInvestigationAcknowledgeInputSchema,
  inpatientInvestigationActionInputSchema,
  inpatientInvestigationIssueInputSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import { type Context, Hono } from 'hono'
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
  type CommandExecutor,
  type ModuleWorld,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import type {
  DiagnosticsPaymentGateRunner,
  DiagnosticsPaymentGateRunTarget,
} from '../application/diagnostics-payment-gate.ts'
import {
  DiagnosticsError,
  ImagingStudyReadError,
  type DiagnosticsPort,
} from '../ports.ts'

export interface DiagnosticsRouterDeps {
  readonly commands?: CommandExecutor | undefined
  readonly identity: IdentityPort
  readonly diagnostics: DiagnosticsPort
  readonly runWithPaymentGate?: DiagnosticsPaymentGateRunner | undefined
  readonly worldMode?: ModuleWorld | undefined
}

type HttpErrorStatus = 400 | 403 | 404 | 409 | 503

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
      || candidate.status === 503
    )
  )
}

function diagnosticsErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof DiagnosticsError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, error.conflict, error.reason),
      error.status,
    )
  }
  if (error instanceof ImagingStudyReadError || error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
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

const pixelBlockIndexSchema = z.string().regex(/^(0|[1-9]\d{0,5})$/).transform(Number)

const pixelBlockPositionSchema = z.object({
  blockIndex: pixelBlockIndexSchema,
  frameIndex: pixelBlockIndexSchema,
  seriesIndex: pixelBlockIndexSchema,
})

/** 切片瓦片位置：序列（切片）、层级（0 为最高分辨率）与瓦片的列、行。 */
const slideTilePositionSchema = z.object({
  column: pixelBlockIndexSchema,
  level: pixelBlockIndexSchema,
  row: pixelBlockIndexSchema,
  seriesIndex: pixelBlockIndexSchema,
})

const referenceCatalogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  query: z.string().trim().min(2).max(100).optional(),
}).strict()

function referenceCatalogQuery(context: Context): {
  page: number
  pageSize: number
  query?: string
} {
  const parsed = referenceCatalogQuerySchema.parse(context.req.query())
  return {
    page: parsed.page,
    pageSize: parsed.pageSize,
    ...(parsed.query === undefined ? {} : { query: parsed.query }),
  }
}

export function createDiagnosticsRouter(deps: DiagnosticsRouterDeps): Hono {
  const router = new Hono()
  const { commands, identity, diagnostics, worldMode = 'sandbox' } = deps
  const runWithGate = async <T>(
    target: DiagnosticsPaymentGateRunTarget & {
      readonly actor: ActorContext
      readonly idempotencyKey: string
      readonly operation: string
    },
    fn: () => T | Promise<T>,
  ): Promise<T> => {
    // 幂等重放优先：若同一命令回执已提交，直接跳过外部异步门禁评估，交由 CommandExecutor 原样重放或校验负载冲突
    if (commands !== undefined) {
      try {
        const receipt = commands.readReceipt(target.actor, target.operation, target.idempotencyKey)
        if (receipt.status === 'completed') {
          return await fn()
        }
      } catch (error) {
        if (!(error instanceof CommandReceiptNotFoundError)) {
          throw error
        }
      }
    }
    if (deps.runWithPaymentGate === undefined) {
      return await fn()
    }
    return await deps.runWithPaymentGate(target, fn)
  }

  const actor = (context: Context) => identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )

  const idempotencyKey = (context: Context) => requestIdempotencyKey(context)

  // ── Outpatient Laboratory (9 routes) ────────────────────────────────────────

  router.get('/api/his/v1/doctor/cases/:caseId/reference-catalogs/laboratory', async (context) => {
    try {
      return context.json(diagnostics.caseLaboratoryCatalog(
        await actor(context),
        context.req.param('caseId'),
        referenceCatalogQuery(context),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/laboratory-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = saveLaboratoryRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.saveLaboratoryRequestDraft({
        catalogItemId: body.input.catalogItemId,
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        indicationCode: body.input.indicationCode,
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.delete('/api/his/v1/encounters/:encounterId/laboratory-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = deleteLaboratoryRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.deleteLaboratoryRequestDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/laboratory-request/actions/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = issueLaboratoryRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const encounterId = context.req.param('encounterId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'laboratory-request.issue',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          encounterId,
          requestKind: 'laboratory',
        },
        () => diagnostics.issueLaboratoryRequest({
          ...(body.input.clinicalOverride === undefined ? {} : { clinicalOverride: body.input.clinicalOverride }),
          context: actorContext,
          encounterId,
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/laboratory-requests/:requestId/actions/cancel', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = cancelLaboratoryRequestRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.cancelLaboratoryRequest({
        context: await actor(context),
        expectedRequestVersion: body.input.expectedRequestVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        reasonCode: body.input.reasonCode,
        requestId: context.req.param('requestId'),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/laboratory-requests/:requestId/actions/retry-generation', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = retryLaboratoryResultGenerationRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const requestId = context.req.param('requestId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'laboratory-request.retry-generation',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          requestId,
          requestKind: 'laboratory',
        },
        () => diagnostics.retryLaboratoryResultGeneration({
          context: actorContext,
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
          requestId,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  // Browser presentation receipt only. Agent reads never produce a view.
  router.post('/api/his/v1/encounters/:encounterId/reports/actions/view', async context => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const input = sameVisitReportViewSchema.parse((await context.req.json())?.input)
      return context.json(diagnostics.viewReport(await actor(context), context.req.param('encounterId'), input, idempotencyKey(context)))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post(
    '/api/his/v1/laboratory-requests/:requestId/reports/:diagnosticReportId/actions/acknowledge',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = acknowledgeLaboratoryReportRequestSchema.parse(await context.req.json())
        return context.json(diagnostics.acknowledgeLaboratoryReport({
          context: await actor(context),
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          requestId: context.req.param('requestId'),
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.post(
    '/api/his/v1/laboratory-requests/:requestId/reports/:diagnosticReportId/actions/correct',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = correctLaboratoryReportRequestSchema.parse(await context.req.json())
        const authenticatedContext = await identity.resolveAdministratorActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        return context.json(diagnostics.correctLaboratoryReport({
          conclusion: body.input.conclusion,
          context: authenticatedContext,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          reason: body.input.reason,
          requestId: context.req.param('requestId'),
          results: body.input.results,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.post('/api/his/v1/encounters/:encounterId/actions/issue-laboratory-order', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({
        expectedVersions: z.record(z.string(), z.string()),
        input: z.object({
          catalogItemId: z.string().min(1),
          expectedDraftVersion: z.number().int().min(1),
          indicationCode: z.string().min(1).max(64),
        }),
      }).parse(await context.req.json())
      const actorContext = await actor(context)
      const encounterId = context.req.param('encounterId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'encounter.issue-laboratory-order',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          encounterId,
          requestKind: 'laboratory',
        },
        () => diagnostics.issueLaboratoryOrder({
          catalogItemId: body.input.catalogItemId,
          context: actorContext,
          encounterId,
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
          indicationCode: body.input.indicationCode,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  // ── Functional Examination (7 routes) ───────────────────────────────────────

  router.get('/api/his/v1/doctor/cases/:caseId/examination-services', async (context) => {
    try {
      const context_ = await actor(context)
      diagnostics.assertDoctorCaseAccessible(context_, context.req.param('caseId'))
      return context.json(diagnostics.examinationServiceCatalog(context_))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/examination-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = saveExaminationRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.saveExaminationDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        indication: body.input.indication,
        serviceId: body.input.serviceId,
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.delete('/api/his/v1/encounters/:encounterId/examination-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = deleteExaminationRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.deleteExaminationDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/examination-request/actions/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = issueExaminationRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const encounterId = context.req.param('encounterId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'examination-request.issue',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          encounterId,
          requestKind: 'examination',
        },
        () => diagnostics.issueExaminationRequest({
          ...(body.input.clinicalOverride === undefined ? {} : { clinicalOverride: body.input.clinicalOverride }),
          context: actorContext,
          encounterId,
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/examination-requests/:requestId/actions/cancel', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = cancelExaminationRequestRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.cancelExaminationRequest({
        context: await actor(context),
        expectedRequestVersion: body.input.expectedRequestVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        reasonCode: body.input.reasonCode,
        requestId: context.req.param('requestId'),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/examination-requests/:requestId/actions/retry', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = retryExaminationRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const requestId = context.req.param('requestId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'examination-request.retry',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          requestId,
          requestKind: 'examination',
        },
        () => diagnostics.retryExaminationRequest({
          context: actorContext,
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
          requestId,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post(
    '/api/his/v1/examination-requests/:requestId/reports/:diagnosticReportId/actions/acknowledge',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = acknowledgeExaminationReportRequestSchema.parse(await context.req.json())
        const context_ = await actor(context)
        const requestId = context.req.param('requestId')
        return context.json(diagnostics.acknowledgeExaminationReport({
          context: context_,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          requestId,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.post(
    '/api/his/v1/examination-requests/:requestId/reports/:diagnosticReportId/actions/correct',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = correctExaminationReportRequestSchema.parse(await context.req.json())
        const administrator = await identity.resolveAdministratorActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const requestId = context.req.param('requestId')
        return context.json(diagnostics.correctExaminationReport({
          conclusion: body.input.conclusion,
          context: administrator,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          reason: body.input.reason,
          requestId,
          results: body.input.results,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  // ── Imaging Requests, Study Reader & Admin Asset Preview (12 routes) ────────

  // 阅片器的读取通道：描述与像素块都只面向责任医生，响应不进入任何共享缓存。
  router.get('/api/his/v1/imaging-studies/:studyId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      return context.json(await diagnostics.describeStudy(await actor(context), context.req.param('studyId')))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.get(
    '/api/his/v1/imaging-studies/:studyId/series/:seriesIndex/frames/:frameIndex/blocks/:blockIndex',
    async (context) => {
      context.header('Cache-Control', 'private, no-store')
      try {
        const position = pixelBlockPositionSchema.parse(context.req.param())
        const bytes = await diagnostics.readStudyBlock(await actor(context), context.req.param('studyId'), position)
        return context.body(bytes as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'application/octet-stream' })
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.get('/api/his/v1/doctor/cases/:caseId/imaging-services', async (context) => {
    try {
      const context_ = await actor(context)
      diagnostics.assertDoctorCaseAccessible(context_, context.req.param('caseId'))
      return context.json(await diagnostics.imagingServiceCatalog(context_))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/imaging-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = saveImagingRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.saveImagingDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        indication: body.input.indication,
        serviceId: body.input.serviceId,
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.delete('/api/his/v1/encounters/:encounterId/imaging-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = deleteImagingRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.deleteImagingDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/imaging-request/actions/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = issueImagingRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const encounterId = context.req.param('encounterId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'imaging-request.issue',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          encounterId,
          requestKind: 'imaging',
        },
        () => diagnostics.issueImagingRequest({
          ...(body.input.clinicalOverride === undefined ? {} : { clinicalOverride: body.input.clinicalOverride }),
          context: actorContext,
          encounterId,
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/imaging-requests/:requestId/actions/cancel', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = cancelImagingRequestRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.cancelImagingRequest({
        context: await actor(context),
        expectedRequestVersion: body.input.expectedRequestVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        reasonCode: body.input.reasonCode,
        requestId: context.req.param('requestId'),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/imaging-requests/:requestId/actions/retry', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = retryImagingRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const requestId = context.req.param('requestId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'imaging-request.retry',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          requestId,
          requestKind: 'imaging',
        },
        () => diagnostics.retryImagingRequest({
          context: actorContext,
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
          requestId,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post(
    '/api/his/v1/imaging-requests/:requestId/reports/:diagnosticReportId/actions/acknowledge',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = acknowledgeImagingReportRequestSchema.parse(await context.req.json())
        const context_ = await actor(context)
        const requestId = context.req.param('requestId')
        return context.json(await diagnostics.acknowledgeImagingReport({
          context: context_,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          requestId,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.post(
    '/api/his/v1/imaging-requests/:requestId/reports/:diagnosticReportId/actions/correct',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = correctImagingReportRequestSchema.parse(await context.req.json())
        const administrator = await identity.resolveAdministratorActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const requestId = context.req.param('requestId')
        return context.json(await diagnostics.correctImagingReport({
          context: administrator,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          reason: body.input.reason,
          reportRevision: body.input.reportRevision,
          requestId,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  // 管理员复核素材的预览入口：仅用于合成病例素材准备，只在 sandbox 世界挂载，不进入 Operation Catalog、CLI 或 Agent Tools。
  if (worldMode === 'sandbox') {
    router.get('/api/sim/v1/admin/imaging-assets/:assetId', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(await diagnostics.describeImagingAsset(session.actor, context.req.param('assetId')))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    })

    router.get(
      '/api/sim/v1/admin/imaging-assets/:assetId/series/:seriesIndex/frames/:frameIndex/blocks/:blockIndex',
      async (context) => {
        context.header('Cache-Control', 'no-store')
        try {
          const session = await identity.resolveSessionContext(context.req.raw.headers)
          const position = pixelBlockPositionSchema.parse(context.req.param())
          const bytes = await diagnostics.readImagingAssetBlock(session.actor, context.req.param('assetId'), position)
          return context.body(bytes as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'application/octet-stream' })
        } catch (error) {
          return diagnosticsErrorResponse(context, error)
        }
      },
    )
  }

  // ── Pathology Requests, Slide Reader & Admin Asset Preview (11 routes) ──────

  // 切片瓦片的读取通道：只面向责任医生，响应不进入任何共享缓存。
  router.get(
    '/api/his/v1/imaging-studies/:studyId/series/:seriesIndex/levels/:level/tiles/:column/:row',
    async (context) => {
      context.header('Cache-Control', 'private, no-store')
      try {
        const position = slideTilePositionSchema.parse(context.req.param())
        const bytes = await diagnostics.readStudyTile(await actor(context), context.req.param('studyId'), position)
        return context.body(bytes as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'application/octet-stream' })
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.get('/api/his/v1/doctor/cases/:caseId/pathology-services', async (context) => {
    try {
      const context_ = await actor(context)
      const outpatientCaseId = context.req.param('caseId')
      diagnostics.assertDoctorCaseAccessible(context_, outpatientCaseId)
      return context.json(await diagnostics.pathologyServiceCatalog(context_, outpatientCaseId))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.put('/api/his/v1/encounters/:encounterId/pathology-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = savePathologyRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(await diagnostics.savePathologyDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        purpose: body.input.purpose,
        serviceId: body.input.serviceId,
        sourceProcedureReference: body.input.sourceProcedureReference,
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.delete('/api/his/v1/encounters/:encounterId/pathology-request/draft', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = deletePathologyRequestDraftRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.deletePathologyDraft({
        context: await actor(context),
        encounterId: context.req.param('encounterId'),
        expectedDraftVersion: body.input.expectedDraftVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/encounters/:encounterId/pathology-request/actions/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = issuePathologyRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const encounterId = context.req.param('encounterId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'pathology-request.issue',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          encounterId,
          requestKind: 'pathology',
        },
        () => diagnostics.issuePathologyRequest({
          ...(body.input.clinicalOverride === undefined ? {} : { clinicalOverride: body.input.clinicalOverride }),
          context: actorContext,
          encounterId,
          expectedDraftVersion: body.input.expectedDraftVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/pathology-requests/:requestId/actions/cancel', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = cancelPathologyRequestRequestSchema.parse(await context.req.json())
      return context.json(diagnostics.cancelPathologyRequest({
        context: await actor(context),
        expectedRequestVersion: body.input.expectedRequestVersion,
        expectedVersions: body.expectedVersions,
        idempotencyKey: idempotencyKey(context),
        reasonCode: body.input.reasonCode,
        requestId: context.req.param('requestId'),
      }))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/pathology-requests/:requestId/actions/retry', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = retryPathologyRequestRequestSchema.parse(await context.req.json())
      const actorContext = await actor(context)
      const requestId = context.req.param('requestId')
      const key = idempotencyKey(context)
      return context.json(await runWithGate(
        {
          actor: actorContext,
          idempotencyKey: key,
          operation: 'pathology-request.retry',
          workspaceId: actorContext.workspaceId,
          epoch: actorContext.epoch,
          requestId,
          requestKind: 'pathology',
        },
        () => diagnostics.retryPathologyRequest({
          context: actorContext,
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: key,
          requestId,
        }),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post(
    '/api/his/v1/pathology-requests/:requestId/reports/:diagnosticReportId/actions/acknowledge',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = acknowledgePathologyReportRequestSchema.parse(await context.req.json())
        const context_ = await actor(context)
        const requestId = context.req.param('requestId')
        return context.json(await diagnostics.acknowledgePathologyReport({
          context: context_,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          requestId,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  router.post(
    '/api/his/v1/pathology-requests/:requestId/reports/:diagnosticReportId/actions/correct',
    async (context) => {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const body = correctPathologyReportRequestSchema.parse(await context.req.json())
        const administrator = await identity.resolveAdministratorActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const requestId = context.req.param('requestId')
        return context.json(await diagnostics.correctPathologyReport({
          context: administrator,
          diagnosticReportId: context.req.param('diagnosticReportId'),
          expectedRequestVersion: body.input.expectedRequestVersion,
          expectedVersions: body.expectedVersions,
          idempotencyKey: idempotencyKey(context),
          reason: body.input.reason,
          reportRevision: body.input.reportRevision,
          requestId,
        }))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    },
  )

  if (worldMode === 'sandbox') {
    router.get('/api/sim/v1/admin/pathology-assets/:assetId', async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = await identity.resolveSessionContext(context.req.raw.headers)
        return context.json(await diagnostics.describePathologyAsset(session.actor, context.req.param('assetId')))
      } catch (error) {
        return diagnosticsErrorResponse(context, error)
      }
    })

    router.get(
      '/api/sim/v1/admin/pathology-assets/:assetId/series/:seriesIndex/levels/:level/tiles/:column/:row',
      async (context) => {
        context.header('Cache-Control', 'no-store')
        try {
          const session = await identity.resolveSessionContext(context.req.raw.headers)
          const position = slideTilePositionSchema.parse(context.req.param())
          const bytes = await diagnostics.readPathologyAssetTile(session.actor, context.req.param('assetId'), position)
          return context.body(bytes as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'application/octet-stream' })
        } catch (error) {
          return diagnosticsErrorResponse(context, error)
        }
      },
    )
  }

  // ── Inpatient Investigations & Coronary Angiography (8 routes) ──────────────

  router.get('/api/his/v1/inpatient/investigation-catalog', async (context) => {
    try {
      return context.json(await diagnostics.inpatientInvestigationCatalog(await actor(context)))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.get('/api/his/v1/inpatient/admissions/:admissionId/investigations', async (context) => {
    try {
      return context.json(diagnostics.readInpatientInvestigations(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/investigations/issue', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientInvestigationIssueInputSchema.omit({ admissionId: true }) }).strict().parse(
        await context.req.json(),
      )
      return context.json(await diagnostics.issueInpatientInvestigation(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        idempotencyKey(context),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  router.post('/api/his/v1/inpatient/admissions/:admissionId/investigations/acknowledge', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientInvestigationAcknowledgeInputSchema.omit({ admissionId: true }) }).strict().parse(
        await context.req.json(),
      )
      return context.json(await diagnostics.acknowledgeInpatientInvestigation(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        idempotencyKey(context),
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  const investigationAction = (action: 'send' | 'cancel' | 'retry') => async (context: Context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const body = z.object({ input: inpatientInvestigationActionInputSchema.omit({ admissionId: true }) }).strict().parse(
        await context.req.json(),
      )
      return context.json(diagnostics.actionInpatientInvestigation(
        await actor(context),
        { ...body.input, admissionId: context.req.param('admissionId') },
        idempotencyKey(context),
        action,
      ))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  }

  router.post('/api/his/v1/inpatient/admissions/:admissionId/investigations/send', investigationAction('send'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/investigations/cancel', investigationAction('cancel'))
  router.post('/api/his/v1/inpatient/admissions/:admissionId/investigations/retry', investigationAction('retry'))

  router.get('/api/his/v1/inpatient/admissions/:admissionId/angiography-reports', async (context) => {
    try {
      return context.json(diagnostics.listInpatientAngiographyReports(await actor(context), context.req.param('admissionId')))
    } catch (error) {
      return diagnosticsErrorResponse(context, error)
    }
  })

  return router
}
