import { AsyncLocalStorage } from 'node:async_hooks'
import type { AgentActionProposalSubjectKind } from '@clinmesh/contracts/agent-actions'
import type { RoleCode } from '@clinmesh/contracts/his'
import type { ActorContext } from './command-executor.ts'
import { createPortToken, type RepositoryContext } from './unit-of-work.ts'

export interface InProcessAutoProposalDispatchContext {
  readonly kind: 'auto-proposal'
  readonly proposalId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly operationId: string
  readonly commandOperation: string
  readonly canonicalInputJson: string
  readonly actor: ActorContext
}

export interface InProcessApprovedProposalDispatchContext {
  readonly kind: 'approved-proposal'
  readonly proposalId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly operationId: string
  readonly actor: ActorContext
}

export type InProcessProposalDispatchContext =
  | InProcessAutoProposalDispatchContext
  | InProcessApprovedProposalDispatchContext

/**
 * 进程内不可伪造的分发上下文绑定：
 * 仅允许内核 `AgentActionProposalService` 在进程内为构造出的 `Request.headers` 写入，
 * 外部 HTTP 请求无论携带何种请求头都无法进入此 WeakMap 或 AsyncLocalStorage。
 */
const proposalDispatchContextByHeaders = new WeakMap<Headers, InProcessProposalDispatchContext>()
const proposalDispatchStorage = new AsyncLocalStorage<InProcessProposalDispatchContext>()

export function runWithInProcessProposalDispatch<T>(
  headers: Headers,
  context: InProcessProposalDispatchContext,
  work: () => T,
): T {
  proposalDispatchContextByHeaders.set(headers, context)
  return proposalDispatchStorage.run(context, work)
}

export function getInProcessProposalDispatchContext(
  headers: Headers,
): InProcessProposalDispatchContext | undefined {
  const bound = proposalDispatchContextByHeaders.get(headers)
  if (bound !== undefined) return bound
  return undefined
}

export function getActiveInProcessAutoProposalContext(): InProcessAutoProposalDispatchContext | undefined {
  const current = proposalDispatchStorage.getStore()
  if (current?.kind === 'auto-proposal') return current
  return undefined
}

export function isVerifiedInProcessAutoProposalContext(context: ActorContext): boolean {
  if (context.autoProposalId === undefined) return false
  const active = getActiveInProcessAutoProposalContext()
  return active !== undefined
    && active.proposalId === context.autoProposalId
    && active.workspaceId === context.workspaceId
    && active.epoch === context.epoch
    && active.actor.actorId === context.actorId
}

/**
 * 内置临床助手进程内委托会话请求上下文（不含任何医生 Cookie 或口令凭据）。
 * 仅允许进程内调用方通过 WeakMap 绑定至 `Request.headers`，外部 HTTP 请求无法伪造。
 */
export interface InProcessDelegatedSessionRequestContext {
  readonly actorId: string
  readonly delegatingActorId: string
  readonly delegatedSessionId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly practitionerRoleId: string
  readonly practitionerId: string
  readonly roleCode: RoleCode
  readonly organizationId: string
  readonly locationId: string
}

const delegatedSessionRequestByHeaders = new WeakMap<Headers, InProcessDelegatedSessionRequestContext>()

export function bindInProcessDelegatedSessionRequest(
  headers: Headers,
  context: InProcessDelegatedSessionRequestContext,
): void {
  delegatedSessionRequestByHeaders.set(headers, context)
}

export function getInProcessDelegatedSessionRequest(
  headers: Headers,
): InProcessDelegatedSessionRequestContext | undefined {
  return delegatedSessionRequestByHeaders.get(headers)
}

/**
 * 抽象委托会话核验端口：
 * 供 `identity` 网关、免审批后台任务复检与回执查询核验内置助手的真实持久化委托会话（及测试夹具覆写）。
 */
export interface VerifiedDelegatedSession {
  readonly actorId: string
  readonly delegatingActorId: string
  readonly delegatedSessionId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly practitionerRoleId: string
  readonly practitionerId: string
  readonly roleCode: RoleCode
  readonly organizationId: string
  readonly locationId: string
}

export interface DelegatedSessionVerifierPort {
  resolveFromHeaders(headers: Headers): VerifiedDelegatedSession | undefined
  verifySession(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly actorId: string
    readonly delegatingActorId: string
    readonly delegatedSessionId: string
    readonly practitionerRoleId: string
  }): boolean
}

export const DELEGATED_SESSION_VERIFIER_PORT = createPortToken<DelegatedSessionVerifierPort>(
  'kernel.delegated-session-verifier',
)

/**
 * 内核免审批提议核验端口，供 `identity` 网关在进程内分发、后台任务授权复检与回执查询时核验提议状态。
 */
export interface AutoProposalVerifierPort {
  verifyPendingAutoProposalForDispatch(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly proposalId: string
    readonly proposedByActorId: string
    readonly operationId: string
    readonly canonicalInputJson: string
  }): {
    readonly ok: boolean
    readonly agentGrantId: string | null
    readonly delegatingActorId: string | null
    readonly delegatedSessionId: string | null
    readonly delegatedPractitionerRoleId: string | null
  }

  isAutoProposalAuthorizedForBackground(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly proposalId: string
    readonly actorId: string
    readonly agentGrantId?: string | undefined
    readonly delegatedSessionId?: string | undefined
    readonly operations: readonly string[]
  }): {
    readonly ok: boolean
    readonly operationId?: string | undefined
  }

  hasActiveOrExecutedAutoProposal(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly actorId: string
    readonly agentGrantId?: string | undefined
    readonly delegatedSessionId?: string | undefined
    readonly operationId: string
  }): boolean
}

/**
 * 主体关闭自动过期低层端口，供门诊完诊与住院离院等事务在同事务内将所属未决提议置为 `expired`。
 */
export interface AgentActionProposalSubjectLifecyclePort {
  expirePendingProposalsForSubject(
    scope: RepositoryContext,
    input: {
      readonly subjectKind: AgentActionProposalSubjectKind
      readonly subjectId: string
      readonly expiredAt: string
    },
  ): number
}

export const AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT = createPortToken<AgentActionProposalSubjectLifecyclePort>(
  'kernel.agent-action-proposal-subject-lifecycle',
)
