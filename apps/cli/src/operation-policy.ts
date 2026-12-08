import type { AgentCapabilityGrantPurpose } from '@clinmesh/contracts/agent'
import type { WorldMode } from '@clinmesh/contracts/his'
import {
  isHumanOnlyNoAgentGrantOperation,
  type HisOperationDefinition,
} from '@clinmesh/contracts/his-operations'

export class CliProblem extends Error {
  readonly exitCode: number
  readonly problem: {
    code: string
    conflict?: unknown
    correlationId?: string
    idempotencyKey?: string
    message: string
    operationId?: string
    outcome: 'ambiguous' | 'definitely_not_sent'
    retryable: boolean
    type: string
  }

  constructor(
    exitCode: number,
    problem: CliProblem['problem'],
  ) {
    super(problem.message)
    this.name = 'CliProblem'
    this.exitCode = exitCode
    this.problem = problem
  }
}

export function assertCliOperationPolicy(input: {
  readonly authMode: 'agent' | 'human'
  readonly grantOperationIds?: readonly string[]
  readonly grantPurpose?: AgentCapabilityGrantPurpose
  readonly idempotencyKey?: string
  readonly operation: Pick<HisOperationDefinition, 'id' | 'identities' | 'worlds'>
  readonly worldMode: WorldMode
}): void {
  const { authMode, grantOperationIds, grantPurpose, idempotencyKey, operation, worldMode } = input
  // 1. World
  if (!operation.worlds.includes(worldMode)) {
    throw new CliProblem(3, {
      code: 'OPERATION_WORLD_NOT_ALLOWED',
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      message: `Operation ${operation.id} is not available in the ${worldMode} world`,
      operationId: operation.id,
      outcome: 'definitely_not_sent',
      retryable: false,
      type: 'authorization',
    })
  }
  // 2. Agent Grant allowlist (Bearer agent only)
  if (authMode === 'agent' && !(grantOperationIds?.includes(operation.id) ?? false)) {
    throw new CliProblem(3, {
      code: 'OPERATION_NOT_ALLOWED',
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      message: `Operation ${operation.id} is not allowed by this Agent Grant`,
      operationId: operation.id,
      outcome: 'definitely_not_sent',
      retryable: false,
      type: 'authorization',
    })
  }
  // 3. Identity / sandbox evaluation grant
  if (authMode === 'human') {
    if (!operation.identities.includes('human')) {
      throw new CliProblem(3, {
        code: 'OPERATION_IDENTITY_NOT_ALLOWED',
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        message: `Operation ${operation.id} is not allowed for human identity`,
        operationId: operation.id,
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authorization',
      })
    }
    return
  }
  const purpose = grantPurpose ?? 'assist'
  const identityAllowed = !isHumanOnlyNoAgentGrantOperation(operation.id)
    && !(purpose === 'evaluation' && worldMode !== 'sandbox')
    && (
      operation.identities.includes('agent')
      || (purpose === 'evaluation' && worldMode === 'sandbox' && operation.identities.includes('human'))
    )
  if (!identityAllowed) {
    throw new CliProblem(3, {
      code: 'OPERATION_IDENTITY_NOT_ALLOWED',
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      message: `Operation ${operation.id} is not allowed for ${purpose} Agent Grants`,
      operationId: operation.id,
      outcome: 'definitely_not_sent',
      retryable: false,
      type: 'authorization',
    })
  }
}
