import { AdviceReview } from './advice-review.tsx'
import { ChestPainAdvice, chestPainReviewState } from './chest-pain-advice.tsx'
import { SourceLink } from './source-window.tsx'
import { useQuery } from '@tanstack/react-query'
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import type { ClinicalPromptCard, ChestPainAssessment, OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DoctorCaseSection } from '@clinmesh/contracts/doctor-history'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { useEffect, useRef, useState } from 'react'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { findOpenDraftGroup } from '../clinical-proposal/index.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { labDraftEdit, parseAdoptedLabItems } from './laboratory-draft.ts'
import { packSuggestionRows } from './pack-suggestion-model.ts'
import { Button } from '@clinmesh/ui/components/button'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { clinicalFactLedgerQueryOptions, useClinicalPrompts } from '../cds/index.ts'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'

type Turns = NonNullable<DoctorCaseDetail['consultation']>['turns']

function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => setVisible(true), delayMs)
    return () => window.clearTimeout(timer)
  }, [active, delayMs])
  return active && visible
}

function currentCards(query: ReturnType<typeof useClinicalPrompts>, caseId: string): ClinicalPromptCard[] {
  if (!query.isSuccess || query.data.subjectKind !== 'outpatient' || query.data.subjectId !== caseId) return []
  return query.data.cards.filter(card => !card.stale && card.status === 'active' && !card.dismissal && card.knowledgeStatus !== 'retired')
}

function caseEvidence(card: ClinicalPromptCard, facts: ClinicalFact[] | undefined) {
  if (!card.basedOnFactVersions.length) return card.factSummaryZh
  const descriptions = []
  for (const ref of card.basedOnFactVersions) {
    const fact = facts?.find(item => item.factId === ref.factId && item.provenance.recordType === ref.recordType
      && item.provenance.recordId === ref.recordId && item.provenance.recordVersion === ref.recordVersion
      && (!ref.itemCode || ref.itemCode === item.itemCode.code))
    if (!fact?.eligibleForScoringAndRedLine || fact.relation.supersededByFactId || fact.isExpiredAtAsOf || fact.requiresRecheckPrompt) return null
    descriptions.push(`${fact.itemCode.display} · ${fact.value.rawText} · v${ref.recordVersion}`)
  }
  return card.factSummaryZh || descriptions.join('；')
}

// 清单与指南分别下发。仅关联同一快照、同一个事实版本及同一项目的条款。
function supportsOrder(claim: ClinicalPromptCard, checklist: ClinicalPromptCard, codes: readonly string[]) {
  return claim.category === 'guideline-advice' && claim.source.citation && claim.timing === checklist.timing
    && claim.packId && claim.packId === checklist.packId && claim.packVersion && claim.packVersion === checklist.packVersion
    && claim.knowledgeSnapshotVersion && claim.knowledgeSnapshotVersion === checklist.knowledgeSnapshotVersion
    && claim.basedOnFactVersions.some(ref => checklist.basedOnFactVersions.some(other =>
      ref.factId === other.factId && ref.recordVersion === other.recordVersion))
    && claim.suggestions.some(item => item.actionKind === 'review-guideline' && item.itemCodes?.some(code => codes.includes(code)))
}

interface StableAdviceSnapshot {
  scopeKey: string
  basis: ChestPainAssessment | undefined
  adviceRevisions: OutpatientAdviceRevision[]
}

export function ClinicalAdvice({
  detail,
  catalog,
  caseId,
  patientId,
  locale,
  scope,
  revision,
  turns,
  appendHistory,
  history = '',
  onReviewAssessment,
  onReadReport,
  activeSection,
}: {
  onReadReport?: ((reportId: string) => void) | undefined
  onReviewAssessment?: (() => void) | undefined
  caseId: string
  detail?: DoctorCaseDetail
  catalog?: ClinicalCatalog | undefined
  patientId?: string
  locale: WorkspaceLocale
  scope: string
  revision: string
  history?: string
  appendHistory?: ((value: string) => void) | undefined
  turns: Turns
  activeSection?: DoctorCaseSection | undefined
}) {
  const zh = locale === 'zh-CN'
  const target = { kind: 'outpatient', caseId } as const
  const open = useClinicalPrompts(target, scope, { timing: 'encounter-open', includeDismissed: true }, { revision })
  const report = useClinicalPrompts(target, scope, { timing: 'report-arrived' }, { revision })
  const cards = new Map([...currentCards(open, caseId), ...currentCards(report, caseId)].map(card => [card.cardId, card]))
  const options = clinicalFactLedgerQueryOptions(scope, target)
  const ledgerQueryKey = [...options.queryKey, revision] as const
  const ledgerPrefix = JSON.stringify(options.queryKey)
  const ledger = useQuery({
    ...options,
    enabled: !!patientId && [...cards.values()].some(card => card.basedOnFactVersions.length > 0),
    queryKey: ledgerQueryKey,
    placeholderData: (previous, previousQuery) => (
      previousQuery !== undefined
      && JSON.stringify(previousQuery.queryKey.slice(0, -1)) === ledgerPrefix
        ? previous
        : undefined
    ),
  })
  const facts = ledger.isSuccess && ledger.data.subjectKind === 'outpatient'
    && ledger.data.subjectId === caseId && ledger.data.patientId === patientId ? ledger.data.facts : undefined
  const evidence = new Map([...cards.values()].map(card => [card, caseEvidence(card, facts)]))
  const changes = useOutpatientChangeset()
  const controller = changes?.clinicalProposalEnabled ? changes.controller : undefined
  const group = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'laboratory')
  const adopted = parseAdoptedLabItems(group?.payload.items)
  const [selected, select] = useState<string[]>([])
  const [failed, setFailed] = useState(false)
  const isRefreshing = open.isFetching || open.isPlaceholderData || report.isFetching || report.isPlaceholderData || ledger.isFetching
  const showUpdating = useDelayedFlag(isRefreshing, 300)

  const labs = [...cards.values()].flatMap(card => {
    if (!evidence.get(card)) return []
    return packSuggestionRows('laboratory', [card]).flatMap(row => {
      if (row.state !== 'pending' || row.value?.kind !== 'laboratory') return []
      const source = card.source.citation ? card : [...cards.values()].find(claim => evidence.get(claim) && supportsOrder(claim, card, row.itemCodes))
      if (!source) return []
      const draft = row.value
      const key = JSON.stringify([row.key, draft, evidence.get(card), card.basedOnFactVersions, source.basedOnFactVersions, source.source.citation])
      return [{ card: source, draft, key, label: row.label, added: adopted.some(item => item.catalogItemId === draft.catalogItemId) }]
    })
  })
  const checked = labs.filter(lab => selected.includes(lab.key) && !lab.added)
  const busy = controller?.editMutation.isPending || controller?.adoptMutation.isPending || controller?.dismissMutation.isPending
  const outdated = !isRefreshing && selected.length !== checked.length
  const add = async () => {
    if (!controller || busy || isRefreshing || !checked.length || outdated) return
    setFailed(false)
    try {
      await controller.enqueueEdit([labDraftEdit(checked.map(lab => lab.draft))], { expectedRev: controller.changeset?.rev ?? 0 })
      select([])
    } catch {
      setFailed(true)
    }
  }
  const expand = useFloatingConsultationStore(state => state.setExpanded)
  const answers = turns.filter(turn => turn.kind === 'text' && turn.speaker === 'patient' && turn.source !== 'persona-opening')
  const append = (turn: Turns[number]) => {
    if (!appendHistory) return null
    const text = zh ? `患者自述（问诊第 ${turn.sequence} 条）“${turn.messageText}”`
      : `Patient (turn ${turn.sequence}) “${turn.messageText}”`
    const next = [history, text].filter(Boolean).join('\n')
    const added = history.includes(text)
    return <Button agentResponsibility variant="link" size="xs" disabled={added || next.length > 5000} onClick={() => appendHistory(next)}>
      {added ? (zh ? '已追加' : 'Added') : (zh ? '追加到现病史' : 'Append to history')}
    </Button>
  }

  const selectionScope = JSON.stringify([scope, caseId, patientId, detail?.encounter.id])
  const stableRef = useRef<StableAdviceSnapshot>({ scopeKey: selectionScope, basis: undefined, adviceRevisions: [] })
  if (stableRef.current.scopeKey !== selectionScope) {
    stableRef.current = { scopeKey: selectionScope, basis: undefined, adviceRevisions: [] }
  }

  const liveBasis = open.isSuccess && open.data.subjectKind === 'outpatient'
    && open.data.subjectId === caseId ? open.data.chestPainAssessment : undefined
  const liveRevisions = liveBasis && open.data?.adviceHistory
    ? open.data.adviceHistory.filter(item =>
      item.patientId === patientId && item.encounterId === liveBasis.encounterId && item.sessionId === liveBasis.sessionId
      && item.packId === liveBasis.packId)
    : []

  if (open.isSuccess && open.data.subjectKind === 'outpatient' && open.data.subjectId === caseId) {
    if (!open.isPlaceholderData) {
      stableRef.current = { scopeKey: selectionScope, basis: liveBasis, adviceRevisions: liveRevisions }
    } else {
      // Preserve existing valid snapshot across same-encounter placeholder refreshes
      if (liveBasis && !stableRef.current.basis) stableRef.current.basis = liveBasis
      if (liveRevisions.length > 0 && stableRef.current.adviceRevisions.length === 0) {
        stableRef.current.adviceRevisions = liveRevisions
      }
    }
  }

  const basis = liveBasis ?? stableRef.current.basis
  const adviceRevisions = liveRevisions.length > 0
    ? liveRevisions
    : stableRef.current.adviceRevisions

  const validSpecialist = basis && detail && detail.patient.id === patientId && basis.patientId === patientId
    && detail.caseId === caseId && basis.encounterId === detail.encounter.id
  const complaintCorrected = validSpecialist
    ? chestPainReviewState(detail, turns, catalog, undefined, basis).corrected
    : false
  const hasVersionedAdvice = Boolean(validSpecialist && !complaintCorrected && adviceRevisions.length > 0)

  const specialist = validSpecialist
    ? <ChestPainAdvice
        key={`chest-pain-advice:${selectionScope}`}
        activeSection={activeSection}
        refreshing={isRefreshing}
        hasVersionedAdvice={hasVersionedAdvice}
        onReviewAssessment={onReviewAssessment}
        onReadReport={onReadReport}
        basis={basis}
        detail={detail}
        catalog={catalog}
        turns={turns}
      />
    : null

  return <div className="flex flex-col gap-3 p-3 text-sm wrap-anywhere" data-advice-rail-scope={caseId}>
    {hasVersionedAdvice && (
      <AdviceReview
        key={`advice-review:${selectionScope}`}
        caseId={caseId}
        revisions={adviceRevisions}
        updating={showUpdating}
        refreshError={open.isError}
        onRetry={() => { void open.refetch() }}
      />
    )}
    {specialist}
    {!specialist && <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">{zh ? '问诊依据' : 'Interview evidence'}</h3>
        <Button size="xs" variant="outline" onClick={() => expand(true)}>{zh ? '询问患者' : 'Ask patient'}</Button>
      </div>
      {answers.length > 0 && <SourceLink key={caseId} title={zh ? '问诊原话' : 'Original interview'} zh={zh}
        label={`${zh ? '问诊原话' : 'Original interview'} · ${answers.length}`}>
        {turns.map(turn => turn.kind === 'text' && <p key={turn.id} className="mt-2">
          <span className="block text-muted-foreground">{turn.speaker === 'patient' ? (zh ? '患者' : 'Patient') : (zh ? '医生' : 'Doctor')} · {formatClinicalDateTime(turn.recordedAt, locale)}</span>
          {turn.messageText}{turn.speaker === 'patient' && append(turn)}
        </p>)}
      </SourceLink>}
    </section>}
    {!hasVersionedAdvice && <div role="status" aria-label={zh ? '建议生成' : 'Advice generation'} className="text-xs text-muted-foreground">
      {open.isError || report.isError ? <>
        {zh ? '部分建议暂不可用' : 'Some advice is unavailable'}
        <Button type="button" size="xs" variant="ghost" onClick={() => {
          if (open.isError) void open.refetch()
          if (report.isError) void report.refetch()
        }}>{zh ? '重试' : 'Retry'}</Button>
      </> : isRefreshing ? (zh ? '正在核对最新证据…' : 'Checking current evidence…')
        : cards.size > 0 || specialist ? (zh ? '已完成' : 'Completed')
          : (zh ? '当前证据不足，请补充问诊或查阅报告。' : 'More history or results are needed.')}
    </div>}
    {!specialist && !open.isFetching && !report.isFetching && cards.size > 0 && !Array.from(cards.values()).some(card => evidence.get(card) && card.source.citation) &&
      <p className="text-xs text-muted-foreground">{zh ? '缺少病例依据或已核对的指南条款，暂无可用建议。' : 'No advice with verified case evidence and citations.'}</p>}
    {Array.from(cards.values(), card => {
      const cardBasis = evidence.get(card)
      const citation = cardBasis ? card.source.citation : undefined
      if (!citation) return null
      return <article className="space-y-2 rounded-lg border bg-card p-3" key={card.cardId}>
        <h3 className="font-semibold">{card.summary}</h3>
        <p>{zh ? '病例依据' : 'Evidence'} · {cardBasis}</p>
        {card.detail !== card.summary && <p>{card.detail}</p>}
        {card.trialDisclaimerZh && <p className="text-xs text-muted-foreground">{card.trialDisclaimerZh}</p>}
        <SourceLink key={JSON.stringify([caseId, citation])} title={zh ? '指南依据' : 'Guideline source'} zh={zh}
          label={`${citation.title} · ${citation.version} · ${zh ? '第' : 'p.'} ${citation.page} ${zh ? '页' : ''} ${citation.locator ?? ''}`}>
          <h3 className="font-medium">{citation.title} · {citation.version}</h3>
          <p>{citation.locator} · {zh ? '第' : 'p.'} {citation.page} {zh ? '页' : ''}</p>
          <blockquote className="mt-2 border-l-2 pl-2">{citation.quoteFragment}</blockquote>
        </SourceLink>
        {controller && labs.filter(lab => lab.card === card).map(lab => (
          <label key={lab.key} className="flex items-center gap-2">
            <Checkbox aria-label={lab.label} checked={lab.added || selected.includes(lab.key)}
              disabled={lab.added || busy || (!selected.includes(lab.key) && checked.some(item => item.draft.catalogItemId === lab.draft.catalogItemId))}
              onCheckedChange={next => select(previous => next ? [...previous, lab.key] : previous.filter(key => key !== lab.key))} />
            {lab.label}
            {lab.added && <span className="text-xs text-muted-foreground">{zh ? '已加入检验草稿' : 'In lab draft'}</span>}
          </label>
        ))}
      </article>
    })}
    {controller && selected.length > 0 && <div className="sticky bottom-0 space-y-1 border-t bg-card py-2">
      {outdated && <p role="status">{zh ? '依据或草稿已变化，请重新勾选。' : 'Evidence or draft changed. Review again.'}</p>}
      {failed && <p role="alert">{zh ? '未能加入，请核对最新草稿。' : 'Unable to add. Review current draft.'}</p>}
      <Button agentResponsibility size="sm" disabled={busy || isRefreshing || outdated || adopted.length + checked.length > 8} onClick={add}>
        {zh ? `加入检验草稿 · ${checked.length} 项` : `Add to lab draft · ${checked.length}`}
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => select([])}>{zh ? '清除勾选' : 'Clear'}</Button>
    </div>}
  </div>
}
