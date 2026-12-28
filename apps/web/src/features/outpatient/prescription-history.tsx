import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { resolveMedicationDisplayMeta } from './medication-display.ts'

type PrescriptionHistoryRecord = NonNullable<
  NonNullable<DoctorCaseDetail['medicationConclusion']>['prescriptions']
>[number]

type NoMedicationHistoryRecord = NonNullable<
  NonNullable<DoctorCaseDetail['medicationConclusion']>['noMedication']
>

type UnifiedHistoryEntry =
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'prescription'
      record: PrescriptionHistoryRecord
      sequenceNumber: number
      sortTimestamp: number
    }
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'no-medication'
      record: NoMedicationHistoryRecord
      sequenceNumber: number
      sortTimestamp: number
    }

function parseSortableTime(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function summarizePrescriptionItems(
  items: PrescriptionHistoryRecord['items'],
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  const previewNames = items.slice(0, 3).map(item => item.display)
  if (items.length > 3) {
    return zh
      ? `${previewNames.join('、')} 等 ${items.length} 项`
      : `${previewNames.join(', ')} (+${items.length - 3} more)`
  }
  return previewNames.join(zh ? '、' : ', ')
}

export function PrescriptionHistory({
  activeNoMedicationId,
  activePrescriptionId,
  activePrescriptionIds,
  catalogById,
  locale,
  noMedications = [],
  prescriptions,
  showWithdrawalRefundNote = false,
  withTopBorder = true,
}: {
  activeNoMedicationId?: string | undefined
  activePrescriptionId?: string | undefined
  activePrescriptionIds?: ReadonlySet<string> | undefined
  catalogById: ReadonlyMap<string, ClinicalCatalog['medications'][number]>
  locale: WorkspaceLocale
  noMedications?: readonly NoMedicationHistoryRecord[] | undefined
  prescriptions: readonly PrescriptionHistoryRecord[]
  showWithdrawalRefundNote?: boolean | undefined
  withTopBorder?: boolean | undefined
}): React.JSX.Element | null {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const headingId = 'prescription-history-heading'

  const numberedPrescriptions = [...prescriptions]
    .toSorted((left, right) => {
      const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
      return delta !== 0 ? delta : left.id.localeCompare(right.id)
    })
    .map((record, index): UnifiedHistoryEntry => ({
      authoredAt: record.authoredAt,
      isCurrent: ((activePrescriptionIds !== undefined && activePrescriptionIds.has(record.id))
        || (activePrescriptionId !== undefined && record.id === activePrescriptionId))
        && record.status !== 'withdrawn'
        && record.status !== 'returned',
      key: `prescription:${record.id}`,
      kind: 'prescription',
      record,
      sequenceNumber: index + 1,
      sortTimestamp: parseSortableTime(record.authoredAt),
    }))

  const numberedNoMedications = [...noMedications]
    .toSorted((left, right) => {
      const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
      return delta !== 0 ? delta : left.id.localeCompare(right.id)
    })
    .map((record, index): UnifiedHistoryEntry => ({
      authoredAt: record.authoredAt,
      isCurrent: activeNoMedicationId !== undefined && record.id === activeNoMedicationId && record.withdrawal === undefined,
      key: `no-medication:${record.id}`,
      kind: 'no-medication',
      record,
      sequenceNumber: index + 1,
      sortTimestamp: parseSortableTime(record.authoredAt),
    }))

  const entries = [...numberedPrescriptions, ...numberedNoMedications].toSorted((left, right) => {
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1
    const delta = right.sortTimestamp - left.sortTimestamp
    if (delta !== 0) return delta
    if (right.sequenceNumber !== left.sequenceNumber) return right.sequenceNumber - left.sequenceNumber
    return left.key.localeCompare(right.key)
  })

  if (entries.length === 0) return null

  return (
    <section
      aria-labelledby={headingId}
      className={cn('flex min-w-0 flex-col gap-3', withTopBorder && 'border-t pt-4')}
    >
      <h4 className="text-sm font-semibold" id={headingId}>
        {messages.prescriptionHistory}
      </h4>
      <ol className="flex min-w-0 flex-col gap-2.5">
        {entries.map(entry => {
          if (entry.kind === 'no-medication') {
            const { isCurrent, record, sequenceNumber } = entry
            const isWithdrawn = record.withdrawal !== undefined
            return (
              <li className="min-w-0" key={entry.key}>
                <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-card px-3 py-2.5 text-xs">
                  <Badge variant="outline">
                    {numberedNoMedications.length > 1
                      ? (zh ? `第 ${sequenceNumber} 次无需用药` : `No medication #${sequenceNumber}`)
                      : (zh ? '无需用药结论' : 'No medication')}
                  </Badge>
                  {isCurrent
                    ? <Badge variant="secondary">{zh ? '当前生效' : 'Current'}</Badge>
                    : isWithdrawn
                      ? <Badge variant="outline">{messages.prescriptionStatus_withdrawn}</Badge>
                      : null}
                  <time className="text-muted-foreground tabular-nums" dateTime={record.authoredAt}>
                    {messages.authoredAt} {formatClinicalDateTime(record.authoredAt, locale)}
                  </time>
                  {record.withdrawal === undefined ? null : (
                    <time className="text-muted-foreground tabular-nums" dateTime={record.withdrawal.withdrawnAt}>
                      {zh ? '撤回于' : 'Withdrawn'} {formatClinicalDateTime(record.withdrawal.withdrawnAt, locale)}
                    </time>
                  )}
                </div>
              </li>
            )
          }

          const { isCurrent, record, sequenceNumber } = entry
          const isWithdrawn = record.status === 'withdrawn'
          const isReturned = record.status === 'returned'
          const itemSummary = summarizePrescriptionItems(record.items, locale)

          return (
            <li className="min-w-0" key={entry.key}>
              <details className="group rounded-md border bg-card">
                <summary className="flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">
                        {zh ? `第 ${sequenceNumber} 次开方` : `Prescription #${sequenceNumber}`}
                      </Badge>
                      {record.category === 'external' ? (
                        <Badge variant="outline">{zh ? '外延' : 'External'}</Badge>
                      ) : null}
                      {(record.batchTotal ?? 1) > 1 && record.batchSequence !== undefined ? (
                        <Badge className="font-mono tabular-nums" variant="outline">
                          {`${record.batchSequence}/${record.batchTotal}`}
                        </Badge>
                      ) : null}
                      {isCurrent
                        ? <Badge variant="secondary">{zh ? '当前生效' : 'Current'}</Badge>
                        : isWithdrawn
                          ? <Badge variant="outline">{messages.prescriptionStatus_withdrawn}</Badge>
                          : isReturned
                            ? <Badge variant="warning">{messages.prescriptionStatus_returned}</Badge>
                            : null}
                      <time className="text-xs text-muted-foreground tabular-nums" dateTime={record.authoredAt}>
                        {zh ? '开具于' : 'Issued'} {formatClinicalDateTime(record.authoredAt, locale)}
                      </time>
                      {record.withdrawal === undefined ? null : (
                        <time className="text-xs text-muted-foreground tabular-nums" dateTime={record.withdrawal.withdrawnAt}>
                          {zh ? '撤回于' : 'Withdrawn'} {formatClinicalDateTime(record.withdrawal.withdrawnAt, locale)}
                        </time>
                      )}
                    </span>
                    <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                      {messages.prescriptionNumber} {record.number}
                      {record.authoredByName === undefined
                        ? null
                        : ` · ${zh ? '开方医生' : 'Prescribed by'} ${record.authoredByName}`}
                      {itemSummary
                        ? ` · ${zh ? `${record.items.length} 项药品：` : `${record.items.length} item(s): `}${itemSummary}`
                        : null}
                    </span>
                    {isWithdrawn && showWithdrawalRefundNote ? (
                      <span className="break-words text-xs text-muted-foreground">
                        {zh
                          ? '原处方明细保留，已支付记录不会自动退款。'
                          : 'Original prescription details are retained. Payments are not automatically refunded.'}
                      </span>
                    ) : null}
                  </span>
                  <ChevronDownIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 group-open:rotate-180" />
                </summary>
                <div className="flex min-w-0 flex-col gap-3 border-t bg-muted/40 p-3">
                  <div className="min-w-0 overflow-x-auto rounded-md border bg-card">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{zh ? '药品通用名' : 'Medication'}</TableHead>
                          <TableHead>{zh ? '规格与包装' : 'Strength & package'}</TableHead>
                          <TableHead>{zh ? '用法用量与疗程' : 'Directions & course'}</TableHead>
                          <TableHead className="w-20">{messages.quantity}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {record.items.map(item => {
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
                              <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                                {item.doseText} · {formatMedicationFrequency(item.frequencyCode, locale)} · {formatMedicationRoute(item.routeCode, locale)} · {item.courseDays} {messages.days}{item.instructions ? ` · ${item.instructions}` : ''}
                              </TableCell>
                              <TableCell className="tabular-nums">{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              </details>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
