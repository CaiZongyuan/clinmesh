import { strictOutputSchema } from '../../../infrastructure/ai/strict-output.ts'
import { actorKindSchema } from '@clinmesh/contracts/his'
import { inpatientAngiographyReportSchema } from '@clinmesh/contracts/inpatient-angiography'
import { inpatientDiagnosisSchema } from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientSurgeryRequestReasonGenerationSchema,
  inpatientSurgeryRequestReasonInputSchema,
  inpatientSurgeryRequestReasonSchema,
} from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, OutboxHandlerInput, OutboxHandlerResult } from '../../../kernel/index.ts'
import { isDomainCodedError } from '../../billing/ports.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import type { InpatientModelExecutionOptions } from '../ports.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

const contextSchema = z.object({
  workspaceId: z.string(),
  epoch: z.string(),
  scenarioRunId: z.string(),
  actorId: z.string(),
  actorKind: actorKindSchema.optional(),
  practitionerId: z.string(),
  practitionerRoleId: z.string(),
  roleCode: z.literal('inpatient-doctor'),
  organizationId: z.string(),
  locationId: z.string(),
  agentGrantId: z.string().optional(),
  agentGrantPurpose: z.enum(['assist', 'evaluation']).optional(),
  autoProposalId: z.string().optional(),
  delegatingActorId: z.string().nullable().optional(),
  delegatedSessionId: z.string().nullable().optional(),
}).strict()
  .transform(({ actorKind, agentGrantId, agentGrantPurpose, autoProposalId, delegatedSessionId, delegatingActorId, ...context }) => ({
    ...context,
    ...(actorKind === undefined ? {} : { actorKind }),
    ...(agentGrantId === undefined ? {} : { agentGrantId }),
    ...(agentGrantPurpose === undefined ? {} : { agentGrantPurpose }),
    ...(autoProposalId === undefined ? {} : { autoProposalId }),
    ...(delegatedSessionId === undefined ? {} : { delegatedSessionId }),
    ...(delegatingActorId === undefined ? {} : { delegatingActorId }),
  }))

const inputSchema = z.object({
  kind: z.literal('surgery-request-reason'),
  context: contextSchema,
  followupTaskId: z.string(),
  followupVersion: z.number().int().positive(),
  diagnosis: inpatientDiagnosisSchema,
  report: inpatientAngiographyReportSchema,
}).strict()

/** 申请理由仅保存模型草稿；正式手术申请仍由原 request Command 拥有。 */
export class InpatientSurgeryRequestReasonService {
  readonly #unit: InpatientUnitContext

  constructor(unit: InpatientUnitContext) {
    this.#unit = unit
  }

  #authorize(context: ActorContext, admissionId: string): void {
    this.#unit.assertRole(context, ['inpatient-doctor'])
    if (context.agentGrantId || this.#unit.estimateContextStatus(context, ['inpatient.surgery.request']) !== 'active') {
      throw new InpatientError('INPATIENT_REQUEST_REASON_FORBIDDEN', '申请理由起草仅限当前负责医生的登录会话', 403)
    }
    this.#unit.assertNotArchived(context, admissionId)
    this.#unit.assertAdmitted(context, admissionId)
  }

  #basis(context: ActorContext, admissionId: string) {
    this.#authorize(context, admissionId)
    const bridge = this.#unit.drgBridge
    const task = bridge !== undefined ? bridge.readFollowupState(context, admissionId).task : null
    const diagnosis = this.#unit.readDiagnosis(context, admissionId)
    const report = this.#unit.diagnostics
      .readInpatientAngiographyReports(context, admissionId)
      .filter(item => item.status === 'final')
      .sort((a, b) => (b.issuedAt ?? '').localeCompare(a.issuedAt ?? '') || b.id.localeCompare(a.id))[0]
    if (task?.status !== 'active' || !report || diagnosis.entries.length === 0) return null
    const input = inputSchema.parse({
      kind: 'surgery-request-reason',
      context,
      followupTaskId: task.id,
      followupVersion: task.version,
      diagnosis,
      report,
    })
    return { input, fingerprint: canonicalJsonHash(input) }
  }

  #row(context: ActorContext, admissionId: string) {
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return undefined
    const taskId = bridge.findLatestSurgeryRequestReasonTaskId(
      context,
      admissionId,
      context.actorId,
      context.practitionerRoleId,
    )
    return taskId !== undefined ? bridge.listAgentAnalyses(context.workspaceId, context.epoch, taskId)[0] : undefined
  }

  state(context: ActorContext, admissionId: string): z.infer<typeof inpatientSurgeryRequestReasonSchema> {
    const basis = this.#basis(context, admissionId)
    const row = this.#row(context, admissionId)
    const status = !basis
      ? 'unavailable'
      : !row
        ? 'idle'
        : row.status === 'unknown'
          ? 'unknown'
          : row.basis_fingerprint !== basis.fingerprint
            ? 'stale'
            : row.status
    return inpatientSurgeryRequestReasonSchema.parse({
      admissionId,
      taskId: row?.task_id ?? null,
      fingerprint: basis?.fingerprint ?? null,
      status,
      reason: status === 'succeeded' && row?.result_json
        ? inpatientSurgeryRequestReasonGenerationSchema.parse(JSON.parse(row.result_json)).reason
        : null,
      failureCode: status === 'stale' ? 'INPATIENT_REQUEST_REASON_STALE' : row?.error_code ?? null,
    })
  }

  read(context: ActorContext, admissionId: string): z.infer<typeof inpatientSurgeryRequestReasonSchema> {
    const state = this.state(context, admissionId)
    this.#unit.commands.auditRead(context, 'inpatient.surgery.request-reason.read', { admissionId }, 'success')
    return state
  }

  request(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryRequestReasonInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.request-reason',
      expectedVersions: {},
      dataSchema: inpatientSurgeryRequestReasonSchema,
      authorize: () => this.#authorize(context, input.admissionId),
    }, (transaction) => {
      const state = this.state(context, input.admissionId)
      const basis = this.#basis(context, input.admissionId)
      const bridge = this.#unit.drgBridge
      if (!basis || !bridge || !['idle', 'stale'].includes(state.status)) {
        return { data: state, effects: [] }
      }
      const taskId = uuidv7()
      const analysisId = uuidv7()
      bridge.insertAuxiliaryAnalysis({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        analysisId,
        taskId,
        admissionId: input.admissionId,
        revision: 1,
        taskVersion: 1,
        basisFingerprint: basis.fingerprint,
        stage: 'preoperative',
        inputJson: JSON.stringify(basis.input),
        createdAt: this.#unit.virtualTime(context),
      })
      transaction.enqueue({
        kind: 'inpatient.drg.agent.analyze',
        dedupKey: `${taskId}:1:${basis.fingerprint}`,
        payload: { taskId, analysisId },
      })
      return {
        data: this.state(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `InpatientSurgeryRequestReason/${taskId}`, versionId: '1' }],
      }
    })
  }

  owns(workspaceId: string, epoch: string, taskId: string): boolean {
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return false
    return bridge.ownsAuxiliaryAnalysisTask(workspaceId, epoch, taskId, 'surgery-request-reason')
  }

  async process(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ): Promise<OutboxHandlerResult> {
    const payload = z.object({ taskId: z.string(), analysisId: z.string() }).strict().parse(event.payload)
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return { status: 'completed' }
    const row = bridge.listAgentAnalyses(event.workspaceId, event.epoch, payload.taskId)
      .find(item => item.analysis_id === payload.analysisId)
    if (!row || ['succeeded', 'unknown', 'stale', 'failed'].includes(row.status)) {
      return { status: 'completed' }
    }
    const input = inputSchema.parse(JSON.parse(row.input_json))
    const update = (status: typeof row.status, code: string | null, result: string | null = null) => {
      bridge.updateAuxiliaryAnalysis({
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        analysisId: row.analysis_id,
        status,
        errorCode: code,
        resultJson: result,
      })
    }
    const assertCurrent = () => {
      if (options.signal.aborted) throw options.signal.reason
      const basis = this.#basis(input.context, row.admission_id)
      const followup = bridge.currentFollowup(input.followupTaskId)
      if (!basis || basis.fingerprint !== row.basis_fingerprint || followup.task.version !== input.followupVersion) {
        throw new InpatientError('INPATIENT_REQUEST_REASON_STALE', '起草依据或助手授权已变化')
      }
    }
    let waitUntil: 'runtime-restart' | undefined
    try {
      assertCurrent()
      if (!options.provider || !options.model || options.provider.supportsUsageAccounting !== true) {
        waitUntil = 'runtime-restart'
        throw options.createMeteringUnavailableError()
      }
      update('running', null)
      const model = await options.bindModel(event.workspaceId, row.task_id, options.model, options.signal)
      const result = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_recommendation',
        jsonSchema: strictOutputSchema(inpatientSurgeryRequestReasonGenerationSchema) as Record<string, unknown>,
        systemPrompt: '根据本次住院已确认 diagnosis 与最近一份正式冠脉造影 report 起草一段手术申请理由，reason 不超过2000字。只引用提供的诊断与报告事实，不推测报告未写的狭窄、适应证或患者信息，不改变诊断或治疗方向，不声明手术已完成。文字交由医生核对修改后提交；不要输出上下文、标识符或费用建议。',
        userPayload: { kind: input.kind, diagnosis: input.diagnosis, report: input.report },
        usageContext: {
          workspaceId: event.workspaceId,
          epoch: event.epoch,
          taskId: row.task_id,
          actorId: input.context.actorId,
          practitionerRoleId: input.context.practitionerRoleId,
          caseId: row.admission_id,
          encounterId: row.admission_id,
          stage: 'request-reason-generation',
          trigger: 'automatic',
          sources: [
            { kind: 'job', id: event.eventId, relationship: 'trigger' },
            { kind: 'document', id: `DiagnosticReport/${input.report.id}/version/${input.report.version}`, relationship: 'evidence' },
            ...input.diagnosis.entries.map(entry => ({
              kind: 'document' as const,
              id: `Condition/${entry.conditionId}`,
              relationship: 'evidence' as const,
            })),
          ],
        },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: assertCurrent,
      })
      const generated = inpatientSurgeryRequestReasonGenerationSchema.parse(JSON.parse(result.content))
      this.#unit.external.runTransaction(() => {
        assertCurrent()
        update('succeeded', null, JSON.stringify(generated))
      })
      return { status: 'completed' }
    } catch (error) {
      if (isDomainCodedError(error) || options.isWorkspaceContextError(error)) {
        update('stale', 'INPATIENT_REQUEST_REASON_STALE')
        return { status: 'completed' }
      }
      const unknown = options.isOutcomeUnknown(error)
      const failure = options.usageControlFailure(error)
      update(
        unknown ? 'unknown' : failure ? 'blocked' : 'failed',
        unknown ? 'MODEL_OUTCOME_UNKNOWN' : failure?.code ?? 'INPATIENT_REQUEST_REASON_FAILED',
      )
      return options.deferOnError(event, error, waitUntil) ?? { status: 'completed' }
    }
  }
}
