import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type {
  InpatientDailyFluidBalance,
  InpatientGlucoseReading,
  InpatientMonitoringEventMarker,
  InpatientVitalSignsHistoryItem,
} from '@clinmesh/contracts/inpatient-monitoring'
import type { z } from 'zod'
import { create } from 'zustand'

export type MonitoringTrackId =
  | 'vitals-core'
  | 'spo2-rr'
  | 'mews-trend'
  | 'timeline-events'
  | 'pain-nrs'
  | 'fluid-io'
  | 'poct-glucose'
  | 'key-labs'

export type MonitoringTrackGroup = 'core' | 'extended'
export type MonitoringTrackVisibilityMode = 'always' | 'when-present'

export interface InpatientMarSwimlaneItem {
  readonly doseText: string
  readonly id: string
  readonly label: string
  readonly occurredAt: string
  readonly status: 'pending' | 'dispensed' | 'completed' | 'cancelled'
}

export interface LongitudinalLabPoint {
  readonly interpretation: string
  readonly issuedAt: string
  readonly value: number
}

export interface LongitudinalLabSeries {
  readonly code: string
  readonly display: string
  readonly hasAbnormal: boolean
  readonly key: string
  readonly points: readonly LongitudinalLabPoint[]
  readonly refHigh: number | null
  readonly refLow: number | null
  readonly refText: string
  readonly unit: string
}

export interface MonitoringTrackDataContext {
  readonly dailyFluidBalances: readonly InpatientDailyFluidBalance[]
  readonly events: readonly InpatientMonitoringEventMarker[]
  readonly glucoseReadings: readonly InpatientGlucoseReading[]
  readonly labSeries: readonly LongitudinalLabSeries[]
  readonly marExecutions: readonly InpatientMarSwimlaneItem[]
  readonly timelineLanesCount: number
  readonly vitals: readonly InpatientVitalSignsHistoryItem[]
}

export interface MonitoringTrackDefinition {
  readonly descriptionEn: string
  readonly descriptionZh: string
  readonly group: MonitoringTrackGroup
  readonly hasData: (ctx: MonitoringTrackDataContext) => boolean
  readonly id: MonitoringTrackId
  readonly locked?: boolean | undefined
  readonly recommendedForEn?: string | undefined
  readonly recommendedForZh?: string | undefined
  readonly titleEn: string
  readonly titleZh: string
  readonly visibility: MonitoringTrackVisibilityMode
}

export type MonitoringTimelineLaneKey = 'events' | 'medications' | 'investigations'

export interface MonitoringTimelineItem {
  readonly badgeKind: 'admitted' | 'procedure' | 'med-done' | 'med-pending' | 'lab-abnormal' | 'lab-normal'
  readonly id: string
  readonly label: string
  readonly laneKey: MonitoringTimelineLaneKey
  readonly occurredAt: string
}

export interface MonitoringTimelineLane {
  readonly items: readonly MonitoringTimelineItem[]
  readonly key: MonitoringTimelineLaneKey
  readonly labelEn: string
  readonly labelZh: string
}

function compactLabDisplay(display: string, fallback: string): string {
  const raw = (display || fallback).trim()
  if (raw.includes(':')) {
    const head = raw.split(':')[0]?.trim()
    if (head) return head
  }
  return raw
}

export function parseLabRefBounds(rangeText: string | undefined): { high: number | null; low: number | null } {
  if (!rangeText) return { high: null, low: null }
  const between = rangeText.match(/(\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)/)
  if (between) return { high: Number(between[2]), low: Number(between[1]) }
  const less = rangeText.match(/[<≤]\s*(\d+(?:\.\d+)?)/)
  if (less) return { high: Number(less[1]), low: 0 }
  const greater = rangeText.match(/[>≥]\s*(\d+(?:\.\d+)?)/)
  if (greater) return { high: Number(greater[1]) * 2, low: Number(greater[1]) }
  return { high: null, low: null }
}

export function resolveLabRefBounds(
  referenceRange: { readonly high?: number | undefined; readonly low?: number | undefined; readonly text?: string | undefined } | undefined,
): {
  readonly refHigh: number | null
  readonly refLow: number | null
  readonly refText: string
} {
  const refText = referenceRange?.text ?? ''
  const parsed = parseLabRefBounds(refText)
  const refLow = referenceRange && 'low' in referenceRange && typeof referenceRange.low === 'number'
    ? referenceRange.low
    : parsed.low
  const refHigh = referenceRange && 'high' in referenceRange && typeof referenceRange.high === 'number'
    ? referenceRange.high
    : parsed.high
  return { refHigh, refLow, refText }
}

/**
 * Extracts multi-point longitudinal numeric lab series (e.g., Cr / eGFR / K+ / cTnI / LDL-C)
 * sorted chronologically from inpatient laboratory reports.
 */
export interface MonitoringWindowBounds {
  readonly maxTs?: number | undefined
  readonly minTs?: number | undefined
}

export function extractLongitudinalLabSeries(
  investigations: z.infer<typeof inpatientInvestigationsSchema> | undefined,
  windowBounds?: MonitoringWindowBounds | undefined,
): readonly LongitudinalLabSeries[] {
  if (!investigations) return []
  const sortedReqs = [...investigations.laboratoryRequests]
    .filter(req => req.status !== 'cancelled' && req.report !== undefined)
    .sort((a, b) => Date.parse(a.report?.issuedAt ?? '') - Date.parse(b.report?.issuedAt ?? ''))

  const byKey = new Map<string, {
    code: string
    display: string
    hasAbnormal: boolean
    points: LongitudinalLabPoint[]
    refHigh: number | null
    refLow: number | null
    refText: string
    unit: string
  }>()

  for (const req of sortedReqs) {
    const report = req.report
    if (!report) continue
    const issuedTs = Date.parse(report.issuedAt)
    if (windowBounds?.minTs !== undefined && !Number.isNaN(issuedTs) && issuedTs < windowBounds.minTs) continue
    if (windowBounds?.maxTs !== undefined && !Number.isNaN(issuedTs) && issuedTs > windowBounds.maxTs) continue
    for (const item of report.results) {
      if (typeof item.value !== 'number' || !Number.isFinite(item.value)) continue
      const key = item.code || item.display
      const { refHigh, refLow, refText } = resolveLabRefBounds(item.referenceRange)
      const unit = 'unit' in item ? (item.unit?.display ?? '') : ''
      const existing = byKey.get(key)
      const isAbn = item.interpretation !== 'normal'
      if (!existing) {
        byKey.set(key, {
          code: item.code,
          display: compactLabDisplay(item.display, item.code),
          hasAbnormal: isAbn,
          points: [{ interpretation: item.interpretation, issuedAt: report.issuedAt, value: item.value }],
          refHigh,
          refLow,
          refText: refText || (refLow !== null && refHigh !== null ? `${refLow}–${refHigh}` : ''),
          unit,
        })
      } else {
        existing.hasAbnormal = existing.hasAbnormal || isAbn
        existing.points.push({ interpretation: item.interpretation, issuedAt: report.issuedAt, value: item.value })
      }
    }
  }

  return [...byKey.entries()]
    .map(([key, entry]) => ({ ...entry, key }))
    .filter(series => series.points.length >= 2 || series.hasAbnormal)
    .sort((a, b) => {
      if (b.points.length !== a.points.length) return b.points.length - a.points.length
      if (a.hasAbnormal !== b.hasAbnormal) return a.hasAbnormal ? -1 : 1
      return a.display.localeCompare(b.display, 'zh-CN')
    })
}

/**
 * Dynamically groups heterogeneous inpatient milestones (events, MAR executions, finalized reports)
 * into chronological lanes; empty lanes are omitted automatically.
 */
export function buildMonitoringTimelineLanes(input: {
  readonly events: readonly InpatientMonitoringEventMarker[]
  readonly investigations?: z.infer<typeof inpatientInvestigationsSchema> | undefined
  readonly marExecutions: readonly InpatientMarSwimlaneItem[]
  readonly windowBounds?: MonitoringWindowBounds | undefined
  readonly zh: boolean
}): readonly MonitoringTimelineLane[] {
  const { events, investigations, marExecutions, windowBounds, zh } = input
  const inBounds = (iso: string) => {
    const ts = Date.parse(iso)
    if (Number.isNaN(ts)) return true
    if (windowBounds?.minTs !== undefined && ts < windowBounds.minTs) return false
    if (windowBounds?.maxTs !== undefined && ts > windowBounds.maxTs) return false
    return true
  }

  const eventItems: MonitoringTimelineItem[] = [...events]
    .filter(ev => inBounds(ev.occurredAt))
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    .map(ev => ({
      badgeKind: ev.kind === 'admitted' ? 'admitted' : 'procedure',
      id: `ev-${ev.id}`,
      label: zh ? ev.labelZh : ev.labelEn,
      laneKey: 'events',
      occurredAt: ev.occurredAt,
    }))

  const medItems: MonitoringTimelineItem[] = [...marExecutions]
    .filter(m => inBounds(m.occurredAt))
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    .map(m => ({
      badgeKind: m.status === 'completed' ? 'med-done' : 'med-pending',
      id: `mar-${m.id}`,
      label: `${m.label} ${m.doseText}`,
      laneKey: 'medications',
      occurredAt: m.occurredAt,
    }))

  const reportItems: MonitoringTimelineItem[] = []
  if (investigations) {
    for (const req of investigations.laboratoryRequests) {
      if (req.status === 'cancelled' || !req.report || !inBounds(req.report.issuedAt)) continue
      const abnormalCount = req.report.results.filter(r => r.interpretation !== 'normal').length
      const title = req.laboratoryService?.nameZh ?? req.referenceConcept?.display ?? req.catalogItemId ?? (zh ? '检验报告' : 'Lab report')
      reportItems.push({
        badgeKind: abnormalCount > 0 ? 'lab-abnormal' : 'lab-normal',
        id: `lab-${req.id}`,
        label: abnormalCount > 0 ? (zh ? `${title}（${abnormalCount} 项异常）` : `${title} (${abnormalCount} abn)`) : title,
        laneKey: 'investigations',
        occurredAt: req.report.issuedAt,
      })
    }
    for (const req of investigations.examinationRequests) {
      if (req.status === 'cancelled' || !req.report || !inBounds(req.report.issuedAt)) continue
      reportItems.push({
        badgeKind: 'lab-normal',
        id: `exam-${req.id}`,
        label: req.service.name,
        laneKey: 'investigations',
        occurredAt: req.report.issuedAt,
      })
    }
    for (const req of investigations.imagingRequests) {
      if (req.status === 'cancelled' || !req.report || !inBounds(req.report.issuedAt)) continue
      reportItems.push({
        badgeKind: 'lab-normal',
        id: `img-${req.id}`,
        label: req.service.name,
        laneKey: 'investigations',
        occurredAt: req.report.issuedAt,
      })
    }
    reportItems.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
  }

  const lanes: MonitoringTimelineLane[] = []
  if (eventItems.length > 0) {
    lanes.push({ items: eventItems, key: 'events', labelEn: 'Events', labelZh: '临床事件' })
  }
  if (medItems.length > 0) {
    lanes.push({ items: medItems, key: 'medications', labelEn: 'Meds', labelZh: '用药执行' })
  }
  if (reportItems.length > 0) {
    lanes.push({ items: reportItems, key: 'investigations', labelEn: 'Reports', labelZh: '检验检查' })
  }
  return lanes
}

/**
 * Declarative registry of inpatient monitoring tracks:
 * - `core`: hospital-wide base tracks rendered by default;
 * - `extended`: pluggable specialty / indicator tracks that auto-appear when data exists
 *   and can be freely toggled by clinicians without modifying page layout code.
 */
export const MONITORING_TRACK_REGISTRY: readonly MonitoringTrackDefinition[] = [
  {
    descriptionEn: 'Dual-axis temperature, heart rate, and floating SBP–DBP range bars',
    descriptionZh: '双轴体温、心率与收缩/舒张压浮条',
    group: 'core',
    hasData: ctx => ctx.vitals.length > 0,
    id: 'vitals-core',
    locked: true,
    titleEn: 'Temp / HR / BP range',
    titleZh: '体温 / 心率 / 血压区间',
    visibility: 'always',
  },
  {
    descriptionEn: 'Oxygen saturation (94% alert line) & respiratory rate',
    descriptionZh: '血氧饱和度（94% 警戒线）与呼吸频率',
    group: 'core',
    hasData: ctx => ctx.vitals.length > 0,
    id: 'spo2-rr',
    titleEn: 'SpO₂ & respiratory rate',
    titleZh: '血氧 SpO₂ 与呼吸频率',
    visibility: 'always',
  },
  {
    descriptionEn: 'Stepped early-warning score with 5-axis parameter breakdown',
    descriptionZh: '早期预警阶梯曲线与五维参数拆解',
    group: 'core',
    hasData: ctx => ctx.vitals.length > 0,
    id: 'mews-trend',
    titleEn: 'MEWS early warning',
    titleZh: 'MEWS 早期预警曲线',
    visibility: 'always',
  },
  {
    descriptionEn: 'Dynamic chronological lanes for admissions, procedures, meds, and reports',
    descriptionZh: '按类别动态聚合入科、手术、用药执行与报告节点',
    group: 'core',
    hasData: ctx => ctx.timelineLanesCount > 0 || ctx.events.length > 0 || ctx.marExecutions.length > 0,
    id: 'timeline-events',
    titleEn: 'Events & medication timeline',
    titleZh: '临床事件与用药时间轴',
    visibility: 'always',
  },
  {
    descriptionEn: 'Numeric rating scale (0–10) with moderate (≥4) & severe (≥7) bands',
    descriptionZh: '疼痛 NRS 0–10 演变曲线（中度 ≥4 / 重度 ≥7 警戒线）',
    group: 'extended',
    hasData: ctx => ctx.vitals.some(v => v.painNrs !== undefined),
    id: 'pain-nrs',
    recommendedForEn: 'Post-op / Pain',
    recommendedForZh: '围术期 / 疼痛评估',
    titleEn: 'Pain score (NRS)',
    titleZh: '疼痛评分趋势 (NRS)',
    visibility: 'when-present',
  },
  {
    descriptionEn: 'Synchronized daily intake/output bars and net fluid balance curve',
    descriptionZh: '同步展示每日入量、尿量/出量及净平衡曲线',
    group: 'extended',
    hasData: ctx => ctx.dailyFluidBalances.length > 0,
    id: 'fluid-io',
    recommendedForEn: 'HF / CKD / Post-CAG',
    recommendedForZh: '心衰 / 肾病 / 造影水化',
    titleEn: '24h fluid I/O & net balance',
    titleZh: '24h 出入量与净平衡曲线',
    visibility: 'when-present',
  },
  {
    descriptionEn: 'Bedside POCT capillary glucose with 3.9–10.0 mmol/L target corridor',
    descriptionZh: '指尖血糖动态与 3.9–10.0 mmol/L 达标区间',
    group: 'extended',
    hasData: ctx => ctx.glucoseReadings.length > 0,
    id: 'poct-glucose',
    recommendedForEn: 'Endocrine / Stress hyperglycemia',
    recommendedForZh: '内分泌 / 应激高血糖',
    titleEn: 'Bedside POCT glucose',
    titleZh: '床旁血糖趋势 (POCT)',
    visibility: 'when-present',
  },
  {
    descriptionEn: 'Longitudinal curve for repeat or abnormal numeric labs (Cr, K+, cTnI, etc.)',
    descriptionZh: '在院复查及异常数值检验纵向折线（肌酐/血钾/心肌标志物等）',
    group: 'extended',
    hasData: ctx => ctx.labSeries.length > 0,
    id: 'key-labs',
    recommendedForEn: 'Cardio / Renal',
    recommendedForZh: '心内 / 心肾专科',
    titleEn: 'Longitudinal key labs',
    titleZh: '关键检验纵向曲线',
    visibility: 'when-present',
  },
] as const

const STORAGE_KEY = 'clinmesh.inpatient.monitoringTracks.v1'

function readStoredTrackOverrides(): Partial<Record<MonitoringTrackId, boolean>> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const result: Partial<Record<MonitoringTrackId, boolean>> = {}
    const validIds = new Set<string>(MONITORING_TRACK_REGISTRY.map(t => t.id))
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (validIds.has(k) && typeof v === 'boolean') {
        result[k as MonitoringTrackId] = v
      }
    }
    return result
  } catch {
    return {}
  }
}

function persistTrackOverrides(overrides: Partial<Record<MonitoringTrackId, boolean>>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides))
  } catch {
    // Ignore storage quota errors.
  }
}

interface MonitoringTrackPrefsStore {
  overrides: Partial<Record<MonitoringTrackId, boolean>>
  resetDefaults: () => void
  setTrackVisible: (trackId: MonitoringTrackId, visible: boolean) => void
}

/** Pure client-only UI preference store for monitoring track visibility overrides. */
export const useMonitoringTrackPrefsStore = create<MonitoringTrackPrefsStore>((set) => ({
  overrides: readStoredTrackOverrides(),
  setTrackVisible: (trackId, visible) => set((state) => {
    const def = MONITORING_TRACK_REGISTRY.find(t => t.id === trackId)
    if (def?.locked) return state
    const next = { ...state.overrides, [trackId]: visible }
    persistTrackOverrides(next)
    return { overrides: next }
  }),
  resetDefaults: () => set(() => {
    persistTrackOverrides({})
    return { overrides: {} }
  }),
}))

export function resolveTrackVisible(
  def: MonitoringTrackDefinition,
  hasData: boolean,
  overrides: Partial<Record<MonitoringTrackId, boolean>>,
): boolean {
  if (def.locked) return true
  if (def.id in overrides) return Boolean(overrides[def.id])
  if (def.visibility === 'always') return true
  return hasData
}
