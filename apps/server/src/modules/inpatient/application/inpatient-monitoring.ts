import { roleCodeSchema } from '@clinmesh/contracts/his'
import {
  inpatientDailyCareInputSchema,
  inpatientFluidIoInputSchema,
  inpatientGlucoseInputSchema,
  inpatientMonitoringBundleSchema,
  inpatientWardMonitoringOverviewSchema,
  type InpatientDailyCareEntry,
  type InpatientFluidIoEntry,
  type InpatientGlucoseReading,
  type InpatientMonitoringBundle,
  type InpatientMonitoringEventMarker,
  type InpatientVitalSignsHistoryItem,
  type InpatientWardBedMonitoringItem,
  type InpatientWardBedRiskTier,
  type InpatientWardMonitoringOverview,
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
import type { ActorContext, CommandEffect, CommandTransaction } from '../../../kernel/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import {
  INPATIENT_CLINICAL_ROLES,
  formatInpatientConceptLabel,
  parseInpatientConcept,
} from '../domain/inpatient-rules.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

const MONITORING_READ_ROLES = ['inpatient-doctor', 'ward-nurse', 'medical-records'] as const
const MONITORING_WRITE_ROLES = ['ward-nurse', 'inpatient-doctor'] as const
const ACTIVE_IN_BED_STATUSES = new Set(['admitted', 'discharge-pending'])
const PENDING_SURGERY_STATUSES = new Set(['requested', 'preop-checked', 'consented', 'in-progress', 'standby-pci'])
const PENDING_INVESTIGATION_STATUSES = new Set(['issued', 'accepted', 'in-progress'])

const procedureDisplaySchema = z.object({
  coding: z.object({
    display: z.string().min(1).optional(),
  }).optional(),
  display: z.string().min(1).optional(),
})

function calculateStayDay(startIso: string, nowIso: string): number {
  const startDay = resolveShanghaiBusinessDay(startIso)
  const currentDay = resolveShanghaiBusinessDay(nowIso)
  const startMs = Date.parse(`${startDay}T00:00:00Z`)
  const currentMs = Date.parse(`${currentDay}T00:00:00Z`)
  if (Number.isNaN(startMs) || Number.isNaN(currentMs)) return 1
  return Math.max(1, Math.floor((currentMs - startMs) / 86_400_000) + 1)
}

function resolveBedRiskTier(input: {
  readonly hasStandbyPciDecision: boolean
  readonly summary: InpatientMonitoringBundle['summary']
}): InpatientWardBedRiskTier {
  const { hasStandbyPciDecision, summary } = input
  const mews = summary.latestMews
  if (
    mews?.riskLevel === 'high'
    || mews?.singleParameterCritical === true
    || (mews !== null && mews.total >= 4)
    || summary.watchFlags.some(flag => flag.severity === 'critical')
  ) {
    return 'high'
  }
  if (
    mews?.riskLevel === 'medium'
    || summary.unacknowledgedEscalationCount > 0
    || hasStandbyPciDecision
    || summary.watchFlags.length >= 2
  ) {
    return 'medium'
  }
  if (mews?.riskLevel === 'watch' || summary.watchFlags.length > 0) {
    return 'watch'
  }
  return 'low'
}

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

  readWardMonitoringOverview(context: ActorContext, rawWardId?: string): InpatientWardMonitoringOverview {
    this.#unit.assertReadRole(context, MONITORING_READ_ROLES)
    return this.#unit.external.consistentRead(() => {
      const nowIso = this.#unit.virtualTime(context)
      const scoped = (INPATIENT_CLINICAL_ROLES as readonly string[]).includes(context.roleCode)
      const allowedWards = this.#unit.catalogRepository.listInpatientWards(
        context.workspaceId,
        context.epoch,
        scoped
          ? { organizationId: context.organizationId ?? '', wardId: context.locationId ?? '' }
          : undefined,
      )
      const requestedWardId = rawWardId?.trim()
      const wards = requestedWardId === undefined || requestedWardId.length === 0
        ? allowedWards
        : allowedWards.filter(ward => ward.ward_id === requestedWardId)

      if (requestedWardId !== undefined && requestedWardId.length > 0 && wards.length === 0) {
        const exists = this.#unit.catalogRepository.findInpatientWard(context.workspaceId, context.epoch, requestedWardId)
        if (exists !== undefined) {
          throw new InpatientError('INPATIENT_ROLE_FORBIDDEN', '当前岗位无权查看其他病区的监护总览', 403)
        }
        throw new InpatientError('INPATIENT_WARD_NOT_FOUND', '住院病区不存在', 404)
      }

      const activeOccupancyByBed = this.#unit.admissionRepo.listActiveOccupancyByBed(context)
      const beds: InpatientWardBedMonitoringItem[] = []

      for (const ward of wards) {
        const wardBeds = this.#unit.catalogRepository.listInpatientBeds(context.workspaceId, context.epoch, ward.ward_id)
        for (const bed of wardBeds) {
          const admissionId = activeOccupancyByBed.get(bed.bed_id)
          if (admissionId === undefined) {
            beds.push({
              admissionId: null,
              admissionStatus: null,
              admittedAt: null,
              bedId: bed.bed_id,
              bedName: bed.name,
              currentNursingLevel: null,
              diagnosisCount: 0,
              firstVital: null,
              hasStandbyPciDecision: false,
              inpatientNumber: null,
              latestCareEntry: null,
              latestGlucose: null,
              latestMews: null,
              latestVital: null,
              occupied: false,
              patientBirthDate: null,
              patientGender: null,
              patientId: null,
              patientName: null,
              pendingInvestigationCount: 0,
              pendingSurgeryCount: 0,
              primaryDiagnosisDisplay: null,
              recentVitals: [],
              riskTier: 'empty',
              roomId: bed.room_id,
              stayDay: null,
              todayFluidBalance: null,
              unacknowledgedEscalationCount: 0,
              unacknowledgedReportCount: 0,
              wardId: ward.ward_id,
              wardName: ward.name,
              watchFlags: [],
            })
            continue
          }

          const admission = this.#unit.detailUnchecked(context, admissionId).admission
          const bundle = this.#buildBundle(context, admissionId)
          const diagnosis = this.#unit.readDiagnosis(context, admissionId)
          const primaryEntry = diagnosis.entries.find(entry => entry.role === 'primary') ?? diagnosis.entries[0]
          const primaryDiagnosisDisplay = primaryEntry === undefined
            ? null
            : formatInpatientConceptLabel(parseInpatientConcept(primaryEntry.coding))

          const surgeryRequests = this.#unit.surgeryRepo.listRequests(context, admissionId)
          const hasStandbyPciDecision = surgeryRequests.some(
            req => req.status === 'standby-pci' && req.ad_hoc_pci_json === null,
          )
          const pendingSurgeryCount = surgeryRequests.filter(req => PENDING_SURGERY_STATUSES.has(req.status)).length

          const investigations = this.#unit.diagnostics.readInpatientInvestigationSnapshot(context, admissionId)
          const allInvestigationReqs = [
            ...investigations.laboratoryRequests,
            ...investigations.examinationRequests,
            ...investigations.imagingRequests,
          ]
          const pendingInvestigationCount = allInvestigationReqs.filter(
            req => PENDING_INVESTIGATION_STATUSES.has(req.status),
          ).length
          const unacknowledgedReportCount = allInvestigationReqs.filter(
            req => req.status === 'reported',
          ).length

          const riskTier = resolveBedRiskTier({
            hasStandbyPciDecision,
            summary: bundle.summary,
          })

          beds.push({
            admissionId: admission.id,
            admissionStatus: admission.status,
            admittedAt: admission.admittedAt ?? null,
            bedId: bed.bed_id,
            bedName: bed.name,
            currentNursingLevel: bundle.summary.currentNursingLevel,
            diagnosisCount: diagnosis.entries.length,
            firstVital: bundle.vitalSignsHistory[0] ?? null,
            hasStandbyPciDecision,
            inpatientNumber: admission.inpatientNumber,
            latestCareEntry: bundle.summary.latestCareEntry,
            latestGlucose: bundle.summary.latestGlucose,
            latestMews: bundle.summary.latestMews,
            latestVital: bundle.summary.latestVital,
            occupied: true,
            patientBirthDate: admission.patientBirthDate ?? null,
            patientGender: admission.patientGender ?? null,
            patientId: admission.patientId,
            patientName: admission.patientName,
            pendingInvestigationCount,
            pendingSurgeryCount,
            primaryDiagnosisDisplay,
            recentVitals: bundle.vitalSignsHistory.slice(-8).map(v => ({
              mewsTotal: v.mews.total,
              oxygenSaturationPct: v.oxygenSaturationPct,
              pulseBpm: v.pulseBpm,
              recordedAt: v.recordedAt,
              systolicMmHg: v.bloodPressure.systolicMmHg,
              temperatureC: v.temperatureC,
            })),
            riskTier,
            roomId: bed.room_id,
            stayDay: calculateStayDay(admission.admittedAt ?? admission.registeredAt, nowIso),
            todayFluidBalance: bundle.summary.todayFluidBalance,
            unacknowledgedEscalationCount: bundle.summary.unacknowledgedEscalationCount,
            unacknowledgedReportCount,
            wardId: ward.ward_id,
            wardName: ward.name,
            watchFlags: bundle.summary.watchFlags,
          })
        }
      }

      const occupiedBeds = beds.filter(bed => bed.occupied)
      const highRiskCount = occupiedBeds.filter(bed => bed.riskTier === 'high').length
      const watchCount = occupiedBeds.filter(bed => bed.riskTier === 'medium' || bed.riskTier === 'watch').length
      const escalationCount = occupiedBeds.reduce((sum, bed) => sum + bed.unacknowledgedEscalationCount, 0)
      const pendingDecisionCount = occupiedBeds.filter(
        bed => bed.hasStandbyPciDecision || bed.unacknowledgedReportCount > 0 || bed.unacknowledgedEscalationCount > 0,
      ).length

      return inpatientWardMonitoringOverviewSchema.parse({
        beds,
        generatedAt: nowIso,
        summary: {
          emptyBeds: beds.length - occupiedBeds.length,
          escalationCount,
          highRiskCount,
          occupiedBeds: occupiedBeds.length,
          pendingDecisionCount,
          totalBeds: beds.length,
          watchCount,
        },
        wards: wards.map(ward => ({
          id: ward.ward_id,
          name: ward.name,
          organizationId: ward.organization_id,
        })),
      })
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
      const detail = this.#assertInBedAdmission(context, input.admissionId, '患者当前不在床，不能录入住院出入量')
      const now = this.#unit.virtualTime(context)
      const recordedAt = input.recordedAt === undefined ? now : validateObservationTime(input.recordedAt, now)
      const businessDay = resolveShanghaiBusinessDay(recordedAt)
      const shiftCode = input.shiftCode ?? resolveShanghaiShiftCode(recordedAt)
      const entryId = uuidv7()

      const loincCode = input.direction === 'intake'
        ? { code: '9104-1', display: 'Fluid intake' }
        : input.category === 'urine'
          ? { code: '9188-5', display: 'Fluid output urine' }
          : { code: '9187-7', display: 'Fluid output' }

      const { effects, observationId, observationVersion, provenanceId } = this.#createObservationWithProvenance(
        transaction,
        context,
        {
          activityText: 'Inpatient fluid intake/output recording',
          agentRoleText: 'Inpatient fluid I/O recorder',
          categoryCode: 'exam',
          categoryDisplay: 'Exam',
          code: loincCode.code,
          codeDisplay: loincCode.display,
          codeText: `${input.direction}:${input.category}`,
          encounterId: detail.id,
          note: input.note,
          now,
          patientId: detail.patientId,
          recordedAt,
          unit: 'mL',
          value: input.volumeMl,
        },
      )

      this.#unit.monitoringRepo.insertFluidEntry(context, {
        admissionId: detail.id,
        businessDay,
        category: input.category,
        direction: input.direction,
        encounterId: detail.id,
        id: entryId,
        note: input.note,
        observationId,
        observationVersion,
        patientId: detail.patientId,
        provenanceId,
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
      const detail = this.#assertInBedAdmission(context, input.admissionId, '患者当前不在床，不能录入床旁血糖')
      const now = this.#unit.virtualTime(context)
      const recordedAt = input.recordedAt === undefined ? now : validateObservationTime(input.recordedAt, now)
      const businessDay = resolveShanghaiBusinessDay(recordedAt)
      const flag = classifyInpatientGlucose(input.valueMmolL, input.slot)
      const entryId = uuidv7()

      const { effects, observationId, observationVersion, provenanceId } = this.#createObservationWithProvenance(
        transaction,
        context,
        {
          activityText: 'Inpatient POCT bedside glucose recording',
          agentRoleText: 'Inpatient POCT glucose recorder',
          categoryCode: 'vital-signs',
          categoryDisplay: 'Vital Signs',
          code: '14743-9',
          codeDisplay: 'Glucose [Moles/volume] in Capillary blood by Glucometer',
          codeText: `POCT glucose (${input.slot})`,
          encounterId: detail.id,
          note: input.note,
          now,
          patientId: detail.patientId,
          recordedAt,
          unit: 'mmol/L',
          value: input.valueMmolL,
        },
      )

      this.#unit.monitoringRepo.insertGlucoseReading(context, {
        admissionId: detail.id,
        businessDay,
        encounterId: detail.id,
        flag,
        id: entryId,
        note: input.note,
        observationId,
        observationVersion,
        patientId: detail.patientId,
        provenanceId,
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
      const detail = this.#assertInBedAdmission(context, input.admissionId, '患者当前不在床，不能录入每日照料或交班记录')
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
        const resolvedDisplay = parsed.success
          ? (parsed.data.coding?.display ?? parsed.data.display)
          : undefined
        if (resolvedDisplay !== undefined) {
          procDisplay = resolvedDisplay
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
    clinicalEvents.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))

    const daySet = new Set<string>([resolveShanghaiBusinessDay(nowIso)])
    for (const v of vitalSignsHistory) daySet.add(v.businessDay)
    for (const f of fluidEntries) daySet.add(f.businessDay)
    for (const g of glucoseReadings) daySet.add(g.businessDay)
    for (const c of dailyCareEntries) daySet.add(c.businessDay)
    const businessDays = [...daySet].sort((a, b) => a.localeCompare(b))

    const summary = deriveInpatientMonitoringSummary({
      dailyCareEntries,
      dailyFluidBalances,
      fluidEntries,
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

  #assertInBedAdmission(context: ActorContext, admissionId: string, conflictMessage: string) {
    this.#unit.assertNotArchived(context, admissionId)
    const detail = this.#unit.detail(context, admissionId).admission
    if (!ACTIVE_IN_BED_STATUSES.has(detail.status)) {
      throw new InpatientError('INPATIENT_STATE_CONFLICT', conflictMessage, 409)
    }
    return detail
  }

  #createObservationWithProvenance(
    transaction: CommandTransaction,
    context: ActorContext,
    input: {
      readonly activityText: string
      readonly agentRoleText: string
      readonly categoryCode: string
      readonly categoryDisplay: string
      readonly code: string
      readonly codeDisplay: string
      readonly codeText: string
      readonly encounterId: string
      readonly note?: string | undefined
      readonly now: string
      readonly patientId: string
      readonly recordedAt: string
      readonly unit: string
      readonly value: number
    },
  ): {
    readonly effects: CommandEffect[]
    readonly observationId: string
    readonly observationVersion: string
    readonly provenanceId: string
  } {
    const observation = transaction.fhir.create(context, {
      category: [{
        coding: [{
          code: input.categoryCode,
          display: input.categoryDisplay,
          system: 'http://terminology.hl7.org/CodeSystem/observation-category',
        }],
      }],
      code: {
        coding: [{ code: input.code, display: input.codeDisplay, system: 'http://loinc.org' }],
        text: input.codeText,
      },
      effectiveDateTime: input.recordedAt,
      encounter: { reference: `Encounter/${input.encounterId}` },
      id: uuidv7(),
      ...(input.note === undefined ? {} : { note: [{ text: input.note }] }),
      performer: context.practitionerId === undefined ? [] : [{ reference: `Practitioner/${context.practitionerId}` }],
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${input.patientId}` },
      valueQuantity: {
        code: input.unit,
        system: 'http://unitsofmeasure.org',
        unit: input.unit,
        value: input.value,
      },
    })
    const observationVersion = observation.meta?.versionId ?? '1'
    const provenance = transaction.fhir.createImmutable(context, {
      activity: { text: input.activityText },
      agent: buildMonitoringProvenanceAgents(context, input.agentRoleText),
      id: uuidv7(),
      recorded: input.now,
      resourceType: 'Provenance',
      target: [{ reference: `Observation/${observation.id}` }],
    })
    return {
      effects: [
        { kind: 'created', reference: `Observation/${observation.id}`, versionId: observationVersion },
        { kind: 'created', reference: `Provenance/${provenance.id}`, versionId: provenance.meta?.versionId ?? '1' },
      ],
      observationId: observation.id,
      observationVersion,
      provenanceId: provenance.id,
    }
  }
}
