import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { pciSelectionProcedureCodes, inpatientPciSelectionSchema, inpatientPciSelectionParametersSchema, type InpatientPciSelection, type InpatientPciSelectionParameters } from '@clinmesh/contracts/inpatient-pci-selection'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { apiGet } from '../../shell/api-client.ts'
import { InpatientClinicalQualityBanner } from '../cds/index.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'

type Props = { admission: InpatientAdmission; session: SessionContext; locale: WorkspaceLocale; write: ReturnType<typeof useInpatientWriteIntent>; active?: boolean }
const measurementLabels = [ ['lesion-length', '病变长度', 'Lesion length'], ['proximal-reference-diameter', '近端参考直径', 'Proximal reference diameter'], ['distal-reference-diameter', '远端参考直径', 'Distal reference diameter'] ] as const
const categoryLabels = { guidewire: ['导丝', 'Guidewire'], 'guiding-catheter': ['导引导管', 'Guiding catheter'], balloon: ['球囊', 'Balloon'], stent: ['支架', 'Stent'] } as const

export function InpatientPciSelection(props: Props): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{props.locale === 'zh-CN' ? 'PCI 选型参数与候选依据' : 'PCI parameters and candidate evidence'}</summary>
    {expanded ? <SelectionContent {...props} /> : null}
  </details>
}
function SelectionContent(props: Props) {
  const { admission, session, locale, active = true } = props
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const query = useQuery({ queryKey: [...inpatientScopeKey(session), admission.id, 'pci-selection'], enabled: active,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/pci-selection`, inpatientPciSelectionSchema, signal) })
  const surgery = useQuery({ queryKey: [...inpatientScopeKey(session), admission.id, 'surgeries'], enabled: active,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admission.id}/surgeries`, inpatientSurgerySchema, signal) })
  const error = query.error ?? surgery.error
  const plans = (surgery.data?.requests ?? []).filter(request => (
    ['requested', 'ready'].includes(request.status) && pciSelectionProcedureCodes.includes(request.plannedProcedure.coding.code)
  ) || (
    request.status === 'standby-pci' && request.adHocPci?.status === 'converted' && pciSelectionProcedureCodes.includes(request.adHocPci.procedure.coding.code)
  ))
    .map(request => ({
      id: request.id,
      label: `${request.status === 'standby-pci' && request.adHocPci?.status === 'converted' ? request.adHocPci.procedure.coding.display : request.plannedProcedure.coding.display} · ${request.reason}`,
    }))
  const manualPlans = plans.filter(plan => !query.data?.drafts?.some(draft => draft.requestId === plan.id))
  const hasReportPlans = manualPlans.length !== plans.length
  return <section aria-label={t('PCI 参数与候选', 'PCI parameters and candidates')} className="flex flex-col gap-3 py-3">
    {query.isPending ? <p>{t('正在加载 PCI 参数', 'Loading PCI parameters')}</p> : null}
    {error ? <Alert variant="destructive"><AlertDescription>{getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))}</AlertDescription></Alert> : null}
    {query.data ? <>
      <p>{query.data.evidencePackage.limitation}</p>
      <p>{t('依据修订：', 'Evidence revision: ')}{query.data.evidencePackage.id} · {query.data.evidencePackage.version}</p>
      <p>{query.data.confirmation ? t(`已确认参数 v${query.data.confirmation.version} · ${query.data.confirmation.confirmedBy} · ${query.data.confirmation.confirmedAt}`, `Confirmed v${query.data.confirmation.version} · ${query.data.confirmation.confirmedBy} · ${query.data.confirmation.confirmedAt}`) : t('尚未确认参数；未知测量保留未知，不从耗材规格反推。', 'No confirmed parameters. Unknown measurements stay unknown.')}</p>
      {hasReportPlans ? <p>{t('报告带入的计划请在同屏审阅区核对参数、清单和费用，一次确认。', 'Review report-derived parameters, material list and costs together, then confirm once.')}</p> : null}
      {(!hasReportPlans || manualPlans.length > 0) && session.actor.roleCode === 'inpatient-doctor' && admission.status === 'admitted' && admission.recordStatus !== 'archived' ? <SelectionEditor key={query.data.confirmation?.version ?? 0} {...props} selection={query.data} plans={manualPlans} plansReady={surgery.data !== undefined && surgery.error === null} /> : null}
      {query.data.candidates.map(candidate => <article key={candidate.materialId} className="flex flex-col gap-1 rounded-md border p-3">
        <p>{candidate.item?.display ?? candidate.evidence.specification} · {candidate.materialId} v{candidate.materialVersion}</p>
        <p>{t('候选状态：', 'Candidate status: ')}{{ valid: t('可用于仿真建议', 'Eligible for estimate'), incomplete: t('依据不完整', 'Incomplete'), inapplicable: t('超出仿真适用范围', 'Outside estimate scope'), unavailable: t('本院修订不可用', 'Hospital revision unavailable') }[candidate.eligibility]}</p>
        {candidate.missing.map(reason => <p key={reason}>{reason}</p>)}
        <p>{candidate.item ? `${formatFen(candidate.item.chargeDefinition.priceFen, locale)}/${candidate.item.chargeDefinition.unit}` : t('无可用院内收费价', 'No available hospital price')} · {t('预计数量：', 'Planned quantity: ')}{candidate.expectedQuantity ?? t('未知', 'Unknown')} · {t('预计收费：', 'Estimated charge: ')}{candidate.expectedAmountFen === null ? t('未知', 'Unknown') : formatFen(candidate.expectedAmountFen, locale)}</p>
        <details><summary>{t('查看合成适用、兼容与数量依据', 'Review synthetic applicability, compatibility and quantity evidence')}</summary>
          {[candidate.evidence.scope, candidate.evidence.applicability, candidate.evidence.compatibility, candidate.evidence.quantityBasis, `${candidate.evidence.id} · ${candidate.evidence.version} · ${candidate.evidence.sourceLocator}`].map((v, i) => <p key={i}>{v}</p>)}
          {candidate.item?.reference ? <p>{t('原价格来源（不证明临床适用）：', 'Original price source (does not establish clinical applicability): ')}{candidate.item.reference.sourceId} · {candidate.item.reference.sourceLocator} · {candidate.item.reference.enterprise} · {candidate.item.reference.registrationNumber ?? t('注册证未知', 'Unknown registration')} · {candidate.item.reference.specification ?? t('原规格未知', 'Unknown source specification')} · {candidate.item.reference.unit ?? t('原单位未知', 'Unknown source unit')} · {candidate.item.reference.applicability}</p> : null}
        </details>
      </article>)}
      <details><summary>{t('查看参数确认历史', 'Review parameter history')}</summary>{query.data.history.map(item => <article key={item.version}><p>v{item.version} · {item.confirmedAt} · {item.confirmedBy} · {item.parameters.treatmentPlan}</p>{item.parameters.measurements.map(measurement => <p key={measurement.kind}>{measurement.kind} · {measurement.object} · {measurement.site} · {measurement.value ?? t('未知', 'Unknown')} {measurement.unit ?? t('单位未知', 'Unknown unit')} · {measurement.method} · {measurement.source.reference} v{measurement.source.version} · {measurement.source.note}</p>)}</article>)}</details>
    </> : null}
  </section>
}
function SelectionEditor({ admission, session, locale, write, selection, plans, plansReady, active = true }: Props & { selection: InpatientPciSelection; plans: Array<{ id: string; label: string }>; plansReady: boolean }) {
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const [draft, setDraft] = useState<InpatientPciSelectionParameters>(() => {
    const previous = selection.confirmation?.parameters
    return previous && (previous.requestId === undefined || plans.some(plan => plan.id === previous.requestId)) ? previous
      : { treatmentPlan: '', targetSite: '', measurements: [], plannedQuantities: [], approvedMaterialIds: [] }
  })
  const [invalid, setInvalid] = useState(false)
  const context = JSON.stringify([active, session.user.id, session.actor, admission.id, admission.status, admission.recordStatus, selection.confirmation?.version, plans])
  const latestContext = useRef({ value: context, version: 0 }), alive = useRef(true)
  if (latestContext.current.value !== context) latestContext.current = { value: context, version: latestContext.current.version + 1 }
  const contextVersion = latestContext.current.version
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const blocked = write.blocked || !plansReady || !active
  const submit = (clinicalOverride?: ClinicalOverrideInput) => {
    if (blocked) return
    const parsed = inpatientPciSelectionParametersSchema.safeParse(draft)
    setInvalid(!parsed.success)
    if (parsed.success) {
      write.mutation.mutate({
        operation: 'inpatient.pci-selection.confirm',
        input: {
          admissionId: admission.id,
          expectedVersion: selection.confirmation?.version ?? 0,
          parameters: parsed.data,
          ...(clinicalOverride === undefined ? {} : { clinicalOverride }),
        },
        isCurrent: () => alive.current && active && latestContext.current.version === contextVersion,
      })
    }
  }
  return <form onSubmit={event => {
    event.preventDefault()
    submit()
  }}><FieldSet disabled={blocked}><FieldLegend>{t('医生手工确认 PCI 参数', 'Doctor confirmation of PCI parameters')}</FieldLegend><FieldGroup>
    <Field><FieldLabel htmlFor="pci-request">{t('关联 PCI 手术计划', 'Linked PCI surgery plan')}</FieldLabel><WorkspaceSelect id="pci-request" value={plans.some(plan => plan.id === draft.requestId) ? draft.requestId! : ''} items={[{ value: '', label: t('未关联手术计划', 'No linked surgery plan') }, ...plans.map(plan => ({ value: plan.id, label: plan.label }))]} onValueChange={value => { const next = { ...draft }; delete next.requestId; if (value) next.requestId = value; setDraft(next) }} />{draft.requestId && !plans.some(plan => plan.id === draft.requestId) ? <p>{t('原关联计划已无法选用，请重新关联有效 PCI 计划或清空关联。', 'The original linked plan is unavailable. Select an active PCI plan or clear the link.')}</p> : null}</Field>
    {([['pci-treatment', 'treatmentPlan', t('治疗方向与术式', 'Treatment direction and procedure')], ['pci-site', 'targetSite', t('靶病变部位', 'Target lesion site')]] as const).map(([id, key, label]) => (
      <Field key={id} data-invalid={invalid && !draft[key].trim()}><FieldLabel htmlFor={id}>{label}</FieldLabel><Input id={id} aria-invalid={invalid && !draft[key].trim()} required maxLength={2000} value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.currentTarget.value })} /></Field>
    ))}
    {measurementLabels.map(([kind, cn, en]) => {
      const current = draft.measurements.find(item => item.kind === kind) ?? { kind, object: 'unknown' as const, site: '', value: null, unit: null, method: '', source: { reference: '', version: '', note: '', synthetic: true } }
      const update = (patch: Partial<typeof current>) => setDraft({ ...draft, measurements: [...draft.measurements.filter(item => item.kind !== kind), { ...current, ...patch }] })
      const prefix = `pci-${kind}`, label = t(cn, en)
      return <FieldSet key={kind}><FieldLegend>{label}</FieldLegend><FieldGroup className="grid gap-3 md:grid-cols-2">
        <Field><FieldLabel htmlFor={`${prefix}-value`}>{label} {t('数值', 'value')}</FieldLabel><Input id={`${prefix}-value`} type="number" min="0" step="any" value={current.value ?? ''} onChange={event => update({ value: event.currentTarget.value === '' ? null : Number(event.currentTarget.value) })} /></Field>
        <Field><FieldLabel htmlFor={`${prefix}-unit`}>{label} {t('单位', 'unit')}</FieldLabel><Input id={`${prefix}-unit`} value={current.unit ?? ''} onChange={event => update({ unit: event.currentTarget.value || null })} /></Field>
        <Field><FieldLabel htmlFor={`${prefix}-object`}>{label} {t('测量对象', 'measurement object')}</FieldLabel><WorkspaceSelect id={`${prefix}-object`} value={current.object} items={[{ value: 'unknown', label: t('未知', 'Unknown') }, { value: 'lesion', label: t('病变', 'Lesion') }, { value: 'reference-lumen', label: t('参考管腔', 'Reference lumen') }, { value: 'external-elastic-membrane', label: t('外弹力膜', 'External elastic membrane') }]} onValueChange={value => { if (value) update({ object: value as typeof current.object }) }} /></Field>
        {(['site', 'method'] as const).map(field => <Field key={field} data-invalid={invalid && !current[field].trim()}><FieldLabel htmlFor={`${prefix}-${field}`}>{label} {field === 'site' ? t('部位', 'site') : t('方法', 'method')}</FieldLabel><Input id={`${prefix}-${field}`} aria-invalid={invalid && !current[field].trim()} maxLength={2000} value={current[field]} onChange={event => update({ [field]: event.currentTarget.value })} /></Field>)}
        {(['reference', 'version', 'note'] as const).map(field => <Field key={field} data-invalid={invalid && !current.source[field].trim()}><FieldLabel htmlFor={`${prefix}-${field}`}>{label} {{ reference: t('来源标识', 'source reference'), version: t('来源修订', 'source revision'), note: t('来源说明', 'source note') }[field]}</FieldLabel><Input id={`${prefix}-${field}`} aria-invalid={invalid && !current.source[field].trim()} maxLength={2000} value={current.source[field]} onChange={event => update({ source: { ...current.source, [field]: event.currentTarget.value } })} /></Field>)}
        <Field orientation="horizontal"><Checkbox id={`${prefix}-synthetic`} checked={current.source.synthetic} onCheckedChange={checked => update({ source: { ...current.source, synthetic: !!checked } })} /><FieldLabel htmlFor={`${prefix}-synthetic`}>{label} {t('来源为合成数据', 'source is synthetic')}</FieldLabel></Field>
      </FieldGroup></FieldSet>
    })}
    <FieldSet><FieldLegend>{t('独立数量计划', 'Independent quantity plan')}</FieldLegend><FieldGroup>
      {Object.entries(categoryLabels).map(([category, labels]) => {
        const typedCategory = category as keyof typeof categoryLabels
        const current = draft.plannedQuantities.find(item => item.category === category) ?? { category: typedCategory, quantity: null, basis: '' }
        const update = (patch: Partial<typeof current>) => setDraft({ ...draft, plannedQuantities: [...draft.plannedQuantities.filter(item => item.category !== category), { ...current, ...patch }] })
        const label = t(labels[0], labels[1])
        return <FieldGroup key={category} className="grid gap-3 md:grid-cols-2"><Field><FieldLabel htmlFor={`pci-quantity-${category}`}>{label} {t('预计数量', 'planned quantity')}</FieldLabel><Input id={`pci-quantity-${category}`} type="number" min="1" max="1000" step="1" value={current.quantity ?? ''} onChange={event => update({ quantity: event.currentTarget.value === '' ? null : Number(event.currentTarget.value) })} /></Field><Field><FieldLabel htmlFor={`pci-basis-${category}`}>{label} {t('数量依据', 'quantity basis')}</FieldLabel><Input id={`pci-basis-${category}`} maxLength={2000} value={current.basis} onChange={event => update({ basis: event.currentTarget.value })} /></Field></FieldGroup>
      })}
    </FieldGroup></FieldSet>
    <FieldSet><FieldLegend>{t('医生认可的具体仿真候选', 'Specific estimate candidates accepted by the doctor')}</FieldLegend><FieldGroup>{selection.candidates.map(candidate => <Field key={candidate.materialId} orientation="horizontal"><Checkbox id={`pci-approved-${candidate.materialId}`} disabled={candidate.item === null} checked={draft.approvedMaterialIds.includes(candidate.materialId)} onCheckedChange={checked => setDraft({ ...draft, approvedMaterialIds: checked ? [...draft.approvedMaterialIds, candidate.materialId] : draft.approvedMaterialIds.filter(id => id !== candidate.materialId) })} /><FieldLabel htmlFor={`pci-approved-${candidate.materialId}`}>{candidate.evidence.specification}</FieldLabel></Field>)}</FieldGroup></FieldSet>
    {invalid ? <Alert variant="destructive"><AlertDescription>{t('请核对已录入测量的对象、部位、单位、方法、完整来源和数量依据；尚未取得的整项测量可以留空。', 'Check the measurement object, site, unit, method, full source and quantity basis. Measurements not yet obtained may stay empty.')}</AlertDescription></Alert> : null}
    <InpatientClinicalQualityBanner admissionId={admission.id} locale={locale} onSubmitOverride={override => submit(override)} operation="inpatient.pci-selection.confirm" pending={blocked} write={write} />
    <Button type="submit" data-agent-confirm={t('确认 PCI 参数', 'Confirm PCI parameters')} disabled={blocked}>{t('确认 PCI 参数', 'Confirm PCI parameters')}</Button>
  </FieldGroup></FieldSet></form>
}
