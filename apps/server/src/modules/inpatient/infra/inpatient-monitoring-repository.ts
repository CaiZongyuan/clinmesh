import { inpatientVitalSignsValuesSchema } from '@clinmesh/contracts/clinical-scores'
import { roleCodeSchema } from '@clinmesh/contracts/his'
import {
  inpatientActivityLevelSchema,
  inpatientCareEntryKindSchema,
  inpatientDietStatusSchema,
  inpatientFluidCategorySchema,
  inpatientFluidDirectionSchema,
  inpatientGlucoseFlagSchema,
  inpatientGlucoseSlotSchema,
  inpatientNursingLevelSchema,
  inpatientPunctureSiteStatusSchema,
  inpatientShiftCodeSchema,
  inpatientSkinStatusSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const vitalSignsRowSchema = z.object({
  observation_id: z.string().min(1),
  observation_version: z.string().min(1),
  provenance_id: z.string().min(1),
  recorded_at: z.iso.datetime({ offset: true }),
  recorded_by: z.string().min(1),
  revision: z.number().int().positive(),
  vital_json: z.string().min(2),
})

const fluidIoRowSchema = z.object({
  admission_id: z.string().min(1),
  business_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  category: inpatientFluidCategorySchema,
  direction: inpatientFluidDirectionSchema,
  id: z.string().min(1),
  note: z.string().nullable(),
  observation_id: z.string().min(1),
  observation_version: z.string().min(1),
  provenance_id: z.string().min(1),
  recorded_at: z.iso.datetime({ offset: true }),
  recorded_by: z.string().min(1),
  recorded_by_display: z.string().min(1),
  recorded_by_role: roleCodeSchema,
  shift_code: inpatientShiftCodeSchema,
  volume_ml: z.number().int().positive(),
})

const glucoseRowSchema = z.object({
  admission_id: z.string().min(1),
  business_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  flag: inpatientGlucoseFlagSchema,
  id: z.string().min(1),
  note: z.string().nullable(),
  observation_id: z.string().min(1),
  observation_version: z.string().min(1),
  provenance_id: z.string().min(1),
  recorded_at: z.iso.datetime({ offset: true }),
  recorded_by: z.string().min(1),
  recorded_by_display: z.string().min(1),
  recorded_by_role: roleCodeSchema,
  slot: inpatientGlucoseSlotSchema,
  value_mmol_l: z.number().finite().positive(),
})

const dailyCarePayloadSchema = z.object({
  activityLevel: inpatientActivityLevelSchema.optional(),
  bowelBladderSummary: z.string().min(1).max(160).optional(),
  cathetersAndLines: z.array(z.string().min(1).max(80)).default([]),
  dietStatus: inpatientDietStatusSchema.optional(),
  nursingLevel: inpatientNursingLevelSchema.optional(),
  punctureSite: inpatientPunctureSiteStatusSchema.optional(),
  sbarSummary: z.string().min(1).max(800),
  skinStatus: inpatientSkinStatusSchema.optional(),
  sleepSummary: z.string().min(1).max(160).optional(),
  symptomStatus: z.string().min(1).max(300).optional(),
}).strict()

const dailyCareRowSchema = z.object({
  admission_id: z.string().min(1),
  business_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  care_json: z.string().min(2),
  entry_kind: inpatientCareEntryKindSchema,
  escalate_to_doctor: z.union([z.literal(0), z.literal(1)]),
  id: z.string().min(1),
  recorded_at: z.iso.datetime({ offset: true }),
  recorded_by: z.string().min(1),
  recorded_by_display: z.string().min(1),
  recorded_by_role: roleCodeSchema,
  shift_code: inpatientShiftCodeSchema,
})

export type StoredVitalSignsRow = {
  readonly observationId: string
  readonly observationVersion: string
  readonly provenanceId: string
  readonly recordedAt: string
  readonly recordedBy: string
  readonly revision: number
  readonly values: z.infer<typeof inpatientVitalSignsValuesSchema>
}

export type StoredFluidIoRow = z.infer<typeof fluidIoRowSchema>
export type StoredGlucoseRow = z.infer<typeof glucoseRowSchema>
export type StoredDailyCarePayload = z.infer<typeof dailyCarePayloadSchema>
export type StoredDailyCareRow = Omit<z.infer<typeof dailyCareRowSchema>, 'care_json' | 'escalate_to_doctor'> & {
  readonly escalateToDoctor: boolean
  readonly payload: StoredDailyCarePayload
}

/**
 * Owns SQLite persistence for inpatient daily care & health monitoring tables:
 * `inpatient_vital_signs` (read), `inpatient_fluid_io_entry`,
 * `inpatient_glucose_reading`, and `inpatient_daily_care_entry`.
 */
export class InpatientMonitoringRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  listVitalSigns(context: Scope, admissionId: string): StoredVitalSignsRow[] {
    const rows = z.array(vitalSignsRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT revision, vital_json, observation_id, observation_version, provenance_id, recorded_at, recorded_by
        FROM inpatient_vital_signs
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY julianday(recorded_at) ASC, revision ASC
      `).all(context.workspaceId, context.epoch, admissionId),
    )
    return rows.map(row => ({
      observationId: row.observation_id,
      observationVersion: row.observation_version,
      provenanceId: row.provenance_id,
      recordedAt: row.recorded_at,
      recordedBy: row.recorded_by,
      revision: row.revision,
      values: inpatientVitalSignsValuesSchema.parse(JSON.parse(row.vital_json)),
    }))
  }

  listFluidEntries(context: Scope, admissionId: string): StoredFluidIoRow[] {
    return z.array(fluidIoRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, admission_id, direction, category, volume_ml, business_day, shift_code, note,
               observation_id, observation_version, provenance_id,
               recorded_by, recorded_by_display, recorded_by_role, recorded_at
        FROM inpatient_fluid_io_entry
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY julianday(recorded_at) ASC, id ASC
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertFluidEntry(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly businessDay: string
      readonly category: z.infer<typeof inpatientFluidCategorySchema>
      readonly direction: z.infer<typeof inpatientFluidDirectionSchema>
      readonly encounterId: string
      readonly id: string
      readonly note?: string | undefined
      readonly observationId: string
      readonly observationVersion: string
      readonly patientId: string
      readonly provenanceId: string
      readonly recordedAt: string
      readonly recordedBy: string
      readonly recordedByDisplay: string
      readonly recordedByRole: z.infer<typeof roleCodeSchema>
      readonly shiftCode: z.infer<typeof inpatientShiftCodeSchema>
      readonly volumeMl: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_fluid_io_entry (
        workspace_id, epoch, id, admission_id, encounter_id, patient_id,
        direction, category, volume_ml, business_day, shift_code, note,
        observation_id, observation_version, provenance_id,
        recorded_by, recorded_by_display, recorded_by_role, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.id,
      input.admissionId,
      input.encounterId,
      input.patientId,
      input.direction,
      input.category,
      input.volumeMl,
      input.businessDay,
      input.shiftCode,
      input.note ?? null,
      input.observationId,
      input.observationVersion,
      input.provenanceId,
      input.recordedBy,
      input.recordedByDisplay,
      input.recordedByRole,
      input.recordedAt,
    )
  }

  listGlucoseReadings(context: Scope, admissionId: string): StoredGlucoseRow[] {
    return z.array(glucoseRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, admission_id, slot, value_mmol_l, flag, business_day, note,
               observation_id, observation_version, provenance_id,
               recorded_by, recorded_by_display, recorded_by_role, recorded_at
        FROM inpatient_glucose_reading
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY julianday(recorded_at) ASC, id ASC
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertGlucoseReading(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly businessDay: string
      readonly encounterId: string
      readonly flag: z.infer<typeof inpatientGlucoseFlagSchema>
      readonly id: string
      readonly note?: string | undefined
      readonly observationId: string
      readonly observationVersion: string
      readonly patientId: string
      readonly provenanceId: string
      readonly recordedAt: string
      readonly recordedBy: string
      readonly recordedByDisplay: string
      readonly recordedByRole: z.infer<typeof roleCodeSchema>
      readonly slot: z.infer<typeof inpatientGlucoseSlotSchema>
      readonly valueMmolL: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_glucose_reading (
        workspace_id, epoch, id, admission_id, encounter_id, patient_id,
        slot, value_mmol_l, flag, business_day, note,
        observation_id, observation_version, provenance_id,
        recorded_by, recorded_by_display, recorded_by_role, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.id,
      input.admissionId,
      input.encounterId,
      input.patientId,
      input.slot,
      input.valueMmolL,
      input.flag,
      input.businessDay,
      input.note ?? null,
      input.observationId,
      input.observationVersion,
      input.provenanceId,
      input.recordedBy,
      input.recordedByDisplay,
      input.recordedByRole,
      input.recordedAt,
    )
  }

  listDailyCareEntries(context: Scope, admissionId: string): StoredDailyCareRow[] {
    const rows = z.array(dailyCareRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, admission_id, entry_kind, business_day, shift_code, escalate_to_doctor, care_json,
               recorded_by, recorded_by_display, recorded_by_role, recorded_at
        FROM inpatient_daily_care_entry
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY julianday(recorded_at) ASC, id ASC
      `).all(context.workspaceId, context.epoch, admissionId),
    )
    return rows.map(({ care_json, escalate_to_doctor, ...rest }) => ({
      ...rest,
      escalateToDoctor: escalate_to_doctor === 1,
      payload: dailyCarePayloadSchema.parse(JSON.parse(care_json)),
    }))
  }

  insertDailyCareEntry(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly businessDay: string
      readonly encounterId: string
      readonly entryKind: z.infer<typeof inpatientCareEntryKindSchema>
      readonly escalateToDoctor: boolean
      readonly id: string
      readonly patientId: string
      readonly payload: StoredDailyCarePayload
      readonly recordedAt: string
      readonly recordedBy: string
      readonly recordedByDisplay: string
      readonly recordedByRole: z.infer<typeof roleCodeSchema>
      readonly shiftCode: z.infer<typeof inpatientShiftCodeSchema>
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_daily_care_entry (
        workspace_id, epoch, id, admission_id, encounter_id, patient_id,
        entry_kind, business_day, shift_code, escalate_to_doctor, care_json,
        recorded_by, recorded_by_display, recorded_by_role, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.id,
      input.admissionId,
      input.encounterId,
      input.patientId,
      input.entryKind,
      input.businessDay,
      input.shiftCode,
      input.escalateToDoctor ? 1 : 0,
      JSON.stringify(input.payload),
      input.recordedBy,
      input.recordedByDisplay,
      input.recordedByRole,
      input.recordedAt,
    )
  }
}
