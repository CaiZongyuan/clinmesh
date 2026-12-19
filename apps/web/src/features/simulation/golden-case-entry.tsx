import type { z } from 'zod'
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  authoredCasePackPrepareResponseSchema, authoredCasePackSummarySchema,
  coronaryActiveRunSchema, coronarySelectionSchema, coronaryVersion,
  type CoronaryActiveRun, type CoronarySelection,
} from '@clinmesh/contracts/inpatient-pci-data'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckIcon, HeartPulseIcon, PlayIcon, RotateCcwIcon, SquareIcon } from 'lucide-react'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { apiGet, apiMutation, getRegistrationCatalog, newIdempotencyKey } from '../../shell/api-client.ts'
import { ApiClientError } from '../../shell/api-transport.ts'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  GoldenCaseResumeContent,
  GoldenCaseResumeDialog,
  type GoldenCasePromptMode,
} from './golden-case-resume-dialog.tsx'
import { JourneyControl } from './journey-control.tsx'

const path = '/api/sim/v1/synthetic-cases/golden-pack'
const options = coronarySelectionSchema.shape.draftId.options

const caseCards = {
  'chest-a': {
    indexLabel: '01',
    ariaZh: '病例一 · 劳力性胸闷三周伴外院资料',
    ariaEn: 'Case 1 · Three weeks of exertional chest tightness',
    titleZh: '病例一 · 劳力性胸闷三周',
    titleEn: 'Case 1 · Exertional chest tightness (3 wk)',
    summaryZh: '56 岁男性 · 快走及上坡时胸骨后发紧三周，伴外院冠脉检查文字资料；练习问诊、外院资料核验与综合评估。',
    summaryEn: '56M · Three weeks of exertional chest tightness with outside coronary record; practice intake, document review and assessment.',
    goalZh: '预问诊 · 外院核验 · 检查复核',
    goalEn: 'Intake · Outside review · Testing',
    wavePath: 'M0 28H34L42 25L49 28H74L82 35L90 6L100 48L108 28H126Q138 12 152 28H198L206 33L214 8L224 47L232 28H250Q262 13 276 28H308',
  },
  'chest-b': {
    indexLabel: '02',
    ariaZh: '病例二 · 间断活动后胸闷两周伴外院资料',
    ariaEn: 'Case 2 · Two weeks of intermittent exertional chest tightness',
    titleZh: '病例二 · 间断活动后胸闷两周',
    titleEn: 'Case 2 · Intermittent chest tightness (2 wk)',
    summaryZh: '46 岁女性 · 快步走或爬楼后偶感胸闷两周，伴外院冠脉检查文字资料；练习问诊、外院资料核验与鉴别评估。',
    summaryEn: '46F · Two weeks of intermittent exertional chest tightness with outside coronary record; practice intake, document review and differential evaluation.',
    goalZh: '预问诊 · 外院核验 · 鉴别评估',
    goalEn: 'Intake · Outside review · Differential',
    wavePath: 'M0 36Q32 37 52 22T102 22T152 22T202 22T252 22T308 22',
  },
} as const satisfies Record<CoronarySelection['draftId'], {
  indexLabel: string
  ariaZh: string
  ariaEn: string
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
  goalZh: string
  goalEn: string
  wavePath: string
}>

const PROGRESS_STAGES = [
  { key: 'registration', zh: '挂号', en: 'Reg', step: 0 },
  { key: 'triage', zh: '诊前与分诊', en: 'Intake & Triage', step: 1 },
  { key: 'doctor', zh: '医生接诊', en: 'Consult', step: 2 },
  { key: 'payment', zh: '收费与检查', en: 'Pay & Test', step: 3 },
  { key: 'diagnostics', zh: '报告复核', en: 'Review', step: 4 },
  { key: 'finished', zh: '完诊', en: 'Complete', step: 5 },
] as const

function stageIndex(stage: string | undefined): { step: number; warn: boolean; done: boolean } {
  switch (stage) {
    case 'registration': return { step: 0, warn: false, done: false }
    case 'triage': return { step: 1, warn: false, done: false }
    case 'doctor': return { step: 2, warn: false, done: false }
    case 'payment': return { step: 3, warn: false, done: false }
    case 'unknown':
    case 'declined':
    case 'blocked': return { step: 3, warn: true, done: false }
    case 'diagnostics': return { step: 4, warn: false, done: false }
    case 'finished': return { step: 5, warn: false, done: true }
    case 'ended': return { step: 2, warn: true, done: false }
    default: return { step: 0, warn: false, done: false }
  }
}

function restore(key: string) {
  try {
    return coronarySelectionSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null')).data
  } catch { return undefined }
}

function subscribeJourney(notify: () => void) {
  window.addEventListener('journey-change', notify)
  return () => window.removeEventListener('journey-change', notify)
}

type PrepareMutationInput = {
  selection: CoronarySelection
  restart?: boolean | undefined
  confirmPending?: boolean | undefined
}

type PromptState = {
  mode: GoldenCasePromptMode
  run: CoronaryActiveRun
}

type Props = {
  renderPrevisit?: (registrationId: string) => React.ReactNode
  onContinue?: (caseId: string) => void
  onNavigate?: (path: string) => void
  inDialog?: boolean | undefined
  onCompactChange?: (compact: boolean) => void
  onPendingChange?: (pending: boolean) => void
  onCloseDialog?: () => void
  locale: WorkspaceLocale
  session: SessionContext
}

export function GoldenCaseEntry(props: Props) {
  const { workspaceId, epoch, actorId, practitionerRoleId } = props.session.actor
  const scope = JSON.stringify(['golden-case', workspaceId, epoch, actorId, practitionerRoleId, coronaryVersion])
  return <CaseSelection key={scope} scope={scope} {...props} />
}

function CaseSelection({
  locale,
  session,
  scope,
  onContinue,
  onNavigate,
  renderPrevisit,
  inDialog = false,
  onCompactChange,
  onPendingChange,
  onCloseDialog,
}: Props & { scope: string }) {
  const zh = locale === 'zh-CN'
  const { workspaceId, epoch, practitionerRoleId } = session.actor
  const client = useQueryClient()
  const [run, setRun] = useState(() => restore(scope))
  const [draftId, setDraftId] = useState(run?.draftId ?? options[0]!)
  const [previsitMode, setPrevisitMode] = useState<NonNullable<CoronarySelection['previsitMode']>>(run?.previsitMode ?? 'human')
  const [participation, setParticipation] = useState<CoronarySelection['participation']>(run?.participation ?? 'ai')
  const [mode, setMode] = useState(run?.handoff ?? (run ? 'manual' : 'automatic'))
  const [aiPrevisitStatus, setAiPrevisitStatus] = useState<string | null>(null)
  const [requestedPrompt, setPrompt] = useState<PromptState | null>(null)
  const [dismissedConflict, setDismissedConflict] = useState(false)
  const external = useSyncExternalStore(subscribeJourney, () => typeof Reflect.get(window, 'clinmeshJourney') === 'function', () => false)
  const bridge = session.actor.roleCode === 'administrator' && external
  const selected = run?.draftId === draftId
    && (run.previsitMode ?? run.participation) === previsitMode
    && run.participation === participation
    && mode === (run.handoff ?? 'manual')
    ? run : undefined

  const activeKey = ['golden-case-active', scope]
  const activeRuns = useQuery({
    queryKey: activeKey,
    retry: false,
    queryFn: ({ signal }) => apiGet(path + '/active', coronaryActiveRunSchema.array(), signal),
  })
  const activeByDraft = useMemo(() => {
    const map = new Map<CoronarySelection['draftId'], CoronaryActiveRun[]>()
    for (const item of activeRuns.data ?? []) {
      const runs = map.get(item.draftId) ?? []
      runs.push(item)
      map.set(item.draftId, runs)
    }
    return map
  }, [activeRuns.data])
  const activeRunForDraft = activeByDraft.get(draftId)?.[0]
  const conflict = !dismissedConflict && [...activeByDraft.values()].find(items => items.length > 1)?.[0]
  const prompt = requestedPrompt ?? (conflict ? { mode: 'resume' as const, run: conflict } : null)
  const duplicates = activeByDraft.get(prompt?.run.draftId ?? draftId) ?? []

  const queryKey = ['golden-case-pack', scope, selected]
  const pack = useQuery<z.infer<typeof authoredCasePackSummarySchema>>({
    queryKey, retry: false, enabled: !!selected,
    refetchInterval: query => query.state.data?.handoff && !['finished', 'ended'].includes(query.state.data.handoff.stage) ? 5000 : false,
    queryFn: ({ signal }) => apiGet(path + '?' + new URLSearchParams(Object.entries(selected ?? {}).flatMap(([key, value]) => typeof value === 'string' ? [[key, value]] : [])), authoredCasePackSummarySchema, signal),
  })
  const status = pack.data?.cases[0]?.case?.status
  const catalog = useQuery({
    queryKey: ['registration-catalog', workspaceId, epoch], retry: false, enabled: session.actor.roleCode === 'administrator' && status === 'brief-ready',
    queryFn: ({ signal }) => getRegistrationCatalog(signal),
  })

  const prepare = useMutation({
    retry: false,
    mutationFn: ({ selection, restart, confirmPending }: PrepareMutationInput) => apiMutation(
      path + '/prepare',
      authoredCasePackPrepareResponseSchema,
      {
        input: {
          journey: 'coronary-outpatient',
          expectedEpoch: epoch,
          selection,
          ...(restart ? { restart: true } : {}),
          ...(confirmPending ? { confirmPending: true } : {}),
        },
      },
      { idempotencyKey: selection.runId, practitionerRoleId },
    ),
    onSuccess: async (response, { selection }) => {
      setPrompt(null)
      choose(selection)
      await Promise.all([
        ['golden-case-active'],
        ['golden-case-pack', scope, selection],
        ['synthetic-patient-profiles'],
        ['registration-catalog', workspaceId, epoch],
        ['doctor-queue'],
        ['registration-synthetic-cases', workspaceId, epoch],
      ].map(key => client.invalidateQueries({ queryKey: key })))
      const effectivePrevisit = selection.previsitMode ?? selection.participation
      const handoff = response.data.handoff
      if (effectivePrevisit === 'human' && handoff?.patientEntryPath) {
        const navigate = onNavigate ?? ((target: string) => window.location.assign(target))
        navigate(handoff.patientEntryPath)
        return
      }
      if (effectivePrevisit === 'ai' && handoff?.outpatientCaseId) {
        setAiPrevisitStatus(zh ? 'AI 后台预问诊已启动（将自动完成多轮对话收束），可随时前往医生站查看进度或抢先接诊。' : 'AI background pre-visit started. You can open the doctor workbench now.')
        onContinue?.(handoff.outpatientCaseId)
      }
    },
    onError: (err) => {
      if (!(err instanceof ApiClientError)) return
      const parsedRun = coronaryActiveRunSchema.safeParse(err.details?.activeRun)
      if (err.code === 'GOLDEN_CASE_ALREADY_ACTIVE' && parsedRun.success) {
        void client.invalidateQueries({ queryKey: activeKey })
        setPrompt({ mode: 'resume', run: parsedRun.data })
        return
      }
      if (err.code === 'GOLDEN_CASE_RESTART_CONFIRMATION_REQUIRED' && parsedRun.success) {
        void client.invalidateQueries({ queryKey: activeKey })
        setPrompt({ mode: 'restart-confirm', run: parsedRun.data })
      }
    },
  })

  const end = useMutation({
    retry: false,
    mutationFn: ({ selection, confirmPending, archiveOtherCaseIds }: { archiveOtherCaseIds?: string[]; selection: CoronarySelection; confirmPending?: boolean | undefined }) => apiMutation(
      path + '/end',
      authoredCasePackPrepareResponseSchema,
      { input: { expectedEpoch: epoch, selection, ...(archiveOtherCaseIds && { archiveOtherCaseIds }), ...(confirmPending ? { confirmPending: true } : {}) } },
      { idempotencyKey: archiveOtherCaseIds ? newIdempotencyKey() : `end-${selection.runId}-${confirmPending ? 'confirmed' : 'initial'}`, practitionerRoleId },
    ),
    onError: () => { void activeRuns.refetch() },
    onSuccess: () => Promise.all([
      ['golden-case-pack'],
      ['golden-case-active'],
      ['doctor-queue'],
      ['registration-synthetic-cases', workspaceId, epoch],
      ['scenario-current'],
    ].map(key => client.invalidateQueries({ queryKey: key }))),
  })

  const compact = prompt !== null
  useEffect(() => {
    onCompactChange?.(compact)
  }, [onCompactChange, compact])

  useEffect(() => {
    onPendingChange?.(prepare.isPending || end.isPending)
  }, [end.isPending, onPendingChange, prepare.isPending])

  function buildFreshSelection(targetDraftId: CoronarySelection['draftId'], base?: CoronarySelection): CoronarySelection {
    return {
      draftId: targetDraftId,
      previsitMode: bridge ? 'human' : (base?.previsitMode ?? previsitMode),
      participation: bridge ? 'human' : (base?.participation ?? participation),
      handoff: bridge ? 'manual' : (base?.handoff ?? mode),
      version: coronaryVersion,
      runId: newIdempotencyKey(),
    }
  }

  function choose(next: CoronarySelection) {
    end.reset()
    prepare.reset()
    setAiPrevisitStatus(null)
    setDraftId(next.draftId)
    try { sessionStorage.setItem(scope, JSON.stringify(next)) } catch { /* The mounted session retains the intent. */ }
    setPrevisitMode(next.previsitMode ?? next.participation)
    setParticipation(next.participation)
    setMode(next.handoff ?? 'manual')
    setRun(next)
  }

  function handleSelectCaseCard(id: CoronarySelection['draftId']) {
    setDraftId(id)
    const active = activeByDraft.get(id)?.[0]
    if (active) {
      prepare.reset()
      end.reset()
      setPrompt({ mode: 'resume', run: active })
    }
  }

  function handleResume(target: CoronaryActiveRun) {
    choose(target.selection)
    setPrompt(null)
    if (onContinue && target.outpatientCaseId) {
      onContinue(target.outpatientCaseId)
      return
    }
    if (inDialog && target.outpatientCaseId) {
      onCloseDialog?.()
    }
  }

  function keepRun(target: CoronaryActiveRun) {
    const others = duplicates.filter(item => item.caseId !== target.caseId)
    end.mutate({
      selection: target.selection,
      archiveOtherCaseIds: others.map(item => item.caseId),
      confirmPending: others.some(item => item.pendingItems.length > 0),
    }, { onSuccess: () => handleResume(target) })
  }

  async function handleRequestRestart(target: CoronaryActiveRun) {
    prepare.reset()
    end.reset()
    let latest = target
    try {
      const refreshed = await activeRuns.refetch()
      const matches = refreshed.data?.filter(item => item.draftId === target.draftId)
      if (!matches || matches.length !== 1 || matches[0]?.caseId !== target.caseId) return
      const freshMatch = matches[0]
      if (freshMatch) latest = freshMatch
    } catch {
      // Fall back to the run snapshot already loaded; server still enforces confirmation.
    }
    if (latest.pendingItems.length > 0) {
      setPrompt({ mode: 'restart-confirm', run: latest })
      return
    }
    const next = buildFreshSelection(latest.draftId, latest.selection)
    prepare.mutate({ selection: next, restart: true })
  }

  function handleConfirmRestart(target: CoronaryActiveRun) {
    const next = buildFreshSelection(target.draftId, target.selection)
    prepare.mutate({ selection: next, restart: true, confirmPending: true })
  }

  function start() {
    setAiPrevisitStatus(null)
    if (activeRunForDraft) {
      handleSelectCaseCard(draftId)
      return
    }
    const next: CoronarySelection = selected && !status ? selected : buildFreshSelection(draftId)
    choose(next)
    prepare.mutate({ selection: next })
  }

  const ready = status === 'brief-ready' && (session.actor.roleCode === 'outpatient-doctor' || catalog.data?.visitTypes.some(item => item.id === 'visit-specialist-cad'))
  const started = status === 'started' || status === 'completed'
  const progress = pack.data?.handoff
  const terminal = progress?.stage === 'ended' || progress?.stage === 'finished'
  const error = end.error ?? prepare.error ?? pack.error ?? catalog.error ?? activeRuns.error
  const errorText = error ? getWorkspaceErrorMessage(error, getWorkspaceMessages(locale)) : null
  const stageMeta = stageIndex(progress?.stage)

  const stageLabelMap = {
    registration: '等待挂号员', triage: '等待分诊', payment: '检查待缴费',
    unknown: '支付结果待核对', declined: '支付未通过，请收费员核对',
    diagnostics: '检查进行中', doctor: '医生接诊与复核', blocked: '交接暂停，请联系管理员',
    finished: '已完诊', ended: '已结束演练',
  } as const

  const promptProps = prompt
    ? {
        mode: prompt.mode,
        run: prompt.run,
        locale,
        pending: prepare.isPending || end.isPending,
        duplicates,
        onKeep: keepRun,
        error: prepare.error || end.error ? errorText : null,
        onResume: handleResume,
        onRequestRestart: (target: CoronaryActiveRun) => { void handleRequestRestart(target) },
        onConfirmRestart: handleConfirmRestart,
        onBack: () => {
          prepare.reset()
          setDismissedConflict(true)
          setPrompt(null)
          if (inDialog) onCloseDialog?.()
        },
      }
    : null

  if (inDialog && promptProps) {
    return <GoldenCaseResumeContent {...promptProps} />
  }

  return <>
    <WorkspaceCard>
      <section aria-label={zh ? '黄金案例' : 'Golden case'} className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight">{zh ? '黄金案例 · 心血管内科门诊评估' : 'Golden case · Cardiology outpatient assessment'}</h2>
              <Badge variant="secondary">{zh ? '心血管内科' : 'Cardiology'}</Badge>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">{zh
              ? '两例独立合成病例，从门诊挂号与预问诊出发，完整演练外院资料核验、检查复核与循证评估。'
              : 'Two independent synthetic cases for practicing pre-visit intake, outside record verification, local testing and evidence-based assessment.'}</p>
          </div>
        </div>

        {/* 2 neutral product-grade coronary case cards */}
        <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2" role="group" aria-label={zh ? '病例' : 'Case'}>
          {options.map(id => {
            const card = caseCards[id]
            const isSelected = id === draftId
            const active = activeByDraft.get(id)?.[0]
            return (
              <Button
                key={id}
                agentResponsibility
                type="button"
                variant="outline"
                aria-label={zh ? card.ariaZh : card.ariaEn}
                aria-pressed={isSelected}
                disabled={prepare.isPending}
                onClick={() => handleSelectCaseCard(id)}
                className={cn(
                  'h-auto min-h-44 flex-col items-stretch justify-between gap-2.5 rounded-xl p-4 text-left whitespace-normal transition-all',
                  isSelected
                    ? 'border-info bg-info/5 text-foreground shadow-sm ring-2 ring-info/20 hover:bg-info/8'
                    : 'bg-card text-foreground hover:border-info/50 hover:bg-muted/30',
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className={cn('text-xs font-medium tabular-nums', isSelected ? 'text-info' : 'text-muted-foreground')}>
                    {card.indexLabel} · {zh ? '心血管内科门诊' : 'Cardiology Clinic'}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {active ? (
                      <Badge variant="info">{zh ? '进行中' : 'Active'}</Badge>
                    ) : null}
                    <span
                      aria-hidden="true"
                      className={cn(
                        'flex size-5 items-center justify-center rounded-full border',
                        isSelected ? 'border-info bg-info text-info-foreground' : 'border-border text-transparent',
                      )}
                    >
                      <CheckIcon className="size-3" />
                    </span>
                  </div>
                </div>

                <div className="h-10 w-full overflow-hidden rounded-lg bg-muted/35 px-2 py-1">
                  <svg
                    aria-hidden="true"
                    className={cn('size-full', isSelected ? 'text-info' : 'text-muted-foreground/45')}
                    preserveAspectRatio="none"
                    viewBox="0 0 308 54"
                  >
                    <path
                      d={card.wavePath}
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="2"
                      vectorEffect="non-scaling-stroke"
                    />
                  </svg>
                </div>

                <div className="space-y-1">
                  <span className="block text-base font-semibold tracking-tight text-foreground">{zh ? card.titleZh : card.titleEn}</span>
                  <span className="block text-xs leading-relaxed font-normal text-muted-foreground">
                    {zh ? card.summaryZh : card.summaryEn}
                  </span>
                </div>

                <div className={cn('flex w-full items-center justify-between pt-1 text-[11px]', isSelected ? 'text-info' : 'text-muted-foreground')}>
                  <span>{zh ? card.goalZh : card.goalEn}</span>
                  <span>{zh ? '门诊' : 'Outpatient'}</span>
                </div>
              </Button>
            )
          })}
        </div>

        {/* 3 independent segmented option groups + launch bar */}
        {!bridge ? (
          <div className="flex flex-wrap items-end justify-between gap-4 rounded-xl border border-border bg-muted/20 p-3.5">
            <div className="flex flex-wrap items-start gap-x-5 gap-y-3">
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-foreground">{zh ? '预问诊' : 'Pre-visit intake'}</span>
                <div className="inline-flex flex-wrap gap-1 rounded-lg border border-border/60 bg-muted/50 p-1" role="group" aria-label={zh ? '预问诊方式' : 'Pre-visit mode'}>
                  {(['human', 'ai'] as const).map(value => (
                    <Button
                      key={value}
                      agentResponsibility
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-pressed={value === previsitMode}
                      disabled={prepare.isPending}
                      onClick={() => setPrevisitMode(value)}
                      className={cn(
                        'rounded-md',
                        value === previsitMode
                          ? 'bg-background font-semibold text-info shadow-xs hover:bg-background'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {value === 'human'
                        ? (zh ? '亲自体验预问诊（默认）' : 'Experience pre-visit (default)')
                        : (zh ? 'AI 自动完成预问诊' : 'AI auto pre-visit')}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-foreground">{zh ? '诊中患者' : 'In-clinic patient'}</span>
                <div className="inline-flex flex-wrap gap-1 rounded-lg border border-border/60 bg-muted/50 p-1" role="group" aria-label={zh ? '诊中患者方式' : 'Consultation participant'}>
                  {(['ai', 'human'] as const).map(value => (
                    <Button
                      key={value}
                      agentResponsibility
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-pressed={value === participation}
                      disabled={prepare.isPending}
                      onClick={() => setParticipation(value)}
                      className={cn(
                        'rounded-md',
                        value === participation
                          ? 'bg-background font-semibold text-info shadow-xs hover:bg-background'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {value === 'ai' ? (zh ? 'AI 患者' : 'AI patient') : (zh ? '真人面对面' : 'Face-to-face')}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-foreground">{zh ? '后台岗位' : 'Staff handoff'}</span>
                <div className="inline-flex flex-wrap gap-1 rounded-lg border border-border/60 bg-muted/50 p-1" role="group" aria-label={zh ? '岗位办理' : 'Handoff'}>
                  {(['automatic', 'manual'] as const).map(id => (
                    <Button
                      key={id}
                      agentResponsibility
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-pressed={mode === id}
                      disabled={prepare.isPending}
                      onClick={() => setMode(id)}
                      className={cn(
                        'rounded-md',
                        mode === id
                          ? 'bg-background font-semibold text-info shadow-xs hover:bg-background'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {id === 'automatic' ? (zh ? '自动交接' : 'Automatic') : (zh ? '逐岗核对' : 'Manual')}
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {onContinue && progress?.outpatientCaseId && !['ended', 'finished', 'triage', 'registration'].includes(progress.stage) ? (
                <Button type="button" agentResponsibility onClick={start}>
                  <PlayIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '继续体验' : 'Continue'}</span>
                </Button>
              ) : null}

              <Button
                type="button"
                agentResponsibility
                variant={onContinue && progress?.outpatientCaseId && !terminal ? 'outline' : 'default'}
                disabled={activeRuns.isLoading || prepare.isPending || pack.isLoading || pack.isError}
                onClick={start}
              >
                {status ? <RotateCcwIcon aria-hidden="true" className="size-3.5" /> : <HeartPulseIcon aria-hidden="true" className="size-3.5" />}
                <span>{prepare.isPending ? (zh ? '正在准备…' : 'Preparing…') : status ? (zh ? '重新体验' : 'Start again') : (zh ? '开始体验' : 'Start')}</span>
              </Button>

              {selected && progress && !terminal && duplicates.length < 2 ? (
                <Button
                  type="button"
                  agentResponsibility
                  variant="outline"
                  data-agent-confirm=""
                  disabled={end.isPending || prepare.isPending}
                  onClick={() => end.mutate({
                    selection: selected,
                    confirmPending: (activeRunForDraft?.pendingItems.length ?? 0) > 0,
                  })}
                >
                  <SquareIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '结束演练' : 'End exercise'}</span>
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" agentResponsibility disabled={activeRuns.isLoading || prepare.isPending || pack.isLoading || pack.isError} onClick={start}>
              <HeartPulseIcon aria-hidden="true" />
              <span>{prepare.isPending ? (zh ? '正在准备…' : 'Preparing…') : status ? (zh ? '重新体验' : 'Start again') : (zh ? '开始体验' : 'Start')}</span>
            </Button>
            {selected && progress && !terminal && duplicates.length < 2 ? (
              <Button type="button" agentResponsibility variant="outline" data-agent-confirm="" disabled={end.isPending || prepare.isPending}
                onClick={() => end.mutate({
                  selection: selected,
                  confirmPending: (activeRunForDraft?.pendingItems.length ?? 0) > 0,
                })}>{zh ? '结束演练' : 'End exercise'}</Button>
            ) : null}
          </div>
        )}

        {/* 6-stage visual progress lane when a run is active or finished */}
        {progress ? (
          <div className="space-y-2 rounded-xl border border-border/80 bg-card p-3" data-testid="golden-case-progress-lane">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">{zh ? '当前演练进度' : 'Exercise progress'}</span>
              <Badge variant={stageMeta.warn ? 'warning' : stageMeta.done ? 'success' : 'info'}>
                {zh ? stageLabelMap[progress.stage] : progress.stage}
              </Badge>
            </div>
            <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
              {PROGRESS_STAGES.map(item => {
                const passed = stageMeta.done || item.step < stageMeta.step
                const current = !stageMeta.done && item.step === stageMeta.step
                return (
                  <div key={item.key} className="space-y-1">
                    <div className={cn(
                      'h-1.5 rounded-full transition-colors',
                      passed ? 'bg-success' : current ? (stageMeta.warn ? 'bg-warning' : 'bg-info') : 'bg-muted',
                    )} />
                    <span className={cn(
                      'block truncate text-[11px]',
                      current ? 'font-semibold text-foreground' : passed ? 'text-success' : 'text-muted-foreground',
                    )}>
                      {zh ? item.zh : item.en}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {aiPrevisitStatus ? (
          <p role="status" className="w-full rounded-lg border border-info/30 bg-info/5 px-3 py-2 text-sm text-info">
            {aiPrevisitStatus}
          </p>
        ) : null}

        <p role="status" className="w-full text-xs text-muted-foreground">{terminal
          ? zh ? '保留本次诊疗记录和审计。' : 'Clinical and audit records are retained.'
          : started
            ? zh ? '已挂号 · 在本次门诊中继续接诊。' : 'Registered. Continue the current encounter.'
            : ready ? zh ? '已就绪 · 请挂号员确认专病号。' : 'Ready. Confirm registration.'
              : zh ? '门诊挂号 → 预问诊 → 外院核验与检查复核 → 完诊' : 'Registration → Intake → Review and testing → Completion'}</p>

        {(previsitMode === 'human' || participation === 'human') && started && !terminal && progress?.registrationId && renderPrevisit
          ? renderPrevisit(progress.registrationId)
          : (previsitMode === 'human' || participation === 'human') && started && !terminal ? (
            <p className="text-sm">{zh ? '请有权职工在原挂号上签发诊前入口，患者可独立填写。' : 'Authorized staff can issue the intake link on this registration.'}</p>
          ) : null}

        {bridge ? <JourneyControl zh={zh} /> : null}
        {errorText ? <p role="alert" className="w-full text-sm text-destructive">{errorText}</p> : null}
      </section>
    </WorkspaceCard>

    {!inDialog && promptProps ? (
      <GoldenCaseResumeDialog
        open
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            prepare.reset()
            setDismissedConflict(true)
            setPrompt(null)
          }
        }}
        {...promptProps}
      />
    ) : null}
  </>
}
