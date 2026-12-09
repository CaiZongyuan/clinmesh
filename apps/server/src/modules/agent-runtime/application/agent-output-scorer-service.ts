import {
  agentOutputScoreResultSchema,
  evaluateAgentOutputInputSchema,
  type AgentOutputScoreResult,
} from '@clinmesh/contracts/agent-output-scorer'
import {
  assertLiveModelScoringPermitted,
  scoreAgentDraftOutput,
} from '@clinmesh/core/agent-output-scorer'
import {
  WorkspaceRepository,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type {
  ClinicalEvidenceFactLedgerPort,
  ClinicalEvidenceOutpatientContext,
} from '../../clinical-evidence/ports.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'
import { InpatientAdmissionRepository } from '../../inpatient/index.ts'
import {
  OutpatientCaseRepository,
  WorkflowError,
} from '../../outpatient/index.ts'
import type { AgentOutputTelemetryPort } from '../ports.ts'

export class AgentOutputScorerServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'AgentOutputScorerServiceError'
  }
}

const SCORER_ALLOWED_ROLES = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
])

export interface AgentOutputScorerReadPort {
  findOutpatientCasePatientId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  findInpatientAdmissionScope(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): {
    readonly organization_id: string
    readonly patient_id: string
    readonly ward_id: string
  } | undefined
}

export type AgentOutputScorerOutpatientContext = Pick<
  ClinicalEvidenceOutpatientContext,
  'assertCaseResponsibility' | 'requireDoctorCase' | 'virtualTime'
>

export interface AgentOutputScorerServiceOptions {
  accessJudgment?: AccessJudgmentPort | undefined
  commands: CommandExecutor
  database: ClinMeshDatabase
  ensureScoringDependenciesReady?: ((subjectKind: string) => void) | undefined
  factLedger: Pick<ClinicalEvidenceFactLedgerPort, 'buildInternalLedger'>
  outpatientContext: AgentOutputScorerOutpatientContext
  readPort?: AgentOutputScorerReadPort | undefined
  telemetry?: (() => AgentOutputTelemetryPort | undefined) | undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unwrapScorerRequestPayload(rawBody: unknown): unknown {
  if (
    isPlainRecord(rawBody)
    && Object.keys(rawBody).length === 1
    && Object.hasOwn(rawBody, 'input')
  ) {
    return rawBody['input']
  }
  return rawBody
}

export class AgentOutputScorerService {
  #accessJudgment: AccessJudgmentPort | undefined
  readonly #commands: CommandExecutor
  readonly #ensureScoringDependenciesReady: ((subjectKind: string) => void) | undefined
  readonly #factLedger: Pick<ClinicalEvidenceFactLedgerPort, 'buildInternalLedger'>
  readonly #inpatientAdmissions: InpatientAdmissionRepository
  readonly #outpatient: AgentOutputScorerOutpatientContext
  readonly #outpatientCases: OutpatientCaseRepository
  readonly #readPort: AgentOutputScorerReadPort | undefined
  readonly #telemetry: (() => AgentOutputTelemetryPort | undefined) | undefined
  readonly #workspaces: WorkspaceRepository

  constructor(options: AgentOutputScorerServiceOptions) {
    this.#accessJudgment = options.accessJudgment
    this.#commands = options.commands
    this.#ensureScoringDependenciesReady = options.ensureScoringDependenciesReady
    this.#factLedger = options.factLedger
    this.#inpatientAdmissions = new InpatientAdmissionRepository(options.database)
    this.#outpatient = options.outpatientContext
    this.#outpatientCases = new OutpatientCaseRepository(options.database)
    this.#readPort = options.readPort
    this.#telemetry = options.telemetry
    this.#workspaces = new WorkspaceRepository(options.database)
  }

  attachAccessJudgment(port: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = port
  }

  evaluateHttp(input: {
    context: ActorContext
    rawBody: unknown
  }): AgentOutputScoreResult {
    const auditInput: Record<string, unknown> = {}
    const { context } = input

    try {
      if (!SCORER_ALLOWED_ROLES.has(context.roleCode)) {
        throw new WorkflowError('ROLE_NOT_ALLOWED', '当前岗位无权调用 Agent 输出评测服务')
      }

      const payload = unwrapScorerRequestPayload(input.rawBody)
      if (isPlainRecord(payload)) {
        if (typeof payload['subjectKind'] === 'string') auditInput['subjectKind'] = payload['subjectKind']
        if (typeof payload['subjectId'] === 'string') auditInput['subjectId'] = payload['subjectId']
        if (typeof payload['mode'] === 'string') auditInput['mode'] = payload['mode']
      }

      assertLiveModelScoringPermitted(payload)
      const parsed = evaluateAgentOutputInputSchema.parse(payload)
      auditInput['rubricId'] = parsed.rubric.rubricId
      auditInput['packId'] = parsed.rubric.packId
      auditInput['taskId'] = parsed.rubric.taskId
      if (parsed.liveRunPermit !== undefined) {
        auditInput['runId'] = parsed.liveRunPermit.runId
      }

      if (parsed.subjectKind === undefined || parsed.subjectId === undefined) {
        throw new AgentOutputScorerServiceError(
          'SCORER_SUBJECT_REQUIRED',
          '评分接口必须提供有效的 subjectKind 与 subjectId 以加载临床事实总账',
          400,
        )
      }

      this.#ensureScoringDependenciesReady?.(parsed.subjectKind)

      if (
        context.roleCode === 'administrator'
        && (
          parsed.liveRunPermit === undefined
          || parsed.liveRunPermit.explicitUserPermissionGranted !== true
          || parsed.liveRunPermit.runId.trim().length === 0
        )
      ) {
        throw new WorkflowError('ROLE_NOT_ALLOWED', '管理员仅在显式授权的真实模型评测运行中可读取临床事实评分')
      }

      this.#workspaces.assertCurrent(context, context.scenarioRunId)

      let patientId: string
      if (parsed.subjectKind === 'outpatient') {
        if (context.roleCode === 'inpatient-doctor') {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '住院医生无权评测门诊病例输出')
        }
        const outpatientPatientId = this.#readPort !== undefined
          ? this.#readPort.findOutpatientCasePatientId(context, parsed.subjectId)
          : this.#outpatientCases.findCaseById(context, parsed.subjectId)?.patient_id
        if (outpatientPatientId === undefined) {
          throw new AgentOutputScorerServiceError(
            'OUTPATIENT_CASE_NOT_FOUND',
            `Outpatient case ${parsed.subjectId} was not found`,
            404,
          )
        }
        if (context.roleCode === 'outpatient-doctor') {
          if (this.#accessJudgment === undefined) {
            throw new WorkflowError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝读取门诊病例输出评测数据')
          }
          this.#accessJudgment.assertSubjectRead(context, {
            subjectKind: 'outpatient',
            subjectId: parsed.subjectId,
            patientId: outpatientPatientId,
          })
        }
        patientId = outpatientPatientId
      } else {
        if (context.roleCode === 'outpatient-doctor') {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '门诊医生无权评测住院病例输出')
        }
        const admRow = this.#readPort !== undefined
          ? this.#readPort.findInpatientAdmissionScope(context, parsed.subjectId)
          : this.#inpatientAdmissions.findAdmission(context, parsed.subjectId)
        if (admRow === undefined) {
          throw new AgentOutputScorerServiceError('INPATIENT_NOT_FOUND', '未找到本次住院', 404)
        }
        if (context.roleCode === 'inpatient-doctor') {
          if (this.#accessJudgment === undefined) {
            throw new WorkflowError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝读取住院病例输出评测数据')
          }
          this.#accessJudgment.assertSubjectRead(context, {
            subjectKind: 'inpatient',
            subjectId: parsed.subjectId,
            patientId: admRow.patient_id,
          })
        }
        patientId = admRow.patient_id
      }

      const asOf = parsed.asOf ?? this.#outpatient.virtualTime(context)
      auditInput['asOf'] = asOf

      const ledger = this.#factLedger.buildInternalLedger(
        context,
        { id: parsed.subjectId, kind: parsed.subjectKind, patientId },
        { asOf },
      )

      const result = agentOutputScoreResultSchema.parse(
        scoreAgentDraftOutput({
          evaluatedAt: asOf,
          input: parsed,
          ledger,
        }),
      )

      this.#commands.auditRead(context, 'evaluation.agent-output-score', auditInput, 'success')
      this.#telemetry?.()?.record({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        actorId: context.actorId,
        operation: 'evaluation.agent-output-score',
        outcome: 'success',
        metadata: auditInput,
      })
      return result
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'evaluation.agent-output-score', auditInput, 'failed')
      } catch {
        // preserve original error
      }
      try {
        this.#telemetry?.()?.record({
          workspaceId: context.workspaceId,
          epoch: context.epoch,
          actorId: context.actorId,
          operation: 'evaluation.agent-output-score',
          outcome: 'failed',
          metadata: auditInput,
        })
      } catch {
        // telemetry is non-blocking
      }
      throw error
    }
  }
}
