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
import { useState, type Dispatch, type SetStateAction } from 'react'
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
function Guideline({ clause, basis }: { clause: keyof typeof clauses; basis: ChestPainAssessment }) {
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
    <p className="border-t pt-3 text-xs text-muted-foreground">病例依据 · 预问诊第 {basis.complaint.turn} 轮 · {basis.respondent === 'self' ? '患者自述' : '家属代述'}</p>
    <blockquote className="border-l-2 border-primary pl-3">{basis.complaint.quote}</blockquote>
    <p className="text-xs text-muted-foreground">专病包 · {basis.packId} · {basis.packVersion}</p>
  </SourceLink>
}

type Interview = NonNullable<DoctorCaseDetail['consultation']>['turns']
type Choice = { id: string; label: string; added: boolean; edit: EditGroupInput }
const card = 'space-y-2.5 rounded-xl border border-border/80 bg-card p-3 text-sm leading-relaxed'
const heading = 'flex items-center gap-2 font-semibold text-foreground [&_svg]:text-info'

export function ChestPainAdvice({ basis, detail, catalog, turns, selected, select }: {
  selected: string[]
  select: Dispatch<SetStateAction<string[]>>
  basis: ChestPainAssessment
  detail: DoctorCaseDetail
  turns: Interview
  catalog: ClinicalCatalog | undefined
}) {
  const changes = useOutpatientChangeset()
  const controller = changes?.clinicalProposalEnabled ? changes.controller : undefined
  const [failed, fail] = useState(false)
  const busy = controller?.editMutation.isPending || controller?.adoptMutation.isPending || controller?.dismissMutation.isPending
  const diagnoses = findOpenDraftGroup(controller?.changeset, 'diagnosis-set')?.payload.items
  const items = diagnosisGroupItemSchema.array().safeParse(diagnoses ?? []).data
  const patientTurns = turns.filter(turn => turn.kind === 'text' && turn.speaker === 'patient' && turn.source !== 'persona-opening')
  const corrected = patientTurns.some(turn => /说错了|记错了|更正|从来没.{0,8}胸|没有过胸|否认劳力性胸/.test(turn.messageText))
  const codes = detail.diagnosis?.confirmation?.entries ?? []
  const excluded = (pattern: RegExp) => codes.some(entry => entry.verificationStatus === 'refuted' && pattern.test(entry.code))
    || [...(items ?? []), ...(detail.diagnosis?.draft?.entries ?? [])].some(row => row.verificationStatus === 'refuted'
      && pattern.test(catalog?.diagnoses.find(item => row.catalogItemId === item.id)?.code ?? ''))
  const lipid = !excluded(/^E78/) && /(?:^|[，。；])(?:上个月|上周|去年|最近)?体检(?:说|提示|发现)(?:血脂|胆固醇)(?:偏高|升高|异常)/.test(basis.complaint.quote)
  const confirmed = codes.find(entry => entry.verificationStatus === 'confirmed' && /^I2[0-5]/.test(entry.code))
  const refuted = excluded(/^I2[05]/)
  const candidates = (catalog?.diagnoses ?? []).filter(item => item.code === 'I25.1' || (lipid && item.code === 'E78.5'))
  const dx: Choice[] = refuted ? [] : candidates.flatMap(item => {
    if (codes.length || !items || items.length >= 8 || detail.diagnosis?.draft || items.some(row => row.catalogItemId === item.id && row.verificationStatus === 'refuted')) return []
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
  const exams = detail.examinationRequests?.requests.filter(item => item.status !== 'cancelled' && item.service.examCode === 'ecg-12-lead') ?? []
  const labs = detail.laboratoryRequests?.requests.filter(item => item.status !== 'cancelled'
    && (item.laboratoryService?.referenceConcept.code === '2000404A' || item.referenceConcept?.code === '2000404A'
      || item.report?.results.some(result => ['13457-7', '2000404A', '18262-6'].includes(result.code)))) ?? []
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
  const service = ecg.isSuccess && !ecg.isFetching && ecg.data.items.find(item => item.available && item.service.examCode === 'ecg-12-lead')?.service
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
  const lab = lipidSearch.isSuccess && !lipidSearch.isFetching && lipidSearch.data.items.find(item => item.referenceConcept.code === '2000404A')
  if (lab && lipid && !labs.length && labItems.length < 8 && lab.allowedIndicationCodes.includes('clinical-evaluation')) {
    tests.push({
      id: lab.id, label: lab.nameZh, added: labItems.some(item => item.catalogItemId === lab.id),
      edit: labDraftEdit([{ catalogItemId: lab.id, indicationCode: 'clinical-evaluation' }]),
    })
  }
  const reports = [...exams, ...labs].flatMap(item => item.report ?? [])
  const requests = [detail.examinationRequests, detail.laboratoryRequests, detail.imagingRequests, detail.pathologyRequests]
  const reviewed = reports.length > 0 && requests.every(group => !group || group.requests.every(item => item.status === 'cancelled' || item.report?.acknowledgement))
  const questions = [
    '发作时还会气短、出汗或恶心吗？',
    '父母或兄弟姐妹中，有人在年轻时得过冠心病吗？',
  ].filter(question => !turns.some(turn => turn.speaker === 'doctor' && turn.messageText.includes(question)))
  const ask = (question: string) => {
    const store = useFloatingConsultationStore.getState()
    const draft = store.draftsByCaseId[detail.caseId] ?? ''
    if (!draft.includes(question)) store.setDraft(detail.caseId, [draft, question].filter(Boolean).join('\n'))
    store.setExpanded(true)
  }
  if (corrected) return <p role="status">请核对更正后的问诊原话，再评估诊前主诉。</p>
  const choices = [...dx, ...tests]
  const checked = choices.filter(item => selected.includes(item.id) && !item.added)
  const stale = checked.length !== selected.length
  const add = async () => {
    if (stale || busy || !controller || !checked.length) return
    fail(false)
    try {
      await controller.enqueueEdit(checked.map(choice => choice.edit), { expectedRev: controller.changeset?.rev ?? 0 })
      select([])
    } catch {
      fail(true)
    }
  }
  const row = (choice: Choice) => <label key={choice.id} className="flex cursor-pointer items-center gap-2 text-sm font-medium has-[[data-checked]]:text-info">
    <Checkbox aria-label={choice.label} checked={choice.added || selected.includes(choice.id)}
      disabled={busy || !controller || choice.added || (dx.includes(choice) && checked.some(other => dx.includes(other) && other !== choice))}
      onCheckedChange={next => select(previous => next ? [...previous, choice.id] : previous.filter(id => id !== choice.id))} />
    {choice.label}
    {choice.added && <span className="text-xs text-muted-foreground">已加入</span>}
  </label>
  return <>
    {questions.length > 0 && !reports.length && !confirmed && !refuted && <article className={card}>
      <div className="flex items-center justify-between">
        <h3 className={heading}><MessagesSquare size={16} />建议补问</h3>
        <Guideline clause="1.3.2.1" basis={basis} />
      </div>
      {questions.map(question => <Button variant="ghost" key={question} aria-label={'带入问诊 · ' + question}
        className="h-auto w-full justify-between rounded-none border-b border-border/70 px-0 py-1.5 text-left text-sm font-normal whitespace-normal last:border-0 hover:bg-info/5 hover:text-info"
        onClick={() => ask(question)}>{question}<CornerDownLeft className="text-muted-foreground" size={14} /></Button>)}
    </article>}
    {reports.length > 0 && <article className={card}>
      <h3 className={heading}><FlaskConical size={16} />检查结果分析</h3>
      {reports.map(report => <div key={report.diagnosticReportId} className="space-y-1">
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
    {reviewed && !confirmed && !refuted && <article className={card}>
      <h3 className={heading}>下一步评估</h3>
      <p>复核发作规律和检查结果。若临床评估为典型或非典型心绞痛，安排进一步诊断性检查。</p>
      <Guideline clause="1.3.1.2" basis={basis} />
    </article>}
    {confirmed && <article className={card}>
      <h3 className={heading}><Stethoscope size={16} />医生已确诊 · {confirmed.display}</h3>
      <p className="text-xs text-muted-foreground">本次门诊 · 诊断第 {detail.diagnosis?.confirmation?.revisionNumber} 版</p>
    </article>}
    {!confirmed && !refuted && <article className={card}>
      <h3 className={heading}><Stethoscope size={16} />诊断建议</h3>
      <div className="space-y-1">
        <p className="font-semibold">活动诱发胸部不适 <span className="ml-1 rounded-md bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning">心绞痛待排</span></p>
        <p className="text-muted-foreground">核对发作、缓解规律和危险因素。出现急性症状时先评估紧急程度。</p>
      </div>
      {dx.map(row)}
      <div className="flex flex-wrap gap-1.5">
        <SourceLink zh label="诊前原话" title="诊前原话">
          <p className="font-medium">{basis.respondent === 'self' ? '患者自述' : '家属代述'} · 第 {basis.complaint.turn} 轮</p>
          <blockquote>{basis.complaint.quote}</blockquote>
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
      {stale && <p role="status">依据或草稿已变化，请重新勾选。</p>}
      {failed && <p role="alert">未能加入，请核对最新草稿。</p>}
      <Button className="bg-info text-background hover:bg-info/90" agentResponsibility size="sm" disabled={busy || stale} onClick={add}>加入草稿 · {checked.length} 项</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => select([])}>清除勾选</Button>
    </div>}
  </>
}
