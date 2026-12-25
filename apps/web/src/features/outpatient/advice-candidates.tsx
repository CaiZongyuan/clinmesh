import {
  adviceInvestigationRow,
  type OutpatientAdviceCandidate,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type { CaseLaboratoryCatalogSearch, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { BookOpenIcon, CheckIcon, XIcon } from 'lucide-react'
import { useState } from 'react'
import { filterSafeAgentDrafts } from '../clinical-proposal/index.ts'
import { indicationLabel } from '../../shell/laboratory-indication.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { adviceCitation } from './advice-citation.ts'
import {
  isInvestigationOptionAdded,
  type AdviceOverviewCandidateAnnotation,
} from './outpatient-advice-overview-model.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { useExaminationServices, useLaboratoryReferences } from './outpatient-reference-queries.ts'
import { SourceLink } from './source-window.tsx'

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
    groupKind: 'investigation-batch',
    investigationKind,
    action: 'patch',
    operations: items.map(({ value }) => ({ kind: 'upsert-row', fieldPath: 'investigation.items', rowId: value.rowId, value })),
  })))
}

function CompleteInvestigation({ item, zh, disabled, catalog, choose }: {
  catalog: InvestigationCatalog
  item: OutpatientAdviceCandidate
  zh: boolean
  disabled: boolean
  choose: (value: Choice) => void
}) {
  const controller = useOutpatientChangeset()?.controller
  const [failed, setFailed] = useState(false)
  if (!controller || !item.options) return null
  const { optionId, indicationCode } = item
  const option = item.options.find(choice => choice.optionId === optionId)
  const row = adviceInvestigationRow(item)
  const project = zh ? '选择项目' : 'Select item'
  const indication = zh ? '选择检验指征' : 'Select indication'
  return (
    <div className="mt-1.5 grid gap-1.5 rounded-md border border-border/80 bg-muted/40 p-2">
      <WorkspaceSelect
        wrapLabels
        id={item.rowId + '-option'}
        ariaLabel={project}
        placeholder={project}
        disabled={disabled}
        items={item.options.map(choice => {
          const lab = choice.kind === 'laboratory' ? catalog.laboratory?.find(entry => entry.id === choice.catalogItemId) : undefined
          const exam = choice.kind === 'examination' ? catalog.examinations?.items.find(entry => entry.service.id === choice.serviceId)?.service : undefined
          const name = exam?.name ?? (zh ? lab?.nameZh : lab?.nameEn) ?? item.label
          const price = (exam ?? lab)?.outpatientBilling?.priceFen
          const amount = price === undefined ? undefined : formatFen(price, zh ? 'zh-CN' : 'en-US')
          return { value: choice.optionId, label: [name, amount].filter(Boolean).join(' · ') }
        })}
        value={optionId ?? null}
        onValueChange={value => {
          const picked = item.options?.find(choice => choice.optionId === value)
          const defaultIndication = picked?.kind === 'laboratory'
            && picked.allowedIndicationCodes.includes('clinical-evaluation')
            ? 'clinical-evaluation'
            : undefined
          choose({ optionId: value ?? undefined, indicationCode: defaultIndication })
        }}
      />
      {option?.kind === 'laboratory' ? (
        <WorkspaceSelect
          id={item.rowId + '-indication'}
          ariaLabel={indication}
          placeholder={indication}
          disabled={disabled}
          items={option.allowedIndicationCodes.map(value => ({
            value,
            label: indicationLabel(value, getWorkspaceMessages(zh ? 'zh-CN' : 'en-US')),
          }))}
          value={indicationCode ?? null}
          onValueChange={value => choose({ optionId, indicationCode: value ?? undefined })}
        />
      ) : null}
      <div className="flex items-center justify-between gap-2">
        {!row ? <span className="text-xs text-warning">{option ? indication : project}</span> : <span />}
        <Button
          agentResponsibility
          size="xs"
          variant="outline"
          disabled={disabled || !row}
          onClick={() => {
            if (!row) return
            setFailed(false)
            void addInvestigations(controller, [row]).catch(() => setFailed(true))
          }}
        >
          {zh ? '加入' : 'Add'}
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          {zh ? '加入失败，请核对当前申请' : 'Unable to add. Check current orders.'}
        </p>
      ) : null}
    </div>
  )
}

function candidateState(item: OutpatientAdviceCandidate, detail: DoctorCaseDetail | undefined, controller?: Controller) {
  const group = controller?.changeset?.groups.find(entry => entry.groupId === item.groupId)
  const draft = group?.agentDrafts.find(entry => entry.draftId === item.draftId)
  const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, controller?.changeset)
  const added = ordered || manuallyAdded || Boolean(item.draftId && (Object.values(group?.fieldOrigins ?? {}).some(origin => origin.draftId === item.draftId)
    || (item.rowId && Array.isArray(group?.payload.items) && group.payload.items.some(row => row?.rowId === item.rowId))))
  const blocked = Boolean(draft && (draft.stale || draft.committedRow || draft.precheck.status === 'blocked'
    || !group || !filterSafeAgentDrafts(group.groupKind, [draft]).length))
  const eligible = Boolean(!added && group?.status === 'draft' && draft && !blocked)
  return { item, added, ordered, draft, group, eligible }
}

function Candidate({ item, group, draft, eligible, added, ordered, controller, zh, pending, citation, catalog, choose, annotation }:
  ReturnType<typeof candidateState> & {
    controller: Controller | undefined
    catalog: InvestigationCatalog
    citation: string
    zh: boolean
    pending: boolean
    choose: (value: Choice) => void
    annotation?: AdviceOverviewCandidateAnnotation | undefined
  }) {
  if (group && item.draftId && !draft && !added) return null
  const action = draft?.value === 'refuted' ? (zh ? '标为已排除' : 'Rule out') : (zh ? '加入' : 'Add')
  return (
    <article className="group py-2 first:pt-0.5 last:pb-0">
      <div className="flex items-baseline gap-2 text-[13px] leading-[1.55]">
        <span className="font-medium text-foreground">{item.label}</span>
        {added ? (
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-success">
            <CheckIcon aria-hidden="true" className="size-3" />
            {ordered ? (zh ? '已开立' : 'Ordered') : (zh ? '已加入' : 'Added')}
          </span>
        ) : controller && group && draft && eligible ? (
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <Button
              agentResponsibility
              className="h-6 border-info/35 bg-info/10 px-2 text-xs text-info hover:bg-info/15 hover:text-info"
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => controller.adoptMutation.mutate({ scope: 'entry', groupId: group.groupId, draftId: draft.draftId })}
            >
              {action}
            </Button>
            <Button
              agentResponsibility
              size="xs"
              variant="ghost"
              className="px-1 text-muted-foreground opacity-70 hover:opacity-100 focus:opacity-100"
              disabled={pending}
              aria-label={zh ? '本次忽略' : 'Ignore this time'}
              title={zh ? '本次忽略' : 'Ignore this time'}
              onClick={() => controller.dismissDraft(group.groupId, draft.draftId)}
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
        ) : null}
      </div>
      {item.draftId && !added && !eligible ? (
        <span className="mt-0.5 inline-block text-xs text-warning">
          {draft?.stale ? (zh ? '资料已变化' : 'Outdated') : (zh ? '待核对申请' : 'Review required')}
        </span>
      ) : null}
      {controller && item.options && !item.draftId && !added ? (
        <CompleteInvestigation catalog={catalog} choose={choose} item={item} zh={zh} disabled={Boolean(pending)} />
      ) : null}
      {annotation?.rationale ? (
        <p className="mt-1 mb-0 text-xs break-words text-muted-foreground" data-testid="candidate-rationale">
          <strong className="text-foreground">{zh ? '支持依据：' : 'Rationale: '}</strong>
          {annotation.rationale}
        </p>
      ) : null}
      {annotation?.missingEvidence ? (
        <p className="mt-0.5 mb-0 text-xs break-words text-warning" data-testid="candidate-missing-evidence">
          <strong>{zh ? '缺乏证据：' : 'Missing evidence: '}</strong>
          {annotation.missingEvidence}
        </p>
      ) : null}
      <div className="mt-1 flex items-baseline gap-1 text-xs text-muted-foreground">
        <BookOpenIcon aria-hidden="true" className="size-3 shrink-0" />
        <SourceLink zh={zh} title={zh ? '建议依据' : 'Advice source'} label={citation}>
          <p data-source={item.source}>{citation}</p>
          {item.quote ? <blockquote className="border-l-2 pl-2">{item.quote}</blockquote> : null}
        </SourceLink>
      </div>
    </article>
  )
}

export function AdviceCandidatesList({
  caseId,
  pack,
  items,
  zh,
  disabled,
  detail,
  annotations,
}: {
  readonly caseId: string
  readonly pack: { readonly titleZh: string; readonly titleEn: string; readonly version: string }
  readonly items: readonly OutpatientAdviceCandidate[]
  readonly zh: boolean
  readonly disabled: boolean
  readonly detail: DoctorCaseDetail | undefined
  readonly annotations?: Readonly<Record<string, AdviceOverviewCandidateAnnotation>> | undefined
}): React.JSX.Element {
  const labIds = items.flatMap(item => item.draftId ? [] : item.options?.flatMap(option =>
    option.kind === 'laboratory' ? [option.catalogItemId] : []) ?? [])
  const labs = useLaboratoryReferences(caseId, [...new Set(labIds)].sort(), labIds.length > 0)
  const needsExams = items.some(item => !item.draftId && item.options?.some(option => option.kind === 'examination'))
  const exams = useExaminationServices(caseId, needsExams)

  const context = useOutpatientChangeset()
  const controller = context?.clinicalProposalEnabled ? context.controller : undefined
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [failed, setFailed] = useState(false)
  const states = items.map(item => {
    const key = `${item.source}:${item.draftId ?? item.rowId ?? item.label}`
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
  const catalog: InvestigationCatalog = { laboratory: labs.data?.items, examinations: exams.data }
  return (
    <div className="divide-y divide-border/60">
      {controller && rows.length > 1 ? (
        <div className="pb-2">
          <Button
            agentResponsibility
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setFailed(false)
              void addInvestigations(controller, rows).catch(() => setFailed(true))
            }}
          >
            {zh ? '全部加入' : 'Add all'} {rows.length}
          </Button>
        </div>
      ) : null}
      {failed ? <p role="alert" className="pb-1 text-xs text-destructive">{zh ? '加入失败，请核对当前申请' : 'Check current orders'}</p> : null}
      {controller && Array.from(groups, ([groupId, ids]) => ids.size > 1 ? (
        <div className="pb-2" key={groupId}>
          <Button
            agentResponsibility
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => controller.adoptMutation.mutate({ scope: 'section', groupId, draftIds: [...ids] })}
          >
            {zh ? '全部加入' : 'Add all'} {ids.size}
          </Button>
        </div>
      ) : null)}
      {states.map(({ key, ...state }) => (
        <Candidate
          key={key}
          {...state}
          annotation={annotations?.[state.item.id]}
          controller={controller}
          choose={value => setChoices(previous => ({ ...previous, [key]: value }))}
          zh={zh}
          pending={Boolean(pending)}
          catalog={catalog}
          citation={adviceCitation(pack, state.item, zh)}
        />
      ))}
    </div>
  )
}
