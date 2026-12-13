import { useEffect, useState } from 'react'
import { z } from 'zod'
import { insurancePreviewResponseSchema, insuranceSettlementSchema } from '@clinmesh/contracts/insurance'
import { inpatientFinancialInsuranceCancelInputSchema, inpatientFinancialSchema } from '@clinmesh/contracts/inpatient-finance'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { InpatientConfirmation } from '../../shell/inpatient-confirmation.tsx'
import { coverageTierLabel, formatTierMeta } from './insurance-panel.tsx'

export function InpatientFinancialInsurance({ bill, locale, write, fetching }: { bill: z.infer<typeof inpatientFinancialSchema>;
  locale: WorkspaceLocale; write?: ReturnType<typeof useInpatientWriteIntent> | undefined; fetching: boolean }) {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => zh ? cn : en
  const f = (n: number) => formatFen(n, locale)
  const [cancel, setCancel] = useState<{ input: z.infer<typeof inpatientFinancialInsuranceCancelInputSchema>; settlement: z.infer<typeof insuranceSettlementSchema> }>()
  const [review, setReview] = useState<z.infer<typeof insurancePreviewResponseSchema>['data']>()
  const result = write?.mutation.data
  useEffect(() => {
    if (result?.command.operation === 'inpatient.financial.insurance.preview' && result.command.input.admissionId === bill.admissionId)
      setReview(insurancePreviewResponseSchema.parse(result.response).data)
    if (result?.command.operation === 'inpatient.financial.insurance.confirm') setReview(undefined)
    if (result?.command.operation === 'inpatient.financial.insurance.cancel') setCancel(undefined)
  }, [result, bill.admissionId])
  const insurance = bill.insurance
  if (!insurance) return null
  const latest = bill.adjustments.at(-1), cycle = insurance.cycles.find(row => row.adjustmentId === latest?.adjustmentId)
  const busy = !write || write.blocked || fetching || bill.reservedFen + bill.reservedCollectFen > 0
  const error = write?.mutation.error ? getWorkspaceErrorMessage(write.mutation.error, getWorkspaceMessages(locale)) : undefined
  const detail = (value: typeof insurance.original): React.JSX.Element => <span className="font-mono">{t('基金', 'Fund')} {f(value.fundFen)} · {t('账户', 'Account')} {f(value.accountFen)} · {t('患者', 'Patient')} {f(value.patientFen)}</span>
  const tiers = (value: typeof insurance.original): React.JSX.Element => <ul className="space-y-0.5 text-xs text-muted-foreground">{value.source.charges.map(c => {
    const a = value.allocations.find(x => x.reference === c.reference)
    return <li key={c.reference}>{c.label} · {coverageTierLabel(c.coverage, zh, a?.items ?? c.items)} · {f(c.amountFen)}{a ? formatTierMeta(a, locale) : ''}</li>
  })}</ul>
  return <section aria-label={t('后续医保更正', 'Later insurance correction')} className="flex flex-col gap-3 border-t border-border pt-3">
    <h4>{t('后续医保更正', 'Later insurance correction')}</h4>
    <p>{t('首次固定待遇', 'First fixed benefits')} · {detail(insurance.original)}</p>
    {tiers(insurance.original)}
    <p><span className="font-mono">{insurance.original.year}</span> · {t('原年度账户余额', 'Original year account balance')} <span className="font-mono">{f(insurance.balance.accountFen)}</span> · {t('年度统筹累计', 'Annual fund total')} <span className="font-mono">{f(insurance.balance.fundFen)}</span></p>
    {insurance.active ? <>
      <p data-testid="financial-insurance-active">{t('当前待遇', 'Current benefits')} · {detail(insurance.active)}</p>
      {insurance.active.id !== insurance.original.id ? tiers(insurance.active) : null}
    </> : null}
    {!insurance.ready ? <Alert><AlertDescription>{t('请先补偿原待遇并确认更正后的医保分摊，再按患者现金差额收退。', 'Compensate original benefits and confirm the revised allocation before collecting or refunding the patient cash difference.')}</AlertDescription></Alert> : null}
    {insurance.cycles.map(row => <p className="break-all font-mono text-xs" key={row.adjustmentId}>{t('原待遇', 'Original')} {row.originalSettlementId} · {t('补偿', 'Compensation')} {row.compensationId} · {t('新待遇', 'Replacement')} {row.replacementSettlementId ?? t('待确认', 'Pending')}</p>)}
    {write && latest && !insurance.ready ? <>
      {insurance.active && !cycle ? <Button variant="outline" disabled={busy} onClick={() => setCancel({ input: { admissionId: bill.admissionId,
        adjustmentId: latest.adjustmentId, settlementId: insurance.active!.id, expectedBalanceVersion: insurance.balance.version,
        expectedFingerprint: bill.fingerprint }, settlement: insurance.active! })}>{t('审阅原待遇补偿', 'Review original benefit compensation')}</Button> : null}
      {cycle && !cycle.replacementSettlementId ? <Button agentResponsibility variant="outline" disabled={busy} onClick={() => write.mutation.mutate({ operation: 'inpatient.financial.insurance.preview',
        input: { admissionId: bill.admissionId, adjustmentId: latest.adjustmentId, expectedFingerprint: bill.fingerprint } })}>{t('预览更正医保', 'Preview revised insurance')}</Button> : null}
    </> : null}
    {cancel ? <InpatientConfirmation locale={locale} title={t('确认原待遇补偿', 'Confirm original benefit compensation')}
      description={t('补偿原年度待遇影响，后续其他就诊的累计继续保留。补偿后须审阅新待遇。', 'Reverse the original year benefit effects while preserving later encounters. Review replacement benefits afterward.')}
      confirmLabel={t('确认补偿原待遇', 'Confirm benefit compensation')} pending={write?.mutation.isPending} disabled={write?.blocked}
      onCancel={() => setCancel(undefined)} onConfirm={() => write?.mutation.mutate({ operation: 'inpatient.financial.insurance.cancel', input: cancel.input })}>
      <p>{detail(cancel.settlement)}</p>
      {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
    </InpatientConfirmation> : null}
    {review ? <InpatientConfirmation locale={locale} title={t('确认更正医保待遇', 'Confirm revised insurance')}
      description={t('核对本次固定分摊；费用或原年度余额变化后，须重新预览并审阅。', 'Review this fixed allocation. Preview and review again if charges or the original year balance change.')}
      confirmLabel={t('确认更正待遇', 'Confirm revised benefits')} pending={write?.mutation.isPending} disabled={write?.blocked}
      onCancel={() => setReview(undefined)} onConfirm={() => { if (latest) write?.mutation.mutate({ operation: 'inpatient.financial.insurance.confirm',
        input: { admissionId: bill.admissionId, adjustmentId: latest.adjustmentId, previewId: review.previewId, commitToken: review.commitToken } }) }}>
      <p data-testid="financial-insurance-review"><span className="font-mono">{review.settlement.year}</span> · {detail(review.settlement)}</p>
      {tiers(review.settlement)}
      {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
    </InpatientConfirmation> : null}
  </section>
}
