import type { CoronaryActiveRun } from '@clinmesh/contracts/inpatient-pci-data'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { formatClinicalTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type GoldenCasePromptMode = 'resume' | 'restart-confirm'

export function formatGoldenCaseStartTime(startedAt: string): string {
  const date = new Date(startedAt)
  if (Number.isNaN(date.getTime())) return ''
  return formatClinicalTime(startedAt, 'zh-CN')

}

export function formatGoldenCaseStatusSummary(run: CoronaryActiveRun, zh: boolean): string {
  const startTime = formatGoldenCaseStartTime(run.startedAt)
  const encounterText = (() => {
    switch (run.encounterStatus) {
      case 'not-registered': return zh ? '等待挂号员' : 'Awaiting registration'
      case 'awaiting-triage': return zh ? '待分诊' : 'Awaiting triage'
      case 'awaiting-doctor': return zh ? '待接诊' : 'Waiting for doctor'
      case 'in-progress': return zh ? '已接诊' : 'In consultation'
      case 'completed': return zh ? '已完诊' : 'Completed'
    }
  })()
  const parts: string[] = []
  if (startTime) {
    parts.push(zh ? `${startTime} 开始` : `Started ${startTime}`)
  }
  parts.push(encounterText)
  if (run.reportedCount > 0) {
    parts.push(zh ? `报告回传 ${run.reportedCount} 份` : `${run.reportedCount} reports returned`)
  }
  return parts.join(' · ')
}

type ContentProps = {
  mode: GoldenCasePromptMode
  run: CoronaryActiveRun
  locale: WorkspaceLocale
  pending: boolean
  error?: string | null | undefined
  duplicates?: CoronaryActiveRun[]
  onKeep?: (run: CoronaryActiveRun) => void
  onResume: (run: CoronaryActiveRun) => void
  onRequestRestart: (run: CoronaryActiveRun) => void
  onConfirmRestart: (run: CoronaryActiveRun) => void
  onBack: () => void
}

export function GoldenCaseResumeContent({
  mode,
  run,
  locale,
  pending,
  error,
  duplicates = [],
  onKeep,
  onResume,
  onRequestRestart,
  onConfirmRestart,
  onBack,
}: ContentProps) {
  const zh = locale === 'zh-CN'
  if (duplicates.length > 1) return <>
    <DialogHeader><DialogTitle>{zh ? '选择保留的体验' : 'Choose an exercise to keep'}</DialogTitle></DialogHeader>
    <div className="divide-y divide-border px-4">
      {duplicates.map(item => <div key={item.caseId} className="space-y-2 py-3 text-sm">
        <div>{item.patientName} · {formatGoldenCaseStatusSummary(item, zh)}</div>
        {item.pendingItems.map(pendingItem => <div className="text-muted-foreground" key={pendingItem.kind + pendingItem.title}>
          {pendingItem.title} · {pendingItem.statusLabel}
        </div>)}
        <Button type="button" variant="outline" agentResponsibility data-agent-confirm="" disabled={pending} onClick={() => onKeep?.(item)}>
          {zh ? '保留此轮并归档其余体验' : 'Keep this run and archive the others'}
        </Button>
      </div>)}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
    <DialogFooter><Button type="button" variant="outline" disabled={pending} onClick={onBack}>{zh ? '返回' : 'Back'}</Button></DialogFooter>
  </>
  const isConfirm = mode === 'restart-confirm'
  const statusSummary = formatGoldenCaseStatusSummary(run, zh)

  return (
    <>
      <DialogHeader className="border-b-0 px-4 pt-3.5 pb-2.5 pr-12">
        <DialogTitle className="text-[15px] font-semibold">
          {isConfirm
            ? (zh ? `重新开始${run.patientName}` : `Restart ${run.patientName}`)
            : `${run.patientName} · ${run.caseTitle}`}
        </DialogTitle>
      </DialogHeader>

      <div className="px-4 pb-3.5">
        {isConfirm && run.pendingItems.length > 0 ? (
          <>
            <div className="mb-1.5 text-xs font-semibold text-muted-foreground">
              {zh ? '这次体验还有未完成事项' : 'Unfinished items in this exercise'}
            </div>
            <div className="divide-y divide-border/70 overflow-hidden rounded-lg border border-border bg-card">
              {run.pendingItems.map((item) => (
                <div
                  key={`${item.kind}:${item.title}:${item.statusLabel}`}
                  className="flex items-center gap-2 px-3 py-2.5 text-sm"
                >
                  <span className="min-w-0 truncate text-foreground">{item.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{item.statusLabel}</span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <div className="flex items-center gap-2 px-3 py-2.5 text-sm">
              <span className="shrink-0 text-foreground">{zh ? '进行中' : 'In progress'}</span>
              <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">{statusSummary}</span>
            </div>
          </div>
        )}
        {error ? (
          <p role="alert" className="mt-2.5 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <DialogFooter className="border-t border-border/60 bg-transparent px-4 py-3">
        {isConfirm ? (
          <>
            <Button type="button" variant="outline" disabled={pending} onClick={onBack}>
              {zh ? '返回' : 'Back'}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              agentResponsibility
              data-agent-confirm=""
              disabled={pending}
              onClick={() => onConfirmRestart(run)}
            >
              {pending
                ? (zh ? '正在重新开始…' : 'Restarting…')
                : (zh ? '结束并重新开始' : 'End and restart')}
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              agentResponsibility
              disabled={pending}
              onClick={() => onRequestRestart(run)}
            >
              {pending ? (zh ? '正在准备…' : 'Preparing…') : (zh ? '重新开始' : 'Restart')}
            </Button>
            <Button
              type="button"
              variant="default"
              agentResponsibility
              disabled={pending}
              onClick={() => onResume(run)}
            >
              {zh ? '继续上次' : 'Continue'}
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  )
}

type DialogProps = ContentProps & {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function GoldenCaseResumeDialog({
  open,
  onOpenChange,
  pending,
  ...contentProps
}: DialogProps) {
  return (
    <Dialog open={open} pending={pending} onOpenChange={onOpenChange}>
      <DialogContent data-agent-hidden="" className="max-w-[460px] p-0">
        <GoldenCaseResumeContent pending={pending} {...contentProps} />
      </DialogContent>
    </Dialog>
  )
}
