import { useState, type ComponentType } from 'react'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  FileCheck2Icon,
  HistoryIcon,
  MessageSquareTextIcon,
} from 'lucide-react'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { DoctorCaseSection } from '@clinmesh/contracts/doctor-history'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { doctorHistoryRegionLabel } from './doctor-document-entry.tsx'
import {
  usePrevisitReferenceState,
  type PrevisitReferenceBadge,
  type PrevisitReferenceConfig,
} from './previsit-handoff-panel.tsx'
import {
  getVisitReportSummaryMeta,
  VisitReportSummaryContent,
  type VisitReportSummaryOpenHandler,
} from './visit-report-summary.tsx'

const loadDoctorHistoryContent = () => import('./doctor-history-panel.tsx').then(mod => ({ default: mod.DoctorHistoryContent }))
const DoctorHistoryContent = lazyWorkspace(loadDoctorHistoryContent, 'parent')

export type OutpatientRecordReferenceKey =
  | 'visit-reports'
  | 'previsit-handoff'
  | 'consultation-facts'
  | 'local-history'

// 同病例跨页签切换记住当前展开项，新病例默认全部收起。
const activeReferenceByCase = new Map<string, OutpatientRecordReferenceKey | null>()

interface ReferenceItemDescriptor {
  readonly key: OutpatientRecordReferenceKey
  readonly Icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>
  readonly label: string
  readonly summary?: string | undefined
  readonly badges: readonly PrevisitReferenceBadge[]
  readonly tone: 'default' | 'info' | 'warning'
  readonly tooltip?: string | undefined
}

export function OutpatientRecordReferenceStrip({
  activeSection,
  clinicalReadOnly,
  detail,
  locale,
  onOpenReport,
  previsit,
  revision,
  scope,
}: {
  activeSection: DoctorCaseSection
  clinicalReadOnly: boolean
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onOpenReport: VisitReportSummaryOpenHandler
  previsit?: PrevisitReferenceConfig | undefined
  revision: string
  scope: string
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const memoryKey = `${scope}:${detail.caseId}`
  const [selection, setSelection] = useState<{
    readonly memoryKey: string
    readonly activeKey: OutpatientRecordReferenceKey | null
  }>(() => ({
    memoryKey,
    activeKey: activeReferenceByCase.get(memoryKey) ?? null,
  }))
  const activeKey = selection.memoryKey === memoryKey
    ? selection.activeKey
    : (activeReferenceByCase.get(memoryKey) ?? null)

  const previsitState = usePrevisitReferenceState({
    config: previsit,
    caseId: detail.caseId,
    patientId: detail.patient.id,
    scope,
    zh,
  })

  const reportMeta = activeSection === 'record'
    ? getVisitReportSummaryMeta(detail, locale)
    : { totalCount: 0, unviewedCount: 0 }

  const items: ReferenceItemDescriptor[] = []

  if (reportMeta.totalCount > 0) {
    items.push({
      key: 'visit-reports',
      Icon: FileCheck2Icon,
      label: zh ? '复诊摘要' : 'Results this visit',
      summary: zh ? `${reportMeta.totalCount} 份` : `${reportMeta.totalCount}`,
      badges: reportMeta.unviewedCount > 0
        ? [{ text: zh ? `${reportMeta.unviewedCount} 待查看` : `${reportMeta.unviewedCount} unread`, variant: 'info' }]
        : [],
      tone: reportMeta.unviewedCount > 0 ? 'info' : 'default',
    })
  }

  if (previsitState.triggerMeta !== null) {
    items.push({
      key: previsitState.triggerMeta.key,
      Icon: previsitState.triggerMeta.key === 'consultation-facts' ? MessageSquareTextIcon : ClipboardListIcon,
      label: previsitState.triggerMeta.label,
      summary: previsitState.triggerMeta.summary,
      badges: previsitState.triggerMeta.badges,
      tone: previsitState.triggerMeta.tone,
    })
  }

  if (!clinicalReadOnly) {
    const fullHistoryTitle = doctorHistoryRegionLabel(locale)
    items.push({
      key: 'local-history',
      Icon: HistoryIcon,
      label: zh ? '本院既往' : 'Hospital history',
      badges: [],
      tone: 'default',
      tooltip: fullHistoryTitle,
    })
  }

  const resolvedActive = activeKey !== null && items.some(item => item.key === activeKey)
    ? activeKey
    : null

  const updateActive = (next: OutpatientRecordReferenceKey | null) => {
    if (next === null) {
      activeReferenceByCase.delete(memoryKey)
    } else {
      activeReferenceByCase.set(memoryKey, next)
    }
    setSelection({ memoryKey, activeKey: next })
  }

  const toggleItem = (key: OutpatientRecordReferenceKey) => {
    updateActive(resolvedActive === key ? null : key)
  }

  const closeDrawer = () => updateActive(null)

  if (items.length === 0) {
    return <>{previsitState.modals}</>
  }

  const renderDrawer = (key: OutpatientRecordReferenceKey) => {
    if (key === 'visit-reports') {
      const heading = zh ? '复诊摘要' : 'Results this visit'
      return (
        <section
          aria-label={heading}
          className="overflow-hidden rounded-lg border border-border bg-card text-sm"
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
            <FileCheck2Icon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
            <h3 className="text-[13px] font-semibold text-foreground">{heading}</h3>
            <span className="text-xs text-muted-foreground tabular-nums">
              {zh ? `${reportMeta.totalCount} 份` : `${reportMeta.totalCount}`}
            </span>
            {reportMeta.unviewedCount > 0 ? (
              <Badge variant="info" className="h-4 px-1.5 py-0 text-[10px] font-normal tabular-nums">
                {zh ? `${reportMeta.unviewedCount} 待查看` : `${reportMeta.unviewedCount} unread`}
              </Badge>
            ) : null}
            <Button
              aria-expanded={true}
              className="ml-auto h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={closeDrawer}
              size="xs"
              type="button"
              variant="ghost"
            >
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '收起' : 'Collapse'}</span>
            </Button>
          </header>
          <VisitReportSummaryContent
            detail={detail}
            locale={locale}
            onOpen={onOpenReport}
            revision={revision}
            scope={scope}
          />
        </section>
      )
    }

    if (key === 'previsit-handoff' || key === 'consultation-facts') {
      return previsitState.renderDrawer(closeDrawer)
    }

    const historyTitle = doctorHistoryRegionLabel(locale)
    return (
      <section
        aria-label={historyTitle}
        className="overflow-hidden rounded-lg border border-border bg-card text-sm"
      >
        <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
          <HistoryIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <h3 className="text-[13px] font-semibold text-foreground">{historyTitle}</h3>
          <Button
            aria-expanded={true}
            className="ml-auto h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={closeDrawer}
            size="xs"
            type="button"
            variant="ghost"
          >
            <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '收起' : 'Collapse'}</span>
          </Button>
        </header>
        <SectionErrorBoundary
          locale={locale}
          resetKey={detail.caseId}
          sectionLabel={zh ? '既往病史面板' : 'Clinical history panel'}
          variant="inline"
        >
          <DoctorHistoryContent key={`${scope}:${detail.caseId}`} caseId={detail.caseId} locale={locale} scope={scope} />
        </SectionErrorBoundary>
      </section>
    )
  }

  return (
    <div
      aria-label={zh ? '病历参考资料' : 'Clinical record references'}
      className="cm-emr-print-hide flex min-w-0 flex-col gap-1.5"
      data-record-reference-strip="true"
      role="region"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {items.map(item => {
          const isOpen = resolvedActive === item.key
          const drawerId = `outpatient-record-ref-${item.key}`
          const buttonTitle = item.tooltip ?? (item.summary ? `${item.label} · ${item.summary}` : undefined)
          return (
            <Button
              key={item.key}
              aria-controls={isOpen ? drawerId : undefined}
              aria-expanded={isOpen}
              className={cn(
                'h-7 max-w-full gap-1 rounded-md border px-2 text-xs font-normal shadow-none transition-colors',
                item.summary !== undefined && 'min-w-0 shrink',
                isOpen
                  ? 'border-info/50 bg-info/10 text-foreground aria-expanded:border-info/50 aria-expanded:bg-info/10 aria-expanded:text-foreground hover:bg-info/15'
                  : item.tone === 'warning'
                    ? 'border-warning/45 bg-warning/5 text-foreground hover:bg-warning/10'
                    : item.tone === 'info'
                      ? 'border-info/35 bg-info/5 text-foreground hover:bg-info/10'
                      : 'border-border/80 bg-card text-foreground hover:bg-muted/50',
              )}
              data-record-reference-trigger={item.key}
              onClick={() => toggleItem(item.key)}
              size="sm"
              title={buttonTitle}
              type="button"
              variant="outline"
            >
              <item.Icon
                aria-hidden="true"
                className={cn(
                  'size-3.5 shrink-0',
                  isOpen || item.tone === 'info'
                    ? 'text-info'
                    : item.tone === 'warning'
                      ? 'text-warning'
                      : 'text-muted-foreground',
                )}
              />
              <span className="shrink-0 font-medium text-foreground">{item.label}</span>
              {item.summary ? (
                <span className="min-w-0 truncate text-[11px] text-muted-foreground tabular-nums">{item.summary}</span>
              ) : null}
              {item.badges.map((badge, index) => (
                <Badge
                  key={`${badge.text}-${index}`}
                  className="h-4 shrink-0 px-1.5 py-0 text-[10px] font-normal tabular-nums"
                  variant={badge.variant}
                >
                  {badge.text}
                </Badge>
              ))}
              {isOpen ? (
                <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              ) : (
                <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              )}
            </Button>
          )
        })}
      </div>

      {resolvedActive !== null ? (
        <div
          className="min-w-0"
          data-record-reference-drawer={resolvedActive}
          id={`outpatient-record-ref-${resolvedActive}`}
        >
          {renderDrawer(resolvedActive)}
        </div>
      ) : null}

      {previsitState.modals}
    </div>
  )
}
