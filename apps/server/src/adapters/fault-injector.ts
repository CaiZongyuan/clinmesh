import type { SyncQueryErrorCode } from '@clinmesh/contracts/narrow-ports'

export type AdapterFaultKind =
  | 'timeout'
  | 'unavailable'
  | 'invalid-response'
  | 'unauthorized'
  | 'revoked'
  | 'ambiguous-write-committed'
  | 'ambiguous-write-pending'
  | 'ambiguous-write-lost'

export interface ProgrammedAdapterFault {
  readonly kind: AdapterFaultKind
  readonly reason?: string | undefined
}

/**
 * Programmable fault injector shared by all reference narrow-port adapters /
 * test doubles. Never talks to any external hospital system.
 */
export class ProgrammableFaultController {
  readonly #queued = new Map<string, ProgrammedAdapterFault[]>()
  readonly #persistent = new Map<string, ProgrammedAdapterFault>()

  enqueueFault(operation: string, fault: ProgrammedAdapterFault): void {
    const existing = this.#queued.get(operation)
    if (existing !== undefined) {
      existing.push(fault)
    } else {
      this.#queued.set(operation, [fault])
    }
  }

  setPersistentFault(operation: string, fault: ProgrammedAdapterFault | undefined): void {
    if (fault === undefined) {
      this.#persistent.delete(operation)
    } else {
      this.#persistent.set(operation, fault)
    }
  }

  consumeFault(operation: string): ProgrammedAdapterFault | undefined {
    const queue = this.#queued.get(operation)
    if (queue !== undefined && queue.length > 0) {
      return queue.shift()
    }
    return this.#persistent.get(operation)
  }

  reset(): void {
    this.#queued.clear()
    this.#persistent.clear()
  }
}

export function faultToSyncQueryUnknown(fault: ProgrammedAdapterFault): {
  readonly status: 'unknown'
  readonly provider: 'external-adapter'
  readonly reason: string
  readonly errorCode: SyncQueryErrorCode
  readonly retryable: boolean
} {
  switch (fault.kind) {
    case 'timeout':
      return {
        status: 'unknown',
        provider: 'external-adapter',
        reason: fault.reason ?? '外部院内接口查询超时',
        errorCode: 'timeout',
        retryable: true,
      }
    case 'unavailable':
      return {
        status: 'unknown',
        provider: 'external-adapter',
        reason: fault.reason ?? '外部院内接口暂不可用',
        errorCode: 'upstream-unavailable',
        retryable: true,
      }
    case 'invalid-response':
      return {
        status: 'unknown',
        provider: 'external-adapter',
        reason: fault.reason ?? '外部院内接口返回了非法响应结构',
        errorCode: 'invalid-response',
        retryable: false,
      }
    case 'unauthorized':
      return {
        status: 'unknown',
        provider: 'external-adapter',
        reason: fault.reason ?? '外部接口鉴权失败（严禁自动重试）',
        errorCode: 'unauthorized',
        retryable: false,
      }
    case 'revoked':
      return {
        status: 'unknown',
        provider: 'external-adapter',
        reason: fault.reason ?? '外部凭证或人员权限已吊销（严禁自动重试）',
        errorCode: 'revoked',
        retryable: false,
      }
    default:
      return {
        status: 'unknown',
        provider: 'external-adapter',
        reason: fault.reason ?? '外部接口状态未知',
        errorCode: 'unknown',
        retryable: false,
      }
  }
}
