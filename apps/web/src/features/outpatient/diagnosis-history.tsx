import type { DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'
import { DiagnosisVerificationBadge, diagnosisVerificationLabel } from './diagnosis-verification.tsx'

type DiagnosisRevision = NonNullable<DoctorCompletedCaseDetail['diagnosis']>
const entryIdentity = (entry: DiagnosisRevision['entries'][number]) => entry.catalogItemId ?? `${entry.system}:${entry.code}`

function changes(current: DiagnosisRevision, previous: DiagnosisRevision | undefined, locale: WorkspaceLocale): string[] {
  const zh = locale === 'zh-CN'
  if (previous === undefined) return [current.revisionNumber === 1
    ? zh ? '初次记录' : 'Initial record'
    : zh ? '无上一版本详情，无法比较变更。' : 'The preceding revision is unavailable for comparison.']
  const before = new Map(previous.entries.map(entry => [entryIdentity(entry), entry]))
  const after = new Set(current.entries.map(entryIdentity))
  const result = previous.entries.filter(entry => !after.has(entryIdentity(entry))).map(entry => `${zh ? '移除：' : 'Removed: '}${entry.display}`)
  const role = (value: 'primary' | 'secondary') => value === 'primary' ? zh ? '主诊断' : 'Primary' : zh ? '次诊断' : 'Secondary'
  for (const entry of current.entries) {
    const earlier = before.get(entryIdentity(entry))
    if (earlier === undefined) { result.push(`${zh ? '新增：' : 'Added: '}${entry.display}`); continue }
    const details: string[] = []
    if (earlier.role !== entry.role) details.push(`${zh ? '诊断类型' : 'Role'} ${role(earlier.role)} → ${role(entry.role)}`)
    if (earlier.verificationStatus !== entry.verificationStatus) details.push(`${zh ? '诊断状态' : 'Status'} ${diagnosisVerificationLabel(earlier.verificationStatus, locale)} → ${diagnosisVerificationLabel(entry.verificationStatus, locale)}`)
    if ((earlier.note ?? '') !== (entry.note ?? '')) details.push(`${zh ? '备注' : 'Note'} ${earlier.note || (zh ? '未填写' : 'None')} → ${entry.note || (zh ? '未填写' : 'None')}`)
    if (details.length > 0) result.push(`${entry.display}${zh ? '：' : ': '}${details.join(zh ? '；' : '; ')}`)
  }
  return result.length === 0 ? [zh ? '诊断内容无变化' : 'No diagnosis changes'] : result
}

export function DiagnosisHistory({ confirmation, history, locale }: {
  confirmation: DiagnosisRevision
  history: DiagnosisRevision[] | undefined
  locale: WorkspaceLocale
}) {
  const zh = locale === 'zh-CN'
  const revisions = [...new Map([...(history ?? []), confirmation].map(revision => [revision.id, revision])).values()]
    .toSorted((a, b) => a.revisionNumber - b.revisionNumber)
  return <Dialog><DialogTrigger render={<Button size="sm" type="button" variant="outline" />}>
    {zh ? '查看修改历史' : 'View revision history'}
  </DialogTrigger><DialogContent className="flex max-h-[85svh] flex-col sm:max-w-4xl">
    <DialogHeader><DialogTitle>{zh ? '诊断修改历史' : 'Diagnosis revision history'}</DialogTitle>
      <DialogDescription>{history === undefined
        ? zh ? '当前数据仅提供当前记录，无法展示此前修改。' : 'Only the current record is available; earlier revisions cannot be displayed.'
        : zh ? '按版本查看记录时间、记录人员、完整诊断及与上一版本的差异。' : 'Review each revision, author, full diagnoses, and changes from its predecessor.'}</DialogDescription>
    </DialogHeader>
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
      {revisions.toReversed().map(revision => {
        const previous = revisions.find(item => revision.supersedesConfirmationId === undefined
          ? item.revisionNumber === revision.revisionNumber - 1
          : item.id === revision.supersedesConfirmationId)
        return <section aria-label={zh ? `诊断版本 ${revision.revisionNumber}` : `Diagnosis revision ${revision.revisionNumber}`} className="flex min-w-0 flex-col gap-3 rounded-lg border p-3" key={revision.id}>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <h4 className="font-semibold">{zh ? `版本 ${revision.revisionNumber}` : `Revision ${revision.revisionNumber}`}</h4>
            {revision.id === confirmation.id ? <Badge variant="secondary">{zh ? '当前版本' : 'Current'}</Badge> : null}
            <time dateTime={revision.confirmedAt}>{formatClinicalDateTime(revision.confirmedAt, locale)}</time>
            <span>{revision.confirmedByDisplay ?? (zh ? '记录人员未提供' : 'Author unavailable')}</span>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">{changes(revision, previous, locale).map(change => <li key={change}>{change}</li>)}</ul>
          <div className="min-w-0 overflow-x-auto"><Table><TableHeader><TableRow>
            <TableHead>{zh ? '诊断类型' : 'Role'}</TableHead><TableHead>{zh ? '诊断状态' : 'Status'}</TableHead>
            <TableHead>{zh ? '诊断名称' : 'Diagnosis'}</TableHead><TableHead>{zh ? '诊断编码' : 'Code'}</TableHead><TableHead>{zh ? '备注' : 'Note'}</TableHead>
          </TableRow></TableHeader><TableBody>{sortDiagnosesPrimaryFirst(revision.entries).map(entry => <TableRow key={`${revision.id}:${entry.conditionId}`}>
            <TableCell>{entry.role === 'primary' ? zh ? '主诊断' : 'Primary' : zh ? '次诊断' : 'Secondary'}</TableCell>
            <TableCell><DiagnosisVerificationBadge locale={locale} status={entry.verificationStatus} /></TableCell>
            <TableCell className="whitespace-normal break-words font-medium">{entry.display}</TableCell><TableCell className="font-mono text-xs">{entry.code}</TableCell>
            <TableCell className="whitespace-normal break-words">{entry.note || (zh ? '未填写备注' : 'No note recorded')}</TableCell>
          </TableRow>)}</TableBody></Table></div>
        </section>
      })}
    </div>
  </DialogContent></Dialog>
}
