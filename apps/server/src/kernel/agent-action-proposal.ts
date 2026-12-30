import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  agentActionApproveResponseDataSchema,
  agentActionListResponseSchema,
  agentActionProposalSchema,
  agentActionProposeResponseDataSchema,
  agentActionRejectResponseDataSchema,
  type AgentActionApproveInput,
  type AgentActionApproveItemResult,
  type AgentActionApproveResponse,
  type AgentActionListQuery,
  type AgentActionListResponse,
  type AgentActionProposal,
  type AgentActionProposalStatus,
  type AgentActionProposalSubjectKind,
  type AgentActionProposeInput,
  type AgentActionProposeResponse,
  type AgentActionRejectInput,
  type AgentActionRejectResponse,
} from '@clinmesh/contracts/agent-actions'
import type { RoleCode } from '@clinmesh/contracts/his'
import {
  getHisOperation,
  isHisOperationEnabled,
  isTier2ProposableOperation,
  listHisOperations,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import type { AgentWriteApprovalMode } from '@clinmesh/contracts/runtime-assembly'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  runWithInProcessProposalDispatch,
  type AgentActionProposalSubjectLifecyclePort,
  type AutoProposalVerifierPort,
} from './agent-action-proposal-context.ts'
import { ClinicalRequestContextRepository } from './clinical-request-context.ts'
import {
  CommandConflictError,
  CommandExecutor,
  resolveActorKind,
  type ActorContext,
  type CommandResponse,
} from './command-executor.ts'
import type { RepositoryContext } from './unit-of-work.ts'

export type AgentActionProposalErrorCode =
  | 'OPERATION_NOT_PROPOSABLE'
  | 'OPERATION_WORLD_NOT_ALLOWED'
  | 'PROPOSAL_SELF_APPROVAL_FORBIDDEN'
  | 'PROPOSAL_NOT_BATCH_APPROVABLE'
  | 'PROPOSAL_NOT_PENDING'
  | 'PROPOSAL_NOT_FOUND'
  | 'ROLE_NOT_ALLOWED'
  | 'VERSION_CONFLICT'
  | 'INVALID_INPUT'
  | 'DISPATCH_UNAVAILABLE'

export class AgentActionProposalError extends Error {
  readonly code: AgentActionProposalErrorCode
  readonly status: 400 | 403 | 404 | 409 | 500

  constructor(
    code: AgentActionProposalErrorCode,
    message: string,
    status: 400 | 403 | 404 | 409 | 500,
  ) {
    super(message)
    this.name = 'AgentActionProposalError'
    this.code = code
    this.status = status
  }
}

export interface AgentActionProposalFaultHooks {
  /** 在免审批提议落库提交后、发起进程内分发前触发。 */
  readonly beforeAutoDispatch?: (proposal: AgentActionProposal) => Promise<'abort-before-dispatch' | void> | 'abort-before-dispatch' | void
  /** 在目标命令即将提交（beforeCommit 钩子内）前触发。 */
  readonly beforeTargetBeforeCommit?: (proposal: AgentActionProposal) => void
  /** 在目标命令（或问诊受理事务）提交完成后触发。 */
  readonly afterAutoAcceptCommit?: (proposal: AgentActionProposal) => void
}

export interface AgentActionProposalRecoverySummary {
  readonly scanned: number
  readonly recoveredExecuted: number
  readonly markedFailed: number
}

export interface AgentActionProposalServiceOptions {
  readonly database: ClinMeshDatabase
  readonly commands: CommandExecutor
  readonly fhir: FhirRepository
  readonly now?: () => Date
  readonly getWorldMode: (workspaceId: string) => HisOperationWorld
  readonly getEnabledModules: () => ReadonlySet<string>
  readonly getEffectiveApprovalMode: (operationId: string) => AgentWriteApprovalMode
  readonly hasActiveGrantProposeOperation: (
    scope: RepositoryContext,
    grantId: string,
    operationId: string,
  ) => boolean
  readonly evaluateSubjectAccess?: (
    actor: ActorContext,
    input: {
      readonly subjectKind: AgentActionProposalSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ) => { readonly canRead: boolean; readonly canWrite: boolean }
  readonly evaluatePatientAccess?: (
    actor: ActorContext,
    patientId: string,
  ) => { readonly canRead: boolean; readonly canWrite: boolean }
  readonly resolveDiagnosticRequestScope?: (
    scope: RepositoryContext,
    requestId: string,
  ) => { readonly caseId: string; readonly executionTaskId?: string | undefined } | undefined
  readonly faultHooks?: AgentActionProposalFaultHooks | undefined
}

const proposalRowSchema = z.object({
  workspace_id: z.string().min(1),
  epoch: z.string().min(1),
  proposal_id: z.string().min(1),
  operation_id: z.string().min(1),
  command_operation: z.string().min(1),
  input_json: z.string().min(1),
  expected_versions_json: z.string().min(1),
  patient_id: z.string().min(1).nullable(),
  subject_kind: z.enum(['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']).nullable(),
  subject_id: z.string().min(1).nullable(),
  proposed_by_actor_id: z.string().min(1),
  delegated_practitioner_role_id: z.string().min(1),
  agent_grant_id: z.string().min(1).nullable(),
  delegating_actor_id: z.string().min(1).nullable(),
  delegated_session_id: z.string().min(1).nullable(),
  rationale: z.string().min(1),
  approval_mode: z.enum(['per-item', 'batch', 'auto']),
  status: z.enum(['pending', 'executed', 'rejected', 'failed', 'expired']),
  decided_by_actor_id: z.string().min(1).nullable(),
  decided_by_practitioner_role_id: z.string().min(1).nullable(),
  decided_at: z.string().min(1).nullable(),
  decision_note: z.string().nullable(),
  execution_actor_id: z.string().min(1).nullable(),
  execution_idempotency_key: z.string().min(1),
  receipt_json: z.string().nullable(),
  error_json: z.string().nullable(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
}).strict()

type ProposalRow = z.infer<typeof proposalRowSchema>

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeJsonValue(item))
  }
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry)
      }
    }
    return sorted
  }
  return value
}

function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value))
}

function resolveCommitHookCommandOperation(targetOp: HisOperationDefinition): string {
  if (targetOp.id === 'encounter.consultation.ask') return 'consultation.doctor-turn.append'
  if (targetOp.id === 'encounter.consultation.reply.retry') return 'consultation.reply.accept'
  return targetOp.commandOperation ?? targetOp.id
}

function resolveRecoveryReceiptQueries(row: ProposalRow): ReadonlyArray<{
  readonly operation: string
  readonly idempotencyKey: string
}> {
  if (row.operation_id === 'encounter.consultation.ask') {
    return [
      { operation: 'consultation.ask-question', idempotencyKey: row.execution_idempotency_key },
      { operation: 'consultation.doctor-turn.append', idempotencyKey: `${row.execution_idempotency_key}:doctor-turn` },
    ]
  }
  if (row.operation_id === 'encounter.consultation.reply.retry') {
    return [
      { operation: 'consultation.reply.retry', idempotencyKey: row.execution_idempotency_key },
      { operation: 'consultation.reply.accept', idempotencyKey: row.execution_idempotency_key },
    ]
  }
  return [
    { operation: row.command_operation, idempotencyKey: row.execution_idempotency_key },
  ]
}

function extractReferenceId(reference: unknown, resourceType: string): string | undefined {
  if (typeof reference !== 'object' || reference === null || !('reference' in reference)) {
    return undefined
  }
  const value = (reference as { reference?: unknown }).reference
  if (typeof value !== 'string') return undefined
  const prefix = `${resourceType}/`
  return value.startsWith(prefix) && value.length > prefix.length
    ? value.slice(prefix.length)
    : undefined
}

function resolveHttpPath(template: string, parsedInput: Record<string, unknown>): string {
  return template.replace(/:([A-Za-z0-9_]+)/g, (_match, paramName: string) => {
    const rawValue = parsedInput[paramName]
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
      throw new AgentActionProposalError(
        'INVALID_INPUT',
        `Target operation path parameter :${paramName} is missing from input`,
        400,
      )
    }
    return encodeURIComponent(String(rawValue))
  })
}

const NON_PATIENT_TIER2_OPERATIONS = new Set<string>([
  'admin.pci-case.prepare',
  'admin.authored-case-pack.prepare',
  'admin.inpatient-monitoring-demo.prepare',
  'inpatient.pci-data.prepare',
  'registration.synthetic-case.start',
  'registration.synthetic-case.start-inpatient',
  'inbound.backfill.trigger',
  'inbound.dead-letter.retry',
])

const DIAGNOSTIC_RETRY_OPERATIONS = new Set<string>([
  'laboratory-request.retry-generation',
  'examination-request.retry',
  'imaging-request.retry',
  'pathology-request.retry',
])

const CLINICAL_SUBJECT_OWNER_MODULES = new Set<string>([
  'outpatient',
  'inpatient',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'clinical-evidence',
  'cds',
  'clinical-proposal',
])

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

const errorBodySchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    reason: z.string().optional(),
  }).passthrough(),
}).passthrough()

/**
 * 内核第 ② 档操作提议与执行服务（归属 `kernel`）：
 * - 持久化与冻结审批模式（`per-item` / `batch` / `auto`）；
 * - 免审批经进程内不可伪造上下文分发，通过 W3-1 `beforeCommit` 钩子同事务置为 `executed`；
 * - 逐条与批量审批（禁止自审、逐条不可批量、批量每条独立执行）；
 * - 启动期免审批中断恢复（按原幂等键查回执，不自动重跑）；
 * - 主体关闭自动过期（`expirePendingProposalsForSubject`）。
 */
export class AgentActionProposalService implements AutoProposalVerifierPort, AgentActionProposalSubjectLifecyclePort {
  readonly #database: ClinMeshDatabase
  readonly #commands: CommandExecutor
  readonly #fhir: FhirRepository
  readonly #requestContexts: ClinicalRequestContextRepository
  readonly #now: () => Date
  readonly #getWorldMode: (workspaceId: string) => HisOperationWorld
  readonly #getEnabledModules: () => ReadonlySet<string>
  readonly #getEffectiveApprovalMode: (operationId: string) => AgentWriteApprovalMode
  readonly #hasActiveGrantProposeOperation: (
    scope: RepositoryContext,
    grantId: string,
    operationId: string,
  ) => boolean
  readonly #evaluateSubjectAccess: AgentActionProposalServiceOptions['evaluateSubjectAccess']
  readonly #evaluatePatientAccess: AgentActionProposalServiceOptions['evaluatePatientAccess']
  readonly #resolveDiagnosticRequestScope: AgentActionProposalServiceOptions['resolveDiagnosticRequestScope']
  readonly #faultHooks: AgentActionProposalFaultHooks | undefined
  readonly #operationsById: ReadonlyMap<string, HisOperationDefinition>
  #dispatchRequest: ((request: Request) => Promise<Response>) | undefined

  constructor(options: AgentActionProposalServiceOptions) {
    this.#database = options.database
    this.#commands = options.commands
    this.#fhir = options.fhir
    this.#requestContexts = new ClinicalRequestContextRepository(options.database)
    this.#now = options.now ?? (() => new Date())
    this.#getWorldMode = options.getWorldMode
    this.#getEnabledModules = options.getEnabledModules
    this.#getEffectiveApprovalMode = options.getEffectiveApprovalMode
    this.#hasActiveGrantProposeOperation = options.hasActiveGrantProposeOperation
    this.#evaluateSubjectAccess = options.evaluateSubjectAccess
    this.#evaluatePatientAccess = options.evaluatePatientAccess
    this.#resolveDiagnosticRequestScope = options.resolveDiagnosticRequestScope
    this.#faultHooks = options.faultHooks
    this.#operationsById = new Map(listHisOperations().map(op => [op.id, op]))
  }

  attachRequestDispatcher(dispatcher: (request: Request) => Promise<Response>): void {
    this.#dispatchRequest = dispatcher
  }

  // ── AutoProposalVerifierPort ───────────────────────────────────────────────

  verifyPendingAutoProposalForDispatch(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly proposalId: string
    readonly proposedByActorId: string
    readonly operationId: string
    readonly canonicalInputJson: string
  }) {
    const row = this.#findRow(
      { workspaceId: input.workspaceId, epoch: input.epoch },
      input.proposalId,
    )
    if (
      row === undefined
      || row.approval_mode !== 'auto'
      || row.status !== 'pending'
      || row.proposed_by_actor_id !== input.proposedByActorId
      || row.operation_id !== input.operationId
      || row.input_json !== input.canonicalInputJson
    ) {
      return {
        ok: false,
        agentGrantId: null,
        delegatingActorId: null,
        delegatedSessionId: null,
        delegatedPractitionerRoleId: null,
      }
    }
    return {
      ok: true,
      agentGrantId: row.agent_grant_id,
      delegatingActorId: row.delegating_actor_id,
      delegatedSessionId: row.delegated_session_id,
      delegatedPractitionerRoleId: row.delegated_practitioner_role_id,
    }
  }

  isAutoProposalAuthorizedForBackground(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly proposalId: string
    readonly actorId: string
    readonly agentGrantId?: string | undefined
    readonly delegatedSessionId?: string | undefined
    readonly operations: readonly string[]
  }): { readonly ok: boolean; readonly operationId?: string | undefined } {
    const row = this.#findRow(
      { workspaceId: input.workspaceId, epoch: input.epoch },
      input.proposalId,
    )
    if (
      row === undefined
      || row.approval_mode !== 'auto'
      || (row.status !== 'pending' && row.status !== 'executed')
      || row.proposed_by_actor_id !== input.actorId
    ) {
      return { ok: false }
    }
    if (input.agentGrantId !== undefined && row.agent_grant_id !== input.agentGrantId) {
      return { ok: false }
    }
    if (input.delegatedSessionId !== undefined && row.delegated_session_id !== input.delegatedSessionId) {
      return { ok: false }
    }
    if (
      input.operations.length > 0
      && !input.operations.includes(row.operation_id)
      && !input.operations.includes(row.command_operation)
    ) {
      return { ok: false }
    }
    return { ok: true, operationId: row.operation_id }
  }

  hasActiveOrExecutedAutoProposal(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly actorId: string
    readonly agentGrantId?: string | undefined
    readonly delegatedSessionId?: string | undefined
    readonly operationId: string
  }): boolean {
    if (input.agentGrantId !== undefined) {
      const found = this.#database.driver.prepare(`
        SELECT 1
        FROM agent_action_proposal
        WHERE workspace_id = ? AND epoch = ?
          AND proposed_by_actor_id = ?
          AND agent_grant_id = ?
          AND operation_id = ?
          AND approval_mode = 'auto'
          AND status IN ('pending', 'executed')
        LIMIT 1
      `).get(
        input.workspaceId,
        input.epoch,
        input.actorId,
        input.agentGrantId,
        input.operationId,
      )
      return found !== undefined
    }
    if (input.delegatedSessionId !== undefined) {
      const found = this.#database.driver.prepare(`
        SELECT 1
        FROM agent_action_proposal
        WHERE workspace_id = ? AND epoch = ?
          AND proposed_by_actor_id = ?
          AND delegated_session_id = ?
          AND operation_id = ?
          AND approval_mode = 'auto'
          AND status IN ('pending', 'executed')
        LIMIT 1
      `).get(
        input.workspaceId,
        input.epoch,
        input.actorId,
        input.delegatedSessionId,
        input.operationId,
      )
      return found !== undefined
    }
    return false
  }

  // ── AgentActionProposalSubjectLifecyclePort ────────────────────────────────

  expirePendingProposalsForSubject(
    scope: RepositoryContext,
    input: {
      readonly subjectKind: AgentActionProposalSubjectKind
      readonly subjectId: string
      readonly expiredAt: string
    },
  ): number {
    const result = this.#database.driver.prepare(`
      UPDATE agent_action_proposal
      SET status = 'expired', updated_at = ?
      WHERE workspace_id = ? AND epoch = ?
        AND subject_kind = ? AND subject_id = ?
        AND status = 'pending'
    `).run(
      input.expiredAt,
      scope.workspaceId,
      scope.epoch,
      input.subjectKind,
      input.subjectId,
    )
    return Number(result.changes)
  }

  // ── Kernel Startup Step: 免审批提议恢复 ─────────────────────────────────────

  recoverInterruptedAutoProposalsOnBoot(): AgentActionProposalRecoverySummary {
    const pendingAutoRows = z.array(proposalRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT *
        FROM agent_action_proposal
        WHERE status = 'pending' AND approval_mode = 'auto'
        ORDER BY created_at ASC, proposal_id ASC
      `).all(),
    )

    let recoveredExecuted = 0
    let markedFailed = 0
    const nowIso = this.#now().toISOString()

    for (const row of pendingAutoRows) {
      let matchedReceipt: unknown
      let found = false
      for (const query of resolveRecoveryReceiptQueries(row)) {
        const result = this.#commands.lookupRecoveryReceipt({
          workspaceId: row.workspace_id,
          epoch: row.epoch,
          actorId: row.proposed_by_actor_id,
          operation: query.operation,
          idempotencyKey: query.idempotencyKey,
        })
        if (
          result.found
          && (
            result.receipt.practitionerRoleId === undefined
            || result.receipt.practitionerRoleId === row.delegated_practitioner_role_id
          )
        ) {
          found = true
          matchedReceipt = result.receipt
          break
        }
      }

      if (found) {
        const updated = this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET status = 'executed',
              execution_actor_id = proposed_by_actor_id,
              receipt_json = ?,
              error_json = NULL,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'pending' AND approval_mode = 'auto'
        `).run(
          JSON.stringify(matchedReceipt),
          nowIso,
          row.workspace_id,
          row.epoch,
          row.proposal_id,
        )
        if (updated.changes === 1) {
          recoveredExecuted += 1
          this.#recordBootRecoveryAudit(row, 'executed')
        }
      } else {
        const interruptedError = {
          code: 'AUTO_PROPOSAL_INTERRUPTED',
          message: '免审批操作提议在执行前发生进程中断，未检测到目标命令回执；未自动重跑，请按需重新提出',
          interruptedAt: nowIso,
        }
        const updated = this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET status = 'failed',
              execution_actor_id = NULL,
              error_json = ?,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'pending' AND approval_mode = 'auto'
        `).run(
          JSON.stringify(interruptedError),
          nowIso,
          row.workspace_id,
          row.epoch,
          row.proposal_id,
        )
        if (updated.changes === 1) {
          markedFailed += 1
          this.#recordBootRecoveryAudit(row, 'failed')
        }
      }
    }

    return {
      scanned: pendingAutoRows.length,
      recoveredExecuted,
      markedFailed,
    }
  }

  // ── Catalog Operations ─────────────────────────────────────────────────────

  async propose(
    actor: ActorContext,
    input: AgentActionProposeInput,
    idempotencyKey: string,
  ): Promise<AgentActionProposeResponse> {
    if (resolveActorKind(actor) !== 'agent') {
      throw new AgentActionProposalError(
        'OPERATION_NOT_PROPOSABLE',
        '只有智能体主体可以调用 agent-action.propose 提出第 ② 档操作提议',
        403,
      )
    }
    if (actor.practitionerRoleId === undefined || actor.practitionerRoleId.trim().length === 0) {
      throw new AgentActionProposalError(
        'ROLE_NOT_ALLOWED',
        '缺少委托执业岗位，无法提出操作提议',
        403,
      )
    }
    const hasGrant = actor.agentGrantId !== undefined && actor.agentGrantId.length > 0
    const hasDelegatedSession = actor.delegatedSessionId !== undefined
      && actor.delegatedSessionId !== null
      && actor.delegatingActorId !== undefined
      && actor.delegatingActorId !== null
    if (hasGrant === hasDelegatedSession) {
      throw new AgentActionProposalError(
        'OPERATION_NOT_PROPOSABLE',
        '智能体必须通过外部授权清单或委托会话（二选一）提出操作提议',
        403,
      )
    }

    const targetOp = this.#operationsById.get(input.operationId)
    if (targetOp === undefined || !isTier2ProposableOperation(targetOp)) {
      throw new AgentActionProposalError(
        'OPERATION_NOT_PROPOSABLE',
        `操作 ${input.operationId} 不属于可提出的第 ② 档目录操作`,
        403,
      )
    }
    if (!targetOp.roles.includes(actor.roleCode as RoleCode)) {
      throw new AgentActionProposalError(
        'OPERATION_NOT_PROPOSABLE',
        `当前委托岗位 ${actor.roleCode} 无权提出操作 ${targetOp.id}`,
        403,
      )
    }

    const parsedTargetInputResult = targetOp.input.safeParse(input.input)
    if (!parsedTargetInputResult.success) {
      const issueDetails = parsedTargetInputResult.error.issues
        .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
        .join('; ')
      throw new AgentActionProposalError(
        'INVALID_INPUT',
        `目标操作 ${targetOp.id} 的输入不符合目录契约：${issueDetails || '输入无效'}`,
        400,
      )
    }
    const parsedTargetInput = parsedTargetInputResult.data
    const canonicalInputJson = canonicalJsonString(parsedTargetInput)
    const expectedVersionsJson = canonicalJsonString(input.expectedVersions)
    const scope: RepositoryContext = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const commandInput = {
      operationId: targetOp.id,
      input: JSON.parse(canonicalInputJson) as unknown,
      expectedVersions: input.expectedVersions,
      rationale: input.rationale,
      patientId: input.patientId ?? null,
      subjectKind: input.subjectKind ?? null,
      subjectId: input.subjectId ?? null,
    }

    // 在执行可变校验与外部状态检查前优先查询既有幂等回执，并在 auto 模式下返回最新持久化终态。
    const replayed = this.#commands.replayIfExists({
      context: actor,
      dataSchema: agentActionProposeResponseDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input: commandInput,
      operation: 'agent-action.propose',
    })
    if (replayed !== null) {
      return this.#refreshAutoReplayResponse(scope, replayed)
    }

    const currentWorld = this.#getWorldMode(actor.workspaceId)
    const enabledModules = this.#getEnabledModules()
    if (!isHisOperationEnabled(targetOp, { enabledModules, worldMode: currentWorld })) {
      throw new AgentActionProposalError(
        'OPERATION_NOT_PROPOSABLE',
        `操作 ${targetOp.id} 在当前世界（${currentWorld}）或已启用模块中不可提出`,
        403,
      )
    }
    if (hasGrant) {
      const canPropose = this.#hasActiveGrantProposeOperation(
        scope,
        actor.agentGrantId!,
        targetOp.id,
      )
      if (!canPropose) {
        throw new AgentActionProposalError(
          'OPERATION_NOT_PROPOSABLE',
          `外部授权清单中未将操作 ${targetOp.id} 列为仅可提议（propose）项`,
          403,
        )
      }
    }

    const subjectAnchor = this.#resolveAndValidateSubjectAnchor(scope, targetOp, parsedTargetInput, {
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
    })

    // 主体／患者级提议须符合当前委托岗位的 D3 写访问范围。
    this.#assertActorSubjectWriteAccess(actor, subjectAnchor)

    // 1. 持久化提议并冻结审批模式，提交第一阶段事务。
    let newlyCreated = false
    const proposeResponse = this.#commands.execute({
      context: actor,
      dataSchema: agentActionProposeResponseDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input: commandInput,
      operation: 'agent-action.propose',
    }, () => {
      newlyCreated = true
      const proposalId = randomUUID()
      const executionIdempotencyKey = `proposal-exec:${proposalId}`
      const approvalMode = this.#getEffectiveApprovalMode(targetOp.id)
      const nowIso = this.#now().toISOString()
      const commandOperation = targetOp.commandOperation ?? targetOp.id

      this.#database.driver.prepare(`
        INSERT INTO agent_action_proposal (
          workspace_id, epoch, proposal_id, operation_id, command_operation,
          input_json, expected_versions_json,
          patient_id, subject_kind, subject_id,
          proposed_by_actor_id, delegated_practitioner_role_id,
          agent_grant_id, delegating_actor_id, delegated_session_id,
          rationale, approval_mode, status,
          execution_idempotency_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      `).run(
        actor.workspaceId,
        actor.epoch,
        proposalId,
        targetOp.id,
        commandOperation,
        canonicalInputJson,
        expectedVersionsJson,
        subjectAnchor.patientId,
        subjectAnchor.subjectKind,
        subjectAnchor.subjectId,
        actor.actorId,
        actor.practitionerRoleId!,
        hasGrant ? actor.agentGrantId! : null,
        hasDelegatedSession ? actor.delegatingActorId! : null,
        hasDelegatedSession ? actor.delegatedSessionId! : null,
        input.rationale,
        approvalMode,
        executionIdempotencyKey,
        nowIso,
        nowIso,
      )

      const inserted = this.#requireProposalView(scope, proposalId)
      return {
        data: { proposal: inserted },
        effects: [{
          kind: 'created' as const,
          reference: `AgentActionProposal/${proposalId}`,
          versionId: '1',
        }],
      }
    })

    if (!newlyCreated) {
      return this.#refreshAutoReplayResponse(scope, proposeResponse)
    }
    if (proposeResponse.data.proposal.approvalMode !== 'auto') {
      return proposeResponse
    }

    // 2. 免审批模式：提议已提交，内核另起进程内分发以智能体身份执行目标操作。
    const proposal = proposeResponse.data.proposal
    if (this.#faultHooks?.beforeAutoDispatch !== undefined) {
      const hookResult = await this.#faultHooks.beforeAutoDispatch(proposal)
      if (hookResult === 'abort-before-dispatch') {
        return proposeResponse
      }
    }

    const finalProposal = await this.#executeAutoProposal({
      actor,
      canonicalInputJson,
      parsedTargetInput,
      proposal,
      targetOp,
    })

    return {
      ...proposeResponse,
      data: { proposal: finalProposal },
    }
  }

  readSessionReference(scope: RepositoryContext, proposalId: string): {
    readonly patientId: string | null
    readonly subjectKind: AgentActionProposalSubjectKind | null
    readonly subjectId: string | null
  } | undefined {
    const row = this.#findRow(scope, proposalId)
    return row === undefined ? undefined : { patientId: row.patient_id, subjectKind: row.subject_kind, subjectId: row.subject_id }
  }

  list(actor: ActorContext, query: AgentActionListQuery): AgentActionListResponse {
    const auditInput = {
      approvalMode: query.approvalMode,
      limit: query.limit,
      nonPatientOnly: query.nonPatientOnly,
      offset: query.offset,
      operationId: query.operationId,
      patientId: query.patientId,
      status: query.status,
      subjectId: query.subjectId,
      subjectKind: query.subjectKind,
    }
    try {
      const scope: RepositoryContext = { workspaceId: actor.workspaceId, epoch: actor.epoch }
      const conditions: string[] = ['workspace_id = ?', 'epoch = ?']
      const params: Array<string | number> = [scope.workspaceId, scope.epoch]

      const actorKind = resolveActorKind(actor)
      if (actorKind === 'agent') {
        conditions.push('proposed_by_actor_id = ?')
        params.push(actor.actorId)
      }
      if (query.status !== undefined) {
        conditions.push('status = ?')
        params.push(query.status)
      }
      if (query.operationId !== undefined) {
        conditions.push('operation_id = ?')
        params.push(query.operationId)
      }
      if (query.subjectKind !== undefined) {
        conditions.push('subject_kind = ?')
        params.push(query.subjectKind)
      }
      if (query.subjectId !== undefined) {
        conditions.push('subject_id = ?')
        params.push(query.subjectId)
      }
      if (query.patientId !== undefined) {
        conditions.push('patient_id = ?')
        params.push(query.patientId)
      }
      if (query.approvalMode !== undefined) {
        conditions.push('approval_mode = ?')
        params.push(query.approvalMode)
      }
      if (query.nonPatientOnly === true) {
        conditions.push('patient_id IS NULL')
      }

      const rows = z.array(proposalRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT *
          FROM agent_action_proposal
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, proposal_id DESC
        `).all(...params),
      )

      const visible: AgentActionProposal[] = []
      for (const row of rows) {
        if (actorKind === 'human') {
          const targetOp = this.#operationsById.get(row.operation_id)
          if (targetOp === undefined || !targetOp.roles.includes(actor.roleCode as RoleCode)) {
            continue
          }
          if (!this.#canActorReadProposalSubject(actor, row)) {
            continue
          }
        } else if (actor.delegatedSessionId !== undefined && actor.delegatedSessionId !== null) {
          // 内置助手共用固定主体，按锁定委托岗位及照护团队读取范围隔离提议列表
          const targetOp = this.#operationsById.get(row.operation_id)
          if (targetOp === undefined || !targetOp.roles.includes(actor.roleCode as RoleCode)) {
            continue
          }
          if (row.patient_id === null && row.subject_kind === null && row.subject_id === null) {
            if (row.delegating_actor_id !== actor.delegatingActorId) {
              continue
            }
          } else if (!this.#canActorReadProposalSubject(actor, row)) {
            continue
          }
        }
        visible.push(this.#toProposalView(row))
      }

      const paged = visible.slice(query.offset, query.offset + query.limit)
      const response = agentActionListResponseSchema.parse({
        items: paged,
        total: visible.length,
        limit: query.limit,
        offset: query.offset,
      })
      this.#commands.auditRead(actor, 'agent-action.list', auditInput, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(actor, 'agent-action.list', auditInput, 'failed')
      } catch {
        // 保留原始业务错误
      }
      throw error
    }
  }

  async approve(
    actor: ActorContext,
    input: AgentActionApproveInput,
    idempotencyKey: string,
  ): Promise<AgentActionApproveResponse> {
    if (resolveActorKind(actor) !== 'human') {
      throw new AgentActionProposalError(
        'ROLE_NOT_ALLOWED',
        '只有人类操作者可以批准第 ② 档操作提议',
        403,
      )
    }
    if (actor.practitionerRoleId === undefined || actor.practitionerRoleId.trim().length === 0) {
      throw new AgentActionProposalError(
        'ROLE_NOT_ALLOWED',
        '缺少当前执业岗位，无法批准操作提议',
        403,
      )
    }

    // 幂等重放先查原回执，避免重复执行目标操作。
    const replayed = this.#commands.replayIfExists({
      context: actor,
      dataSchema: agentActionApproveResponseDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input,
      operation: 'agent-action.approve',
    })
    if (replayed !== null) return replayed

    const scope: RepositoryContext = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const isBatch = input.proposalIds.length > 1

    // 批量批准前置约束：先逐条核验存在性、岗位与 D3 范围权限，再校验审批模式，
    // 避免向无权调用者泄露 operationId 或审批模式；含任何 per-item 均整批返回 409。
    if (isBatch) {
      const authorizedRows: ProposalRow[] = []
      for (const proposalId of input.proposalIds) {
        const row = this.#findRow(scope, proposalId)
        if (row === undefined) {
          continue
        }
        const targetOp = this.#operationsById.get(row.operation_id)
        if (targetOp === undefined || !targetOp.roles.includes(actor.roleCode as RoleCode)) {
          throw new AgentActionProposalError(
            'ROLE_NOT_ALLOWED',
            `当前岗位 ${actor.roleCode} 无权审批所选操作提议`,
            403,
          )
        }
        if (!this.#canActorReadProposalSubject(actor, row)) {
          throw new AgentActionProposalError(
            'ROLE_NOT_ALLOWED',
            '当前操作者不在所选提议对应患者或主体的访问范围内，无权批量审批',
            403,
          )
        }
        if (row.status === 'pending' && !this.#canActorWriteProposalSubject(actor, row)) {
          throw new AgentActionProposalError(
            'ROLE_NOT_ALLOWED',
            '当前操作者不在所选提议对应患者或主体的写访问范围内，无权批量审批',
            403,
          )
        }
        authorizedRows.push(row)
      }
      for (const row of authorizedRows) {
        if (row.approval_mode === 'per-item') {
          throw new AgentActionProposalError(
            'PROPOSAL_NOT_BATCH_APPROVABLE',
            `操作 ${row.operation_id} 的审批模式为逐条审批（per-item），禁止批量批准`,
            409,
          )
        }
      }
    }

    const results: AgentActionApproveItemResult[] = []
    for (const proposalId of input.proposalIds) {
      const outcome = await this.#approveSingleItem({
        actor,
        decisionNote: input.decisionNote,
        isBatch,
        proposalId,
        scope,
      })
      results.push(outcome)
    }

    return this.#commands.execute({
      context: actor,
      dataSchema: agentActionApproveResponseDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input,
      operation: 'agent-action.approve',
    }, () => ({
      data: { results },
      effects: results
        .filter(item => item.proposal !== null)
        .map(item => ({
          kind: 'updated' as const,
          reference: `AgentActionProposal/${item.proposalId}`,
          versionId: item.proposal!.updatedAt,
        })),
    }))
  }

  reject(
    actor: ActorContext,
    input: AgentActionRejectInput,
    idempotencyKey: string,
  ): AgentActionRejectResponse {
    if (resolveActorKind(actor) !== 'human') {
      throw new AgentActionProposalError(
        'ROLE_NOT_ALLOWED',
        '只有人类操作者可以拒绝第 ② 档操作提议',
        403,
      )
    }
    if (actor.practitionerRoleId === undefined || actor.practitionerRoleId.trim().length === 0) {
      throw new AgentActionProposalError(
        'ROLE_NOT_ALLOWED',
        '缺少当前执业岗位，无法拒绝操作提议',
        403,
      )
    }

    const scope: RepositoryContext = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    return this.#commands.execute({
      context: actor,
      dataSchema: agentActionRejectResponseDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input,
      operation: 'agent-action.reject',
    }, () => {
      const row = this.#findRow(scope, input.proposalId)
      if (row === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到操作提议 ${input.proposalId}`,
          404,
        )
      }
      if (row.proposed_by_actor_id === actor.actorId) {
        throw new AgentActionProposalError(
          'PROPOSAL_SELF_APPROVAL_FORBIDDEN',
          '提出者不能审批或拒绝自己提出的提议',
          403,
        )
      }
      const targetOp = this.#operationsById.get(row.operation_id)
      if (targetOp === undefined || !targetOp.roles.includes(actor.roleCode as RoleCode)) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          `当前岗位 ${actor.roleCode} 无权审批操作 ${row.operation_id}`,
          403,
        )
      }
      this.#assertActorSubjectWriteAccess(actor, {
        patientId: row.patient_id,
        subjectKind: row.subject_kind,
        subjectId: row.subject_id,
      })
      if (row.status !== 'pending' || row.approval_mode === 'auto') {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_PENDING',
          `操作提议 ${input.proposalId} 当前状态为 ${row.status}，不可拒绝`,
          409,
        )
      }

      const nowIso = this.#now().toISOString()
      const updated = this.#database.driver.prepare(`
        UPDATE agent_action_proposal
        SET status = 'rejected',
            decided_by_actor_id = ?,
            decided_by_practitioner_role_id = ?,
            decided_at = ?,
            decision_note = ?,
            execution_actor_id = NULL,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
          AND status = 'pending' AND approval_mode IN ('per-item', 'batch')
      `).run(
        actor.actorId,
        actor.practitionerRoleId!,
        nowIso,
        input.decisionNote ?? null,
        nowIso,
        scope.workspaceId,
        scope.epoch,
        input.proposalId,
      )
      if (updated.changes !== 1) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_PENDING',
          `操作提议 ${input.proposalId} 状态已变化，不可拒绝`,
          409,
        )
      }

      const rejected = this.#requireProposalView(scope, input.proposalId)
      return {
        data: { proposal: rejected },
        effects: [{
          kind: 'updated' as const,
          reference: `AgentActionProposal/${input.proposalId}`,
          versionId: rejected.updatedAt,
        }],
      }
    })
  }

  // ── Internal Execution Helpers ─────────────────────────────────────────────

  async #executeAutoProposal(input: {
    readonly actor: ActorContext
    readonly canonicalInputJson: string
    readonly parsedTargetInput: unknown
    readonly proposal: AgentActionProposal
    readonly targetOp: HisOperationDefinition
  }): Promise<AgentActionProposal> {
    const scope: RepositoryContext = {
      workspaceId: input.actor.workspaceId,
      epoch: input.actor.epoch,
    }
    if (this.#dispatchRequest === undefined) {
      throw new AgentActionProposalError('DISPATCH_UNAVAILABLE', 'In-process request dispatcher is not attached', 500)
    }

    const versionMismatch = this.#findExpectedVersionMismatch(scope, input.proposal.expectedVersions)
    if (versionMismatch !== undefined) {
      const conflictError = {
        code: 'VERSION_CONFLICT',
        message: versionMismatch,
        httpStatus: 409,
      }
      const nowIso = this.#now().toISOString()
      const updated = this.#database.driver.prepare(`
        UPDATE agent_action_proposal
        SET status = 'failed',
            execution_actor_id = proposed_by_actor_id,
            error_json = ?,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
          AND status = 'pending' AND approval_mode = 'auto'
      `).run(
        JSON.stringify(conflictError),
        nowIso,
        scope.workspaceId,
        scope.epoch,
        input.proposal.proposalId,
      )
      if (updated.changes === 1) {
        this.#recordAutoFailureAudit(input.actor, input.proposal, conflictError)
      }
      return this.#requireProposalView(scope, input.proposal.proposalId)
    }

    const request = this.#buildTargetRequest({
      actor: input.actor,
      executionIdempotencyKey: input.proposal.executionIdempotencyKey,
      parsedTargetInput: input.parsedTargetInput,
      targetOp: input.targetOp,
    })
    const commitHookOp = resolveCommitHookCommandOperation(input.targetOp)
    let markedExecutedInBeforeCommit = false
    let fencingRejected = false

    const dispatchResult = await this.#dispatchWithBeforeCommit({
      beforeCommit: ({ response }) => {
        this.#faultHooks?.beforeTargetBeforeCommit?.(input.proposal)
        const nowIso = this.#now().toISOString()
        const updated = this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET status = 'executed',
              execution_actor_id = proposed_by_actor_id,
              receipt_json = ?,
              error_json = NULL,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'pending' AND approval_mode = 'auto'
        `).run(
          JSON.stringify(response),
          nowIso,
          scope.workspaceId,
          scope.epoch,
          input.proposal.proposalId,
        )
        if (updated.changes !== 1) {
          fencingRejected = true
          throw new AgentActionProposalError(
            'PROPOSAL_NOT_PENDING',
            `免审批提议 ${input.proposal.proposalId} 已不再处于待执行状态，目标操作已回滚`,
            409,
          )
        }
        markedExecutedInBeforeCommit = true
      },
      commitHookOp,
      dispatchContext: {
        actor: input.actor,
        canonicalInputJson: input.canonicalInputJson,
        commandOperation: input.proposal.commandOperation,
        epoch: scope.epoch,
        kind: 'auto-proposal',
        operationId: input.targetOp.id,
        proposalId: input.proposal.proposalId,
        workspaceId: scope.workspaceId,
      },
      request,
    })

    if (markedExecutedInBeforeCommit && this.#faultHooks?.afterAutoAcceptCommit !== undefined) {
      this.#faultHooks.afterAutoAcceptCommit(this.#requireProposalView(scope, input.proposal.proposalId))
    }

    if (dispatchResult.ok) {
      const nowIso = this.#now().toISOString()
      if (!markedExecutedInBeforeCommit) {
        // 幂等重放等未触发 beforeCommit 但返回 2xx 的兜底补记（仍仅在 pending 时更新）。
        this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET status = 'executed',
              execution_actor_id = proposed_by_actor_id,
              receipt_json = ?,
              error_json = NULL,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'pending' AND approval_mode = 'auto'
        `).run(
          JSON.stringify(dispatchResult.body),
          nowIso,
          scope.workspaceId,
          scope.epoch,
          input.proposal.proposalId,
        )
      } else if (
        input.targetOp.id === 'encounter.consultation.ask'
        || input.targetOp.id === 'encounter.consultation.reply.retry'
      ) {
        // 问诊异步回复同步完成后，刷新 receipt_json 为最终完整回执。
        this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET receipt_json = ?, updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'executed' AND approval_mode = 'auto'
        `).run(
          JSON.stringify(dispatchResult.body),
          nowIso,
          scope.workspaceId,
          scope.epoch,
          input.proposal.proposalId,
        )
      }
      return this.#requireProposalView(scope, input.proposal.proposalId)
    }

    if (!fencingRejected && !markedExecutedInBeforeCommit) {
      const nowIso = this.#now().toISOString()
      const updated = this.#database.driver.prepare(`
        UPDATE agent_action_proposal
        SET status = 'failed',
            execution_actor_id = proposed_by_actor_id,
            error_json = ?,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
          AND status = 'pending' AND approval_mode = 'auto'
      `).run(
        JSON.stringify(dispatchResult.error),
        nowIso,
        scope.workspaceId,
        scope.epoch,
        input.proposal.proposalId,
      )
      if (updated.changes === 1) {
        this.#recordAutoFailureAudit(input.actor, input.proposal, dispatchResult.error)
      }
    }

    return this.#requireProposalView(scope, input.proposal.proposalId)
  }

  async #approveSingleItem(input: {
    readonly actor: ActorContext
    readonly decisionNote?: string | undefined
    readonly isBatch: boolean
    readonly proposalId: string
    readonly scope: RepositoryContext
  }): Promise<AgentActionApproveItemResult> {
    const failOrThrow = (
      code: AgentActionProposalErrorCode,
      message: string,
      httpStatus: 400 | 403 | 404 | 409 | 500,
      currentProposal: AgentActionProposal | null,
    ): AgentActionApproveItemResult => {
      if (!input.isBatch) {
        throw new AgentActionProposalError(code, message, httpStatus)
      }
      return {
        proposalId: input.proposalId,
        ok: false,
        proposal: currentProposal,
        error: { code, message, httpStatus },
      }
    }

    const row = this.#findRow(input.scope, input.proposalId)
    if (row === undefined) {
      return failOrThrow('PROPOSAL_NOT_FOUND', `未找到操作提议 ${input.proposalId}`, 404, null)
    }
    const currentView = this.#toProposalView(row)

    const targetOp = this.#operationsById.get(row.operation_id)
    if (targetOp === undefined || !targetOp.roles.includes(input.actor.roleCode as RoleCode)) {
      return failOrThrow(
        'ROLE_NOT_ALLOWED',
        `当前岗位 ${input.actor.roleCode} 无权批准该操作提议`,
        403,
        currentView,
      )
    }
    if (!this.#canActorReadProposalSubject(input.actor, row)) {
      return failOrThrow(
        'ROLE_NOT_ALLOWED',
        '当前操作者不在该患者或主体的访问范围内，无权批准此提议',
        403,
        currentView,
      )
    }
    if (row.proposed_by_actor_id === input.actor.actorId) {
      return failOrThrow(
        'PROPOSAL_SELF_APPROVAL_FORBIDDEN',
        '提出者不能批准自己提出的操作提议',
        403,
        currentView,
      )
    }
    if (input.isBatch && row.approval_mode === 'per-item') {
      return failOrThrow(
        'PROPOSAL_NOT_BATCH_APPROVABLE',
        `操作 ${row.operation_id} 为逐条审批，禁止批量批准`,
        409,
        currentView,
      )
    }
    if (row.status !== 'pending' || row.approval_mode === 'auto') {
      return failOrThrow(
        'PROPOSAL_NOT_PENDING',
        `操作提议 ${input.proposalId} 当前状态为 ${row.status}，不可批准`,
        409,
        currentView,
      )
    }
    const subjectAccessOk = this.#canActorWriteProposalSubject(input.actor, row)
    if (!subjectAccessOk) {
      return failOrThrow(
        'ROLE_NOT_ALLOWED',
        '当前操作者不在该患者或主体的写访问范围内，无权批准此提议',
        403,
        currentView,
      )
    }

    const versionMismatch = this.#findExpectedVersionMismatch(input.scope, currentView.expectedVersions)
    if (versionMismatch !== undefined) {
      return failOrThrow('VERSION_CONFLICT', versionMismatch, 409, currentView)
    }

    if (this.#dispatchRequest === undefined) {
      throw new AgentActionProposalError('DISPATCH_UNAVAILABLE', 'In-process request dispatcher is not attached', 500)
    }

    const parsedTargetInput: unknown = JSON.parse(row.input_json)
    const request = this.#buildTargetRequest({
      actor: input.actor,
      executionIdempotencyKey: row.execution_idempotency_key,
      parsedTargetInput,
      targetOp,
    })
    const commitHookOp = resolveCommitHookCommandOperation(targetOp)
    let markedExecutedInBeforeCommit = false
    let fencingRejected = false

    const dispatchResult = await this.#dispatchWithBeforeCommit({
      beforeCommit: ({ response }) => {
        this.#faultHooks?.beforeTargetBeforeCommit?.(currentView)
        const nowIso = this.#now().toISOString()
        const updated = this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET status = 'executed',
              decided_by_actor_id = ?,
              decided_by_practitioner_role_id = ?,
              decided_at = ?,
              decision_note = ?,
              execution_actor_id = ?,
              receipt_json = ?,
              error_json = NULL,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'pending' AND approval_mode IN ('per-item', 'batch')
        `).run(
          input.actor.actorId,
          input.actor.practitionerRoleId!,
          nowIso,
          input.decisionNote ?? null,
          input.actor.actorId,
          JSON.stringify(response),
          nowIso,
          input.scope.workspaceId,
          input.scope.epoch,
          input.proposalId,
        )
        if (updated.changes !== 1) {
          fencingRejected = true
          throw new AgentActionProposalError(
            'PROPOSAL_NOT_PENDING',
            `操作提议 ${input.proposalId} 已不再处于待审状态，目标操作已回滚`,
            409,
          )
        }
        markedExecutedInBeforeCommit = true
      },
      commitHookOp,
      dispatchContext: {
        actor: input.actor,
        epoch: input.scope.epoch,
        kind: 'approved-proposal',
        operationId: targetOp.id,
        proposalId: input.proposalId,
        workspaceId: input.scope.workspaceId,
      },
      request,
    })

    if (dispatchResult.ok) {
      const nowIso = this.#now().toISOString()
      if (!markedExecutedInBeforeCommit) {
        this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET status = 'executed',
              decided_by_actor_id = ?,
              decided_by_practitioner_role_id = ?,
              decided_at = ?,
              decision_note = ?,
              execution_actor_id = ?,
              receipt_json = ?,
              error_json = NULL,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'pending' AND approval_mode IN ('per-item', 'batch')
        `).run(
          input.actor.actorId,
          input.actor.practitionerRoleId!,
          nowIso,
          input.decisionNote ?? null,
          input.actor.actorId,
          JSON.stringify(dispatchResult.body),
          nowIso,
          input.scope.workspaceId,
          input.scope.epoch,
          input.proposalId,
        )
      } else if (
        targetOp.id === 'encounter.consultation.ask'
        || targetOp.id === 'encounter.consultation.reply.retry'
      ) {
        this.#database.driver.prepare(`
          UPDATE agent_action_proposal
          SET receipt_json = ?, updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
            AND status = 'executed'
        `).run(
          JSON.stringify(dispatchResult.body),
          nowIso,
          input.scope.workspaceId,
          input.scope.epoch,
          input.proposalId,
        )
      }
      return {
        proposalId: input.proposalId,
        ok: true,
        proposal: this.#requireProposalView(input.scope, input.proposalId),
        error: null,
      }
    }

    if (!fencingRejected && !markedExecutedInBeforeCommit) {
      const nowIso = this.#now().toISOString()
      this.#database.driver.prepare(`
        UPDATE agent_action_proposal
        SET status = 'failed',
            decided_by_actor_id = ?,
            decided_by_practitioner_role_id = ?,
            decided_at = ?,
            decision_note = ?,
            execution_actor_id = ?,
            error_json = ?,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
          AND status = 'pending' AND approval_mode IN ('per-item', 'batch')
      `).run(
        input.actor.actorId,
        input.actor.practitionerRoleId!,
        nowIso,
        input.decisionNote ?? null,
        input.actor.actorId,
        JSON.stringify(dispatchResult.error),
        nowIso,
        input.scope.workspaceId,
        input.scope.epoch,
        input.proposalId,
      )
    }

    return {
      proposalId: input.proposalId,
      ok: false,
      proposal: this.#requireProposalView(input.scope, input.proposalId),
      error: dispatchResult.error,
    }
  }

  #buildTargetRequest(input: {
    readonly actor: ActorContext
    readonly executionIdempotencyKey: string
    readonly parsedTargetInput: unknown
    readonly targetOp: HisOperationDefinition
  }): Request {
    const record = (typeof input.parsedTargetInput === 'object' && input.parsedTargetInput !== null)
      ? input.parsedTargetInput as Record<string, unknown>
      : {}
    const pathname = resolveHttpPath(input.targetOp.http.path, record)
    const encodedBody = input.targetOp.http.encodeBody !== undefined
      ? input.targetOp.http.encodeBody(input.parsedTargetInput)
      : input.parsedTargetInput

    const headers = new Headers({
      'content-type': 'application/json',
      'idempotency-key': input.executionIdempotencyKey,
    })
    if (input.actor.practitionerRoleId !== undefined) {
      headers.set('x-clinmesh-practitioner-role', input.actor.practitionerRoleId)
    }

    return new Request(`http://localhost${pathname}`, {
      method: input.targetOp.http.method,
      headers,
      body: JSON.stringify(encodedBody),
    })
  }

  async #dispatchWithBeforeCommit(input: {
    readonly beforeCommit: (ctx: { readonly response: CommandResponse<unknown> }) => void
    readonly commitHookOp: string
    readonly dispatchContext: Parameters<typeof runWithInProcessProposalDispatch>[1]
    readonly request: Request
  }): Promise<
    | { readonly ok: true; readonly body: unknown }
    | {
        readonly ok: false
        readonly error: {
          readonly code: string
          readonly message: string
          readonly httpStatus: number
          readonly reason?: string | undefined
        }
      }
  > {
    const dispatcher = this.#dispatchRequest!
    try {
      const response = await runWithInProcessProposalDispatch(
        input.request.headers,
        input.dispatchContext,
        () => this.#commands.runWithBeforeCommit(
          ctx => input.beforeCommit({ response: ctx.response }),
          () => dispatcher(input.request),
          { operation: input.commitHookOp },
        ),
      )

      let parsedBody: unknown = null
      const text = await response.text()
      if (text.length > 0) {
        try {
          parsedBody = JSON.parse(text)
        } catch {
          parsedBody = { raw: text }
        }
      }

      if (response.ok) {
        return { ok: true, body: parsedBody }
      }

      const parsedErr = errorBodySchema.safeParse(parsedBody)
      if (parsedErr.success) {
        return {
          ok: false,
          error: {
            code: parsedErr.data.error.code,
            message: parsedErr.data.error.message,
            httpStatus: response.status,
            ...(parsedErr.data.error.reason === undefined ? {} : { reason: parsedErr.data.error.reason }),
          },
        }
      }

      return {
        ok: false,
        error: {
          code: 'TARGET_EXECUTION_FAILED',
          message: `目标操作执行返回 HTTP ${response.status}`,
          httpStatus: response.status,
        },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '目标操作执行异常'
      const code = (error instanceof CommandConflictError || error instanceof AgentActionProposalError)
        ? error.code
        : 'TARGET_EXECUTION_ERROR'
      const httpStatus = error instanceof AgentActionProposalError
        ? error.status
        : error instanceof CommandConflictError
          ? 409
          : 500
      return {
        ok: false,
        error: { code, message, httpStatus },
      }
    }
  }

  // ── Subject & Access Helpers ───────────────────────────────────────────────

  #refreshAutoReplayResponse(
    scope: RepositoryContext,
    response: AgentActionProposeResponse,
  ): AgentActionProposeResponse {
    if (response.data.proposal.approvalMode !== 'auto') {
      return response
    }
    const latestRow = this.#findRow(scope, response.data.proposal.proposalId)
    if (latestRow === undefined) {
      return response
    }
    return {
      ...response,
      data: agentActionProposeResponseDataSchema.parse({
        proposal: this.#toProposalView(latestRow),
      }),
    }
  }

  #findExpectedVersionMismatch(
    scope: RepositoryContext,
    expectedVersions: Readonly<Record<string, string>>,
  ): string | undefined {
    for (const [reference, expectedVersion] of Object.entries(expectedVersions)) {
      if (reference === 'epoch') {
        if (scope.epoch !== expectedVersion) {
          return `期望 epoch 版本为 ${expectedVersion}，当前为 ${scope.epoch}`
        }
        continue
      }
      const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$/.exec(reference)
      if (match === null) {
        return `期望版本引用格式无效：${reference}`
      }
      const [, resourceType = '', resourceId = ''] = match
      const resource = this.#fhir.tryRead(scope, resourceType, resourceId)
      const currentVersion = resource?.meta?.versionId
      if (resource === undefined || currentVersion !== expectedVersion) {
        return `期望 ${reference} 版本为 ${expectedVersion}，当前为 ${currentVersion ?? '不存在'}`
      }
    }
    return undefined
  }

  #recordBootRecoveryAudit(
    row: ProposalRow,
    outcome: 'executed' | 'failed',
  ): void {
    const auditHeadExists = this.#database.driver.prepare(
      'SELECT 1 FROM audit_head WHERE workspace_id = ? AND epoch = ?',
    ).get(row.workspace_id, row.epoch)
    if (auditHeadExists === undefined) return

    const runRow = z.object({ scenario_run_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT scenario_run_id
        FROM scenario_run
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY started_at DESC, scenario_run_id DESC
        LIMIT 1
      `).get(row.workspace_id, row.epoch),
    )
    const scenarioRunId = runRow?.scenario_run_id ?? 'boot-recovery'

    this.#commands.recordAuditEvent(
      {
        actorId: 'system-boot-recovery',
        actorKind: 'system',
        epoch: row.epoch,
        practitionerRoleId: row.delegated_practitioner_role_id,
        roleCode: 'administrator',
        scenarioRunId,
        workspaceId: row.workspace_id,
        ...(row.agent_grant_id === null ? {} : { agentGrantId: row.agent_grant_id }),
        ...(row.delegating_actor_id === null ? {} : { delegatingActorId: row.delegating_actor_id }),
        ...(row.delegated_session_id === null ? {} : { delegatedSessionId: row.delegated_session_id }),
      },
      outcome === 'executed'
        ? 'agent-action.auto-recovery.executed'
        : 'agent-action.auto-recovery.failed',
      {
        proposalId: row.proposal_id,
        operationId: row.operation_id,
        executionIdempotencyKey: row.execution_idempotency_key,
        outcome,
      },
      outcome === 'executed' ? 'success' : 'failed',
      {
        action: 'E',
        entityReference: `AgentActionProposal/${row.proposal_id}`,
        entityRole: 'agent-action-proposal-recovery',
        details: [
          { type: 'operationId', value: row.operation_id },
          { type: 'proposedByActorId', value: row.proposed_by_actor_id },
          { type: 'recoveryOutcome', value: outcome },
        ],
      },
    )
  }

  #recordAutoFailureAudit(
    actor: ActorContext,
    proposal: AgentActionProposal,
    error: { readonly code: string; readonly message: string; readonly httpStatus: number },
  ): void {
    this.#commands.recordAuditEvent(
      actor,
      'agent-action.auto.failed',
      {
        proposalId: proposal.proposalId,
        operationId: proposal.operationId,
        executionIdempotencyKey: proposal.executionIdempotencyKey,
        errorCode: error.code,
        httpStatus: error.httpStatus,
      },
      'failed',
      {
        action: 'E',
        entityReference: `AgentActionProposal/${proposal.proposalId}`,
        entityRole: 'agent-action-proposal',
        details: [
          { type: 'operationId', value: proposal.operationId },
          { type: 'errorCode', value: error.code },
          { type: 'httpStatus', value: String(error.httpStatus) },
        ],
      },
    )
  }

  #resolveAndValidateSubjectAnchor(
    scope: RepositoryContext,
    targetOp: HisOperationDefinition,
    parsedTargetInput: unknown,
    explicit: {
      readonly patientId?: string | undefined
      readonly subjectKind?: AgentActionProposalSubjectKind | undefined
      readonly subjectId?: string | undefined
    },
  ): {
    readonly patientId: string | null
    readonly subjectKind: AgentActionProposalSubjectKind | null
    readonly subjectId: string | null
  } {
    const record = (typeof parsedTargetInput === 'object' && parsedTargetInput !== null)
      ? parsedTargetInput as Record<string, unknown>
      : {}

    const isExplicitNonPatientOp = NON_PATIENT_TIER2_OPERATIONS.has(targetOp.id)
    const hasSubjectInputField = !isExplicitNonPatientOp && (
      hasNonEmptyString(record.admissionId)
      || hasNonEmptyString(record.encounterId)
      || hasNonEmptyString(record.caseId)
      || hasNonEmptyString(record.patientId)
      || hasNonEmptyString(record.taskId)
      || hasNonEmptyString(record.requestId)
    )
    const requiresSubjectAnchor = hasSubjectInputField
      || (!isExplicitNonPatientOp && CLINICAL_SUBJECT_OWNER_MODULES.has(targetOp.ownerModule))

    let inferredPatientId: string | undefined
    let inferredSubjectKind: AgentActionProposalSubjectKind | undefined
    let inferredSubjectId: string | undefined

    if (DIAGNOSTIC_RETRY_OPERATIONS.has(targetOp.id)) {
      if (!hasNonEmptyString(record.taskId) || !hasNonEmptyString(record.requestId)) {
        throw new AgentActionProposalError(
          'INVALID_INPUT',
          `医技重试操作 ${targetOp.id} 必须同时提供有效的 taskId 与 requestId`,
          400,
        )
      }
      const task = this.#fhir.tryRead(scope, 'Task', record.taskId)
      const taskEncounterId = task === undefined ? undefined : extractReferenceId(task.encounter, 'Encounter')
      const taskCtx = taskEncounterId === undefined
        ? undefined
        : this.#requestContexts.findByEncounterId(scope, taskEncounterId)
      if (taskCtx === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到医技重试任务 ${record.taskId} 对应的患者就诊主体`,
          404,
        )
      }
      const requestScope = this.#resolveDiagnosticRequestScope?.(scope, record.requestId)
      if (requestScope === undefined) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          `无法核验医技申请 ${record.requestId} 的病例归属，拒绝提出重试提议`,
          403,
        )
      }
      const requestCtx = this.#requestContexts.findByCaseId(scope, requestScope.caseId)
      if (requestCtx === undefined) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          `医技申请 ${record.requestId} 缺少有效就诊主体归属，拒绝提出重试提议`,
          403,
        )
      }
      if (
        requestCtx.patient_id !== taskCtx.patient_id
        || requestCtx.case_id !== taskCtx.case_id
        || requestCtx.encounter_id !== taskCtx.encounter_id
        || (requestScope.executionTaskId !== undefined && requestScope.executionTaskId !== record.taskId)
      ) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          '医技重试的 requestId 与 taskId 不属于同一患者、就诊或申请任务',
          403,
        )
      }
      inferredPatientId = requestCtx.patient_id
      inferredSubjectKind = requestCtx.outpatient_case_id !== null ? 'outpatient' : 'inpatient'
      inferredSubjectId = requestCtx.outpatient_case_id ?? requestCtx.admission_id ?? requestCtx.case_id
    } else if (hasNonEmptyString(record.admissionId)) {
      const ctx = this.#requestContexts.findByCaseId(scope, record.admissionId)
      if (ctx === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到住院记录 ${record.admissionId} 对应的患者主体`,
          404,
        )
      }
      if (
        targetOp.id === 'inpatient.investigation.retry'
        && hasNonEmptyString(record.requestId)
        && this.#resolveDiagnosticRequestScope !== undefined
      ) {
        const requestScope = this.#resolveDiagnosticRequestScope(scope, record.requestId)
        if (requestScope === undefined || requestScope.caseId !== ctx.case_id) {
          throw new AgentActionProposalError(
            'ROLE_NOT_ALLOWED',
            '住院医技重试的 requestId 不属于指定住院记录',
            403,
          )
        }
      }
      inferredPatientId = ctx.patient_id
      inferredSubjectKind = 'inpatient'
      inferredSubjectId = ctx.admission_id ?? record.admissionId
    } else if (hasNonEmptyString(record.encounterId)) {
      const ctx = this.#requestContexts.findByEncounterId(scope, record.encounterId)
      if (ctx === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到就诊记录 ${record.encounterId} 对应的患者主体`,
          404,
        )
      }
      if (hasNonEmptyString(record.taskId)) {
        const task = this.#fhir.tryRead(scope, 'Task', record.taskId)
        const taskEncounterId = task === undefined ? undefined : extractReferenceId(task.encounter, 'Encounter')
        if (taskEncounterId !== undefined && taskEncounterId !== record.encounterId) {
          throw new AgentActionProposalError(
            'ROLE_NOT_ALLOWED',
            '目标操作输入的 taskId 与 encounterId 不属于同一就诊',
            403,
          )
        }
      }
      inferredPatientId = ctx.patient_id
      inferredSubjectKind = ctx.outpatient_case_id !== null ? 'outpatient' : 'inpatient'
      inferredSubjectId = ctx.outpatient_case_id ?? ctx.admission_id ?? record.encounterId
    } else if (!isExplicitNonPatientOp && hasNonEmptyString(record.caseId)) {
      const ctx = this.#requestContexts.findByCaseId(scope, record.caseId)
      if (ctx === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到病例记录 ${record.caseId} 对应的患者主体`,
          404,
        )
      }
      inferredPatientId = ctx.patient_id
      inferredSubjectKind = ctx.outpatient_case_id !== null ? 'outpatient' : 'inpatient'
      inferredSubjectId = ctx.outpatient_case_id ?? ctx.admission_id ?? ctx.case_id
    } else if (hasNonEmptyString(record.taskId)) {
      const task = this.#fhir.tryRead(scope, 'Task', record.taskId)
      const encounterId = task === undefined ? undefined : extractReferenceId(task.encounter, 'Encounter')
      const ctx = encounterId === undefined
        ? undefined
        : this.#requestContexts.findByEncounterId(scope, encounterId)
      if (ctx === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到任务 ${record.taskId} 对应的患者就诊主体`,
          404,
        )
      }
      inferredPatientId = ctx.patient_id
      inferredSubjectKind = ctx.outpatient_case_id !== null ? 'outpatient' : 'inpatient'
      inferredSubjectId = ctx.outpatient_case_id ?? ctx.admission_id ?? encounterId
    } else if (hasNonEmptyString(record.requestId)) {
      const requestScope = this.#resolveDiagnosticRequestScope?.(scope, record.requestId)
      const ctx = requestScope === undefined
        ? undefined
        : this.#requestContexts.findByCaseId(scope, requestScope.caseId)
      if (ctx === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到申请 ${record.requestId} 对应的患者就诊主体`,
          404,
        )
      }
      inferredPatientId = ctx.patient_id
      inferredSubjectKind = ctx.outpatient_case_id !== null ? 'outpatient' : 'inpatient'
      inferredSubjectId = ctx.outpatient_case_id ?? ctx.admission_id ?? ctx.case_id
    } else if (!isExplicitNonPatientOp && hasNonEmptyString(record.patientId)) {
      const patient = this.#fhir.tryRead(scope, 'Patient', record.patientId)
      if (patient === undefined) {
        throw new AgentActionProposalError(
          'PROPOSAL_NOT_FOUND',
          `未找到患者 ${record.patientId}`,
          404,
        )
      }
      inferredPatientId = record.patientId
    }

    let finalSubjectKind = inferredSubjectKind
    let finalSubjectId = inferredSubjectId
    let finalPatientId = inferredPatientId

    if (explicit.subjectKind !== undefined && explicit.subjectId !== undefined) {
      let canonicalExplicitSubjectId = explicit.subjectId
      let explicitPatientId = explicit.patientId
      if (explicit.subjectKind === 'outpatient') {
        const ctx = this.#requestContexts.findByCaseId(scope, explicit.subjectId)
          ?? this.#requestContexts.findByEncounterId(scope, explicit.subjectId)
        if (ctx !== undefined) {
          canonicalExplicitSubjectId = ctx.outpatient_case_id ?? ctx.case_id
          explicitPatientId ??= ctx.patient_id
        }
      } else if (explicit.subjectKind === 'inpatient') {
        const ctx = this.#requestContexts.findByCaseId(scope, explicit.subjectId)
        if (ctx !== undefined) {
          canonicalExplicitSubjectId = ctx.admission_id ?? ctx.case_id
          explicitPatientId ??= ctx.patient_id
        }
      } else if (explicit.subjectKind === 'patient') {
        explicitPatientId ??= explicit.subjectId
      }

      if (finalSubjectKind !== undefined && finalSubjectKind !== explicit.subjectKind) {
        throw new AgentActionProposalError('INVALID_INPUT', '提议声明的 subjectKind 与目标操作输入主体不一致', 400)
      }
      if (finalSubjectId !== undefined && finalSubjectId !== canonicalExplicitSubjectId) {
        throw new AgentActionProposalError('INVALID_INPUT', '提议声明的 subjectId 与目标操作输入主体不一致', 400)
      }
      finalSubjectKind = explicit.subjectKind
      finalSubjectId = canonicalExplicitSubjectId
      if (explicitPatientId !== undefined) {
        if (finalPatientId !== undefined && finalPatientId !== explicitPatientId) {
          throw new AgentActionProposalError('INVALID_INPUT', '提议声明的 patientId 与目标操作输入患者不一致', 400)
        }
        finalPatientId = explicitPatientId
      }
    } else if (explicit.patientId !== undefined) {
      if (finalPatientId !== undefined && finalPatientId !== explicit.patientId) {
        throw new AgentActionProposalError('INVALID_INPUT', '提议声明的 patientId 与目标操作输入患者不一致', 400)
      }
      finalPatientId = explicit.patientId
    }

    if (finalSubjectKind !== undefined && finalPatientId === undefined) {
      throw new AgentActionProposalError(
        'INVALID_INPUT',
        '指定 subjectKind / subjectId 时必须能够解析对应的 patientId',
        400,
      )
    }

    if (requiresSubjectAnchor && finalPatientId === undefined) {
      throw new AgentActionProposalError(
        'ROLE_NOT_ALLOWED',
        `患者或临床域操作 ${targetOp.id} 必须解析到有效患者或就诊主体，禁止降级为非患者提议`,
        403,
      )
    }

    return {
      patientId: finalPatientId ?? null,
      subjectKind: finalSubjectKind ?? null,
      subjectId: finalSubjectId ?? null,
    }
  }

  #assertActorSubjectWriteAccess(
    actor: ActorContext,
    anchor: {
      readonly patientId: string | null
      readonly subjectKind: AgentActionProposalSubjectKind | null
      readonly subjectId: string | null
    },
  ): void {
    if (anchor.patientId === null && anchor.subjectKind === null && anchor.subjectId === null) return
    if (anchor.subjectKind !== null && anchor.subjectId !== null) {
      if (this.#evaluateSubjectAccess === undefined) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          '访问判定服务未配置，拒绝访问主体级操作提议',
          403,
        )
      }
      const decision = this.#evaluateSubjectAccess(actor, {
        subjectKind: anchor.subjectKind,
        subjectId: anchor.subjectId,
        ...(anchor.patientId === null ? {} : { patientId: anchor.patientId }),
      })
      if (!decision.canWrite) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          '当前执业岗位不在该主体的照护团队写访问范围内',
          403,
        )
      }
      return
    }
    if (anchor.patientId !== null) {
      if (this.#evaluatePatientAccess === undefined) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          '访问判定服务未配置，拒绝访问患者级操作提议',
          403,
        )
      }
      const decision = this.#evaluatePatientAccess(actor, anchor.patientId)
      if (!decision.canWrite) {
        throw new AgentActionProposalError(
          'ROLE_NOT_ALLOWED',
          '当前执业岗位不在该患者的写访问范围内',
          403,
        )
      }
      return
    }
    throw new AgentActionProposalError(
      'ROLE_NOT_ALLOWED',
      '提议主体锚点不完整，拒绝访问',
      403,
    )
  }

  #canActorReadProposalSubject(actor: ActorContext, row: ProposalRow): boolean {
    if (row.patient_id === null && row.subject_kind === null && row.subject_id === null) return true
    if (row.subject_kind !== null && row.subject_id !== null) {
      if (this.#evaluateSubjectAccess === undefined) return false
      return this.#evaluateSubjectAccess(actor, {
        subjectKind: row.subject_kind,
        subjectId: row.subject_id,
        ...(row.patient_id === null ? {} : { patientId: row.patient_id }),
      }).canRead
    }
    if (row.patient_id !== null) {
      if (this.#evaluatePatientAccess === undefined) return false
      return this.#evaluatePatientAccess(actor, row.patient_id).canRead
    }
    return false
  }

  #canActorWriteProposalSubject(actor: ActorContext, row: ProposalRow): boolean {
    if (row.patient_id === null && row.subject_kind === null && row.subject_id === null) return true
    if (row.subject_kind !== null && row.subject_id !== null) {
      if (this.#evaluateSubjectAccess === undefined) return false
      return this.#evaluateSubjectAccess(actor, {
        subjectKind: row.subject_kind,
        subjectId: row.subject_id,
        ...(row.patient_id === null ? {} : { patientId: row.patient_id }),
      }).canWrite
    }
    if (row.patient_id !== null) {
      if (this.#evaluatePatientAccess === undefined) return false
      return this.#evaluatePatientAccess(actor, row.patient_id).canWrite
    }
    return false
  }

  // ── DB Row Helpers ─────────────────────────────────────────────────────────

  #findRow(scope: RepositoryContext, proposalId: string): ProposalRow | undefined {
    return proposalRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT *
        FROM agent_action_proposal
        WHERE workspace_id = ? AND epoch = ? AND proposal_id = ?
      `).get(scope.workspaceId, scope.epoch, proposalId),
    )
  }

  #requireProposalView(scope: RepositoryContext, proposalId: string): AgentActionProposal {
    const row = this.#findRow(scope, proposalId)
    if (row === undefined) {
      throw new AgentActionProposalError('PROPOSAL_NOT_FOUND', `未找到操作提议 ${proposalId}`, 404)
    }
    return this.#toProposalView(row)
  }

  #toProposalView(row: ProposalRow): AgentActionProposal {
    const operation = getHisOperation(row.operation_id)
    return agentActionProposalSchema.parse({
      proposalId: row.proposal_id,
      operationId: row.operation_id,
      commandOperation: row.command_operation,
      operationSummary: operation.summary,
      ownerModule: operation.ownerModule,
      allowedRoles: [...operation.roles],
      input: JSON.parse(row.input_json) as unknown,
      expectedVersions: z.record(z.string(), z.string()).parse(JSON.parse(row.expected_versions_json)),
      patientId: row.patient_id,
      subjectKind: row.subject_kind,
      subjectId: row.subject_id,
      proposedByActorId: row.proposed_by_actor_id,
      delegatedPractitionerRoleId: row.delegated_practitioner_role_id,
      agentGrantId: row.agent_grant_id,
      delegatingActorId: row.delegating_actor_id,
      delegatedSessionId: row.delegated_session_id,
      rationale: row.rationale,
      approvalMode: row.approval_mode,
      status: row.status as AgentActionProposalStatus,
      decidedByActorId: row.decided_by_actor_id,
      decidedByPractitionerRoleId: row.decided_by_practitioner_role_id,
      decidedAt: row.decided_at,
      decisionNote: row.decision_note,
      executionActorId: row.execution_actor_id,
      executionIdempotencyKey: row.execution_idempotency_key,
      receipt: row.receipt_json === null ? null : (JSON.parse(row.receipt_json) as unknown),
      error: row.error_json === null ? null : (JSON.parse(row.error_json) as unknown),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }
}
