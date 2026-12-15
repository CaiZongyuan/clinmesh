import { consultationPairs } from './consultation-record.tsx'
import { chestPainInvestigations, chestPainReportsReviewed } from './chest-pain-reports.ts'
import type { ChestPainAssessment } from '@clinmesh/contracts/clinical-prompt-cards'
import { diagnosisGroupItemSchema, serviceIndicationBatchItemSchema, type EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { useQuery } from '@tanstack/react-query'
import { searchReferenceLaboratory } from '../../shell/api-client.ts'
import { useExaminationServices } from './outpatient-reference-queries.ts'
import { labDraftEdit, parseAdoptedLabItems } from './laboratory-draft.ts'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { CornerDownLeft, FlaskConical, MessagesSquare, Stethoscope } from 'lucide-react'
import { useState } from 'react'
import { findOpenDraftGroup } from '../clinical-proposal/index.ts'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { SourceLink } from './source-window.tsx'

const clauses = {
  '1.3.2.1': '询问不适部位、性质、持续时间、频率、诱因、缓解因素及伴随症状，了解心血管病史与危险因素。',
  '1.3.3.4': '估计稳定性心绞痛的可能性时，结合年龄、吸烟史、糖尿病、高血压、血脂异常、早发冠心病家族史及既往心血管病史。',
  '1.3.3.10': '临床评估仍不能排除稳定性心绞痛时，尽早做静息 12 导联心电图。',
  '1.3.3.11': '即使静息 12 导联心电图正常，也不能单凭这一点排除稳定性心绞痛。',
  '1.3.1.2': '临床评估为典型或非典型心绞痛时，安排进一步诊断性检查。',
  '1.3.3.1': '评估胸部等处的紧缩性不适是否由活动诱发、休息或使用硝酸甘油后约五分钟内缓解。这些特征用于评估症状典型性，不能确诊冠心病。',
  '1.4.2': '评估家族性血脂异常的可能性，应结合临床表现、完整血脂谱和家族史。单项数值不能判定病因。',
}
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

export function Guideline({ clause, basis }: { clause: keyof typeof clauses; basis: ChestPainAssessment }) {
  const lipid = clause === '1.4.2'
  const guide = lipid ? 'NG238' : 'CG95'
  const id = guide.toLowerCase()
  return <SourceLink title="指南依据" zh label={guide + ' §' + clause}>
    <h3 className="font-semibold">NICE {guide} · {lipid ? '2023-12-14' : '2016-11-30'} · §{clause}</h3>
    <p>{lipid ? 'Cardiovascular disease: risk assessment and reduction, including lipid modification'
      : 'Recent-onset chest pain of suspected cardiac origin: assessment and diagnosis'}</p>
    <p className="text-xs font-medium text-muted-foreground">条款摘要 · {lipid ? '血脂评估' : '疑似稳定性心绞痛的成人'}</p>
    <p>{clauses[clause]}</p>
    <a className="text-primary underline" target="_blank" rel="noopener noreferrer"
      href={'https://www.nice.org.uk/guidance/' + id + '/chapter/Recommendations#' + id + '-' + clause.replaceAll('.', '_')}>核对 NICE 条款原文 ↗</a>
    <p className="border-t pt-3 text-xs text-muted-foreground">病例依据 · 预问诊</p>
    <PrevisitSources basis={basis} />
    <p className="text-xs text-muted-foreground">专病包 · {basis.packId} · {basis.packVersion}</p>
  </SourceLink>
}

type Interview = NonNullable<DoctorCaseDetail['consultation']>['turns']
type Choice = { id: string; label: string; added: boolean; edit: EditGroupInput }
const card = 'space-y-2.5 rounded-xl border border-border/80 bg-card p-3 text-sm leading-relaxed'
const heading = 'flex items-center gap-2 font-semibold text-foreground [&_svg]:text-info'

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

export function ChestPainAdvice({ basis, detail, catalog, turns, refreshing, onReviewAssessment }: {
  onReviewAssessment: (() => void) | undefined
  refreshing: boolean
  basis: ChestPainAssessment
  detail: DoctorCaseDetail
  turns: Interview
  catalog: ClinicalCatalog | undefined
}) {
  const changes = useOutpatientChangeset()
  const controller = changes?.clinicalProposalEnabled ? changes.controller : undefined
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
        value: { rowId, serviceId: service.id, indication: '劳力性胸部不适，评估心肌缺血可能' },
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
  const pairs = consultationPairs(turns)
  const [ignored, ignore] = useState<string[]>([])
  const prompts = [
    { label: '家族史', question: '父母或兄弟姐妹中，有人在年轻时得过冠心病吗？',
      answer: pairs.findLast(item => item.field === 'familyHistory')?.answer },
    { label: '伴随症状', question: '发作时还会气短、出汗或恶心吗？',
      answer: pairs.findLast(item => item.field === 'historyOfPresentIllness' && /气短|出汗|冷汗|恶心/.test(item.answer.messageText))?.answer },
  ].map(item => ({
    ...item,
    version: JSON.stringify([item.label, basis.sessionId, basis.complaint.answerId, basis.complaint.version, item.answer?.id]),
    asked: turns.some(turn => turn.speaker === 'doctor' && turn.messageText.includes(item.question)),
  })).filter(item => !ignored.includes(item.version))
  const ask = (question: string) => {
    const store = useFloatingConsultationStore.getState()
    const draft = store.draftsByCaseId[detail.caseId] ?? ''
    if (!draft.includes(question)) store.setDraft(detail.caseId, [draft, question].filter(Boolean).join('\n'))
    store.setExpanded(true)
  }
  if (corrected) return <article className={card}>
    <p role="status">请核对更正后的问诊原话，再评估诊前主诉。</p>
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
  const invalid = selected.filter(pick => !checked.some(item => item.id === pick.id))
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
  const interviewing = !ordered && !confirmed && !refuted && !codes.length
  const stage = reviewed ? '综合评估' : reports.length ? '复核报告' : ordered ? '等待回报'
    : interviewing && prompts.some(item => !item.answer && !item.asked) ? '补充问诊' : tests.length ? '核对检查' : '诊断复核'
  const progress = reports.length ? reports.filter(report => report.acknowledgement).length + ' 份已阅'
    : ordered ? '已申请 ' + ordered + ' 项' : '诊前第 ' + basis.complaint.turn + ' 轮'
  return <>
    <header className="flex items-center justify-between gap-2 rounded-lg bg-info/5 px-3 py-2">
      <h3 className="flex items-center gap-2 font-semibold text-info">
        <span className="size-1.5 rounded-full bg-info" />{stage}
      </h3>
      <span role="status" key={progress} className="cm-evidence-arrival rounded-md px-1.5 py-0.5 text-xs font-medium text-info">
        {reviewed ? '已更新 · ' + progress : progress}
      </span>
    </header>
    {interviewing && prompts.length > 0 && <article className={card}>
      <div className="flex items-center justify-between">
        <h3 className={heading}><MessagesSquare size={16} />建议补问</h3>
        <Guideline clause="1.3.2.1" basis={basis} />
      </div>
      {prompts.map(({ label, question, answer, asked, version }) => <div key={label}
        className={'rounded-lg border-l-2 px-2 py-1 motion-safe:transition-colors ' + (answer ? 'border-info bg-info/5' : 'border-border')}>
        <div className="flex items-center justify-between gap-1">
          <span role="status" className={answer ? 'text-xs font-medium text-info' : 'text-xs text-muted-foreground'}>
            {label}{answer ? '有补充 · 第 ' + answer.sequence + ' 条' : asked ? '已问 · 回答待核对' : '尚不清楚'}
          </span>
          <Button size="xs" variant="ghost" className="text-xs text-muted-foreground" aria-label={'忽略本版' + label + '提示'}
            onClick={() => ignore([...ignored, version])}>忽略本版</Button>
        </div>
        {answer ? <blockquote className="cm-evidence-arrival rounded-md" key={answer.id}>{answer.messageText}</blockquote> : !asked && <Button variant="ghost" aria-label={'带入问诊 · ' + question}
          className="h-auto w-full justify-between px-0 py-1 text-left text-sm font-normal whitespace-normal hover:bg-info/5 hover:text-info"
          onClick={() => ask(question)}>{question}<CornerDownLeft className="text-muted-foreground" size={14} /></Button>}
      </div>)}
    </article>}
    {ordered > reports.length && <p className="text-xs text-muted-foreground">
      {[exams.some(item => !item.report) && '心电图', labs.some(item => !item.report) && '血脂'].filter(Boolean).join('、')}已申请，等待报告
    </p>}
    {reports.length > 0 && <article className={card}>
      <h3 className={heading}><FlaskConical size={16} />检查结果分析</h3>
      {reports.map(report => <div key={report.diagnosticReportId}
        className={report.acknowledgement ? 'space-y-1' : 'space-y-1 rounded-lg border-l-2 border-info bg-info/5 p-2 motion-safe:transition-colors'}>
        <p role="status" key={report.revisionNumber + '-' + (report.acknowledgement?.id ?? 'unread')}
          className={'cm-evidence-arrival inline-flex rounded-md px-1.5 py-0.5 text-xs font-medium ' + (report.acknowledgement
            ? 'bg-success/10 text-success' : report.revisionNumber > 1 ? 'bg-warning/10 text-warning' : 'bg-info/10 text-info')}>
          {'impression' in report ? '心电图' : '血脂'} · 第 {report.revisionNumber} 版{report.acknowledgement ? '已阅' : report.revisionNumber > 1 ? '已修订，请重新核对' : '待核对'}
        </p>
        {'impression' in report ? <>
          <p>静息心电图 · {report.impression}</p>
          {!refuted && <p>单凭静息心电图不能排除稳定性心绞痛。</p>}
        </> : <>
          {report.results.filter(result => typeof result.value === 'number').map(result => <p key={result.observationId}>
            {result.display} · {String(result.value)} {'unit' in result ? result.unit.display : ''} {{ high: '↑', low: '↓', abnormal: '异常', normal: '正常' }[result.interpretation]}
          </p>)}
          <p>请结合完整血脂谱及家族史判断，不宜单凭本次结果推断家族性血脂异常。</p>
        </>}
        <div className="flex flex-wrap gap-3">
          <SourceLink zh label={'本院报告 · 第 ' + report.revisionNumber + ' 版'} title="本院检查依据">
            <p>{report.issuedAt} · 第 {report.revisionNumber} 版</p>
            <p>{'impression' in report ? report.findings + ' · ' + report.impression : report.conclusion}</p>
          </SourceLink>
          <Guideline clause={'impression' in report ? '1.3.3.11' : '1.4.2'} basis={basis} />
        </div>
      </div>)}
    </article>}
    {reviewed && !confirmed && !refuted && <article className={card + ' cm-evidence-arrival border-info/30'}>
      <div className="flex items-center justify-between gap-2">
        <h3 className={heading}>下一步评估</h3>
        <span className="rounded-md bg-info/10 px-2 py-0.5 text-xs font-medium text-info">待医生判断</span>
      </div>
      <p>复核发作规律和检查结果。若临床评估为典型或非典型心绞痛，安排进一步诊断性检查。</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Guideline clause="1.3.1.2" basis={basis} />
        {onReviewAssessment && <Button size="sm" variant="outline" onClick={onReviewAssessment}>查看病历建议</Button>}
      </div>
    </article>}
    {confirmed && <article className={card}>
      <h3 className={heading}><Stethoscope size={16} />医生已确诊 · {confirmed.display}</h3>
      <p className="text-xs text-muted-foreground">本次门诊 · 诊断第 {detail.diagnosis?.confirmation?.revisionNumber} 版</p>
    </article>}
    {!ordered && !confirmed && !refuted && <article className={card}>
      <h3 className={heading}><Stethoscope size={16} />诊断建议</h3>
      <div className="space-y-1">
        <p className="font-semibold">活动诱发胸部不适 <span className="ml-1 rounded-md bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning">心绞痛待排</span></p>
        <p className="text-muted-foreground">核对发作、缓解规律和危险因素。出现急性症状时先评估紧急程度。</p>
      </div>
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
        <Guideline clause="1.3.3.1" basis={basis} />
        <Guideline clause="1.3.3.4" basis={basis} />
        {lipid && <Guideline clause="1.4.2" basis={basis} />}
      </div>
    </article>}
    {tests.length > 0 && <article className={card}>
      <h3 className={heading}><FlaskConical size={16} />检查建议<span className="ml-auto text-xs font-normal text-muted-foreground">可多选</span></h3>
      {tests.map(test => <div key={test.id} className="space-y-1">
        {row(test)}
        <div className="flex flex-wrap items-center justify-between gap-1 pl-6 text-xs text-muted-foreground">
          {test.edit.investigationKind === 'examination' ? <>若尚不能排除稳定性心绞痛<Guideline clause="1.3.3.10" basis={basis} /></>
            : <>自述胆固醇偏高，核对血脂谱中的 LDL-C<Guideline clause="1.4.2" basis={basis} /></>}
        </div>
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
