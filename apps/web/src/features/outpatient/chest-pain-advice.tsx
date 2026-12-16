import { chestPainInvestigations, chestPainReportsReviewed } from './chest-pain-reports.ts'
import type { ChestPainAssessment } from '@clinmesh/contracts/clinical-prompt-cards'
import { diagnosisGroupItemSchema, serviceIndicationBatchItemSchema, type EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import type { DoctorCaseSection } from '@clinmesh/contracts/doctor-history'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { useQuery } from '@tanstack/react-query'
import { searchReferenceLaboratory } from '../../shell/api-client.ts'
import { useExaminationServices } from './outpatient-reference-queries.ts'
import { labDraftEdit, parseAdoptedLabItems } from './laboratory-draft.ts'
import { FlaskConical, MessageSquareIcon, Stethoscope } from 'lucide-react'
import { useState } from 'react'
import { findOpenDraftGroup } from '../clinical-proposal/index.ts'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { SourceLink } from './source-window.tsx'

function PrevisitSources({ basis }: { basis: ChestPainAssessment }) {
  const titles = { duration: '持续时间', severity: '程度', complaint: '主诉', trigger: '诱因', relief: '缓解', onset: '起病', report: '体检自述' }
  const facts = basis.complaint.facts ?? []
  return <>
    <p className="font-medium">{basis.respondent === 'self' ? '患者自述' : '家属代述'}</p>
    {facts.length ? facts.map(fact => <div key={JSON.stringify(fact)}>
      <p className="text-xs text-muted-foreground">{titles[fact.item]} · 第 {fact.turn} 轮 · 第 {fact.version} 版</p>
      <blockquote>{fact.quote}</blockquote>
    </div>) : <blockquote>第 {basis.complaint.turn} 轮 · {basis.complaint.quote}</blockquote>}
  </>
}

type Interview = NonNullable<DoctorCaseDetail['consultation']>['turns']
type Choice = { id: string; label: string; added: boolean; edit: EditGroupInput }
const card = 'space-y-2 rounded-lg border border-border/80 bg-card p-2.5 text-sm leading-relaxed'
const heading = 'flex items-center gap-1.5 text-xs font-semibold text-foreground [&_svg]:text-info'

export function chestPainReviewState(detail: DoctorCaseDetail, turns: Interview, catalog: ClinicalCatalog | undefined,
  items: ReadonlyArray<{ catalogItemId: string; verificationStatus?: string | undefined }> | undefined, basis: ChestPainAssessment) {
  const patientTurns = turns.filter(turn => turn.kind === 'text' && turn.speaker === 'patient' && turn.source !== 'persona-opening')
  const corrections = patientTurns.filter(turn => /说错|记错|更正|说反/.test(turn.messageText))
  const lipidCorrection = corrections.findLast(turn => /血脂|胆固醇|低密度脂蛋白/.test(turn.messageText))
  const corrected = corrections.some(turn => /胸|上坡|走路|活动|缓解/.test(turn.messageText))
    || patientTurns.some(turn => /从来没.{0,8}胸|没有过胸|否认劳力性胸/.test(turn.messageText))
  const codes = detail.diagnosis?.confirmation?.entries ?? []
  const excluded = (pattern: RegExp) => codes.some(entry => entry.verificationStatus === 'refuted' && pattern.test(entry.code))
    || [...(items ?? []), ...(detail.diagnosis?.draft?.entries ?? [])].some(row => row.verificationStatus === 'refuted'
      && pattern.test(catalog?.diagnoses.find(item => row.catalogItemId === item.id)?.code ?? ''))
  const facts = basis.complaint.facts
  const report = facts?.findLast(fact => fact.item === 'report')
  const lipidQuote = facts ? report?.quote ?? '' : basis.complaint.quote
  const lipid = !lipidCorrection && !excluded(/^E78/) && lipidQuote.split(/[。；！？]/).some(sentence =>
    !/未|否认|不|无|没|父亲|母亲|家人|更正|说错/.test(sentence)
    && /(?:血脂|胆固醇|低密度脂蛋白)(?:有点|略|稍|偏|特别)?(?:高|升高|异常)/.test(sentence))
  const confirmed = codes.find(entry => entry.verificationStatus === 'confirmed' && /^I2[0-5]/.test(entry.code))
  const refuted = excluded(/^I2[05]/)
  return { patientTurns, lipidCorrection, corrected, codes, confirmed, refuted, lipid }
}

const sectionTitles: Record<Exclude<DoctorCaseSection, 'consultation'>, string> = {
  record: '病历记录',
  diagnosis: '诊断',
  laboratory: '检验检查',
  prescription: '处方',
}

export function ChestPainAdvice({
  basis,
  detail,
  catalog,
  turns,
  refreshing,
  onReviewAssessment,
  hasVersionedAdvice = false,
  activeSection,
}: {
  onReviewAssessment: (() => void) | undefined
  refreshing: boolean
  basis: ChestPainAssessment
  detail: DoctorCaseDetail
  turns: Interview
  catalog: ClinicalCatalog | undefined
  hasVersionedAdvice?: boolean | undefined
  activeSection?: DoctorCaseSection | undefined
}) {
  const changes = useOutpatientChangeset()
  const controller = changes?.clinicalProposalEnabled ? changes.controller : undefined
  const expandConsultation = useFloatingConsultationStore(state => state.setExpanded)
  const [failed, fail] = useState(false)
  const [selected, select] = useState<{ id: string; version: string; label: string }[]>([])
  const busy = controller?.editMutation.isPending || controller?.adoptMutation.isPending || controller?.dismissMutation.isPending
  const diagnoses = findOpenDraftGroup(controller?.changeset, 'diagnosis-set')?.payload.items
  const items = diagnosisGroupItemSchema.array().safeParse(diagnoses ?? []).data
  const { patientTurns, lipidCorrection, corrected, codes, confirmed, refuted, lipid } =
    chestPainReviewState(detail, turns, catalog, items, basis)
  const { exams, labs } = chestPainInvestigations(detail)
  const candidates = (catalog?.diagnoses ?? []).filter(item => item.code === 'I25.1' || (lipid && item.code === 'E78.5'))
  const dx: Choice[] = refuted ? [] : candidates.flatMap(item => {
    if (exams.length || labs.length || confirmed || codes.length || !items || items.length >= 8 || detail.diagnosis?.draft || items.some(row => row.catalogItemId === item.id && row.verificationStatus === 'refuted')) return []
    const rowId = buildSafeChangesetRowId('dx', item.id)
    return [{
      id: item.id, label: item.nameZh + '（待排）', added: items.some(row => row.catalogItemId === item.id),
      edit: { groupKind: 'diagnosis-set', action: 'patch', operations: [{
        kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId, value: {
          rowId, catalogItemId: item.id, verificationStatus: 'unconfirmed', role: items.some(row => row.role === 'primary') ? 'secondary' : 'primary',
        },
      }] },
    }]
  })
  const ecg = useExaminationServices(detail.caseId, !refuted && !exams.length)
  const lipidSearch = useQuery({
    queryKey: ['doctor-case-advice-ldl', detail.caseId],
    queryFn: ({ signal }) => searchReferenceLaboratory(detail.caseId, '低密度脂蛋白', 1, signal),
    enabled: lipid && !labs.length, retry: false,
  })
  const examRows = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'examination')?.payload.items
  const examItems = serviceIndicationBatchItemSchema.array().safeParse(examRows ?? []).data
  const labItems = parseAdoptedLabItems(findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'laboratory')?.payload.items)
  const tests: Choice[] = []
  const service = ecg.isSuccess && ecg.data.items.find(item => item.available && item.service.examCode === 'ecg-12-lead')?.service
  if (service && !confirmed && !refuted && !exams.length && examItems && examItems.length < 8) {
    const rowId = buildSafeChangesetRowId('exam', service.id)
    tests.push({
      id: service.id, label: '静息 12 导联心电图', added: examItems.some(item => item.serviceId === service.id),
      edit: { groupKind: 'investigation-batch', investigationKind: 'examination', action: 'patch', operations: [{
        kind: 'upsert-row', fieldPath: 'investigation.items', rowId,
        value: { rowId, serviceId: service.id, indication: '胸部不适临床评估' },
      }] },
    })
  }
  const lab = lipidSearch.isSuccess && lipidSearch.data.items.find(item => item.referenceConcept.code === '2000404A')
  if (lab && lipid && !labs.length && labItems.length < 8 && lab.allowedIndicationCodes.includes('clinical-evaluation')) {
    tests.push({
      id: lab.id, label: lab.nameZh, added: labItems.some(item => item.catalogItemId === lab.id),
      edit: labDraftEdit([{ catalogItemId: lab.id, indicationCode: 'clinical-evaluation' }]),
    })
  }
  const reports = [...exams, ...labs].flatMap(item => item.report ?? [])
  const reviewed = chestPainReportsReviewed(detail)

  // Correction immediately overrides downstream advice actions regardless of tab.
  if (corrected) return <article className={card + ' border-warning/40 bg-warning/5'}>
    <p role="status" className="text-xs font-medium text-warning">请核对更正后的问诊原话，再评估诊前主诉。</p>
    <SourceLink zh label="诊间补问" title="诊间补问">
      {patientTurns.map(turn => <p key={turn.id}>第 {turn.sequence} 条 · {turn.messageText}</p>)}
    </SourceLink>
  </article>

  const choices = [...dx, ...tests]
  const version = (choice: Choice) => {
    const lipidItem = choice.edit.investigationKind === 'laboratory' || candidates.some(item => item.id === choice.id && item.code === 'E78.5')
    const sources = basis.complaint.facts?.filter(fact => (fact.item === 'report') === lipidItem) ?? [basis.complaint]
    return JSON.stringify([basis.packVersion, basis.sessionId, sources.map(source => [source.answerId, source.version]), choice.edit])
  }
  const chosen = (item: Choice) => selected.some(pick => pick.id === item.id && pick.version === version(item))
  const checked = choices.filter(item => chosen(item) && !item.added)
  const invalid = refreshing ? [] : selected.filter(pick => !checked.some(item => item.id === pick.id))
  const stale = invalid.length > 0
  const checking = refreshing || checked.some(item => item.edit.investigationKind === 'examination' ? ecg.isFetching
    : item.edit.investigationKind === 'laboratory' && lipidSearch.isFetching)
  const add = async () => {
    if (checking || stale || busy || !controller || !checked.length) return
    fail(false)
    try {
      await controller.enqueueEdit(checked.map(choice => choice.edit), { expectedRev: controller.changeset?.rev ?? 0 })
      select([])
    } catch {
      fail(true)
    }
  }
  const addSingle = async (choice: Choice) => {
    if (refreshing || busy || !controller || choice.added) return
    fail(false)
    try {
      await controller.enqueueEdit([choice.edit], { expectedRev: controller.changeset?.rev ?? 0 })
    } catch {
      fail(true)
    }
  }
  const row = (choice: Choice) => <label key={choice.id} className="flex cursor-pointer items-center gap-2 text-sm font-medium has-[[data-checked]]:text-info">
    <Checkbox aria-label={choice.label} checked={choice.added || chosen(choice)}
      disabled={busy || !controller || choice.added || (dx.includes(choice) && checked.some(other => dx.includes(other) && other !== choice))}
      onCheckedChange={next => select(previous => next
        ? [...previous.filter(pick => pick.id !== choice.id), { id: choice.id, version: version(choice), label: choice.label }]
        : previous.filter(pick => pick.id !== choice.id))} />
    {choice.label}
    {choice.added && <span className="text-xs text-muted-foreground">已加入</span>}
  </label>

  const ordered = exams.length + labs.length
  const unaddedDx = dx.filter(item => !item.added)
  const unaddedEcg = tests.filter(item => item.edit.investigationKind === 'examination' && !item.added)
  const contextualTab = activeSection && activeSection !== 'consultation' ? activeSection : undefined

  // Tab-aware contextual helper when hosted inside the persistent doctor right rail
  if (hasVersionedAdvice && contextualTab !== undefined) {
    const reportsBlock = reports.length > 0 ? (
      <div className="space-y-2">
        <h4 className={heading}><FlaskConical size={14} />本院报告摘要</h4>
        {reports.map(report => (
          <div
            key={report.diagnosticReportId}
            className={report.acknowledgement
              ? 'space-y-1 rounded-lg border border-border/70 bg-muted/20 p-2 text-xs'
              : 'cm-evidence-arrival space-y-1 rounded-lg border border-info/30 bg-info/5 p-2 text-xs'}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">{'impression' in report ? '心电图' : '血脂'}</span>
              <Badge
                role="status"
                className="px-1.5 py-0 text-[11px]"
                variant={report.acknowledgement ? 'success' : report.revisionNumber > 1 ? 'warning' : 'info'}
              >
                第 {report.revisionNumber} 版{report.acknowledgement ? '已阅' : report.revisionNumber > 1 ? '已修订，请重新核对' : '待核对'}
              </Badge>
            </div>
            {'impression' in report ? (
              <p className="text-foreground/90">静息心电图 · {report.impression}</p>
            ) : (
              report.results.filter(result => typeof result.value === 'number').map(result => (
                <p key={result.observationId} className="text-foreground/90">
                  {result.display} · {String(result.value)} {'unit' in result ? result.unit.display : ''} {{ high: '↑', low: '↓', abnormal: '异常', normal: '正常' }[result.interpretation]}
                </p>
              ))
            )}
            <SourceLink zh label={'本院报告 · 第 ' + report.revisionNumber + ' 版'} title="本院检查依据">
              <p>{report.issuedAt} · 第 {report.revisionNumber} 版</p>
              <p>{'impression' in report ? report.findings + ' · ' + report.impression : report.conclusion}</p>
            </SourceLink>
          </div>
        ))}
      </div>
    ) : null

    const body = (() => {
      if (contextualTab === 'record') {
        const showRecordReview = reviewed && !confirmed && !refuted && onReviewAssessment
        return (
          <div className="space-y-2">
            {showRecordReview ? (
              <article className={card + ' cm-evidence-arrival border-info/30'}>
                <div className="flex items-center justify-between gap-2">
                  <h4 className={heading}>病历复核</h4>
                  <Badge variant="info" className="px-1.5 py-0 text-[11px]">待医生判断</Badge>
                </div>
                <p className="text-xs text-muted-foreground">本院已回报报告均已阅，可跳转至辅助检查区完善评估。</p>
                <div className="flex justify-end">
                  <Button size="xs" variant="outline" onClick={onReviewAssessment}>查看病历建议</Button>
                </div>
              </article>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="xs" variant="outline" className="gap-1" onClick={() => expandConsultation(true)}>
                <MessageSquareIcon aria-hidden="true" className="size-3" />
                <span>询问患者</span>
              </Button>
              <SourceLink zh label="诊前原话" title="诊前原话">
                <PrevisitSources basis={basis} />
              </SourceLink>
              {patientTurns.length > 0 ? (
                <SourceLink zh label="诊间补问" title="诊间补问">
                  {patientTurns.map(turn => <p key={turn.id}>第 {turn.sequence} 条 · {turn.messageText}</p>)}
                </SourceLink>
              ) : null}
            </div>
          </div>
        )
      }

      if (contextualTab === 'diagnosis') {
        if (!confirmed && !refuted && unaddedDx.length === 0 && !lipidCorrection) return null
        return (
          <div className="space-y-2">
            {lipidCorrection ? (
              <p role="status" className="border-l-2 border-warning pl-2 text-xs text-warning">
                血脂自述有更正 · 第 {lipidCorrection.sequence} 条，请核对原话
              </p>
            ) : null}
            {confirmed ? (
              <div className={card}>
                <h4 className={heading}><Stethoscope size={14} />医生已确诊 · {confirmed.display}</h4>
                <p className="text-xs text-muted-foreground">本次门诊 · 诊断第 {detail.diagnosis?.confirmation?.revisionNumber} 版</p>
              </div>
            ) : refuted ? (
              <p className="text-xs text-muted-foreground">已记录排除诊断，请结合其他病因评估。</p>
            ) : unaddedDx.length > 0 && controller ? (
              <div className={card}>
                <h4 className={heading}><Stethoscope size={14} />待排诊断快捷加入</h4>
                <ul className="space-y-1.5">
                  {unaddedDx.map(item => (
                    <li key={item.id} className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-foreground">{item.label}</span>
                      <Button
                        agentResponsibility
                        size="xs"
                        variant="outline"
                        disabled={busy || refreshing}
                        onClick={() => { void addSingle(item) }}
                      >
                        加入草稿
                      </Button>
                    </li>
                  ))}
                </ul>
                {failed ? <p role="alert" className="text-xs text-destructive">未能加入，请核对最新草稿。</p> : null}
              </div>
            ) : null}
          </div>
        )
      }

      if (contextualTab === 'laboratory') {
        const hasPending = ordered > reports.length
        const hasQuickExam = unaddedEcg.length > 0 && controller !== undefined
        if (!hasPending && !reportsBlock && !hasQuickExam) return null
        return (
          <div className="space-y-2">
            {hasPending ? (
              <p className="text-xs text-muted-foreground">
                {[exams.some(item => !item.report) && '心电图', labs.some(item => !item.report) && '血脂'].filter(Boolean).join('、')}已申请，等待回报
              </p>
            ) : null}
            {hasQuickExam ? (
              <div className={card}>
                <h4 className={heading}><FlaskConical size={14} />快捷检查草稿</h4>
                <ul className="space-y-1.5">
                  {unaddedEcg.map(item => (
                    <li key={item.id} className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-foreground">{item.label}</span>
                      <Button
                        agentResponsibility
                        size="xs"
                        variant="outline"
                        disabled={busy || refreshing || ecg.isFetching}
                        onClick={() => { void addSingle(item) }}
                      >
                        加入草稿
                      </Button>
                    </li>
                  ))}
                </ul>
                {failed ? <p role="alert" className="text-xs text-destructive">未能加入，请核对最新草稿。</p> : null}
              </div>
            ) : null}
            {reportsBlock}
          </div>
        )
      }

      // Prescription tab: keep right rail quiet unless a real safety note applies.
      return null
    })()

    if (body === null) return null
    return (
      <section
        key={`context-${contextualTab}`}
        aria-label={`${sectionTitles[contextualTab]}辅助`}
        className="cm-context-section space-y-2 border-t border-border/70 pt-3"
        data-advice-context-tab={contextualTab}
      >
        <p className="text-[11px] font-semibold tracking-wide text-muted-foreground">
          {sectionTitles[contextualTab]}
        </p>
        {body}
      </section>
    )
  }

  // Standalone or pre-versioned fallback (preserves unit test & cold-start clinical safety behavior)
  const stage = reviewed ? '综合评估' : reports.length ? '复核报告' : ordered ? '等待回报'
    : tests.length ? '核对检查' : '诊断复核'
  const progress = reports.length ? reports.filter(report => report.acknowledgement).length + ' 份已阅'
    : ordered ? '已申请 ' + ordered + ' 项' : '诊前第 ' + basis.complaint.turn + ' 轮'
  return <>
    {!hasVersionedAdvice && <header className="flex items-center justify-between gap-2 rounded-lg bg-info/5 px-3 py-2">
      <h3 className="flex items-center gap-2 font-semibold text-info">
        <span className="size-1.5 rounded-full bg-info" />{stage}
      </h3>
      <span role="status" key={progress} className="cm-evidence-arrival rounded-md px-1.5 py-0.5 text-xs font-medium text-info">
        {reviewed ? '已更新 · ' + progress : progress}
      </span>
    </header>}
    {ordered > reports.length && <p className="text-xs text-muted-foreground">
      {[exams.some(item => !item.report) && '心电图', labs.some(item => !item.report) && '血脂'].filter(Boolean).join('、')}已申请，等待报告
    </p>}
    {reports.length > 0 && <article className={card}>
      <h3 className={heading}><FlaskConical size={16} />本院报告客观结果</h3>
      {reports.map(report => <div key={report.diagnosticReportId}
        className={report.acknowledgement ? 'space-y-1' : 'space-y-1 rounded-lg border-l-2 border-info bg-info/5 p-2 motion-safe:transition-colors'}>
        <p role="status" key={report.revisionNumber + '-' + (report.acknowledgement?.id ?? 'unread')}
          className={'cm-evidence-arrival inline-flex rounded-md px-1.5 py-0.5 text-xs font-medium ' + (report.acknowledgement
            ? 'bg-success/10 text-success' : report.revisionNumber > 1 ? 'bg-warning/10 text-warning' : 'bg-info/10 text-info')}>
          {'impression' in report ? '心电图' : '血脂'} · 第 {report.revisionNumber} 版{report.acknowledgement ? '已阅' : report.revisionNumber > 1 ? '已修订，请重新核对' : '待核对'}
        </p>
        {'impression' in report ? (
          <p>静息心电图 · {report.impression}</p>
        ) : (
          report.results.filter(result => typeof result.value === 'number').map(result => <p key={result.observationId}>
            {result.display} · {String(result.value)} {'unit' in result ? result.unit.display : ''} {{ high: '↑', low: '↓', abnormal: '异常', normal: '正常' }[result.interpretation]}
          </p>)
        )}
        <div className="flex flex-wrap gap-3">
          <SourceLink zh label={'本院报告 · 第 ' + report.revisionNumber + ' 版'} title="本院检查依据">
            <p>{report.issuedAt} · 第 {report.revisionNumber} 版</p>
            <p>{'impression' in report ? report.findings + ' · ' + report.impression : report.conclusion}</p>
          </SourceLink>
        </div>
      </div>)}
    </article>}
    {reviewed && !confirmed && !refuted && <article className={card + ' cm-evidence-arrival border-info/30'}>
      <div className="flex items-center justify-between gap-2">
        <h3 className={heading}>病历复核</h3>
        <span className="rounded-md bg-info/10 px-2 py-0.5 text-xs font-medium text-info">待医生判断</span>
      </div>
      <p className="text-xs text-muted-foreground">本院已回报报告均已阅，请结合上方最新循证建议与外院核验资料完善病历评估。</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onReviewAssessment && <Button size="sm" variant="outline" onClick={onReviewAssessment}>查看病历建议</Button>}
      </div>
    </article>}
    {confirmed && <article className={card}>
      <h3 className={heading}><Stethoscope size={16} />医生已确诊 · {confirmed.display}</h3>
      <p className="text-xs text-muted-foreground">本次门诊 · 诊断第 {detail.diagnosis?.confirmation?.revisionNumber} 版</p>
    </article>}
    {!hasVersionedAdvice && !ordered && !confirmed && !refuted && <article className={card}>
      <h3 className={heading}><Stethoscope size={16} />病史原话与待排草稿</h3>
      {lipidCorrection && <p role="status" className="border-l-2 border-warning pl-2 text-xs">
        血脂自述有更正 · 第 {lipidCorrection.sequence} 条，请核对原话
      </p>}
      {dx.map(row)}
      <div className="flex flex-wrap gap-1.5">
        <SourceLink zh label="诊前原话" title="诊前原话">
          <PrevisitSources basis={basis} />
        </SourceLink>
        {patientTurns.length > 0 && <SourceLink zh label="诊间补问" title="诊间补问">
          {patientTurns.map(turn => <p key={turn.id}>第 {turn.sequence} 条 · {turn.messageText}</p>)}
        </SourceLink>}
      </div>
    </article>}
    {!hasVersionedAdvice && tests.length > 0 && <article className={card}>
      <h3 className={heading}><FlaskConical size={16} />可选检查草稿<span className="ml-auto text-xs font-normal text-muted-foreground">可多选</span></h3>
      {tests.map(test => <div key={test.id} className="space-y-1">
        {row(test)}
      </div>)}
    </article>}
    {refuted && !reports.length && !tests.length && <p className="text-sm text-muted-foreground">已记录排除诊断，请结合其他病因评估。</p>}
    {selected.length > 0 && <div className="sticky bottom-0 flex flex-wrap items-center gap-1 border-t bg-card py-2">
      {stale && <div className="w-full border-l-2 border-warning pl-2 text-xs">
        <p role="status">{invalid.map(item => item.label).join('、')}依据已变化，请重新核对。</p>
        <Button size="xs" variant="link" onClick={() => select(selected.filter(item => !invalid.includes(item)))}>移除失效选择</Button>
      </div>}
      {failed && <p role="alert">未能加入，请核对最新草稿。</p>}
      <Button className="bg-info text-background hover:bg-info/90" agentResponsibility size="sm" disabled={checking || busy || stale} onClick={add}>加入草稿 · {checked.length} 项</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => select([])}>清除勾选</Button>
    </div>}
  </>
}
