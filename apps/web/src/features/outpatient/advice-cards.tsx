import { filterSafeAgentDrafts } from '../clinical-proposal/index.ts'
import { clinicalConclusion } from './report-conclusion.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { useExaminationServices, useLaboratoryReferences } from './outpatient-reference-queries.ts'
import { adviceCategories, adviceCitation } from './advice-citation.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { SourceLink } from './source-window.tsx'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { indicationLabel } from '../../shell/laboratory-indication.ts'
import { adviceInvestigationRow, type OutpatientAdviceCandidate, type OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { Button } from '@clinmesh/ui/components/button'
import { BookOpenIcon, ChevronRightIcon, ClockIcon, FileTextIcon, CheckIcon, XIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { formatClinicalDateTime, formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { askAdvice } from '../assistant/index.ts'
import { useDiseasePacks, useToggleDiseasePack } from '../cds/index.ts'
import type { CaseLaboratoryCatalogSearch, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { reportRecords, reportStatus, reportStatusLabel } from '../../shell/outpatient-report-records.ts'

function AdviceCard({ title, update, children }: { title: string; update?: string | undefined; children: ReactNode }) {
  return <section className="cm-advice-card has-[>div:empty]:hidden relative shrink-0 overflow-hidden rounded-lg border bg-card px-3 pt-2.5 pb-[11px]"
    data-updated={update ? '' : undefined}>
    <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">{title}
      {update && <span className="inline-flex items-center gap-1 text-info"><span className="size-1.5 rounded-full bg-info" />{update}</span>}
    </h3>
    {children}
  </section>
}

interface InvestigationCatalog {
  laboratory: CaseLaboratoryCatalogSearch['items'] | undefined
  examinations: ReturnType<typeof useExaminationServices>['data']
}

type Choice = Pick<OutpatientAdviceCandidate, 'optionId' | 'indicationCode'>
type InvestigationRow = NonNullable<ReturnType<typeof adviceInvestigationRow>>
type Controller = NonNullable<NonNullable<ReturnType<typeof useOutpatientChangeset>>['controller']>

function addInvestigations(controller: Controller, rows: InvestigationRow[]) {
  const groups = new Map<InvestigationRow['kind'], InvestigationRow[]>()
  for (const row of rows) groups.set(row.kind, [...(groups.get(row.kind) ?? []), row])
  return controller.enqueueEdit(Array.from(groups, ([investigationKind, items]) => ({
    groupKind: 'investigation-batch', investigationKind, action: 'patch',
    operations: items.map(({ value }) => ({ kind: 'upsert-row', fieldPath: 'investigation.items', rowId: value.rowId, value })),
  })))
}

function CompleteInvestigation({ item, zh, disabled, catalog, choose }: {
  catalog: InvestigationCatalog; item: OutpatientAdviceCandidate; zh: boolean; disabled: boolean; choose: (value: Choice) => void
}) {
  const controller = useOutpatientChangeset()?.controller
  const [failed, setFailed] = useState(false)
  if (!controller || !item.options) return null
  const { optionId, indicationCode } = item
  const option = item.options.find(choice => choice.optionId === optionId)
  const row = adviceInvestigationRow(item)
  const project = zh ? '选择项目' : 'Select item'
  const indication = zh ? '选择检验指征' : 'Select indication'
  return <div className="grid gap-1.5 py-1">
    <WorkspaceSelect wrapLabels id={item.rowId + '-option'} ariaLabel={project} placeholder={project} disabled={disabled}
      items={item.options.map(choice => {
        const lab = choice.kind === 'laboratory' ? catalog.laboratory?.find(entry => entry.id === choice.catalogItemId) : undefined
        const exam = choice.kind === 'examination' ? catalog.examinations?.items.find(entry => entry.service.id === choice.serviceId)?.service : undefined
        const name = exam?.name ?? (zh ? lab?.nameZh : lab?.nameEn) ?? item.label
        const price = (exam ?? lab)?.outpatientBilling?.priceFen
        const amount = price === undefined ? undefined : formatFen(price, zh ? 'zh-CN' : 'en-US')
        return { value: choice.optionId, label: [name, amount].filter(Boolean).join(' · ') }
      })}
      value={optionId ?? null} onValueChange={value => { choose({ optionId: value ?? undefined, indicationCode: undefined }) }} />
    {option?.kind === 'laboratory' && <WorkspaceSelect id={item.rowId + '-indication'} ariaLabel={indication} placeholder={indication}
      disabled={disabled} items={option.allowedIndicationCodes.map(value => ({
        value, label: indicationLabel(value, getWorkspaceMessages(zh ? 'zh-CN' : 'en-US')),
      }))} value={indicationCode ?? null} onValueChange={value => choose({ optionId, indicationCode: value ?? undefined })} />}
    {!row && <span className="text-xs text-warning">{option ? indication : project}</span>}
    <Button agentResponsibility size="xs" variant="outline" disabled={disabled || !row} onClick={() => {
      if (!row) return
      setFailed(false)
      void addInvestigations(controller, [row]).catch(() => setFailed(true))
    }}>{zh ? '加入' : 'Add'}</Button>
    {failed && <p role="alert" className="text-xs text-destructive">{zh ? '加入失败，请核对当前申请' : 'Unable to add. Check current orders.'}</p>}
  </div>
}

function candidateState(item: OutpatientAdviceCandidate, detail: DoctorCaseDetail | undefined, controller?: Controller) {
  const group = controller?.changeset?.groups.find(group => group.groupId === item.groupId)
  const draft = group?.agentDrafts.find(entry => entry.draftId === item.draftId)
  const ordered = item.options?.some(option => option.kind === 'laboratory'
      ? detail?.laboratoryRequests?.requests.some(request => request.status !== 'cancelled' && request.catalogItemId === option.catalogItemId)
      : detail?.examinationRequests?.requests.some(request => request.status !== 'cancelled' && request.service.id === option.serviceId))
  const manuallyAdded = item.options?.some(option => controller?.changeset?.groups.some(entry =>
      entry.groupKind === 'investigation-batch' && entry.status === 'draft' && entry.investigationKind === option.kind
      && Array.isArray(entry.payload.items) && entry.payload.items.some(row => option.kind === 'laboratory'
        ? row?.catalogItemId === option.catalogItemId : row?.serviceId === option.serviceId)))
  const added = ordered || manuallyAdded || item.draftId && (Object.values(group?.fieldOrigins ?? {}).some(origin => origin.draftId === item.draftId)
    || (item.rowId && Array.isArray(group?.payload.items) && group.payload.items.some(row => row?.rowId === item.rowId)))
  const blocked = draft && (draft.stale || draft.committedRow || draft.precheck.status === 'blocked'
    || !group || !filterSafeAgentDrafts(group.groupKind, [draft]).length)
  const eligible = !added && group?.status === 'draft' && draft && !blocked
  return { item, added, ordered, draft, group, eligible }
}

function Candidates({ items, zh, disabled, catalog, detail, citation }: {
  items: OutpatientAdviceCandidate[]; zh: boolean; disabled: boolean; catalog: InvestigationCatalog
  detail: DoctorCaseDetail | undefined; citation: (item: OutpatientAdviceCandidate) => string
}) {
  const context = useOutpatientChangeset()
  const controller = context?.clinicalProposalEnabled ? context.controller : undefined
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [failed, setFailed] = useState(false)
  const states = items.map(item => {
    const key = JSON.stringify(item)
    return { ...candidateState({ ...item, ...choices[key] }, detail, controller), key }
  })
  const pending = disabled || controller?.adoptMutation.isPending || controller?.dismissMutation.isPending || controller?.editMutation.isPending
  const groups = new Map<string, Set<string>>()
  const rows: InvestigationRow[] = []
  for (const { item, group, eligible, draft, added } of states) {
    if (item.kind !== 'investigation' || added) continue
    if (eligible && group && draft) {
      const ids = groups.get(group.groupId) ?? new Set<string>()
      groups.set(group.groupId, ids.add(draft.draftId))
    } else if (!item.draftId) {
      const row = adviceInvestigationRow(item)
      if (row) rows.push(row)
    }
  }
  return <div className="divide-y">
    {controller && rows.length > 1 && <Button agentResponsibility size="xs" variant="outline" disabled={pending}
      onClick={() => {
        setFailed(false)
        void addInvestigations(controller, rows).catch(() => setFailed(true))
      }}>{zh ? '全部加入' : 'Add all'} {rows.length}</Button>}
    {failed && <p role="alert" className="text-xs text-destructive">{zh ? '加入失败，请核对当前申请' : 'Check current orders'}</p>}
    {controller && Array.from(groups, ([groupId, ids]) => ids.size > 1 &&
      <Button key={groupId} agentResponsibility size="xs" variant="outline" disabled={pending}
        onClick={() => controller.adoptMutation.mutate({ scope: 'section', groupId, draftIds: [...ids] })}>
        {zh ? '全部加入' : 'Add all'} {ids.size}
      </Button>)}
    {states.map(({ key, ...state }) => <Candidate key={key} {...state} controller={controller}
      choose={value => setChoices(previous => ({ ...previous, [key]: value }))}
      zh={zh} pending={Boolean(pending)} catalog={catalog} citation={citation(state.item)} />)}
  </div>
}

function Candidate({ item, group, draft, eligible, added, ordered, controller, zh, pending, citation, catalog, choose }:
  ReturnType<typeof candidateState> & { controller: Controller | undefined; catalog: InvestigationCatalog
    citation: string; zh: boolean; pending: boolean; choose: (value: Choice) => void }) {
  if (group && item.draftId && !draft && !added) return null
  const action = draft?.value === 'refuted' ? (zh ? '标为已排除' : 'Rule out') : (zh ? '加入' : 'Add')
  return <article className="group py-[7px] first:pt-0.5">
    <div className="flex items-baseline gap-2 text-[13.5px] leading-[1.55]">
      <span>{item.label}</span>
      {added ? <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><CheckIcon className="size-3" />{ordered ? (zh ? '已开立' : 'Ordered') : (zh ? '已加入' : 'Added')}</span>
        : controller && group && draft && eligible && <div className="ml-auto flex shrink-0 items-center">
          <Button agentResponsibility size="xs" variant="ghost" disabled={pending}
            onClick={() => controller.adoptMutation.mutate({ scope: 'entry', groupId: group.groupId, draftId: draft.draftId })}>
            {action}
          </Button>
          <Button agentResponsibility size="xs" variant="ghost" className="px-1 text-muted-foreground opacity-0 group-hover:opacity-100 focus:opacity-100"
            disabled={pending} aria-label={zh ? '本次忽略' : 'Ignore this time'} title={zh ? '本次忽略' : 'Ignore this time'}
            onClick={() => controller.dismissDraft(group.groupId, draft.draftId)}><XIcon aria-hidden="true" /></Button>
        </div>}
    </div>
    {item.draftId && !added && !eligible && <span className="text-xs text-warning">
      {draft?.stale ? (zh ? '资料已变化' : 'Outdated') : (zh ? '待核对申请' : 'Review required')}
    </span>}
    {controller && item.options && !item.draftId && !added &&
      <CompleteInvestigation catalog={catalog} choose={choose} item={item} zh={zh} disabled={Boolean(pending)} />}
    <div className="mt-[3px] flex items-baseline gap-1 text-xs text-muted-foreground">
      <BookOpenIcon className="size-3 shrink-0" />
      <SourceLink zh={zh} title={zh ? '建议依据' : 'Advice source'} label={citation}>
        <p data-source={item.source}>{citation}</p>
        {item.quote && <blockquote className="border-l-2 pl-2">{item.quote}</blockquote>}
      </SourceLink>
    </div>
  </article>
}

export interface NewAdviceDocument { title: string; version: number; verify: () => void }

export function AdviceReports({ detail, locale, onRead, onReview }: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onRead?: ((id: string) => void) | undefined
  onReview?: (() => void) | undefined
}) {
  const zh = locale === 'zh-CN'
  const reports = reportRecords(detail, locale).flatMap(record => {
    const status = reportStatus(record, detail)
    return record.request.report && status ? [{ title: record.title, report: record.request.report, status } as const] : []
  })
  if (!reports.length) return null
  const unread = reports.filter(item => item.status === '待查看').length
  const review = unread === 0 && onReview
  return <AdviceCard title={zh ? '本院报告' : 'Local reports'}>
    <p className="text-xs text-muted-foreground">{zh ? `已更新 · ${unread} 份待查看` : `${unread} unread`}</p>
    <ul className="divide-y">
      {reports.map(({ title, report, status }) => <li key={report.diagnosticReportId} className="flex items-center gap-2 py-1.5">
        <div className="min-w-0 flex-1">
          <p role="status" className={status === '待查看' ? 'text-warning' : status === '已复核' ? 'text-success' : 'text-info'}>
            {title} · {zh ? `第 ${report.revisionNumber} 版` : `v${report.revisionNumber} · `}{reportStatusLabel(status, locale)}
          </p>
          <p className="text-xs text-muted-foreground">{zh ? '签发' : 'Issued'} {formatClinicalDateTime(report.issuedAt, locale)}</p>
          <p className="line-clamp-2 text-xs">{'impression' in report ? report.impression : 'diagnosis' in report ? report.diagnosis : clinicalConclusion(report.conclusion)}</p>
        </div>
        {onRead && <Button size="xs" variant="link" aria-label={zh ? `阅读本院报告：${title}` : `Read local report: ${title}`}
          onClick={() => onRead(report.diagnosticReportId)}>{zh ? '阅读' : 'Read'}</Button>}
      </li>)}
    </ul>
    {review && <div className="flex items-center gap-1 text-xs">
      <span>{zh ? '综合评估' : 'Assessment'}</span>
      <span className="text-muted-foreground">{zh ? '待医生判断' : 'Pending clinician judgment'}</span>
      <Button className="ml-auto" size="xs" variant="outline" onClick={review}>{zh ? '查看病历建议' : 'Review note'}</Button>
    </div>}
  </AdviceCard>
}

export function AdviceCards({ detail, reports, newDocument, caseId, scope, revision, locale, revisions, updating, refreshError, onRetry }: {
  detail: DoctorCaseDetail | undefined
  reports?: ReactNode
  newDocument?: NewAdviceDocument | undefined
  caseId: string
  scope: string
  revision: string
  locale: WorkspaceLocale
  revisions: OutpatientAdviceRevision[]
  updating: boolean
  refreshError: boolean
  onRetry: () => void
}) {
  const zh = locale === 'zh-CN'
  const target = { kind: 'outpatient', caseId } as const
  const packs = useDiseasePacks(target, scope, { revision })
  const toggle = useToggleDiseasePack(target, scope)
  const entries = packs.data?.subjectKind === 'outpatient' && packs.data.subjectId === caseId ? packs.data.packs : []

  const current = revisions[0]
  const general = current?.general
  const context = useOutpatientChangeset()
  const refresh = context?.clinicalProposalEnabled ? context.controller?.refreshChangeset : undefined
  useEffect(() => {
    if (current?.candidates?.some(item => item.draftId)) void refresh?.().catch(() => {})
  }, [current?.revision, current?.candidates, refresh])
  const active = entries.find(entry => entry.outpatientSelection?.forAdvice)
    ?? entries.find(entry => entry.outpatientSelection?.state === 'adopted')
  const matching = active?.outpatientSelection?.forAdvice && current && active.packId === current.packId && active.version === current.packVersion
  const [change, setChange] = useState(false)
  const eligible = entries.filter(entry => entry.outpatientSelection?.actions.some(action => action === 'enable' || action === 'replace'))
  const suggestions = eligible.filter(entry => entry.outpatientSelection?.state === 'candidate')
  const recommendation = current?.suggestedPack
  const primary = recommendation
    ? suggestions.find(entry => entry.packId === recommendation.packId && entry.version === recommendation.packVersion)
    : suggestions.find(entry => entry.bindingStatus === 'suggested') ?? (eligible.length === 1 ? suggestions[0] : undefined)
  const choices = change ? eligible : !active && primary ? [primary] : []
  const togglePack = async (entry: typeof eligible[number], enable: boolean) => {
    if (toggle.isPending) return
    await toggle.mutateAsync({
      packId: entry.packId, expectedVersion: entry.manualOverrideVersion, overrideMode: enable ? 'enabled' : 'disabled',
      ...(active && enable && entry.outpatientSelection?.actions.includes('replace') && {
        replace: { packId: active.packId, expectedVersion: active.manualOverrideVersion },
      }),
    })
    setChange(false)
    await refresh?.()
  }
  // 处置类条目是专病包的条件式排危提醒，只供医生核实，不作处置草稿。
  const headings = { ...adviceCategories(zh), management: zh ? '排危提醒（请核实适用条件）' : 'Rule-out reminders (verify conditions)' }
  const labIds = current?.candidates?.flatMap(item => item.draftId ? [] : item.options?.flatMap(option =>
    option.kind === 'laboratory' ? [option.catalogItemId] : []) ?? []) ?? []
  const labs = useLaboratoryReferences(caseId, [...new Set(labIds)].sort(), Boolean(matching))
  const exams = useExaminationServices(caseId, Boolean(matching && current.candidates?.some(item =>
    !item.draftId && item.options?.some(option => option.kind === 'examination'))))
  const now = useClinicalNow()
  const time = current && formatClinicalTime(current.recordedAt, locale, now)
  const rail = useAssistantRailControls()
  const [askFailed, setAskFailed] = useState(false)
  const changed = zh ? '有更新' : 'Updated'
  return <div className="flex h-full min-h-0 flex-col text-sm wrap-anywhere" data-advice-rail-scope={caseId}
    data-advice-revision={current?.revision} data-advice-updating={updating ? 'true' : undefined}>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto border-t bg-muted px-2.5 pt-2.5 pb-3.5">
      <div role="status" aria-label={zh ? '建议生成' : 'Advice generation'} className="flex shrink-0 items-center gap-1.5 px-0.5 text-xs text-muted-foreground">
        {updating ? <>
          <span className="text-info">{zh ? '正在更新' : 'Updating'}</span>
          <span className="cm-advice-progress relative ml-1 h-0.5 flex-1 overflow-hidden rounded bg-info/15" />
        </> : refreshError ? <>
          <TriangleAlertIcon className="size-3 text-destructive" />
          <span className="text-destructive">{zh ? (time ? `更新未完成，以下为 ${time} 的建议` : '更新未完成') : (time ? `Update failed. Showing advice from ${time}` : 'Update failed')}</span>
          <Button className="ml-auto" size="xs" variant="ghost" onClick={onRetry}><RefreshCwIcon />{zh ? '重试' : 'Retry'}</Button>
        </> : current && <time className="inline-flex items-center gap-1 tabular-nums" dateTime={current.recordedAt}
          title={zh ? `第 ${current.revision} 版` : `v${current.revision}`}>
          <ClockIcon aria-hidden="true" className="size-3.5" />{zh ? '建议更新' : 'Advice updated'} {time}
        </time>}
      </div>
      {newDocument && <div className="flex shrink-0 items-center gap-2 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12.5px] text-warning">
        <FileTextIcon className="size-3.5 shrink-0" />
        <span><b>{zh ? '有新资料' : 'New document'}</b> · {newDocument.title} {zh ? `第 ${newDocument.version} 版待核验` : `v${newDocument.version} pending`}</span>
        <Button className="ml-auto shrink-0 text-warning" size="xs" variant="link" onClick={newDocument.verify}>{zh ? '去核验' : 'Verify'}</Button>
      </div>}
      {general && <>
        <AdviceCard title={zh ? '当前判断' : 'Current assessment'} update={current.updatedSections?.includes('judgment') ? changed : undefined}>
          <p className="leading-[1.7]">{general.judgment}</p>
        </AdviceCard>
        {(['questions', 'missing'] as const).map(kind => <AdviceCard key={kind}
          title={kind === 'questions' ? (zh ? '建议补问' : 'Follow-up questions') : (zh ? '缺失信息' : 'Missing information')}
          update={current.updatedSections?.includes(kind) ? changed : undefined}>
          <ul className="list-disc pl-3 text-[13.5px] leading-[1.55] marker:text-muted-foreground">
            {general[kind].map(item => <li className="py-[3px]" key={item}>{item}</li>)}
          </ul>
        </AdviceCard>)}
      </>}
      {reports}
      {active && <div className="flex shrink-0 items-center gap-1.5 px-0.5 pt-1.5 text-[12.5px]">
        <BookOpenIcon className="size-3.5" /><b className="font-semibold">{zh ? active.titleZh : active.titleEn}</b>
        <span className="text-muted-foreground">· {(active.bindingSource === 'specialist-visit')
          ? (zh ? '按号别启用' : 'By registration') : (zh ? '手动启用' : 'Manual')}</span>
        <Button className="ml-auto" variant="ghost" size="xs" aria-expanded={change} onClick={() => setChange(!change)}>{zh ? '更换' : 'Change'}</Button>
      </div>}
      {!active && !primary && eligible.length > 0 && <Button variant="outline" size="xs" aria-expanded={change} onClick={() => setChange(!change)}>
        {zh ? '选择专病包' : 'Choose pack'}
      </Button>}
      {active?.outpatientSelection?.actions.includes('disable') && change && <Button variant="outline" size="xs" disabled={toggle.isPending} data-agent-confirm={zh ? '停用' : 'Disable'}
        onClick={() => { void togglePack(active, false).catch(() => {}) }}>
        {zh ? '停用' : 'Disable'}
      </Button>}
      {choices.map(entry => <div key={entry.packId} className="group flex shrink-0 items-center gap-2 rounded-lg border border-dashed bg-card px-3 py-2 text-[13px] text-muted-foreground">
        <BookOpenIcon className="size-3.5 shrink-0" />
        <span title={recommendation?.packId === entry.packId
          ? [entry.packId + '@' + entry.version, 'v' + recommendation.factVersion, recommendation.quote].filter(Boolean).join(' · ') : entry.version}>
          {zh ? '可启用：' + entry.titleZh : 'Available: ' + entry.titleEn}
        </span>
        <Button className="ml-auto" size="xs" variant="outline" disabled={toggle.isPending}
          data-agent-confirm={zh ? '启用' : 'Enable'}
          onClick={() => { void togglePack(entry, true).catch(() => {}) }}>{zh ? '启用' : 'Enable'}</Button>
        {!change && entry.outpatientSelection?.actions.includes('ignore') && <Button className="px-1 opacity-0 group-hover:opacity-100 focus:opacity-100" size="xs" variant="ghost"
          data-agent-confirm={zh ? '本次忽略' : 'Ignore this time'} disabled={toggle.isPending}
          aria-label={zh ? '本次忽略' : 'Ignore this time'} title={zh ? '本次忽略' : 'Ignore this time'}
          onClick={() => { void togglePack(entry, false).catch(() => {}) }}><XIcon /></Button>}
      </div>)}
      {matching && (['differential', 'investigation', 'management'] as const).map(kind => {
        const items = current.candidates?.filter(item => item.kind === kind && !current.ignoredCandidateSources?.includes(item.source))
        if (!items?.length) return null
        const update = current.updatedSections?.includes(kind)
          ? revisions[1]?.candidates?.some(item => item.kind === kind) ? changed : (zh ? '新增' : 'New')
          : undefined
        return <AdviceCard key={kind} title={headings[kind]} update={update}>
          <Candidates key={caseId} items={items} zh={zh} detail={detail}
            catalog={{ laboratory: labs.data?.items, examinations: exams.data }} citation={item => adviceCitation(active, item, zh)}
            disabled={updating || refreshError || toggle.isPending} />
        </AdviceCard>
      })}
      {(toggle.isError || packs.isError) && <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
        {toggle.error?.message || packs.error?.message || (zh ? '专病包更新失败' : 'Pack update failed')}
        <Button size="xs" variant="outline" disabled={packs.isFetching} onClick={() => {
          toggle.reset()
          void packs.refetch()
        }}>{zh ? '刷新专病包' : 'Refresh packs'}</Button>
      </div>}
    </div>
    <div className="shrink-0 border-t px-3 py-2">
      <Button variant="ghost" size="sm" className="w-full justify-between text-[13px] text-info" disabled={!current}
        onClick={() => {
          rail?.openRail('chat')
          if (current) setAskFailed(!askAdvice(caseId, current))
        }}>
        {zh ? '为什么这样建议' : 'Why this advice?'}<ChevronRightIcon aria-hidden="true" />
      </Button>
      {askFailed && <p role="status" className="text-xs text-warning">{zh ? '当前助手会话不可用' : 'Assistant unavailable'}</p>}
    </div>
  </div>
}
