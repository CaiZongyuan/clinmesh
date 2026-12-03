import { createHash } from 'node:crypto'
import { canonicalizeJsonValue } from '../domain/inpatient-cost-helpers.ts'

export function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeJsonValue(value))).digest('hex')
}
