import { z } from 'zod'
import {
  inpatientShiftCodeSchema,
  vitalConsciousnessSchema,
  vitalOxygenSupportSchema,
} from './clinical-scores.ts'
import { commandResponseSchema, roleCodeSchema } from './his.ts'

export {
  inpatientShiftCodeSchema,
  vitalConsciousnessSchema,
  vitalOxygenSupportSchema,
}
export type {
  InpatientShiftCode,
  VitalConsciousness,
  VitalOxygenSupport,
} from './clinical-scores.ts'

const businessDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const inpatientMewsRiskLevelSchema = z.enum(['low', 'watch', 'medium', 'high'])
export type InpatientMewsRiskLevel = z.infer<typeof inpatientMewsRiskLevelSchema>

export const inpatientMewsBreakdownSchema = z.object({
  consciousness: z.number().int().min(0).max(3),
  heartRate: z.number().int().min(0).max(3),
  respiratoryRate: z.number().int().min(0).max(3),
  systolicBp: z.number().int().min(0).max(3),
  temperature: z.number().int().min(0).max(3),
}).strict()
export type InpatientMewsBreakdown = z.infer<typeof inpatientMewsBreakdownSchema>

export const inpatientMewsScoreSchema = z.object({
  actionEn: z.string().min(1),
  actionZh: z.string().min(1),
  breakdown: inpatientMewsBreakdownSchema,
  riskLevel: inpatientMewsRiskLevelSchema,
  singleParameterCritical: z.boolean(),
  total: z.number().int().min(0).max(14),
  triggersEn: z.array(z.string().min(1)),
  triggersZh: z.array(z.string().min(1)),
}).strict()
export type InpatientMewsScore = z.infer<typeof inpatientMewsScoreSchema>

export const inpatientVitalSignsHistoryItemSchema = z.object({
  bloodPressure: z.object({
    diastolicMmHg: z.number().finite(),
    systolicMmHg: z.number().finite(),
  }).strict(),
  businessDay: businessDaySchema,
  consciousness: vitalConsciousnessSchema.optional(),
  heightCm: z.number().finite().optional(),
  mews: inpatientMewsScoreSchema,
  note: z.string().min(1).max(300).optional(),
  observationId: z.string().min(1),
  observationVersion: z.string().min(1),
  oxygenSaturationPct: z.number().finite(),
  oxygenSupport: vitalOxygenSupportSchema.optional(),
  painNrs: z.number().int().min(0).max(10).optional(),
  provenanceId: z.string().min(1),
  pulseBpm: z.number().finite(),
  recordedAt: z.iso.datetime({ offset: true }),
  recordedBy: z.string().min(1),
  recordedByDisplay: z.string().min(1).optional(),
  recordedByRole: roleCodeSchema.optional(),
  respirationBpm: z.number().finite(),
  revision: z.number().int().positive(),
  shiftCode: inpatientShiftCodeSchema.optional(),
  temperatureC: z.number().finite(),
  weightKg: z.number().finite().optional(),
}).strict()
export type InpatientVitalSignsHistoryItem = z.infer<typeof inpatientVitalSignsHistoryItemSchema>

export const inpatientFluidDirectionSchema = z.enum(['intake', 'output'])
export type InpatientFluidDirection = z.infer<typeof inpatientFluidDirectionSchema>

export const INPATIENT_FLUID_INTAKE_CATEGORIES = [
  'oral',
  'iv-infusion',
  'blood-product',
  'tube-feeding',
  'other-intake',
] as const

export const INPATIENT_FLUID_OUTPUT_CATEGORIES = [
  'urine',
  'drainage',
  'emesis',
  'stool',
  'other-output',
] as const

export const inpatientFluidCategorySchema = z.enum([
  ...INPATIENT_FLUID_INTAKE_CATEGORIES,
  ...INPATIENT_FLUID_OUTPUT_CATEGORIES,
])
export type InpatientFluidCategory = z.infer<typeof inpatientFluidCategorySchema>

const intakeCategorySet = new Set<string>(INPATIENT_FLUID_INTAKE_CATEGORIES)
const outputCategorySet = new Set<string>(INPATIENT_FLUID_OUTPUT_CATEGORIES)

export const inpatientFluidIoInputSchema = z.object({
  admissionId: z.string().min(1),
  category: inpatientFluidCategorySchema,
  direction: inpatientFluidDirectionSchema,
  encounterVersion: z.string().regex(/^\d+$/),
  note: z.string().trim().min(1).max(300).optional(),
  recordedAt: z.iso.datetime({ offset: true }).optional(),
  shiftCode: inpatientShiftCodeSchema.optional(),
  volumeMl: z.number().int().min(1).max(20_000),
}).strict().refine(
  value => (value.direction === 'intake' ? intakeCategorySet.has(value.category) : outputCategorySet.has(value.category)),
  {
    message: 'Fluid category must match fluid direction (intake vs output)',
    path: ['category'],
  },
)
export type InpatientFluidIoInput = z.infer<typeof inpatientFluidIoInputSchema>

export const inpatientFluidIoEntrySchema = z.object({
  admissionId: z.string().min(1),
  businessDay: businessDaySchema,
  category: inpatientFluidCategorySchema,
  direction: inpatientFluidDirectionSchema,
  id: z.string().min(1),
  note: z.string().min(1).max(300).optional(),
  observationId: z.string().min(1),
  observationVersion: z.string().min(1),
  provenanceId: z.string().min(1),
  recordedAt: z.iso.datetime({ offset: true }),
  recordedBy: z.string().min(1),
  recordedByDisplay: z.string().min(1),
  recordedByRole: roleCodeSchema,
  shiftCode: inpatientShiftCodeSchema,
  volumeMl: z.number().int().positive(),
}).strict()
export type InpatientFluidIoEntry = z.infer<typeof inpatientFluidIoEntrySchema>

export const inpatientFluidBalanceAlertSchema = z.enum(['none', 'positive-overload', 'negative-deficit'])
export type InpatientFluidBalanceAlert = z.infer<typeof inpatientFluidBalanceAlertSchema>

export const inpatientFluidBalanceModeSchema = z.enum(['natural-day', 'nursing-day-07', 'rolling-24h'])
export type InpatientFluidBalanceMode = z.infer<typeof inpatientFluidBalanceModeSchema>

export const inpatientFluidShiftBucketSchema = z.object({
  entryCount: z.number().int().nonnegative(),
  intakeMl: z.number().int().nonnegative(),
  netBalanceMl: z.number().int(),
  outputMl: z.number().int().nonnegative(),
  urineMl: z.number().int().nonnegative(),
}).strict()
export type InpatientFluidShiftBucket = z.infer<typeof inpatientFluidShiftBucketSchema>

export const inpatientDailyFluidBalanceSchema = z.object({
  balanceAlert: inpatientFluidBalanceAlertSchema,
  businessDay: businessDaySchema,
  drainageMl: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  ivInfusionMl: z.number().int().nonnegative(),
  netBalanceMl: z.number().int(),
  oliguriaAlert: z.boolean(),
  oralMl: z.number().int().nonnegative(),
  totalIntakeMl: z.number().int().nonnegative(),
  totalOutputMl: z.number().int().nonnegative(),
  urineMl: z.number().int().nonnegative(),
}).strict()
export type InpatientDailyFluidBalance = z.infer<typeof inpatientDailyFluidBalanceSchema>

export const inpatientRollingFluidBalanceSchema = z.object({
  balanceAlert: inpatientFluidBalanceAlertSchema,
  byShift: z.object({
    day: inpatientFluidShiftBucketSchema,
    evening: inpatientFluidShiftBucketSchema,
    night: inpatientFluidShiftBucketSchema,
  }).strict(),
  drainageMl: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  ivInfusionMl: z.number().int().nonnegative(),
  netBalanceMl: z.number().int(),
  oliguriaAlert: z.boolean(),
  oralMl: z.number().int().nonnegative(),
  totalIntakeMl: z.number().int().nonnegative(),
  totalOutputMl: z.number().int().nonnegative(),
  urineMl: z.number().int().nonnegative(),
  windowEnd: z.iso.datetime({ offset: true }),
  windowStart: z.iso.datetime({ offset: true }),
}).strict()
export type InpatientRollingFluidBalance = z.infer<typeof inpatientRollingFluidBalanceSchema>

export const inpatientGlucoseSlotSchema = z.enum([
  'fasting',
  'post-breakfast',
  'pre-lunch',
  'post-lunch',
  'pre-dinner',
  'post-dinner',
  'bedtime',
  'random',
])
export type InpatientGlucoseSlot = z.infer<typeof inpatientGlucoseSlotSchema>

export const inpatientGlucoseFlagSchema = z.enum(['critical-low', 'low', 'normal', 'high', 'critical-high'])
export type InpatientGlucoseFlag = z.infer<typeof inpatientGlucoseFlagSchema>

export const inpatientGlucoseInputSchema = z.object({
  admissionId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  note: z.string().trim().min(1).max(300).optional(),
  recordedAt: z.iso.datetime({ offset: true }).optional(),
  slot: inpatientGlucoseSlotSchema,
  valueMmolL: z.number().finite().min(0.6).max(40),
}).strict()
export type InpatientGlucoseInput = z.infer<typeof inpatientGlucoseInputSchema>

export const inpatientGlucoseReadingSchema = z.object({
  admissionId: z.string().min(1),
  businessDay: businessDaySchema,
  flag: inpatientGlucoseFlagSchema,
  id: z.string().min(1),
  note: z.string().min(1).max(300).optional(),
  observationId: z.string().min(1),
  observationVersion: z.string().min(1),
  provenanceId: z.string().min(1),
  recordedAt: z.iso.datetime({ offset: true }),
  recordedBy: z.string().min(1),
  recordedByDisplay: z.string().min(1),
  recordedByRole: roleCodeSchema,
  slot: inpatientGlucoseSlotSchema,
  valueMmolL: z.number().finite(),
}).strict()
export type InpatientGlucoseReading = z.infer<typeof inpatientGlucoseReadingSchema>

export const inpatientNursingLevelSchema = z.enum(['special', 'level-1', 'level-2', 'level-3'])
export type InpatientNursingLevel = z.infer<typeof inpatientNursingLevelSchema>

export const inpatientDietStatusSchema = z.enum([
  'normal',
  'low-salt-low-fat',
  'diabetic',
  'liquid',
  'semi-liquid',
  'npo',
])
export type InpatientDietStatus = z.infer<typeof inpatientDietStatusSchema>

export const inpatientActivityLevelSchema = z.enum([
  'strict-bed-rest',
  'bed-rest-with-bathroom',
  'assisted-ambulation',
  'independent',
])
export type InpatientActivityLevel = z.infer<typeof inpatientActivityLevelSchema>

export const inpatientSkinStatusSchema = z.enum(['intact', 'pressure-risk', 'impaired'])
export type InpatientSkinStatus = z.infer<typeof inpatientSkinStatusSchema>

export const inpatientPunctureSiteStatusSchema = z.object({
  bleedingOrHematoma: z.enum(['none', 'oozing', 'hematoma']),
  compressionBandNote: z.string().trim().min(1).max(160).optional(),
  distalPulse: z.enum(['normal', 'weakened', 'absent']),
  dressingIntact: z.boolean(),
  limbTemperatureColor: z.enum(['warm-normal', 'cool-pale', 'swollen-cyanotic']),
  siteLabel: z.string().trim().min(1).max(80),
}).strict()
export type InpatientPunctureSiteStatus = z.infer<typeof inpatientPunctureSiteStatusSchema>

export const inpatientCareEntryKindSchema = z.enum([
  'shift-handover',
  'daily-care',
  'doctor-round',
  'escalation',
])
export type InpatientCareEntryKind = z.infer<typeof inpatientCareEntryKindSchema>

export const inpatientDailyCareInputSchema = z.object({
  activityLevel: inpatientActivityLevelSchema.optional(),
  admissionId: z.string().min(1),
  bowelBladderSummary: z.string().trim().min(1).max(160).optional(),
  cathetersAndLines: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  dietStatus: inpatientDietStatusSchema.optional(),
  encounterVersion: z.string().regex(/^\d+$/),
  entryKind: inpatientCareEntryKindSchema.optional(),
  escalateToDoctor: z.boolean().optional(),
  nursingLevel: inpatientNursingLevelSchema.optional(),
  punctureSite: inpatientPunctureSiteStatusSchema.optional(),
  recordedAt: z.iso.datetime({ offset: true }).optional(),
  sbarSummary: z.string().trim().min(1).max(800),
  shiftCode: inpatientShiftCodeSchema.optional(),
  skinStatus: inpatientSkinStatusSchema.optional(),
  sleepSummary: z.string().trim().min(1).max(160).optional(),
  symptomStatus: z.string().trim().min(1).max(300).optional(),
}).strict()
export type InpatientDailyCareInput = z.infer<typeof inpatientDailyCareInputSchema>

export const inpatientDailyCareEntrySchema = z.object({
  activityLevel: inpatientActivityLevelSchema.optional(),
  admissionId: z.string().min(1),
  bowelBladderSummary: z.string().min(1).max(160).optional(),
  businessDay: businessDaySchema,
  cathetersAndLines: z.array(z.string().min(1).max(80)),
  dietStatus: inpatientDietStatusSchema.optional(),
  entryKind: inpatientCareEntryKindSchema,
  escalateToDoctor: z.boolean(),
  id: z.string().min(1),
  nursingLevel: inpatientNursingLevelSchema.optional(),
  punctureSite: inpatientPunctureSiteStatusSchema.optional(),
  recordedAt: z.iso.datetime({ offset: true }),
  recordedBy: z.string().min(1),
  recordedByDisplay: z.string().min(1),
  recordedByRole: roleCodeSchema,
  sbarSummary: z.string().min(1).max(800),
  shiftCode: inpatientShiftCodeSchema,
  skinStatus: inpatientSkinStatusSchema.optional(),
  sleepSummary: z.string().min(1).max(160).optional(),
  symptomStatus: z.string().min(1).max(300).optional(),
}).strict()
export type InpatientDailyCareEntry = z.infer<typeof inpatientDailyCareEntrySchema>

export const inpatientMonitoringEventMarkerSchema = z.object({
  businessDay: businessDaySchema,
  id: z.string().min(1),
  kind: z.enum([
    'admitted',
    'surgery-started',
    'surgery-completed',
    'transfer-received',
    'discharge-ordered',
  ]),
  labelEn: z.string().min(1),
  labelZh: z.string().min(1),
  occurredAt: z.iso.datetime({ offset: true }),
}).strict()
export type InpatientMonitoringEventMarker = z.infer<typeof inpatientMonitoringEventMarkerSchema>

export const inpatientMonitoringWatchFlagSchema = z.object({
  code: z.string().min(1),
  labelEn: z.string().min(1),
  labelZh: z.string().min(1),
  severity: z.enum(['info', 'warning', 'critical']),
}).strict()
export type InpatientMonitoringWatchFlag = z.infer<typeof inpatientMonitoringWatchFlagSchema>

export const inpatientMonitoringSummarySchema = z.object({
  currentActivityLevel: inpatientActivityLevelSchema.nullable(),
  currentDietStatus: inpatientDietStatusSchema.nullable(),
  currentNursingLevel: inpatientNursingLevelSchema.nullable(),
  currentPunctureSite: inpatientPunctureSiteStatusSchema.nullable(),
  currentSkinStatus: inpatientSkinStatusSchema.nullable(),
  latestCareEntry: inpatientDailyCareEntrySchema.nullable(),
  latestGlucose: inpatientGlucoseReadingSchema.nullable(),
  latestMews: inpatientMewsScoreSchema.nullable(),
  latestVital: inpatientVitalSignsHistoryItemSchema.nullable(),
  rolling24hFluidBalance: inpatientRollingFluidBalanceSchema.nullable().optional(),
  todayBusinessDay: businessDaySchema,
  todayFluidBalance: inpatientDailyFluidBalanceSchema.nullable(),
  todayGlucoseAbnormalCount: z.number().int().nonnegative(),
  todayGlucoseMaxMmolL: z.number().finite().nullable(),
  todayGlucoseMinMmolL: z.number().finite().nullable(),
  unacknowledgedEscalationCount: z.number().int().nonnegative(),
  watchFlags: z.array(inpatientMonitoringWatchFlagSchema),
}).strict()
export type InpatientMonitoringSummary = z.infer<typeof inpatientMonitoringSummarySchema>

export const inpatientMonitoringBundleSchema = z.object({
  admissionId: z.string().min(1),
  businessDays: z.array(businessDaySchema),
  clinicalEvents: z.array(inpatientMonitoringEventMarkerSchema),
  dailyCareEntries: z.array(inpatientDailyCareEntrySchema),
  dailyFluidBalances: z.array(inpatientDailyFluidBalanceSchema),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  fluidEntries: z.array(inpatientFluidIoEntrySchema),
  glucoseReadings: z.array(inpatientGlucoseReadingSchema),
  readOnly: z.boolean(),
  summary: inpatientMonitoringSummarySchema,
  vitalSignsHistory: z.array(inpatientVitalSignsHistoryItemSchema),
  vitalSignsRevision: z.number().int().nonnegative(),
}).strict()
export type InpatientMonitoringBundle = z.infer<typeof inpatientMonitoringBundleSchema>

export const inpatientMonitoringCommandResponseSchema = commandResponseSchema(inpatientMonitoringBundleSchema)
export type InpatientMonitoringCommandResponse = z.infer<typeof inpatientMonitoringCommandResponseSchema>

export const inpatientWardMonitoringReadInputSchema = z.object({
  wardId: z.string().min(1).max(64).optional(),
}).strict()
export type InpatientWardMonitoringReadInput = z.infer<typeof inpatientWardMonitoringReadInputSchema>

export const inpatientWardBedRiskTierSchema = z.enum(['high', 'medium', 'watch', 'low', 'empty'])
export type InpatientWardBedRiskTier = z.infer<typeof inpatientWardBedRiskTierSchema>

export const inpatientWardBedVitalPointSchema = z.object({
  mewsTotal: z.number().int().min(0).max(14),
  oxygenSaturationPct: z.number().finite(),
  pulseBpm: z.number().finite(),
  recordedAt: z.iso.datetime({ offset: true }),
  systolicMmHg: z.number().finite(),
  temperatureC: z.number().finite(),
}).strict()
export type InpatientWardBedVitalPoint = z.infer<typeof inpatientWardBedVitalPointSchema>

export const inpatientWardBedMonitoringItemSchema = z.object({
  admissionId: z.string().min(1).nullable(),
  admissionStatus: z.enum(['registered', 'admitted', 'discharge-pending', 'departed', 'cleared']).nullable(),
  admittedAt: z.iso.datetime({ offset: true }).nullable(),
  bedId: z.string().min(1),
  bedName: z.string().min(1),
  currentNursingLevel: inpatientNursingLevelSchema.nullable(),
  diagnosisCount: z.number().int().nonnegative(),
  firstVital: inpatientVitalSignsHistoryItemSchema.nullable(),
  hasStandbyPciDecision: z.boolean(),
  inpatientNumber: z.string().min(1).nullable(),
  latestCareEntry: inpatientDailyCareEntrySchema.nullable(),
  latestGlucose: inpatientGlucoseReadingSchema.nullable(),
  latestMews: inpatientMewsScoreSchema.nullable(),
  latestVital: inpatientVitalSignsHistoryItemSchema.nullable(),
  occupied: z.boolean(),
  patientBirthDate: z.iso.date().nullable(),
  patientGender: z.enum(['female', 'male', 'other', 'unknown']).nullable(),
  patientId: z.string().min(1).nullable(),
  patientName: z.string().min(1).nullable(),
  pendingInvestigationCount: z.number().int().nonnegative(),
  pendingSurgeryCount: z.number().int().nonnegative(),
  primaryDiagnosisDisplay: z.string().min(1).nullable(),
  recentVitals: z.array(inpatientWardBedVitalPointSchema),
  riskTier: inpatientWardBedRiskTierSchema,
  roomId: z.string().min(1),
  stayDay: z.number().int().positive().nullable(),
  todayFluidBalance: inpatientDailyFluidBalanceSchema.nullable(),
  unacknowledgedEscalationCount: z.number().int().nonnegative(),
  unacknowledgedReportCount: z.number().int().nonnegative(),
  wardId: z.string().min(1),
  wardName: z.string().min(1),
  watchFlags: z.array(inpatientMonitoringWatchFlagSchema),
}).strict()
export type InpatientWardBedMonitoringItem = z.infer<typeof inpatientWardBedMonitoringItemSchema>

export const inpatientWardMonitoringOverviewSchema = z.object({
  beds: z.array(inpatientWardBedMonitoringItemSchema),
  generatedAt: z.iso.datetime({ offset: true }),
  summary: z.object({
    emptyBeds: z.number().int().nonnegative(),
    escalationCount: z.number().int().nonnegative(),
    highRiskCount: z.number().int().nonnegative(),
    occupiedBeds: z.number().int().nonnegative(),
    pendingDecisionCount: z.number().int().nonnegative(),
    totalBeds: z.number().int().nonnegative(),
    watchCount: z.number().int().nonnegative(),
  }).strict(),
  wards: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    organizationId: z.string().min(1),
  }).strict()),
}).strict()
export type InpatientWardMonitoringOverview = z.infer<typeof inpatientWardMonitoringOverviewSchema>
