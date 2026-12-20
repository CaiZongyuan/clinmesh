import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import type { z } from 'zod'
import { inpatientCareDay } from '../../shell/inpatient-scope.ts'
import { InpatientNumberTail } from '../../shell/inpatient-number.tsx'
import { inpatientStatus } from './inpatient-patient-workspace.tsx'
import { InpatientFundingBadge } from '../billing-drg/index.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

/** 医生站左栏患者列表：姓名、病区/床位、住院天数与状态 chip，点击就地切换当前查看的住院。 */
export function InpatientDoctorPatientList({ admissions, viewedId, catalog, virtualTime, locale, onSelect }: {
  admissions: readonly InpatientAdmission[]
  viewedId: string
  catalog: z.infer<typeof inpatientCatalogSchema> | undefined
  virtualTime: string | undefined
  locale: WorkspaceLocale
  onSelect: (admissionId: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN', t = (cn: string, en: string) => zh ? cn : en
  const patientAdmissionCount = new Map<string, number>()
  for (const item of admissions) {
    patientAdmissionCount.set(item.patientId, (patientAdmissionCount.get(item.patientId) ?? 0) + 1)
  }
  const stageHint = (item: InpatientAdmission): string | undefined => {
    if (item.recordStatus === 'archived') return undefined
    if (item.status === 'registered') return t('等病区护士分床', 'Awaiting ward nurse bed assignment')
    if (item.recordStatus === 'reviewed') return t('等病案人员归档', 'Waiting for medical records to archive')
    if (item.financialStatus === 'settled' && item.recordStatus === 'open') return t('等你提交病案首页', 'Your turn: submit medical record')
    if (item.status === 'departed' && item.financialStatus === 'open') return t('等收费员结算', 'Awaiting cashier settlement')
    return undefined
  }
  return <div className="flex flex-col">
    <ul data-inpatient-queue-items className="flex flex-col gap-1.5">
      {admissions.map(item => {
        const current = item.id === viewedId
        const multipleForPatient = (patientAdmissionCount.get(item.patientId) ?? 0) > 1
        const ward = catalog?.wards.find(entry => entry.id === item.wardId)?.name
        const bed = catalog?.beds.find(entry => entry.id === (item.bedId ?? item.lastBedId))?.name
        const day = inpatientCareDay(item, virtualTime)
        const fixedStay = item.departedAt !== undefined || item.status === 'departed' || item.status === 'cleared' || item.recordStatus === 'archived'
        const hint = stageHint(item)
        const statusVariant = item.recordStatus === 'archived' || item.status === 'cleared' ? 'outline'
          : item.status === 'admitted' ? 'info'
          : item.financialStatus === 'settled' ? 'secondary' : 'outline'
        const statusText = item.recordStatus === 'archived' ? t('已归档', 'Archived')
          : item.status === 'cleared' ? t('已清床', 'Bed cleared')
          : item.financialStatus === 'settled' ? t('已结算', 'Settled')
          : inpatientStatus(item, locale)
        const label = multipleForPatient
          ? (zh ? `查看${item.patientName}（${item.inpatientNumber}）` : `View ${item.patientName} (${item.inpatientNumber})`)
          : `${t('查看', 'View ')}${item.patientName}`
        return <li key={item.id}>
          <Button type="button" variant="ghost" data-agent-selection={item.id} aria-current={current ? 'true' : undefined} aria-label={label} onClick={() => onSelect(item.id)}
            className={cn('h-auto w-full flex-col items-stretch justify-start gap-1 rounded-lg border px-2.5 py-2 text-start font-normal whitespace-normal focus-visible:ring-2 focus-visible:ring-ring', current ? 'border-info/55 bg-accent' : 'border-border/80 bg-card hover:bg-accent/60')}>
            <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <span className="font-semibold">{item.patientName}</span>
              <span className="inline-flex flex-wrap items-center gap-1">
                <Badge variant={statusVariant}>{statusText}</Badge>
                <InpatientFundingBadge outstandingFen={item.outstandingFen} locale={locale} compact />
              </span>
            </span>
            <span className="text-xs text-muted-foreground">
              {item.status === 'registered'
                ? <>{hint ?? t('等病区护士分床', 'Awaiting ward nurse bed assignment')}{multipleForPatient ? <> · <InpatientNumberTail locale={locale} number={item.inpatientNumber} /></> : null}</>
                : <>
                    {bed ?? ward ?? '—'}
                    {day !== undefined ? <span> · {fixedStay ? <>{t('住院 ', '')}<span className="font-mono tabular-nums">{day}</span>{t(' 天', 'd stay')}</> : <>{t('第 ', 'day ')}<span className="font-mono tabular-nums">{day}</span>{t(' 天', '')}</>}</span> : null}
                    {multipleForPatient ? <> · <InpatientNumberTail locale={locale} number={item.inpatientNumber} /></> : null}
                    {hint ? ` · ${hint}` : ''}
                  </>}
            </span>
          </Button>
        </li>
      })}
    </ul>
    {admissions.length === 0 ? <p className="px-3 py-2 text-sm text-muted-foreground">{t('暂无住院患者', 'No admissions')}</p> : null}
  </div>
}
