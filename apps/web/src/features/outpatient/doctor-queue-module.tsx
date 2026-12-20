import type { DoctorQueueItem, DoctorQueueView } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@clinmesh/ui/components/tooltip'
import { CircleAlertIcon, StethoscopeIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { PaginationControls } from '../../shell/pagination-controls.tsx'
import { QueuePatientRow } from '../../shell/queue-patient-row.tsx'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { doctorQueueStatusLabel } from './doctor-case-status.ts'
import { patientAge } from './patient-summary.tsx'

type WorkspaceMessages = ReturnType<typeof getWorkspaceMessages>

interface DoctorQueuePage {
  items: DoctorQueueItem[]
  page: number
  pageSize: number
  total: number
}

function ErrorAlert({ error, fallbackTitle, messages }: {
  error: Error
  fallbackTitle: string
  messages: WorkspaceMessages
}): React.JSX.Element {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{getWorkspaceErrorTitle(error, messages, fallbackTitle)}</AlertTitle>
      <AlertDescription>{getWorkspaceErrorMessage(error, messages)}</AlertDescription>
    </Alert>
  )
}

export function PrevisitProgressBadge({ progress, messages }: {
  progress: DoctorQueueItem['previsitProgress']
  messages: WorkspaceMessages
}) {
  if (!progress) return null
  return <Badge variant={progress.handedOff ? 'success' : 'info'} className="text-[11px] tabular-nums">
    {progress.handedOff ? messages.doctorPrevisitHandedOff : messages.doctorPrevisitActive.replace('{count}', String(progress.rounds))}
  </Badge>
}

function DoctorCaseRow({ item, messages, onSelect, selected }: {
  item: DoctorQueueItem
  messages: WorkspaceMessages
  onSelect: () => void
  selected: boolean
}): React.JSX.Element {
  const label = `${messages.selectCase} ${item.patient.name}`
  const age = patientAge(item.patient.birthDate)
  const demographics = [item.patient.gender === undefined ? undefined : messages[`gender_${item.patient.gender}` as 'gender_male'],
    age === undefined ? undefined : messages.patientAge.replace('{age}', String(age))].filter(Boolean).join(' · ')
  const complaint = item.presentation?.chiefComplaint ?? item.triage?.chiefComplaint
  const chiefComplaint = complaint === '详见本次患者预问诊自述（合成分诊体征）'
    ? messages.doctorQueueCheckComplaint : complaint ?? messages.triageNotRecorded
  const arrivedDateTime = item.arrivedAt === undefined ? undefined : formatShanghaiMinute(item.arrivedAt)
  const arrivedShortDateTime = arrivedDateTime?.slice(5)
  const payerBadge = item.payerType === 'social-insurance'
    ? <Badge className="h-4.5 px-1.5 py-0 text-[11px] leading-none" variant="info">{messages.payerSocialInsurance}</Badge>
    : item.payerType === 'self-pay'
      ? <Badge className="h-4.5 px-1.5 py-0 text-[11px] leading-none" variant="secondary">{messages.payerSelfPay}</Badge>
      : null
  const topRight = arrivedShortDateTime === undefined || item.arrivedAt === undefined ? undefined : (
    <time className="shrink-0 text-[11px] leading-none font-normal tabular-nums text-muted-foreground" dateTime={item.arrivedAt} title={arrivedDateTime}>
      {messages.queueArrival} {arrivedShortDateTime}
    </time>
  )
  const statusBadge = (
    <Badge className="h-4.5 px-1.5 py-0 text-[11px] leading-none" variant={item.investigationProgress === 'reports-ready' ? 'warning' : 'outline'}>
      {doctorQueueStatusLabel(item, messages)}
    </Badge>
  )
  return (
    <li aria-label={label} className="list-none [&_[data-selected]_.truncate]:font-semibold">
      <QueuePatientRow
        compact
        selectionId={item.caseId}
        label={label}
        name={item.patient.name}
        selected={selected}
        onSelect={onSelect}
        status={topRight}
        secondary={(
          <>
            {demographics ? <span className="min-w-0 shrink-0">{demographics}</span> : null}
            <span className="ml-auto inline-flex shrink-0 items-center gap-1">
              {payerBadge}
              {statusBadge}
            </span>
          </>
        )}
        description={(
          <>
            <Tooltip>
              <TooltipTrigger aria-label={chiefComplaint} render={<span className="block min-w-0 truncate" data-chief-complaint-summary="" />}>
                {chiefComplaint}
              </TooltipTrigger>
              <TooltipContent className="max-w-xs whitespace-normal break-words leading-relaxed" role="tooltip" side="right">
                {chiefComplaint}
              </TooltipContent>
            </Tooltip>
            <PrevisitProgressBadge progress={item.previsitProgress} messages={messages} />
          </>
        )}
      />
    </li>
  )
}

export function DoctorQueueModule({
  navigation,
  queueView,
  activeCaseId,
  messages,
  onFilter,
  onQueuePageChange,
  onSelectCase,
  queueData,
  queueError,
  queuePending,
  onRetry,
}: {
  navigation: ReactNode
  queueView: DoctorQueueView
  activeCaseId: string | undefined
  messages: WorkspaceMessages
  onFilter?: (view: DoctorQueueView) => void
  onQueuePageChange: (page: number) => void
  onSelectCase: (caseId: string) => void
  queueData: DoctorQueuePage | undefined
  queueError: Error | null
  queuePending: boolean
  onRetry?: () => void
}): React.JSX.Element {
  return (
    <aside aria-label={messages.consultationQueue} className="flex h-full min-h-0 min-w-0 flex-col">
      <h3 className="mb-3 px-1.5 pt-1 text-sm font-semibold" id="consultation-queue-heading">{messages.consultationQueue}</h3>
      <div className="flex shrink-0 items-center gap-2 border-b pb-1.5">
        <div className="min-w-0 flex-1">{navigation}</div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden pt-1.5">
        <section aria-labelledby="consultation-queue-heading" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
            {onFilter && queueView !== 'waiting' && (
              <div role="group" aria-label={messages.doctorQueueFilter} className="flex flex-wrap gap-0.5">
                {([['active', messages.doctorQueueAll], ['testing', messages.doctorQueuePending], ['reports-ready', messages.doctorQueueReady]] as const)
                  .map(([view, label]) => <Button key={view} type="button" size="xs" className="px-1.5 text-xs text-muted-foreground aria-pressed:bg-info/10 aria-pressed:text-info" aria-pressed={view === queueView}
                    variant="ghost" onClick={() => onFilter(view)}>{label}</Button>)}
              </div>
            )}
            {queuePending ? <Skeleton className="h-44 w-full" /> : queueError !== null ? (
              <><ErrorAlert error={queueError} fallbackTitle={messages.consultationUnavailable} messages={messages} />
                {onRetry === undefined ? null : <Button onClick={onRetry} type="button" variant="outline">{messages.suggestionRetry}</Button>}</>
            ) : queueData === undefined || queueData.items.length === 0 ? (
              <Empty className="min-h-44 border">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><StethoscopeIcon aria-hidden="true" /></EmptyMedia>
                  <EmptyTitle>{queueView === 'active' ? messages.doctorActiveQueueEmpty : queueView === 'waiting' ? messages.noConsultationCases : messages.doctorQueueNoMatch}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                <TooltipProvider delay={150}>
                  <ul data-workspace-queue-items="" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
                    {queueData.items.map(item => (
                      <DoctorCaseRow
                        item={item}
                        key={item.caseId}
                        messages={messages}
                        onSelect={() => onSelectCase(item.caseId)}
                        selected={item.caseId === activeCaseId}
                      />
                    ))}
                  </ul>
                </TooltipProvider>
                <PaginationControls
                  messages={messages}
                  onPageChange={onQueuePageChange}
                  page={queueData.page}
                  pageSize={queueData.pageSize}
                  total={queueData.total}
                />
              </>
            )}
          </section>
      </div>
    </aside>
  )
}
