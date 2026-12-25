import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { InvestigationCategory } from './doctor-case-support.tsx'

export const INVESTIGATION_CATEGORIES: readonly InvestigationCategory[] = [
  'laboratory',
  'examination',
  'imaging',
  'pathology',
] as const

export type InvestigationCategoryFilterValue = 'all' | InvestigationCategory

export const INVESTIGATION_CATEGORY_LABELS: Record<InvestigationCategory, readonly [string, string]> = {
  laboratory: ['检验', 'Laboratory'],
  examination: ['功能检查', 'Functional examination'],
  imaging: ['放射检查', 'Radiology'],
  pathology: ['病理会诊', 'Pathology'],
}

export function investigationCategoryLabel(category: InvestigationCategory, locale: WorkspaceLocale): string {
  return INVESTIGATION_CATEGORY_LABELS[category][locale === 'zh-CN' ? 0 : 1]
}

function isCategoryFilterValue(value: string | undefined): value is InvestigationCategoryFilterValue {
  return value === 'all'
    || value === 'laboratory'
    || value === 'examination'
    || value === 'imaging'
    || value === 'pathology'
}

export function InvestigationCategoryFilterBar({
  ariaLabel,
  counts,
  dataAttribute,
  locale,
  onChange,
  presentCategories,
  totalCount,
  value,
}: {
  readonly ariaLabel: string
  readonly counts: Readonly<Partial<Record<InvestigationCategory, number>>>
  readonly dataAttribute?: 'report' | 'issued' | undefined
  readonly locale: WorkspaceLocale
  readonly onChange: (next: InvestigationCategoryFilterValue) => void
  readonly presentCategories: readonly InvestigationCategory[]
  readonly totalCount: number
  readonly value: InvestigationCategoryFilterValue
}): React.JSX.Element | null {
  if (presentCategories.length < 2) return null
  const zh = locale === 'zh-CN'
  return (
    <ToggleGroup
      aria-label={ariaLabel}
      className="max-w-full flex-wrap"
      data-investigation-report-filter={dataAttribute === 'report' ? '' : undefined}
      data-issued-category-filter={dataAttribute === 'issued' ? '' : undefined}
      data-view-switch=""
      onValueChange={values => {
        const next = values[0]
        if (isCategoryFilterValue(next)) onChange(next)
      }}
      size="sm"
      value={[value]}
      variant="outline"
    >
      <ToggleGroupItem value="all">
        <span>{zh ? '全部' : 'All'}</span>
        <span className="ml-1 text-xs text-muted-foreground tabular-nums">{totalCount}</span>
      </ToggleGroupItem>
      {presentCategories.map(category => (
        <ToggleGroupItem key={category} value={category}>
          <span>{investigationCategoryLabel(category, locale)}</span>
          <span className="ml-1 text-xs text-muted-foreground tabular-nums">{counts[category] ?? 0}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
