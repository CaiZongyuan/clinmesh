import { createHash } from 'node:crypto'
import type { ApiConflict } from '@clinmesh/contracts/his'
import {
  DiagnosticsError,
  type DiagnosticsContextPort,
  type DiagnosticsErrorStatus,
  type DiagnosticsWorkflowErrorCode,
} from '../ports.ts'

export function createDiagnosticsWorkflowError(
  contextPort: DiagnosticsContextPort,
  code: DiagnosticsWorkflowErrorCode,
  message: string,
  conflict?: ApiConflict,
): Error {
  if (contextPort.createWorkflowError !== undefined) {
    return contextPort.createWorkflowError(code, message, conflict)
  }
  return new DiagnosticsError(code, message, code === 'ROLE_NOT_ALLOWED' ? 403 : 409, conflict)
}

export function createDiagnosticsInpatientError(
  contextPort: DiagnosticsContextPort,
  code: string,
  message: string,
  status: DiagnosticsErrorStatus = 409,
): Error {
  if (contextPort.createInpatientError !== undefined) {
    return contextPort.createInpatientError(code, message, status)
  }
  return new DiagnosticsError(code, message, status)
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

export function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}
