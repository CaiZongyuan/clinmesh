import { createHash } from 'node:crypto'
import {
  STAFF_PASSWORD_MAX_LENGTH,
  STAFF_PASSWORD_MIN_LENGTH,
} from '@clinmesh/contracts/staff-accounts'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../infrastructure/sqlite/workspace-repository.ts'
import {
  SqliteEpochClockStateStore,
  createBusinessClock,
} from './business-clock.ts'

export const LIVE_DEFAULT_WORKSPACE_ID = 'workspace-live'
export const LIVE_DEFAULT_WORKSPACE_NAME = '临床诊疗工作区'
export const LIVE_PERMANENT_EPOCH = 'epoch-live'
export const LIVE_PERMANENT_SCENARIO_RUN_ID = 'live-run-1'
export const LIVE_BASELINE_SCENARIO_ID = 'live-clinical-baseline-v1'
export const LIVE_DEFAULT_HOSPITAL_ORGANIZATION_ID = 'organization-hospital'
export const LIVE_DEFAULT_HOSPITAL_NAME = '本院'
export const LIVE_DEFAULT_ADMIN_DEPARTMENT_ID = 'department-administration'
export const LIVE_DEFAULT_ADMIN_DEPARTMENT_NAME = '医院管理科'
export const LIVE_DEFAULT_ADMIN_LOCATION_ID = 'location-administration'

export type LiveWorldInitErrorCode =
  | 'LIVE_INIT_DATABASE_NOT_EMPTY'
  | 'LIVE_INIT_INVALID_INPUT'
  | 'LIVE_INIT_PASSWORD_ARG_FORBIDDEN'
  | 'LIVE_INIT_PASSWORD_ENV_FORBIDDEN'
  | 'LIVE_INIT_PASSWORD_REQUIRED'
  | 'LIVE_INIT_PASSWORD_TOO_LONG'
  | 'LIVE_INIT_PASSWORD_TOO_SHORT'

export class LiveWorldInitError extends Error {
  readonly code: LiveWorldInitErrorCode

  constructor(code: LiveWorldInitErrorCode, message: string) {
    super(message)
    this.name = 'LiveWorldInitError'
    this.code = code
  }
}

/**
 * 校验真实世界管理员与职工口令长度（仅要求至少 12 位、至多 128 位，不设字符类别限制）。
 */
export function assertValidLiveInitPassword(password: string): void {
  if (password.length === 0) {
    throw new LiveWorldInitError(
      'LIVE_INIT_PASSWORD_REQUIRED',
      'Administrator password is required and must be provided via interactive prompt or stdin',
    )
  }
  if (password.length < STAFF_PASSWORD_MIN_LENGTH) {
    throw new LiveWorldInitError(
      'LIVE_INIT_PASSWORD_TOO_SHORT',
      `Administrator password must be at least ${STAFF_PASSWORD_MIN_LENGTH} characters`,
    )
  }
  if (password.length > STAFF_PASSWORD_MAX_LENGTH) {
    throw new LiveWorldInitError(
      'LIVE_INIT_PASSWORD_TOO_LONG',
      `Administrator password must be at most ${STAFF_PASSWORD_MAX_LENGTH} characters`,
    )
  }
}

export interface InitializeLiveWorkspaceKernelInput {
  readonly workspaceId?: string
  readonly workspaceName?: string
  readonly epoch?: string
  readonly scenarioRunId?: string
  readonly scenarioId?: string
  readonly now?: () => Date
}

export interface InitializeLiveWorkspaceKernelResult {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly worldMode: 'live'
  readonly epoch: string
  readonly scenarioRunId: string
  readonly scenarioId: string
  readonly clockMode: 'wall'
  readonly createdAt: string
}

/**
 * 在空库上建立唯一 `world_mode = 'live'` 工作区、唯一常驻 Epoch、常驻场景运行、
 * 审计链起点与基线时钟状态，并校验业务时钟运行于 `wall` 模式。
 * 调用方可在外层事务内或独立调用（支持幂等空库检查，非空库零写入拒绝）。
 */
export function initializeLiveWorkspaceKernel(
  database: ClinMeshDatabase,
  input: InitializeLiveWorkspaceKernelInput = {},
): InitializeLiveWorkspaceKernelResult {
  const workspaceId = (input.workspaceId ?? LIVE_DEFAULT_WORKSPACE_ID).trim()
  const workspaceName = (input.workspaceName ?? LIVE_DEFAULT_WORKSPACE_NAME).trim()
  const epoch = (input.epoch ?? LIVE_PERMANENT_EPOCH).trim()
  const scenarioRunId = (input.scenarioRunId ?? LIVE_PERMANENT_SCENARIO_RUN_ID).trim()
  const scenarioId = (input.scenarioId ?? LIVE_BASELINE_SCENARIO_ID).trim()

  if (
    workspaceId.length === 0
    || workspaceName.length === 0
    || epoch.length === 0
    || scenarioRunId.length === 0
    || scenarioId.length === 0
  ) {
    throw new LiveWorldInitError(
      'LIVE_INIT_INVALID_INPUT',
      'workspaceId, workspaceName, epoch, scenarioRunId, and scenarioId must be non-empty strings',
    )
  }

  const nowFn = input.now ?? (() => new Date())
  const wallClock = createBusinessClock({ mode: 'wall', now: nowFn })
  const createdAt = wallClock.now({ workspaceId, epoch, scenarioRunId })
  const workspaceRepo = new WorkspaceRepository(database)
  const clockState = new SqliteEpochClockStateStore(database)

  const existingWorkspaces = workspaceRepo.listWorkspaceWorldModes()
  if (existingWorkspaces.length > 0) {
    throw new LiveWorldInitError(
      'LIVE_INIT_DATABASE_NOT_EMPTY',
      `Database already contains workspace(s) (${existingWorkspaces.map(w => w.workspaceId).join(', ')}); live initialization requires an empty database`,
    )
  }

  const baselineStateHash = createHash('sha256')
    .update(JSON.stringify({
      clockMode: wallClock.mode,
      epoch,
      scenarioId,
      scenarioRunId,
      worldMode: 'live',
      workspaceId,
    }))
    .digest('hex')

  const execute = (): void => {
    workspaceRepo.install({
      createdAt,
      epoch,
      scenarioId,
      scenarioRunId,
      workspaceId,
      workspaceName,
      worldMode: 'live',
    })
    clockState.seedEpochState({
      workspaceId,
      epoch,
      scenarioRunId,
      scenarioId,
      deterministicSeed: 0,
      virtualTime: createdAt,
      initialStateHash: baselineStateHash,
    })
  }

  if (database.driver.inTransaction) {
    execute()
  } else {
    database.driver.transaction(execute).immediate()
  }

  return {
    workspaceId,
    workspaceName,
    worldMode: 'live',
    epoch,
    scenarioRunId,
    scenarioId,
    clockMode: wallClock.mode,
    createdAt,
  }
}
