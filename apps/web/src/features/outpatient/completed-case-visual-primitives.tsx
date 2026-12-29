import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import type { ClinicalCatalog, DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { useCallback, useEffect, useRef, useState } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { getWorkspaceMessages, type WorkspaceLocale, type WorkspaceMessageKey } from '../../shell/workspace-i18n.ts'
import { resolveMedicationDisplayMeta } from './medication-display.ts'
import {
  isNonNormalInterpretation,
  parseLabReferenceRangeGeometry,
  type CompletedLaboratoryResult,
} from './completed-case-governance-model.ts'
import {
  computeMedicationEvolutionTags,
  resolveCompletedMedicationHistory,
} from './completed-case-medication-history.tsx'

export type CompletedPrescription = NonNullable<
  NonNullable<DoctorCompletedCaseDetail['medicationConclusion']>['prescriptions']
>[number]

const prescriptionStatusMessageKeys = {
  dispensed: 'prescriptionStatus_dispensed',
  paid: 'prescriptionStatus_paid',
  returned: 'prescriptionStatus_returned',
  signed: 'prescriptionStatus_signed',
  withdrawn: 'prescriptionStatus_withdrawn',
} satisfies Record<CompletedPrescription['status'], WorkspaceMessageKey>

const CLINICAL_TIME_ZONE = 'Asia/Shanghai'

const clockFormatters = {
  'en-US': new Intl.DateTimeFormat('en-US', { timeZone: CLINICAL_TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false }),
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { timeZone: CLINICAL_TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false }),
} satisfies Record<WorkspaceLocale, Intl.DateTimeFormat>

export function formatCompletedDateTime(value: string, locale: WorkspaceLocale): string {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return value
  return formatClinicalDateTime(value, locale)
}

export function formatCompletedClock(value: string | undefined, locale: WorkspaceLocale): string | undefined {
  if (value === undefined) return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return undefined
  return clockFormatters[locale].format(new Date(ms))
}

export function useCopyFeedback(): {
  copiedKey: string | undefined
  copyText: (text: string, key: string) => void
} {
  const [copiedKey, setCopiedKey] = useState<string | undefined>(undefined)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const copyText = useCallback((text: string, key: string) => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') return
    void clipboard.writeText(text).then(() => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      setCopiedKey(key)
      timerRef.current = window.setTimeout(() => {
        setCopiedKey(current => (current === key ? undefined : current))
        timerRef.current = undefined
      }, 1_800)
    }).catch(() => {})
  }, [])

  return { copiedKey, copyText }
}

export interface ClosedLoopStep {
  readonly label: string
  readonly state: 'done' | 'muted' | 'warn'
  readonly time?: string | undefined
}

export function ClosedLoopStepper({
  steps,
}: {
  steps: readonly ClosedLoopStep[]
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/30 px-2.5 py-1.5 text-xs">
      {steps.map((step, index) => (
        <span className="inline-flex items-center gap-1.5" key={`${step.label}:${index}`}>
          {index === 0 ? null : (
            <span aria-hidden="true" className="text-muted-foreground">→</span>
          )}
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 tabular-nums',
              step.state === 'done' && 'border-success/35 bg-success/10 text-success',
              step.state === 'warn' && 'border-warning/40 bg-warning/10 text-warning',
              step.state === 'muted' && 'border-dashed border-border bg-card text-muted-foreground',
            )}
          >
            <span>{step.label}</span>
            {step.time === undefined ? null : (
              <span className="font-mono text-xs opacity-85">{step.time}</span>
            )}
          </span>
        </span>
      ))}
    </div>
  )
}

export function LabRangeBar({
  locale,
  result,
}: {
  locale: WorkspaceLocale
  result: CompletedLaboratoryResult
}): React.JSX.Element {
  const geometry = parseLabReferenceRangeGeometry(result.value, result.referenceRange?.text, locale)
  if (geometry === undefined) {
    return <span className="text-xs text-muted-foreground">—</span>
  }
  const isCritical = result.critical === true
  const isAbnormal = isNonNormalInterpretation(result.interpretation)
  return (
    <div
      className="flex min-w-28 flex-col gap-0.5"
      data-lab-range-bar=""
      title={`${String(result.value)}${result.unit?.display ? ` ${result.unit.display}` : ''} · ${result.referenceRange?.text ?? ''}`}
    >
      <div className="relative h-2 w-full rounded-full border border-border bg-secondary">
        <div
          className="absolute inset-y-0 rounded-full border-x border-success/45 bg-success/15"
          style={{
            left: `${geometry.normLeftPct.toFixed(1)}%`,
            width: `${geometry.normWidthPct.toFixed(1)}%`,
          }}
        />
        <span
          aria-hidden="true"
          className={cn(
            'absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-card',
            isCritical
              ? 'bg-destructive ring-2 ring-destructive/30'
              : isAbnormal
                ? 'bg-warning'
                : 'bg-success',
          )}
          style={{ left: `${geometry.dotPct.toFixed(1)}%` }}
        />
      </div>
      <div className="relative h-3.5 font-mono text-[length:var(--text-2xs)] leading-none text-muted-foreground tabular-nums">
        <span
          className={cn(
            'absolute top-0 whitespace-nowrap',
            geometry.lowerTickPct === 0 ? 'left-0' : '-translate-x-1/2',
          )}
          style={geometry.lowerTickPct === 0 ? undefined : { left: `${geometry.lowerTickPct.toFixed(1)}%` }}
        >
          {geometry.lowerTickLabel}
        </span>
        {geometry.upperTickLabel === undefined || geometry.upperTickPct === undefined ? null : (
          <span
            className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
            style={{ left: `${geometry.upperTickPct.toFixed(1)}%` }}
          >
            {geometry.upperTickLabel}
          </span>
        )}
      </div>
    </div>
  )
}

export function CompletedMedicationSection({
  catalog,
  detail,
  locale,
  onOpenMedicationCorrection,
  showEvolution = false,
  showResourceIds = false,
}: {
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  onOpenMedicationCorrection?: (() => void) | undefined
  showEvolution?: boolean | undefined
  showResourceIds?: boolean | undefined
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const summary = resolveCompletedMedicationHistory(detail.medicationConclusion)
  if (summary.revisions.length === 0) {
    return <p className="text-sm text-muted-foreground">{messages.noMedicationConclusion}</p>
  }

  const catalogById = new Map((catalog?.medications ?? []).map(item => [item.id, item]))
  const { activeNoMedication, activePrescriptions, cohorts } = summary
  const returnedCurrentPrescriptions = (detail.medicationConclusion?.prescriptions ?? []).filter(
    rx => rx.status === 'returned' && !activePrescriptions.some(active => active.id === rx.id),
  )
  const latestCohortEntry = cohorts.at(-1)
  const latestInactiveCohortPrescriptions: readonly CompletedPrescription[] = activePrescriptions.length === 0
    && returnedCurrentPrescriptions.length === 0
    && activeNoMedication === undefined
    ? (latestCohortEntry?.kind === 'prescription-batch'
        ? latestCohortEntry.prescriptions
        : (detail.medicationConclusion?.prescriptions ?? []))
    : []
  const displayedPrescriptions: readonly CompletedPrescription[] = (
    activePrescriptions.length > 0 || returnedCurrentPrescriptions.length > 0
      ? [...activePrescriptions, ...returnedCurrentPrescriptions]
      : latestInactiveCohortPrescriptions
  ).toSorted((left, right) => {
    const leftTime = Date.parse(left.authoredAt)
    const rightTime = Date.parse(right.authoredAt)
    const timeDelta = (Number.isNaN(leftTime) ? 0 : leftTime) - (Number.isNaN(rightTime) ? 0 : rightTime)
    if (timeDelta !== 0) return timeDelta
    const seqDelta = (left.batchSequence ?? Number.MAX_SAFE_INTEGER) - (right.batchSequence ?? Number.MAX_SAFE_INTEGER)
    if (seqDelta !== 0) return seqDelta
    const numberDelta = left.number.localeCompare(right.number)
    return numberDelta !== 0 ? numberDelta : left.id.localeCompare(right.id)
  })
  const fallbackWithdrawnNoMedication = displayedPrescriptions.length === 0 && activeNoMedication === undefined
    ? summary.allNoMedications.at(-1)
    : undefined

  const firstCohort = cohorts[0]
  const latestCohort = cohorts.at(-1)
  const evolutionTags = showEvolution ? computeMedicationEvolutionTags(summary, locale) : []

  const buildStepsForPrescription = (
    rx: (typeof displayedPrescriptions)[number],
  ): ClosedLoopStep[] => {
    if (rx.status === 'withdrawn') {
      return [
        { label: zh ? '① 开方签署' : '1. Signed', state: 'done', time: formatCompletedClock(rx.authoredAt, locale) },
        { label: zh ? '② 撤回留痕' : '2. Withdrawn', state: 'warn', time: formatCompletedClock(rx.withdrawal?.withdrawnAt, locale) },
      ]
    }
    if (rx.status === 'returned') {
      return [
        { label: zh ? '① 开方签署' : '1. Signed', state: 'done', time: formatCompletedClock(rx.authoredAt, locale) },
        { label: zh ? '② 审方退回' : '2. Returned', state: 'warn' },
      ]
    }
    if (rx.category === 'external') {
      return [
        { label: zh ? '① 开方签署' : '1. Signed', state: 'done', time: formatCompletedClock(rx.authoredAt, locale) },
        { label: zh ? '② 电子外延' : '2. External Rx', state: 'done' },
      ]
    }
    return [
      { label: zh ? '① 开方签署' : '1. Signed', state: 'done', time: formatCompletedClock(rx.authoredAt, locale) },
      { label: zh ? '② 门诊收费' : '2. Paid', state: rx.status === 'paid' || rx.status === 'dispensed' ? 'done' : 'muted' },
      { label: zh ? '③ 药房发药' : '3. Dispensed', state: rx.status === 'dispensed' ? 'done' : 'muted' },
    ]
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {evolutionTags.length > 0 && firstCohort !== undefined && latestCohort !== undefined ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/30 px-3 py-2 text-xs">
          <span className="font-medium text-foreground">
            {cohorts.length > 1
              ? (zh
                  ? `用药变更演进（v${firstCohort.versionNumber} ${formatCompletedClock(firstCohort.authoredAt, locale) ?? ''} → v${latestCohort.versionNumber} ${formatCompletedClock(latestCohort.authoredAt, locale) ?? ''}）：`
                  : `Medication evolution (v${firstCohort.versionNumber} → v${latestCohort.versionNumber}):`)
              : (zh ? '用药变更演进：' : 'Medication evolution:')}
          </span>
          {evolutionTags.map(tag => (
            <Badge key={tag.label} variant={tag.variant}>{tag.label}</Badge>
          ))}
        </div>
      ) : null}

      {displayedPrescriptions.map((displayedPrescription, rxIndex) => {
        const isExternal = displayedPrescription.category === 'external'
        const rxSteps = buildStepsForPrescription(displayedPrescription)
        return (
          <div
            className={cn(
              'flex min-w-0 flex-col gap-2.5',
              displayedPrescriptions.length > 1 && 'rounded-md border p-3',
            )}
            data-completed-prescription-id={displayedPrescription.id}
            key={displayedPrescription.id}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {displayedPrescriptions.length > 1 ? (
                  <span className="font-serif text-sm leading-none font-bold italic text-info tabular-nums">
                    {`Rp ${rxIndex + 1}`}
                  </span>
                ) : null}
                <Badge variant="secondary">{messages.prescriptionNumber} {displayedPrescription.number}</Badge>
                {isExternal ? (
                  <Badge variant="outline">{zh ? '外延' : 'External'}</Badge>
                ) : displayedPrescriptions.length > 1 ? (
                  <Badge variant="outline">{zh ? '本院' : 'Hospital'}</Badge>
                ) : null}
                <Badge
                  variant={
                    displayedPrescription.status === 'dispensed'
                      ? 'success'
                      : displayedPrescription.status === 'withdrawn' || displayedPrescription.status === 'returned'
                        ? 'warning'
                        : 'outline'
                  }
                >
                  {messages[prescriptionStatusMessageKeys[displayedPrescription.status]]}
                </Badge>
                {onOpenMedicationCorrection !== undefined && displayedPrescription.withdrawalSupported === true ? (
                  <Button
                    onClick={onOpenMedicationCorrection}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {zh ? '前往撤回处方' : 'Open withdrawal'}
                  </Button>
                ) : null}
              </div>
              {showEvolution ? (
                displayedPrescription.authoredByName === undefined ? null : (
                  <span className="text-xs text-muted-foreground">
                    {zh ? '开方医生' : 'Prescribed by'} {displayedPrescription.authoredByName}
                  </span>
                )
              ) : (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {messages.authoredAt} {formatCompletedDateTime(displayedPrescription.authoredAt, locale)}
                  {displayedPrescription.authoredByName === undefined
                    ? null
                    : ` · ${zh ? '开方医生' : 'Prescribed by'} ${displayedPrescription.authoredByName}`}
                </span>
              )}
            </div>

            <ClosedLoopStepper steps={rxSteps} />

            {displayedPrescription.withdrawal === undefined ? null : (
              <div className="rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
                {messages.prescriptionWithdrawn} · {formatCompletedDateTime(displayedPrescription.withdrawal.withdrawnAt, locale)}
              </div>
            )}

            <div className="min-w-0 overflow-x-auto rounded-md border">
              <Table className="min-w-[40rem]">
                <TableHeader>
                  <TableRow>
                    <TableHead>{messages.medication}</TableHead>
                    <TableHead>{zh ? '规格与包装' : 'Strength & package'}</TableHead>
                    <TableHead>{messages.dose}</TableHead>
                    <TableHead>{messages.frequency}</TableHead>
                    <TableHead>{messages.route}</TableHead>
                    <TableHead>{messages.course}</TableHead>
                    <TableHead>{messages.quantity}</TableHead>
                    {showResourceIds ? <TableHead>FHIR Resource</TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {displayedPrescription.items.map(item => {
                    const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(
                      item,
                      catalogById.get(item.catalogItemId),
                    )
                    return (
                      <TableRow
                        className={displayedPrescription.status === 'withdrawn' ? 'opacity-65 line-through' : undefined}
                        key={item.medicationRequestId}
                      >
                        <TableCell className="whitespace-normal break-words font-medium">{item.display}</TableCell>
                        <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                          {specText ? <span title={packageDescription}>{specText}</span> : '—'}
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">{item.doseText}</TableCell>
                        <TableCell>{formatMedicationFrequency(item.frequencyCode, locale)}</TableCell>
                        <TableCell>{formatMedicationRoute(item.routeCode, locale)}</TableCell>
                        <TableCell className="tabular-nums">{item.courseDays} {messages.days}</TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                        {showResourceIds ? (
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            MedicationRequest/{item.medicationRequestId}
                          </TableCell>
                        ) : null}
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        )
      })}

      {activeNoMedication === undefined ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/35 bg-success/10 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Badge variant="success">{messages.noMedicationConfirmed}</Badge>
              <span className="text-foreground">
                {zh ? '本诊次已显式确认无需开具药品处方' : 'Confirmed no medication prescription required'}
              </span>
            </div>
            <span className="font-mono text-muted-foreground tabular-nums">
              {messages.authoredAt} {formatCompletedDateTime(activeNoMedication.authoredAt, locale)}
            </span>
          </div>
          {summary.allPrescriptions.filter(item => item.status === 'withdrawn').map(withdrawnRx => (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed bg-muted/25 px-3 py-1.5 text-xs text-muted-foreground"
              key={withdrawnRx.id}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">{messages.prescriptionNumber} {withdrawnRx.number}</Badge>
                <Badge variant="warning">{messages.prescriptionStatus_withdrawn}</Badge>
              </div>
              {withdrawnRx.withdrawal === undefined ? null : (
                <span className="font-mono tabular-nums">
                  {messages.prescriptionWithdrawn} · {formatCompletedDateTime(withdrawnRx.withdrawal.withdrawnAt, locale)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {fallbackWithdrawnNoMedication === undefined ? null : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
          <span>
            {messages.timeline_noMedicationWithdrawn}
            {fallbackWithdrawnNoMedication.withdrawal === undefined
              ? null
              : ` · ${formatCompletedDateTime(fallbackWithdrawnNoMedication.withdrawal.withdrawnAt, locale)}`}
          </span>
          {showResourceIds ? (
            <span className="font-mono text-xs">NoMedicationConclusion/{fallbackWithdrawnNoMedication.id}</span>
          ) : null}
        </div>
      )}
    </div>
  )
}
