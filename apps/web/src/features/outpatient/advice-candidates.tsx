import {
  adviceInvestigationRow,
  type OutpatientAdviceCandidate,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type { CaseLaboratoryCatalogSearch, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { XIcon } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { filterSafeAgentDrafts } from '../clinical-proposal/index.ts'
import { indicationLabel } from '../../shell/laboratory-indication.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { adviceCitation } from './advice-citation.ts'
import { ADVICE_ADD_BUTTON_CLASS, ADVICE_LINK_BUTTON_CLASS, AdviceDone, AdviceEvidence, AdviceItem } from './advice-row.tsx'
import type { AdviceDraftCardItem } from './outpatient-advice-drafts-model.ts'
import {
  isDiagnosisAlreadySigned,
  isInvestigationOptionAdded,
  type AdviceOverviewCandidateAnnotation,
  type AdviceRuleOutGap,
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

function AddInvestigationButton({ row, controller, disabled, zh, onFailed }: {
  readonly row: InvestigationRow | undefined
  readonly controller: Controller
  readonly disabled: boolean
  readonly zh: boolean
  readonly onFailed: (failed: boolean) => void
}) {
  return (
    <Button
      agentResponsibility
      className={ADVICE_ADD_BUTTON_CLASS}
      disabled={disabled || !row}
      onClick={() => {
        if (!row) return
        onFailed(false)
        void addInvestigations(controller, [row]).catch(() => onFailed(true))
      }}
      size="xs"
      variant="outline"
    >
      {zh ? '加入' : 'Add'}
    </Button>
  )
}

function InvestigationPicker({ item, zh, disabled, catalog, choose, children }: {
  readonly catalog: InvestigationCatalog
  readonly item: OutpatientAdviceCandidate
  readonly zh: boolean
  readonly disabled: boolean
  readonly choose: (value: Choice) => void
  readonly children: ReactNode
}) {
  const { optionId, indicationCode, options = [] } = item
  const option = options.find(choice => choice.optionId === optionId)
  const project = zh ? '选择项目' : 'Select item'
  const indication = zh ? '选择检验指征' : 'Select indication'
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
      <div className="min-w-0 flex-1">
        <WorkspaceSelect
          wrapLabels
          id={item.rowId + '-option'}
          ariaLabel={project}
          placeholder={options.length > 1 ? (zh ? `${project}（${options.length} 个可选）` : `${project} (${options.length})`) : project}
          disabled={disabled}
          items={options.map(choice => {
            const lab = choice.kind === 'laboratory' ? catalog.laboratory?.find(entry => entry.id === choice.catalogItemId) : undefined
            const exam = choice.kind === 'examination' ? catalog.examinations?.items.find(entry => entry.service.id === choice.serviceId)?.service : undefined
            const name = exam?.name ?? (zh ? lab?.nameZh : lab?.nameEn) ?? item.label
            const price = (exam ?? lab)?.outpatientBilling?.priceFen
            const amount = price === undefined ? undefined : formatFen(price, zh ? 'zh-CN' : 'en-US')
            return { value: choice.optionId, label: [name, amount].filter(Boolean).join(' · ') }
          })}
          value={optionId ?? null}
          onValueChange={value => {
            const picked = options.find(choice => choice.optionId === value)
            const defaultIndication = picked?.kind === 'laboratory'
              && picked.allowedIndicationCodes.includes('clinical-evaluation')
              ? 'clinical-evaluation'
              : undefined
            choose({ optionId: value ?? undefined, indicationCode: defaultIndication })
          }}
        />
      </div>
      {children}
      {option?.kind === 'laboratory' ? (
        <div className="min-w-0 basis-full">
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
        </div>
      ) : null}
    </div>
  )
}

function candidateState(item: OutpatientAdviceCandidate, detail: DoctorCaseDetail | undefined, controller?: Controller) {
  const group = controller?.changeset?.groups.find(entry => entry.groupId === item.groupId)
  const draft = group?.agentDrafts.find(entry => entry.draftId === item.draftId)
  const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, controller?.changeset)
  const adopted = Boolean(item.draftId && (Object.values(group?.fieldOrigins ?? {}).some(origin => origin.draftId === item.draftId)
    || (item.rowId && Array.isArray(group?.payload.items) && group.payload.items.some(row => row?.rowId === item.rowId))))
  const added = ordered || manuallyAdded || adopted
  const blocked = Boolean(draft && (draft.stale || draft.committedRow || draft.precheck.status === 'blocked'
    || !group || !filterSafeAgentDrafts(group.groupKind, [draft]).length))
  const eligible = Boolean(!added && group?.status === 'draft' && draft && !blocked)
  // 已签的诊断、已开的检查由对应的事实行显示，这里不再重复。
  const signed = ordered || (adopted ? !manuallyAdded && group?.status !== 'draft' : isDiagnosisAlreadySigned(item, detail, controller?.changeset))
  return { item, added, signed, draft, group, eligible }
}

/** 找出候选对应的草稿行，避免同一建议在一行里出现两次。 */
export function matchCandidateDraft(
  candidate: OutpatientAdviceCandidate,
  items: readonly AdviceDraftCardItem[],
  changeset: Controller['changeset'] | undefined,
): AdviceDraftCardItem | undefined {
  const pending = candidate.draftId ? items.find(item => item.draftId === candidate.draftId) : undefined
  if (pending) return pending
  const originPaths = candidate.draftId
    ? (changeset?.groups ?? []).flatMap(group => Object.entries(group.fieldOrigins ?? {}))
        .flatMap(([path, origin]) => origin.draftId === candidate.draftId ? [path] : [])
    : []
  return items.find(item => {
    if (item.status !== 'adopted' || !item.rowId) return false
    const row = item.undoInfo?.rowSnapshot
    return item.rowId === candidate.rowId
      || originPaths.some(path => path.includes(`[${item.rowId}]`))
      || Boolean(candidate.options?.some(option => option.kind === 'laboratory'
        ? row?.catalogItemId === option.catalogItemId
        : row?.serviceId === option.serviceId))
  })
}

function Candidate({ item, group, draft, eligible, added, signed, controller, zh, pending, citation, catalog, choose, annotation, draftItem, onUndo, onLocate }:
  ReturnType<typeof candidateState> & {
    controller: Controller | undefined
    catalog: InvestigationCatalog
    citation: string
    zh: boolean
    pending: boolean
    choose: (value: Choice) => void
    annotation?: AdviceOverviewCandidateAnnotation | undefined
    draftItem?: AdviceDraftCardItem | undefined
    onUndo?: ((item: AdviceDraftCardItem) => void) | undefined
    onLocate?: ((item: AdviceDraftCardItem) => void) | undefined
  }) {
  const [failed, setFailed] = useState(false)
  if (signed || (group && item.draftId && !draft && !added)) return null
  const action = draft?.value === 'refuted' ? (zh ? '标为已排除' : 'Rule out') : (zh ? '加入' : 'Add')
  const canComplete = Boolean(controller && item.options && !item.draftId && !added)
  const row = adviceInvestigationRow(item)
  const direct = canComplete && item.options?.length === 1 && row?.kind === 'examination'
  const addButton = controller && canComplete
    ? <AddInvestigationButton controller={controller} disabled={pending} onFailed={setFailed} row={row} zh={zh} />
    : null
  const price = draftItem?.referencePriceText
  const hasEvidence = Boolean(annotation?.rationale || annotation?.missingEvidence)
  // 有依据文字时出处跟在依据后，否则跟在名称后，不单占一行。
  const source = (
    <SourceLink
      zh={zh}
      title={zh ? '建议依据' : 'Advice source'}
      label={<>{zh ? '出处' : 'Source'}<span className="sr-only">{`${zh ? '：' : ': '}${citation}`}</span></>}
    >
      <p data-source={item.source}>{citation}</p>
      {item.quote ? <blockquote className="border-l-2 pl-2">{item.quote}</blockquote> : null}
    </SourceLink>
  )
  return (
    <AdviceItem
      aside={added ? (
        <>
          {draftItem?.undoInfo && onUndo ? (
            <Button
              agentResponsibility
              className="h-6 px-1.5 text-xs text-muted-foreground"
              data-testid={`draft-undo-btn-${draftItem.id}`}
              disabled={pending}
              onClick={() => onUndo(draftItem)}
              size="xs"
              variant="ghost"
            >
              {zh ? '撤销' : 'Undo'}
            </Button>
          ) : null}
          <AdviceDone>{zh ? '待签' : 'To sign'}</AdviceDone>
        </>
      ) : controller && group && draft && eligible ? (
        <>
          <Button
            agentResponsibility
            aria-label={zh ? '本次忽略' : 'Ignore this time'}
            className="px-1 text-muted-foreground"
            disabled={pending}
            onClick={() => controller.dismissDraft(group.groupId, draft.draftId)}
            size="xs"
            title={zh ? '本次忽略' : 'Ignore this time'}
            variant="ghost"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            agentResponsibility
            className={ADVICE_ADD_BUTTON_CLASS}
            disabled={pending}
            onClick={() => controller.adoptMutation.mutate({ scope: 'entry', groupId: group.groupId, draftId: draft.draftId })}
            size="xs"
            variant="outline"
          >
            {action}
          </Button>
        </>
      ) : item.draftId ? (
        <span className="text-warning">
          {draft?.stale ? (zh ? '资料已变化' : 'Outdated') : (zh ? '待核对申请' : 'Review required')}
        </span>
      ) : direct ? addButton : undefined}
      title={hasEvidence ? item.label : <><span>{item.label}</span> {source}</>}
    >
      {canComplete && !direct ? (
        <InvestigationPicker catalog={catalog} choose={choose} disabled={pending} item={item} zh={zh}>{addButton}</InvestigationPicker>
      ) : null}
      {failed ? <p role="alert" className="m-0 text-destructive">{zh ? '加入失败，请核对当前申请' : 'Unable to add. Check current orders.'}</p> : null}
      {draft?.stale && !added ? <p className="m-0 text-warning">{zh ? '依据已变化，请刷新后再加入。' : 'The evidence changed. Refresh before adding.'}</p> : null}
      {draftItem?.trackConflictText ? <p className="m-0 text-warning">{draftItem.trackConflictText}</p> : null}
      {draftItem?.catalogUnavailableHint ? (
        <p className="m-0 text-warning">
          {draftItem.catalogUnavailableHint}
          {onLocate ? <Button className={ADVICE_LINK_BUTTON_CLASS} onClick={() => onLocate(draftItem)} size="xs" variant="link">{zh ? '去目录手动选' : 'Pick in catalog'}</Button> : null}
        </p>
      ) : null}
      <AdviceEvidence
        missingEvidence={annotation?.missingEvidence}
        rationale={annotation?.rationale}
        testIdPrefix="candidate"
        zh={zh}
      />
      {price || hasEvidence ? (
        <div className="flex flex-wrap items-center gap-x-2">
          {price ? <span className="tabular-nums">{price}</span> : null}
          {hasEvidence ? source : null}
        </div>
      ) : null}
    </AdviceItem>
  )
}

export function AdviceCandidatesList({
  caseId,
  pack,
  items,
  gaps = [],
  zh,
  disabled,
  detail,
  annotations,
  draftItems = [],
  addAllSlot,
  onUndo,
  onLocate,
  onOpenInvestigations,
}: {
  readonly caseId: string
  readonly pack: { readonly titleZh: string; readonly titleEn: string; readonly version: string }
  readonly items: readonly OutpatientAdviceCandidate[]
  /** 排危清单仍缺的项目；与尚未开立的候选重复时只显示候选。 */
  readonly gaps?: readonly AdviceRuleOutGap[] | undefined
  readonly zh: boolean
  readonly disabled: boolean
  readonly detail: DoctorCaseDetail | undefined
  readonly annotations?: Readonly<Record<string, AdviceOverviewCandidateAnnotation>> | undefined
  readonly draftItems?: readonly AdviceDraftCardItem[] | undefined
  /** “全部加入”放在行标题右侧。 */
  readonly addAllSlot?: HTMLElement | null | undefined
  readonly onUndo?: ((item: AdviceDraftCardItem) => void) | undefined
  readonly onLocate?: ((item: AdviceDraftCardItem) => void) | undefined
  readonly onOpenInvestigations?: (() => void) | undefined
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
    // 只有一个功能检查时没有可选项，不要求医生再选一次。
    const only = item.options?.length === 1 && item.options[0]?.kind === 'examination' ? { optionId: item.options[0].optionId } : undefined
    return { ...candidateState({ ...item, ...only, ...choices[key] }, detail, controller), key }
  })
  const pending = Boolean(disabled || controller?.adoptMutation.isPending || controller?.dismissMutation.isPending || controller?.editMutation.isPending)
  const openOptionIds = new Set(states.flatMap(({ item, added }) => added ? [] : item.options?.map(option =>
    option.kind === 'laboratory' ? option.catalogItemId : option.serviceId) ?? []))
  const gapRows = gaps.flatMap(gap => {
    if (gap.catalogItemId && openOptionIds.has(gap.catalogItemId)) return []
    const row: InvestigationRow | undefined = gap.laboratory
      ? { kind: 'laboratory', value: { rowId: `gap-${gap.id}`.slice(0, 64), ...gap.laboratory } }
      : undefined
    return [{ gap, row }]
  })
  const groups = new Map<string, Set<string>>()
  const rows: InvestigationRow[] = gapRows.flatMap(({ row }) => row ? [row] : [])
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
  // “全部加入”覆盖本行所有可加入的检查草稿，包括助手对话里起草的。
  for (const item of addAllSlot === undefined ? [] : draftItems) {
    if (item.status === 'pending' && item.canAdopt && item.draftId) {
      groups.set(item.groupId, (groups.get(item.groupId) ?? new Set<string>()).add(item.draftId))
    }
  }
  const catalog: InvestigationCatalog = { laboratory: labs.data?.items, examinations: exams.data }
  const addAll = controller ? (
    <>
      {rows.length > 1 ? (
        <Button
          agentResponsibility
          className={ADVICE_ADD_BUTTON_CLASS}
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
      ) : null}
      {Array.from(groups, ([groupId, ids]) => ids.size > 1 ? (
        <Button
          agentResponsibility
          className={ADVICE_ADD_BUTTON_CLASS}
          key={groupId}
          size="xs"
          variant="outline"
          disabled={pending}
          onClick={() => controller.adoptMutation.mutate({ scope: 'section', groupId, draftIds: [...ids] })}
        >
          {zh ? '全部加入' : 'Add all'} {ids.size}
        </Button>
      ) : null)}
    </>
  ) : null
  return (
    <>
      {addAllSlot ? createPortal(addAll, addAllSlot) : null}
      {failed ? <p role="alert" className="m-0 pb-1 text-xs text-destructive">{zh ? '加入失败，请核对当前申请' : 'Check current orders'}</p> : null}
      {gapRows.map(({ gap, row }) => (
        <AdviceItem
          aside={controller && row ? (
            <AddInvestigationButton controller={controller} disabled={pending} onFailed={setFailed} row={row} zh={zh} />
          ) : onOpenInvestigations ? (
            <Button className={ADVICE_LINK_BUTTON_CLASS} onClick={onOpenInvestigations} size="xs" variant="link">
              {zh ? '去检验页' : 'Open orders'}
            </Button>
          ) : undefined}
          key={gap.id}
          testId={`advice-rule-out-gap-${gap.id}`}
          title={gap.state === 'repeat' ? (zh ? `复查${gap.label}` : `Repeat ${gap.label}`) : gap.label}
        >
          {gap.note}
        </AdviceItem>
      ))}
      {states.map(({ key, ...state }) => (
        <Candidate
          key={key}
          {...state}
          annotation={annotations?.[state.item.id]}
          controller={controller}
          choose={value => setChoices(previous => ({ ...previous, [key]: value }))}
          zh={zh}
          pending={pending}
          catalog={catalog}
          citation={adviceCitation(pack, state.item, zh)}
          draftItem={matchCandidateDraft(state.item, draftItems, controller?.changeset)}
          onLocate={onLocate}
          onUndo={onUndo}
        />
      ))}
    </>
  )
}
