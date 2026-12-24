import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import type { ClinicalCatalog, DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  resolveCompletedMedicationHistory,
  type CompletedMedicationHistorySummary,
  type CompletedMedicationRevision,
  type CompletedNoMedicationRecord,
  type CompletedPrescriptionRecord,
} from './completed-case-governance-model.ts'
import { resolveMedicationDisplayMeta } from './medication-display.ts'

export {
  resolveCompletedMedicationHistory,
  type CompletedMedicationHistorySummary,
  type CompletedMedicationRevision,
  type CompletedNoMedicationRecord,
  type CompletedPrescriptionRecord,
}

export interface MedicationEvolutionTag {
  readonly label: string
  readonly variant: 'info' | 'outline' | 'success'
}

export function computeMedicationEvolutionTags(
  summary: CompletedMedicationHistorySummary,
  locale: WorkspaceLocale,
): MedicationEvolutionTag[] {
  const zh = locale === 'zh-CN'
  const { revisions, withdrawnCount } = summary
  if (revisions.length <= 1 && withdrawnCount === 0) return []

  const first = revisions[0]
  const latest = revisions.at(-1)
  if (first === undefined || latest === undefined) return []

  const tags: MedicationEvolutionTag[] = []
  if (withdrawnCount > 0) {
    tags.push({
      label: zh ? `含 ${withdrawnCount} 次撤回` : `${withdrawnCount} withdrawal(s)`,
      variant: 'outline',
    })
  }

  if (revisions.length > 1) {
    if (first.kind === 'prescription' && latest.kind === 'no-medication') {
      tags.push({
        label: zh ? '处方 → 无需用药' : 'Prescription → No medication',
        variant: 'success',
      })
    } else if (first.kind === 'no-medication' && latest.kind === 'prescription') {
      tags.push({
        label: zh ? '无需用药 → 开具处方' : 'No medication → Prescribed',
        variant: 'info',
      })
    } else if (first.kind === 'prescription' && latest.kind === 'prescription') {
      const beforeById = new Map(first.record.items.map(item => [item.catalogItemId, item]))
      const afterIds = new Set(latest.record.items.map(item => item.catalogItemId))
      for (const item of latest.record.items) {
        const previous = beforeById.get(item.catalogItemId)
        if (previous === undefined) {
          tags.push({ label: `${zh ? '+ 新增' : '+ Added'} ${item.display}`, variant: 'info' })
        } else if (
          previous.doseText !== item.doseText
          || previous.frequencyCode !== item.frequencyCode
          || previous.routeCode !== item.routeCode
          || previous.courseDays !== item.courseDays
          || previous.quantity !== item.quantity
        ) {
          tags.push({
            label: zh ? `${item.display}：调整用法用量` : `${item.display}: regimen updated`,
            variant: 'info',
          })
        }
      }
      for (const item of first.record.items) {
        if (!afterIds.has(item.catalogItemId)) {
          tags.push({ label: `${zh ? '− 移除' : '− Removed'} ${item.display}`, variant: 'outline' })
        }
      }
    }
  }

  return tags.slice(0, 5)
}

function medicationRevisionChanges(
  current: CompletedMedicationRevision,
  previous: CompletedMedicationRevision | undefined,
  locale: WorkspaceLocale,
): string[] {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const result: string[] = []

  if (previous === undefined) {
    result.push(
      current.kind === 'prescription'
        ? (zh ? '初次开具处方' : 'Initial prescription')
        : (zh ? '初次确认无需用药' : 'Initial no-medication conclusion'),
    )
  } else if (previous.kind === 'prescription' && current.kind === 'no-medication') {
    result.push(zh ? '由处方调整为无需用药' : 'Changed from prescription to no medication')
  } else if (previous.kind === 'no-medication' && current.kind === 'prescription') {
    result.push(zh ? '撤回无需用药并重新开具处方' : 'Withdrew no-medication conclusion and issued prescription')
    for (const item of current.record.items) {
      result.push(`${zh ? '新增：' : 'Added: '}${item.display}`)
    }
  } else if (previous.kind === 'no-medication' && current.kind === 'no-medication') {
    result.push(zh ? '重新确认无需用药' : 'Re-confirmed no medication')
  } else if (previous.kind === 'prescription' && current.kind === 'prescription') {
    const before = new Map(previous.record.items.map(item => [item.catalogItemId, item]))
    const afterIds = new Set(current.record.items.map(item => item.catalogItemId))
    for (const item of previous.record.items) {
      if (!afterIds.has(item.catalogItemId)) {
        result.push(`${zh ? '移除：' : 'Removed: '}${item.display}`)
      }
    }
    for (const item of current.record.items) {
      const earlier = before.get(item.catalogItemId)
      if (earlier === undefined) {
        result.push(`${zh ? '新增：' : 'Added: '}${item.display}`)
        continue
      }
      const details: string[] = []
      if (earlier.doseText !== item.doseText) {
        details.push(`${messages.dose} ${earlier.doseText} → ${item.doseText}`)
      }
      if (earlier.frequencyCode !== item.frequencyCode) {
        details.push(`${messages.frequency} ${formatMedicationFrequency(earlier.frequencyCode, locale)} → ${formatMedicationFrequency(item.frequencyCode, locale)}`)
      }
      if (earlier.routeCode !== item.routeCode) {
        details.push(`${messages.route} ${formatMedicationRoute(earlier.routeCode, locale)} → ${formatMedicationRoute(item.routeCode, locale)}`)
      }
      if (earlier.courseDays !== item.courseDays) {
        details.push(`${messages.course} ${earlier.courseDays}${messages.days} → ${item.courseDays}${messages.days}`)
      }
      if (earlier.quantity !== item.quantity) {
        details.push(`${messages.quantity} ${earlier.quantity} → ${item.quantity}`)
      }
      if ((earlier.instructions ?? '') !== (item.instructions ?? '')) {
        details.push(`${zh ? '嘱托' : 'Instructions'} ${earlier.instructions || (zh ? '未填写' : 'None')} → ${item.instructions || (zh ? '未填写' : 'None')}`)
      }
      if (details.length > 0) {
        result.push(`${item.display}${zh ? '：' : ': '}${details.join(zh ? '；' : '; ')}`)
      }
    }
    if (result.length === 0) {
      result.push(zh ? '药品方案无变化（重新开具）' : 'No medication changes (re-issued)')
    }
  }

  const withdrawnAt = current.record.withdrawal?.withdrawnAt
  if (withdrawnAt !== undefined) {
    result.push(
      zh
        ? `已撤回（撤回于 ${formatClinicalDateTime(withdrawnAt, locale)}）`
        : `Withdrawn (${formatClinicalDateTime(withdrawnAt, locale)})`,
    )
  }

  return result
}

export function PrescriptionHistoryDialog({
  catalog,
  conclusion,
  locale,
  showResourceIds = false,
}: {
  catalog: ClinicalCatalog | undefined
  conclusion: DoctorCompletedCaseDetail['medicationConclusion']
  locale: WorkspaceLocale
  showResourceIds?: boolean | undefined
}): React.JSX.Element | null {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const summary = resolveCompletedMedicationHistory(conclusion)
  if (summary.revisions.length === 0) return null

  const catalogById = new Map((catalog?.medications ?? []).map(item => [item.id, item]))
  const reversed = summary.revisions.toReversed()

  return (
    <Dialog>
      <DialogTrigger render={<Button size="sm" type="button" variant="outline" />}>
        {zh ? '查看修改历史' : 'View revision history'}
      </DialogTrigger>
      <DialogContent className="flex max-h-[85svh] flex-col sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{zh ? '处方修改历史' : 'Prescription revision history'}</DialogTitle>
          <DialogDescription>
            {!summary.hasFullHistory
              ? (zh ? '当前数据仅提供当前记录，无法展示此前修改。' : 'Only the current record is available; earlier revisions cannot be displayed.')
              : (zh ? '按版本查看开具／确认时间、开方医生、完整处方及与上一版本的差异。' : 'Review each revision, prescriber, full medications, and changes from its predecessor.')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          {reversed.map((revision, index) => {
            const previous = reversed[index + 1]
            const isWithdrawn = revision.kind === 'prescription'
              ? revision.record.status === 'withdrawn'
              : revision.record.withdrawal !== undefined
            const isReturned = revision.kind === 'prescription' && revision.record.status === 'returned'

            return (
              <section
                aria-label={zh ? `处方版本 ${revision.versionNumber}` : `Prescription revision ${revision.versionNumber}`}
                className="flex min-w-0 flex-col gap-3 rounded-lg border p-3"
                key={revision.key}
              >
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <h3 className="font-semibold">
                    {zh ? `版本 ${revision.versionNumber}` : `Revision ${revision.versionNumber}`}
                  </h3>
                  {revision.isCurrent ? <Badge variant="secondary">{zh ? '当前版本' : 'Current'}</Badge> : null}
                  {isWithdrawn ? <Badge variant="outline">{messages.prescriptionStatus_withdrawn}</Badge> : null}
                  {isReturned ? <Badge variant="warning">{messages.prescriptionStatus_returned}</Badge> : null}
                  {revision.kind === 'prescription' ? (
                    <Badge variant="outline">{messages.prescriptionNumber} {revision.record.number}</Badge>
                  ) : (
                    <Badge variant="outline">{messages.noMedicationMode}</Badge>
                  )}
                  <time className="tabular-nums" dateTime={revision.authoredAt}>
                    {formatClinicalDateTime(revision.authoredAt, locale)}
                  </time>
                  {revision.kind === 'prescription' ? (
                    <span>{revision.record.authoredByName ?? (zh ? '开方医生未提供' : 'Prescriber unavailable')}</span>
                  ) : null}
                </div>

                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {medicationRevisionChanges(revision, previous, locale).map(change => (
                    <li key={change}>{change}</li>
                  ))}
                </ul>

                {revision.kind === 'no-medication' ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      {zh
                        ? '本诊次显式确认无需开具药品处方。'
                        : 'Explicitly confirmed no medication prescription required for this encounter.'}
                    </span>
                    {showResourceIds ? (
                      <span className="font-mono text-xs">NoMedicationConclusion/{revision.record.id}</span>
                    ) : null}
                  </div>
                ) : (
                  <div className="min-w-0 overflow-x-auto">
                    <Table>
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
                        {revision.record.items.map(item => {
                          const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(
                            item,
                            catalogById.get(item.catalogItemId),
                          )
                          return (
                            <TableRow
                              className={isWithdrawn ? 'opacity-75' : undefined}
                              key={item.medicationRequestId}
                            >
                              <TableCell className={cn('whitespace-normal break-words font-medium', isWithdrawn && 'line-through')}>
                                {item.display}
                              </TableCell>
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
                )}
              </section>
            )
          })}
        </div>
      </DialogContent>
    </Dialog>
  )
}
