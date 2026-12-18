import type {
  InpatientNursingLevel,
  InpatientWardBedMonitoringItem,
  InpatientWardBedRiskTier,
} from '@clinmesh/contracts/inpatient-monitoring'
import { z } from 'zod'
import { create } from 'zustand'

export type QueueSortKey = 'risk' | 'bed' | 'todo' | 'nursing' | 'admitted'
export type QueueSortDir = 'asc' | 'desc'

export const QUEUE_SORT_STORAGE_KEY = 'clinmesh.inpatient.doctor-queue-sort.v1'

const storedQueueSortSchema = z.object({
  dir: z.enum(['asc', 'desc']),
  key: z.enum(['risk', 'bed', 'todo', 'nursing', 'admitted']),
})

export type StoredQueueSort = z.infer<typeof storedQueueSortSchema>

export const RISK_TIER_RANK: Record<InpatientWardBedRiskTier, number> = {
  empty: 4,
  high: 0,
  low: 3,
  medium: 1,
  watch: 2,
}

export const NURSING_LEVEL_RANK: Record<InpatientNursingLevel, number> = {
  'level-1': 1,
  'level-2': 2,
  'level-3': 3,
  special: 0,
}

export function defaultQueueSortDir(key: QueueSortKey): QueueSortDir {
  return key === 'bed' ? 'asc' : 'desc'
}

export function readStoredQueueSort(): StoredQueueSort {
  try {
    const raw = window.localStorage.getItem(QUEUE_SORT_STORAGE_KEY)
    if (!raw) return { dir: 'desc', key: 'risk' }
    const parsed = storedQueueSortSchema.safeParse(JSON.parse(raw))
    if (parsed.success) return parsed.data
  } catch {
    // Ignore storage access or malformed JSON errors.
  }
  return { dir: 'desc', key: 'risk' }
}

function writeStoredQueueSort(value: StoredQueueSort): void {
  try {
    window.localStorage.setItem(QUEUE_SORT_STORAGE_KEY, JSON.stringify(value))
  } catch {
    // Ignore storage access errors in restricted browsers.
  }
}

interface InpatientQueueSortStoreState {
  dir: QueueSortDir
  key: QueueSortKey
  setSortKey: (key: QueueSortKey) => void
  toggleSortDir: () => void
  hydrateFromStorage: () => void
}

const initialSort = readStoredQueueSort()

export const useInpatientQueueSortStore = create<InpatientQueueSortStoreState>(set => ({
  dir: initialSort.dir,
  key: initialSort.key,
  setSortKey: (key) => {
    const next: StoredQueueSort = { dir: defaultQueueSortDir(key), key }
    writeStoredQueueSort(next)
    set(next)
  },
  toggleSortDir: () => set((state) => {
    const next: StoredQueueSort = { dir: state.dir === 'asc' ? 'desc' : 'asc', key: state.key }
    writeStoredQueueSort(next)
    return next
  }),
  hydrateFromStorage: () => set(readStoredQueueSort()),
}))

export function bedTodoScore(bed: InpatientWardBedMonitoringItem | undefined): number {
  if (!bed) return 0
  let score = 0
  score += bed.unacknowledgedEscalationCount * 3
  if (bed.hasStandbyPciDecision) score += 4
  score += bed.pendingSurgeryCount * 2
  score += bed.unacknowledgedReportCount
  return score
}

export function queueSortOptions(zh: boolean): readonly { label: string; value: QueueSortKey }[] {
  const t = (cn: string, en: string) => (zh ? cn : en)
  return [
    { label: t('风险优先', 'Risk priority'), value: 'risk' },
    { label: t('按床号', 'Bed number'), value: 'bed' },
    { label: t('待办优先', 'Action needed'), value: 'todo' },
    { label: t('护理级别', 'Nursing level'), value: 'nursing' },
    { label: t('入院时间', 'Admission time'), value: 'admitted' },
  ]
}

export function describeQueueSortDir(key: QueueSortKey, dir: QueueSortDir, zh: boolean): string {
  const t = (cn: string, en: string) => (zh ? cn : en)
  switch (key) {
    case 'bed':
      return dir === 'asc'
        ? t('当前：床号正序，点击切换床号倒序', 'Sorted by bed ascending; click for descending')
        : t('当前：床号倒序，点击切换床号正序', 'Sorted by bed descending; click for ascending')
    case 'todo':
      return dir === 'desc'
        ? t('当前：待办最多优先，点击切换待办最少优先', 'Most actions first; click for fewest first')
        : t('当前：待办最少优先，点击切换待办最多优先', 'Fewest actions first; click for most first')
    case 'nursing':
      return dir === 'desc'
        ? t('当前：特级护理优先，点击切换低级别优先', 'Highest care level first; click for lowest first')
        : t('当前：低级别护理优先，点击切换特级护理优先', 'Lowest care level first; click for highest first')
    case 'admitted':
      return dir === 'desc'
        ? t('当前：新入院优先，点击切换住院最久优先', 'Newest admissions first; click for longest stay first')
        : t('当前：住院最久优先，点击切换新入院优先', 'Longest stay first; click for newest admissions first')
    case 'risk':
    default:
      return dir === 'desc'
        ? t('当前：高危优先，点击切换平稳优先', 'Highest risk first; click for stable first')
        : t('当前：平稳优先，点击切换高危优先', 'Stable first; click for highest risk first')
  }
}
