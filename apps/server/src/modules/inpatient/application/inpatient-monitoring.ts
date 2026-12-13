import { roleCodeSchema } from '@clinmesh/contracts/his'
import {
  inpatientDailyCareInputSchema,
  inpatientFluidIoInputSchema,
  inpatientGlucoseInputSchema,
  inpatientMonitoringBundleSchema,
  type InpatientDailyCareEntry,
  type InpatientFluidIoEntry,
  type InpatientGlucoseReading,
  type InpatientMonitoringBundle,
  type InpatientMonitoringEventMarker,
  type InpatientVitalSignsHistoryItem,
} from '@clinmesh/contracts/inpatient-monitoring'
import {
  calculateInpatientMews,
  classifyInpatientGlucose,
  deriveInpatientMonitoringSummary,
  resolveShanghaiBusinessDay,
  resolveShanghaiShiftCode,
  summarizeDailyFluidBalances,
} from '@clinmesh/core/inpatient-monitoring'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

const MONITORING_READ_ROLES = ['inpatient-doctor', 'ward-nurse', 'medical-records'] as const
const MONITORING_WRITE_ROLES = ['ward-nurse', 'inpatient-doctor'] as const
const ACTIVE_IN_BED_STATUSES = new Set(['admitted', 'discharge-pending'])

const procedureDisplaySchema = z.object({
  display: z.string().min(1).optional(),
})

function validateObservationTime(timestamp: string, nowIso: string): string {
  const tsMs = Date.parse(timestamp)
  const nowMs = Date.parse(nowIso)
  if (Number.isNaN(tsMs) || tsMs > nowMs + 60_000 || tsMs < nowMs - 30 * 24 * 60 * 60 * 1000) {
    throw new InpatientError(
      'INPATIENT_STATE_CONFLICT',
      '监测记录时间不得晚于当前时间或早于 30 天前',
      409,
    )
  }
  return timestamp
}

function buildMonitoringProvenanceAgents(context: ActorContext, label: string) {
  return [{
    type: { text: label },
    who: {
      display: `${context.roleCode}:${context.actorId}`,
      reference: context.practitionerRoleId === undefined
        ? `Practitioner/${context.practitionerId ?? context.actorId}`
        : `PractitionerRole/${context.practitionerRoleId}`,
    },
  }]
}

function resolveRecorderDisplay(unit: InpatientUnitContext, context: ActorContext): string {
  if (context.practitionerRoleId !== undefined) {
    const practitionerName = unit.external.resolvePractitionerRoleDisplayName(context, context.practitionerRoleId)
    if (practitionerName !== undefined && practitionerName.trim().length > 0) {
      return practitionerName.trim()
    }
  }
  const actorName = unit.external.resolveActorDisplayName(context.actorId)
  if (actorName !== undefined && actorName.trim().length > 0) {
    return actorName.trim()
  }
  return context.actorId
}

export class InpatientMonitoringService {
  readonly #unit: InpatientUnitContext

  constructor(unit: InpatientUnitContext) {
    this.#unit = unit
  }

  readMonitoring(context: ActorContext, admissionId: string): InpatientMonitoringBundle {
    this.#unit.assertReadRole(context, MONITORING_READ_ROLES)
    return this.#unit.external.consistentRead(() => {
      this.#unit.readAdmissionBinding(context, admissionId)
      return this.#buildBundle(context, admissionId)
    })
  }

  recordFluidIo(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFluidIoInputSchema.parse(raw)
    return this.#unit.commands.execute({
      authorize: () => {
        this.#unit.assertRole(context, MONITORING_WRITE_ROLES)
        this.#unit.admissionBinding(context, input.admissionId)
      },
      context,
      dataSchema: inpatientMonitoringBundleSchema,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'inpatient.fluid-io.record',
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const detail = this.#unit.detail(context, input.admissionId).admission
      if (!ACTIVE_IN_BED_STATUSES.has(detail.status)) {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '患者当前不在床，不能录入住院出入量', 409)
      }
      const now = this.#unit.virtualTime(context)
      const recordedAt = input.recordedAt === undefined ? now : validateObservationTime(input.recordedAt, now)
      const businessDay = resolveShanghaiBusinessDay(recordedAt)
      const shiftCode = input.shiftCode ?? resolveShanghaiShiftCode(recordedAt)
      const entryId = uuidv7()
      const effects: CommandEffect[] = []

      const loincCode = input.direction === 'intake'
        ? { code: '9104-1', display: 'Fluid intake' }
        : input.category === 'urine'
          ? { code: '9188-5', display: 'Fluid output urine' }
          : { code: '9187-7', display: 'Fluid output' }

      const observation = transaction.fhir.create(context, {
        category: [{
          coding: [{
            code: 'exam',
            display: 'Exam',
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
          }],
        }],
        code: {
          coding: [{ code: loincCode.code, display: loincCode.display, system: 'http://loinc.org' }],
          text: `${input.direction}:${input.category}`,
        },
        effectiveDateTime: recordedAt,
        encounter: { reference: `Encounter/${detail.id}` },
        id: uuidv7(),
        ...(input.note === undefined ? {} : { note: [{ text: input.note }] }),
        performer: context.practitionerId === undefined ? [] : [{ reference: `Practitioner/${context.practitionerId}` }],
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: `Patient/${detail.patientId}` },
        valueQuantity: {
          code: 'mL',
          system: 'http://unitsofmeasure.org',
          unit: 'mL',
          value: input.volumeMl,
        },
      })
      const observationVersion = observation.meta?.versionId ?? '1'
      effects.push({ kind: 'created', reference: `Observation/${observation.id}`, versionId: observationVersion })

      const provenance = transaction.fhir.createImmutable(context, {
        activity: { text: 'Inpatient fluid intake/output recording' },
        agent: buildMonitoringProvenanceAgents(context, 'Inpatient fluid I/O recorder'),
        id: uuidv7(),
        recorded: now,
        resourceType: 'Provenance',
        target: [{ reference: `Observation/${observation.id}` }],
      })
      effects.push({
        kind: 'created',
        reference: `Provenance/${provenance.id}`,
        versionId: provenance.meta?.versionId ?? '1',
      })

      this.#unit.monitoringRepo.insertFluidEntry(context, {
        admissionId: detail.id,
        businessDay,
        category: input.category,
        direction: input.direction,
        encounterId: detail.id,
        id: entryId,
        note: input.note,
        observationId: observation.id,
        observationVersion,
        patientId: detail.patientId,
        provenanceId: provenance.id,
        recordedAt,
        recordedBy: context.actorId,
        recordedByDisplay: resolveRecorderDisplay(this.#unit, context),
        recordedByRole: roleCodeSchema.parse(context.roleCode),
        shiftCode,
        volumeMl: input.volumeMl,
      })

      return { data: this.#buildBundle(context, detail.id), effects }
    })
  }

  recordGlucose(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientGlucoseInputSchema.parse(raw)
    return this.#unit.commands.execute({
      authorize: () => {
        this.#unit.assertRole(context, MONITORING_WRITE_ROLES)
        this.#unit.admissionBinding(context, input.admissionId)
      },
      context,
      dataSchema: inpatientMonitoringBundleSchema,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'inpatient.glucose.record',
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const detail = this.#unit.detail(context, input.admissionId).admission
      if (!ACTIVE_IN_BED_STATUSES.has(detail.status)) {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '患者当前不在床，不能录入床旁血糖', 409)
      }
      const now = this.#unit.virtualTime(context)
      const recordedAt = input.recordedAt === undefined ? now : validateObservationTime(input.recordedAt, now)
      const businessDay = resolveShanghaiBusinessDay(recordedAt)
      const flag = classifyInpatientGlucose(input.valueMmolL, input.slot)
      const entryId = uuidv7()
      const effects: CommandEffect[] = []

      const observation = transaction.fhir.create(context, {
        category: [{
          coding: [{
            code: 'vital-signs',
            display: 'Vital Signs',
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
          }],
        }],
        code: {
          coding: [{
            code: '14743-9',
            display: 'Glucose [Moles/volume] in Capillary blood by Glucometer',
            system: 'http://loinc.org',
          }],
          text: `POCT glucose (${input.slot})`,
        },
        effectiveDateTime: recordedAt,
        encounter: { reference: `Encounter/${detail.id}` },
        id: uuidv7(),
        ...(input.note === undefined ? {} : { note: [{ text: input.note }] }),
        performer: context.practitionerId === undefined ? [] : [{ reference: `Practitioner/${context.practitionerId}` }],
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: `Patient/${detail.patientId}` },
        valueQuantity: {
          code: 'mmol/L',
          system: 'http://unitsofmeasure.org',
          unit: 'mmol/L',
          value: input.valueMmolL,
        },
      })
      const observationVersion = observation.meta?.versionId ?? '1'
      effects.push({ kind: 'created', reference: `Observation/${observation.id}`, versionId: observationVersion })

      const provenance = transaction.fhir.createImmutable(context, {
        activity: { text: 'Inpatient POCT bedside glucose recording' },
        agent: buildMonitoringProvenanceAgents(context, 'Inpatient POCT glucose recorder'),
        id: uuidv7(),
        recorded: now,
        resourceType: 'Provenance',
        target: [{ reference: `Observation/${observation.id}` }],
      })
      effects.push({
        kind: 'created',
        reference: `Provenance/${provenance.id}`,
        versionId: provenance.meta?.versionId ?? '1',
      })

      this.#unit.monitoringRepo.insertGlucoseReading(context, {
        admissionId: detail.id,
        businessDay,
        encounterId: detail.id,
        flag,
        id: entryId,
        note: input.note,
        observationId: observation.id,
        observationVersion,
        patientId: detail.patientId,
        provenanceId: provenance.id,
        recordedAt,
        recordedBy: context.actorId,
        recordedByDisplay: resolveRecorderDisplay(this.#unit, context),
        recordedByRole: roleCodeSchema.parse(context.roleCode),
        slot: input.slot,
        valueMmolL: input.valueMmolL,
      })

      return { data: this.#buildBundle(context, detail.id), effects }
    })
  }

  recordDailyCare(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDailyCareInputSchema.parse(raw)
    return this.#unit.commands.execute({
      authorize: () => {
        this.#unit.assertRole(context, MONITORING_WRITE_ROLES)
        this.#unit.admissionBinding(context, input.admissionId)
      },
      context,
      dataSchema: inpatientMonitoringBundleSchema,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      idempotencyKey,
      input,
      operation: 'inpatient.daily-care.record',
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const detail = this.#unit.detail(context, input.admissionId).admission
      if (!ACTIVE_IN_BED_STATUSES.has(detail.status)) {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '患者当前不在床，不能录入每日照料或交班记录', 409)
      }
      const now = this.#unit.virtualTime(context)
      const recordedAt = input.recordedAt === undefined ? now : validateObservationTime(input.recordedAt, now)
      const businessDay = resolveShanghaiBusinessDay(recordedAt)
      const shiftCode = input.shiftCode ?? resolveShanghaiShiftCode(recordedAt)
      const entryKind = input.entryKind ?? (context.roleCode === 'inpatient-doctor' ? 'doctor-round' : 'shift-handover')
      const escalateToDoctor = input.escalateToDoctor ?? entryKind === 'escalation'
      const entryId = uuidv7()

      this.#unit.monitoringRepo.insertDailyCareEntry(context, {
        admissionId: detail.id,
        businessDay,
        encounterId: detail.id,
        entryKind,
        escalateToDoctor,
        id: entryId,
        patientId: detail.patientId,
        payload: {
          ...(input.activityLevel === undefined ? {} : { activityLevel: input.activityLevel }),
          ...(input.bowelBladderSummary === undefined ? {} : { bowelBladderSummary: input.bowelBladderSummary }),
          cathetersAndLines: input.cathetersAndLines ?? [],
          ...(input.dietStatus === undefined ? {} : { dietStatus: input.dietStatus }),
          ...(input.nursingLevel === undefined ? {} : { nursingLevel: input.nursingLevel }),
          ...(input.punctureSite === undefined ? {} : { punctureSite: input.punctureSite }),
          sbarSummary: input.sbarSummary,
          ...(input.skinStatus === undefined ? {} : { skinStatus: input.skinStatus }),
          ...(input.sleepSummary === undefined ? {} : { sleepSummary: input.sleepSummary }),
          ...(input.symptomStatus === undefined ? {} : { symptomStatus: input.symptomStatus }),
        },
        recordedAt,
        recordedBy: context.actorId,
        recordedByDisplay: resolveRecorderDisplay(this.#unit, context),
        recordedByRole: roleCodeSchema.parse(context.roleCode),
        shiftCode,
      })

      return { data: this.#buildBundle(context, detail.id), effects: [] }
    })
  }

  #buildBundle(context: ActorContext, admissionId: string): InpatientMonitoringBundle {
    const detail = this.#unit.detail(context, admissionId).admission
    const nowIso = this.#unit.virtualTime(context)
    const readOnly = detail.recordStatus === 'archived' || !ACTIVE_IN_BED_STATUSES.has(detail.status)

    const storedVitals = this.#unit.monitoringRepo.listVitalSigns(context, admissionId)
    const actorDisplayCache = new Map<string, string | undefined>()
    const lookupActorDisplay = (actorId: string): string | undefined => {
      if (actorDisplayCache.has(actorId)) return actorDisplayCache.get(actorId)
      const display = this.#unit.external.resolveActorDisplayName(actorId)
      actorDisplayCache.set(actorId, display)
      return display
    }

    const vitalSignsHistory: InpatientVitalSignsHistoryItem[] = storedVitals.map((row) => {
      const display = lookupActorDisplay(row.recordedBy)
      const mews = calculateInpatientMews({
        consciousness: row.values.consciousness,
        pulseBpm: row.values.pulseBpm,
        respirationBpm: row.values.respirationBpm,
        systolicMmHg: row.values.bloodPressure.systolicMmHg,
        temperatureC: row.values.temperatureC,
      })
      return {
        bloodPressure: row.values.bloodPressure,
        businessDay: resolveShanghaiBusinessDay(row.recordedAt),
        ...(row.values.consciousness === undefined ? {} : { consciousness: row.values.consciousness }),
        ...(row.values.heightCm === undefined ? {} : { heightCm: row.values.heightCm }),
        mews,
        ...(row.values.note === undefined ? {} : { note: row.values.note }),
        observationId: row.observationId,
        observationVersion: row.observationVersion,
        oxygenSaturationPct: row.values.oxygenSaturationPct,
        ...(row.values.oxygenSupport === undefined ? {} : { oxygenSupport: row.values.oxygenSupport }),
        ...(row.values.painNrs === undefined ? {} : { painNrs: row.values.painNrs }),
        provenanceId: row.provenanceId,
        pulseBpm: row.values.pulseBpm,
        recordedAt: row.recordedAt,
        recordedBy: row.recordedBy,
        ...(display === undefined ? {} : { recordedByDisplay: display }),
        respirationBpm: row.values.respirationBpm,
        revision: row.revision,
        shiftCode: row.values.shiftCode ?? resolveShanghaiShiftCode(row.recordedAt),
        temperatureC: row.values.temperatureC,
        ...(row.values.weightKg === undefined ? {} : { weightKg: row.values.weightKg }),
      }
    })

    const vitalSignsRevision = storedVitals.reduce((max, row) => Math.max(max, row.revision), 0)

    const fluidEntries: InpatientFluidIoEntry[] = this.#unit.monitoringRepo
      .listFluidEntries(context, admissionId)
      .map(row => ({
        admissionId: row.admission_id,
        businessDay: row.business_day,
        category: row.category,
        direction: row.direction,
        id: row.id,
        ...(row.note === null ? {} : { note: row.note }),
        observationId: row.observation_id,
        observationVersion: row.observation_version,
        provenanceId: row.provenance_id,
        recordedAt: row.recorded_at,
        recordedBy: row.recorded_by,
        recordedByDisplay: row.recorded_by_display,
        recordedByRole: row.recorded_by_role,
        shiftCode: row.shift_code,
        volumeMl: row.volume_ml,
      }))

    const dailyFluidBalances = summarizeDailyFluidBalances(fluidEntries)

    const glucoseReadings: InpatientGlucoseReading[] = this.#unit.monitoringRepo
      .listGlucoseReadings(context, admissionId)
      .map(row => ({
        admissionId: row.admission_id,
        businessDay: row.business_day,
        flag: row.flag,
        id: row.id,
        ...(row.note === null ? {} : { note: row.note }),
        observationId: row.observation_id,
        observationVersion: row.observation_version,
        provenanceId: row.provenance_id,
        recordedAt: row.recorded_at,
        recordedBy: row.recorded_by,
        recordedByDisplay: row.recorded_by_display,
        recordedByRole: row.recorded_by_role,
        slot: row.slot,
        valueMmolL: row.value_mmol_l,
      }))

    const dailyCareEntries: InpatientDailyCareEntry[] = this.#unit.monitoringRepo
      .listDailyCareEntries(context, admissionId)
      .map(row => ({
        ...(row.payload.activityLevel === undefined ? {} : { activityLevel: row.payload.activityLevel }),
        admissionId: row.admission_id,
        ...(row.payload.bowelBladderSummary === undefined ? {} : { bowelBladderSummary: row.payload.bowelBladderSummary }),
        businessDay: row.business_day,
        cathetersAndLines: row.payload.cathetersAndLines,
        ...(row.payload.dietStatus === undefined ? {} : { dietStatus: row.payload.dietStatus }),
        entryKind: row.entry_kind,
        escalateToDoctor: row.escalateToDoctor,
        id: row.id,
        ...(row.payload.nursingLevel === undefined ? {} : { nursingLevel: row.payload.nursingLevel }),
        ...(row.payload.punctureSite === undefined ? {} : { punctureSite: row.payload.punctureSite }),
        recordedAt: row.recorded_at,
        recordedBy: row.recorded_by,
        recordedByDisplay: row.recorded_by_display,
        recordedByRole: row.recorded_by_role,
        sbarSummary: row.payload.sbarSummary,
        shiftCode: row.shift_code,
        ...(row.payload.skinStatus === undefined ? {} : { skinStatus: row.payload.skinStatus }),
        ...(row.payload.sleepSummary === undefined ? {} : { sleepSummary: row.payload.sleepSummary }),
        ...(row.payload.symptomStatus === undefined ? {} : { symptomStatus: row.payload.symptomStatus }),
      }))

    const clinicalEvents: InpatientMonitoringEventMarker[] = []
    if (detail.admittedAt !== undefined) {
      clinicalEvents.push({
        businessDay: resolveShanghaiBusinessDay(detail.admittedAt),
        id: `event-admitted-${detail.id}`,
        kind: 'admitted',
        labelEn: 'Ward admission',
        labelZh: '入科安床',
        occurredAt: detail.admittedAt,
      })
    }

    const executions = [
      ...this.#unit.surgeryRepo.listExecutions(context, admissionId, 'in-progress'),
      ...this.#unit.surgeryRepo.listExecutions(context, admissionId, 'completed'),
    ]
    for (const execution of executions) {
      let procDisplay = '手术/介入操作'
      try {
        const parsed = procedureDisplaySchema.safeParse(JSON.parse(execution.actual_procedure_json))
        if (parsed.success && parsed.data.display !== undefined) {
          procDisplay = parsed.data.display
        }
      } catch {
        // Keep generic display when JSON cannot be parsed.
      }
      clinicalEvents.push({
        businessDay: resolveShanghaiBusinessDay(execution.performed_at),
        id: `event-surgery-start-${execution.execution_id}`,
        kind: 'surgery-started',
        labelEn: `Procedure: ${procDisplay}`,
        labelZh: `实施：${procDisplay}`,
        occurredAt: execution.performed_at,
      })
      if (execution.completed_at !== null && execution.completed_at !== execution.performed_at) {
        clinicalEvents.push({
          businessDay: resolveShanghaiBusinessDay(execution.completed_at),
          id: `event-surgery-complete-${execution.execution_id}`,
          kind: 'surgery-completed',
          labelEn: `Completed: ${procDisplay}`,
          labelZh: `术毕：${procDisplay}`,
          occurredAt: execution.completed_at,
        })
      }
    }
    clinicalEvents.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))

    const daySet = new Set<string>([resolveShanghaiBusinessDay(nowIso)])
    for (const v of vitalSignsHistory) daySet.add(v.businessDay)
    for (const f of fluidEntries) daySet.add(f.businessDay)
    for (const g of glucoseReadings) daySet.add(g.businessDay)
    for (const c of dailyCareEntries) daySet.add(c.businessDay)
    const businessDays = [...daySet].sort((a, b) => a.localeCompare(b))

    const summary = deriveInpatientMonitoringSummary({
      dailyCareEntries,
      dailyFluidBalances,
      glucoseReadings,
      nowIso,
      vitalSignsHistory,
    })

    return inpatientMonitoringBundleSchema.parse({
      admissionId: detail.id,
      businessDays,
      clinicalEvents,
      dailyCareEntries,
      dailyFluidBalances,
      encounterId: detail.id,
      encounterVersion: detail.versionId,
      fluidEntries,
      glucoseReadings,
      readOnly,
      summary,
      vitalSignsHistory,
      vitalSignsRevision,
    })
  }
}
