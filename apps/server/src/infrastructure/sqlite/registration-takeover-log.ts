import { z } from 'zod'
import type { ClinMeshDatabase } from './database.ts'

export const authorityUuidSchema = z.uuid().regex(/^[0-9a-f-]{36}$/)
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const textSchema = z.string().trim().min(1)
export const takeoverConfirmationSchema = z.object({
  mode: z.literal('disaster-recovery'), reason: textSchema, executedBy: textSchema, isolationConfirmation: textSchema,
}).strict()
export type TakeoverConfirmation = z.infer<typeof takeoverConfirmationSchema>

const logSchema = z.object({
  takeover_id: authorityUuidSchema, previous_authority_id: authorityUuidSchema, new_authority_id: authorityUuidSchema,
  recovery_generation: authorityUuidSchema, backup_source: authorityUuidSchema, main_backup_sha256: hashSchema,
  source_state_hash: hashSchema, protected_state_hash: hashSchema, reason: textSchema, isolation_confirmation: textSchema,
  range_start_date: z.iso.date(), range_end_date: z.iso.date(), executed_at: z.iso.datetime({ precision: 3 }), executed_by: textSchema,
}).strict().refine(row => row.new_authority_id === row.recovery_generation && row.previous_authority_id !== row.new_authority_id
  && row.range_start_date <= row.range_end_date)

export function readAuthorityTakeoverLogs(database: ClinMeshDatabase) {
  return z.array(logSchema).parse(database.driver.prepare('SELECT * FROM registration_authority_takeover_log ORDER BY executed_at, takeover_id').all())
}
