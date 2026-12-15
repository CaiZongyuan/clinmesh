import type { PrevisitQueueStatus, PrevisitRegistrationContext } from '@clinmesh/contracts/patient-channel'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { CalendarIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, MapPinIcon, StethoscopeIcon, UsersIcon } from 'lucide-react'
import { useState } from 'react'

function queueSummaryText(queue: PrevisitQueueStatus): string {
  return queue.aheadCount === 0 ? '即将叫号' : `前方候诊 ${queue.aheadCount} 人`
}

export function RegistrationCard({
  registration,
  queue,
}: {
  readonly registration?: PrevisitRegistrationContext | undefined
  readonly queue?: PrevisitQueueStatus | undefined
}) {
  const [queueOpen, setQueueOpen] = useState(false)
  if (!registration && !queue) return null

  return (
    <Card className="mb-3 border-border bg-card shadow-xs" data-slot="previsit-registration-card" size="sm">
      {registration ? (
        <CardHeader className="pb-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs text-muted-foreground">{registration.hospital}</div>
              <CardTitle className="flex flex-wrap items-center gap-1.5 text-base font-semibold text-foreground">
                <StethoscopeIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
                <span>{registration.department}</span>
                {registration.slotLabel ? (
                  <Badge variant="secondary">{registration.slotLabel}</Badge>
                ) : null}
              </CardTitle>
            </div>
            {queue ? (
              <Badge className="shrink-0" variant="outline">{queue.statusLabel}</Badge>
            ) : null}
          </div>
        </CardHeader>
      ) : null}
      <CardContent className="space-y-2 text-xs text-muted-foreground">
        {registration ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <CalendarIcon aria-hidden="true" className="size-3.5" />
              <span>{registration.visitDate}</span>
            </span>
            {registration.sessionPeriod ? (
              <span className="inline-flex items-center gap-1">
                <ClockIcon aria-hidden="true" className="size-3.5" />
                <span>{registration.sessionPeriod}</span>
              </span>
            ) : null}
            {registration.room ? (
              <span className="inline-flex items-center gap-1">
                <MapPinIcon aria-hidden="true" className="size-3.5" />
                <span>{registration.room}</span>
              </span>
            ) : null}
          </div>
        ) : null}
        {queue ? (
          <div className="border-t border-border/70 pt-2">
            <button
              aria-expanded={queueOpen}
              className="reg-toggle flex w-full items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-2 text-left text-xs font-medium text-foreground"
              onClick={() => setQueueOpen(open => !open)}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5">
                <UsersIcon aria-hidden="true" className="size-3.5 text-primary" />
                <span>候诊排队状态 · {queue.statusLabel}</span>
              </span>
              {queueOpen ? (
                <ChevronUpIcon aria-hidden="true" className="size-4 text-muted-foreground" />
              ) : (
                <ChevronDownIcon aria-hidden="true" className="size-4 text-muted-foreground" />
              )}
            </button>
            {queueOpen ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-foreground">
                <span>{queueSummaryText(queue)}</span>
                {queue.ticketNumber ? (
                  <span className="text-muted-foreground">挂号单号 {queue.ticketNumber}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

export function CompactRegistrationBar({
  registration,
  queue,
}: {
  readonly registration?: PrevisitRegistrationContext | undefined
  readonly queue?: PrevisitQueueStatus | undefined
}) {
  const [expanded, setExpanded] = useState(false)
  if (!registration && !queue) return null

  return (
    <div className="reg-compact border-b border-border bg-card px-3 py-1.5" data-slot="previsit-registration-compact">
      <button
        aria-expanded={expanded}
        className="reg-toggle flex w-full items-center justify-between gap-2 text-left text-xs text-foreground"
        onClick={() => setExpanded(open => !open)}
        type="button"
      >
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 truncate">
          {registration ? <strong className="font-semibold text-foreground">{registration.department}</strong> : null}
          {registration?.room ? <span className="text-muted-foreground">· {registration.room}</span> : null}
          {queue ? (
            <Badge className="px-1.5 py-0 text-[11px]" variant="secondary">
              {queue.statusLabel} · {queueSummaryText(queue)}
            </Badge>
          ) : null}
        </span>
        {expanded ? (
          <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>
      {expanded ? (
        <div className="mt-2 space-y-1 border-t border-border/70 pt-2 text-xs text-muted-foreground">
          {registration ? (
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              <span>{registration.hospital}</span>
              {registration.slotLabel ? <span>{registration.slotLabel}</span> : null}
              <span>{registration.visitDate}</span>
              {registration.sessionPeriod ? <span>{registration.sessionPeriod}</span> : null}
            </div>
          ) : null}
          {queue?.ticketNumber ? (
            <div>挂号单号 {queue.ticketNumber}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
