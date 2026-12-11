import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InpatientDraftFields, useInpatientChangeset } from '../clinical-proposal/index.ts'

export function InpatientDischargeDraft({ admission: _admission, locale, disabled }: { admission: InpatientAdmission; locale: WorkspaceLocale; disabled: boolean }) {
  const controller = useInpatientChangeset(), [groupId, setGroupId] = useState(() => crypto.randomUUID())
  if (controller?.changeset?.groups.some(group => group.groupId === groupId && group.status !== 'draft')) setGroupId(crypto.randomUUID())
  const group = controller?.changeset?.groups.find(group => group.groupKind === 'inpatient-discharge' && group.status === 'draft')
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const unsigned = controller?.changeset?.groups.filter(group => group.groupKind === 'inpatient-order' && group.status === 'draft').length ?? 0
  return <section aria-label={t('待签批出院医嘱', 'Pending discharge order')} data-agent-single-track="inpatient-discharge">
    {unsigned > 0 ? <p role="status" className="text-sm text-warning">{t(`还有 ${unsigned} 条住院医嘱草稿未签批`, `${unsigned} inpatient order drafts remain unsigned`)}</p> : null}
    <InpatientDraftFields key={group?.groupId ?? groupId} group={group} newGroup={{ groupId, groupKind: 'inpatient-discharge', orderAction: null }} locale={locale} disabled={disabled}
      fields={[{ key: 'reason', label: t('出院处理说明', 'Discharge note'), multiline: true }, { key: 'followUpPlan', label: t('随访计划', 'Follow-up plan'), multiline: true }, { key: 'dischargeSummary', label: t('出院小结', 'Discharge summary'), multiline: true }, { key: 'medicationsNote', label: t('出院用药说明', 'Discharge medication note'), multiline: true }]} />
  </section>
}

export function InpatientSignedDischargeSupplement({ locale }: { locale: WorkspaceLocale }) {
  const controller = useInpatientChangeset(), t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const group = controller?.changeset?.groups.findLast(group => group.groupKind === 'inpatient-discharge' && group.status === 'committed')
  const fields = [{ key: 'followUpPlan', label: t('随访计划', 'Follow-up plan') }, { key: 'dischargeSummary', label: t('出院小结', 'Discharge summary') }, { key: 'medicationsNote', label: t('出院用药说明', 'Discharge medication note') }]
    .flatMap(field => typeof group?.payload[field.key] === 'string' && String(group.payload[field.key]).trim() ? [{ ...field, value: String(group.payload[field.key]) }] : [])
  if (!fields.length) return null
  return <section aria-label={t('出院签批补充记录', 'Signed discharge supplements')} className="flex flex-col gap-2"><h4 className="text-sm font-medium">{t('出院签批补充记录', 'Signed discharge supplements')}</h4><dl className="flex flex-col gap-2 text-sm">{fields.map(field => <div key={field.key}><dt className="text-muted-foreground">{field.label}</dt><dd className="whitespace-pre-wrap">{field.value}</dd></div>)}</dl></section>
}
