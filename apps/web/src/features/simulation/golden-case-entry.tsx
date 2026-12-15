import type { z } from 'zod'
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  authoredCasePackPrepareResponseSchema, authoredCasePackSummarySchema,
  coronarySelectionSchema, coronaryVersion, type CoronarySelection,
} from '@clinmesh/contracts/inpatient-pci-data'
import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { HeartPulseIcon } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { apiGet, apiMutation, getRegistrationCatalog, newIdempotencyKey } from '../../shell/api-client.ts'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { JourneyControl } from './journey-control.tsx'

const path = '/api/sim/v1/synthetic-cases/golden-pack'
const options = coronarySelectionSchema.shape.draftId.options

const caseCards = {
  'chest-a': {
    ariaZh: '病例一 · 劳力性胸闷三周伴外院资料',
    ariaEn: 'Case 1 · Three weeks of exertional chest tightness',
    titleZh: '病例一 · 劳力性胸闷三周',
    titleEn: 'Case 1 · Exertional chest tightness (3 wk)',
    summaryZh: '56 岁男性 · 快走及上坡时胸骨后发紧三周，伴外院冠脉检查文字资料；练习问诊、外院资料核验与综合评估。',
    summaryEn: '56M · Three weeks of exertional chest tightness with outside coronary record; practice intake, document review and assessment.',
  },
  'chest-b': {
    ariaZh: '病例二 · 间断活动后胸闷两周伴外院资料',
    ariaEn: 'Case 2 · Two weeks of intermittent exertional chest tightness',
    titleZh: '病例二 · 间断活动后胸闷两周',
    titleEn: 'Case 2 · Intermittent chest tightness (2 wk)',
    summaryZh: '46 岁女性 · 快步走或爬楼后偶感胸闷两周，伴外院冠脉检查文字资料；练习问诊、外院资料核验与鉴别评估。',
    summaryEn: '46F · Two weeks of intermittent exertional chest tightness with outside coronary record; practice intake, document review and differential evaluation.',
  },
} as const satisfies Record<CoronarySelection['draftId'], {
  ariaZh: string
  ariaEn: string
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
}>

function restore(key: string) {
  try {
    return coronarySelectionSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null')).data
  } catch { return undefined }
}

function subscribeJourney(notify: () => void) {
  window.addEventListener('journey-change', notify)
  return () => window.removeEventListener('journey-change', notify)
}

type Props = {
  renderPrevisit?: (registrationId: string) => React.ReactNode
  onContinue?: (caseId: string) => void
  onNavigate?: (path: string) => void
  locale: WorkspaceLocale
  session: SessionContext
}

export function GoldenCaseEntry(props: Props) {
  const { workspaceId, epoch, actorId, practitionerRoleId } = props.session.actor
  const scope = JSON.stringify(['golden-case', workspaceId, epoch, actorId, practitionerRoleId, coronaryVersion])
  return <CaseSelection key={scope} scope={scope} {...props} />
}

function CaseSelection({ locale, session, scope, onContinue, onNavigate, renderPrevisit }: Props & { scope: string }) {
  const zh = locale === 'zh-CN'
  const { workspaceId, epoch, practitionerRoleId } = session.actor
  const client = useQueryClient()
  const [run, setRun] = useState(() => restore(scope))
  const [draftId, setDraftId] = useState(run?.draftId ?? options[0]!)
  const [previsitMode, setPrevisitMode] = useState<NonNullable<CoronarySelection['previsitMode']>>(run?.previsitMode ?? 'human')
  const [participation, setParticipation] = useState<CoronarySelection['participation']>(run?.participation ?? 'ai')
  const [mode, setMode] = useState(run?.handoff ?? (run ? 'manual' : 'automatic'))
  const [aiPrevisitStatus, setAiPrevisitStatus] = useState<string | null>(null)
  const external = useSyncExternalStore(subscribeJourney, () => typeof Reflect.get(window, 'clinmeshJourney') === 'function', () => false)
  const bridge = session.actor.roleCode === 'administrator' && external
  const selected = run?.draftId === draftId
    && (run.previsitMode ?? run.participation) === previsitMode
    && run.participation === participation
    && mode === (run.handoff ?? 'manual')
    ? run : undefined
  const unfinishedKey = ['golden-case-unfinished', scope]
  const unfinished = useQuery({
    queryKey: unfinishedKey, retry: false,
    queryFn: ({ signal }) => apiGet(path + '/unfinished', coronarySelectionSchema.array(), signal),
  })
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
    mutationFn: (selection: CoronarySelection) => apiMutation(path + '/prepare', authoredCasePackPrepareResponseSchema,
      { input: { journey: 'coronary-outpatient', expectedEpoch: epoch, selection } },
      { idempotencyKey: selection.runId, practitionerRoleId }),
    onSuccess: async (response, selection) => {
      await Promise.all([unfinishedKey, ['golden-case-pack', scope, selection], ['synthetic-patient-profiles'], ['registration-catalog', workspaceId, epoch],
        ['doctor-queue'], ['registration-synthetic-cases', workspaceId, epoch]].map(key => client.invalidateQueries({ queryKey: key })))
      const effectivePrevisit = selection.previsitMode ?? selection.participation
      const handoff = response.data.handoff
      if (effectivePrevisit === 'human' && handoff?.patientEntryPath) {
        const navigate = onNavigate ?? ((target: string) => window.location.assign(target))
        navigate(handoff.patientEntryPath)
        return
      }
      if (effectivePrevisit === 'ai' && handoff?.outpatientCaseId) {
        setAiPrevisitStatus(zh ? 'AI 后台预问诊已完成，可直接在医生站接诊与复核。' : 'AI background pre-visit completed. Entering doctor workbench.')
        onContinue?.(handoff.outpatientCaseId)
      }
    },
  })
  const end = useMutation({
    retry: false,
    mutationFn: (selection: CoronarySelection) => apiMutation(path + '/end', authoredCasePackPrepareResponseSchema,
      { input: { expectedEpoch: epoch, selection } }, { idempotencyKey: 'end-' + selection.runId, practitionerRoleId }),
    onSuccess: () => Promise.all([queryKey, unfinishedKey, ['registration-synthetic-cases', workspaceId, epoch]]
      .map(key => client.invalidateQueries({ queryKey: key }))),
  })
  function start() {
    setAiPrevisitStatus(null)
    const next: CoronarySelection = selected && !status ? selected : {
      draftId,
      previsitMode: bridge ? 'human' : previsitMode,
      participation: bridge ? 'human' : participation,
      handoff: bridge ? 'manual' : mode,
      version: coronaryVersion,
      runId: newIdempotencyKey(),
    }
    choose(next)
    prepare.mutate(next)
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
  const ready = status === 'brief-ready' && (session.actor.roleCode === 'outpatient-doctor' || catalog.data?.visitTypes.some(item => item.id === 'visit-specialist-cad'))
  const started = status === 'started' || status === 'completed'
  const progress = pack.data?.handoff
  const terminal = progress?.stage === 'ended' || progress?.stage === 'finished'
  const error = end.error ?? prepare.error ?? pack.error ?? catalog.error ?? unfinished.error
  return <WorkspaceCard>
    <section aria-label={zh ? '黄金案例' : 'Golden case'} className="flex flex-wrap items-center gap-4">
      <div className="w-full">
        <h2 className="font-semibold">{zh ? '黄金案例 · 心血管内科门诊评估' : 'Golden case · Cardiology outpatient assessment'}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{zh
          ? '两例独立合成病例，练习预问诊、外院资料核验采信、本院检查复核与循证诊疗评估。'
          : 'Two independent synthetic cases for practicing pre-visit intake, outside record verification, local testing and evidence-based assessment.'}</p>
      </div>
      {unfinished.data?.map((item, index) => item.runId !== selected?.runId &&
        <Button key={item.runId} type="button" variant="outline" agentResponsibility
          disabled={prepare.isPending || end.isPending} onClick={() => choose(item)}>
          {zh ? '恢复演练' : 'Resume exercise'} {index + 1} · {item.runId.slice(0, 8)}
        </Button>)}
      <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2" role="group" aria-label={zh ? '病例' : 'Case'}>
        {options.map(id => {
          const card = caseCards[id]
          return <Button key={id} agentResponsibility type="button" variant={id === draftId ? 'default' : 'outline'}
            aria-label={zh ? card.ariaZh : card.ariaEn}
            className="h-auto flex-col items-start gap-1 whitespace-normal p-3 text-left"
            aria-pressed={id === draftId} disabled={prepare.isPending} onClick={() => setDraftId(id)}>
            <span className="font-medium">{zh ? card.titleZh : card.titleEn}</span>
            <span className={id === draftId ? 'text-xs text-primary-foreground/85' : 'text-xs text-muted-foreground'}>
              {zh ? card.summaryZh : card.summaryEn}
            </span>
          </Button>
        })}
      </div>
      {!bridge && <><div className="flex flex-wrap gap-1" role="group" aria-label={zh ? '预问诊方式' : 'Pre-visit mode'}>
        {(['human', 'ai'] as const).map(value => <Button key={value} agentResponsibility type="button" variant={value === previsitMode ? 'default' : 'outline'}
          aria-pressed={value === previsitMode} disabled={prepare.isPending} onClick={() => setPrevisitMode(value)}>
          {value === 'human'
            ? (zh ? '亲自体验预问诊（默认）' : 'Experience pre-visit (default)')
            : (zh ? 'AI 自动完成预问诊' : 'AI auto pre-visit')}
        </Button>)}
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label={zh ? '诊中患者方式' : 'Consultation participant'}>
        {(['ai', 'human'] as const).map(value => <Button key={value} agentResponsibility type="button" variant={value === participation ? 'default' : 'outline'}
          aria-pressed={value === participation} disabled={prepare.isPending} onClick={() => setParticipation(value)}>
          {value === 'ai' ? zh ? 'AI 患者' : 'AI patient' : zh ? '真人患者' : 'Human patient'}
        </Button>)}
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label={zh ? '岗位办理' : 'Handoff'}>
        {(['automatic', 'manual'] as const).map(id => <Button key={id} agentResponsibility type="button"
          variant={mode === id ? 'default' : 'outline'} aria-pressed={mode === id}
          disabled={prepare.isPending} onClick={() => setMode(id)}>
          {id === 'automatic' ? zh ? '自动交接' : 'Automatic' : zh ? '逐岗核对' : 'Manual'}
        </Button>)}
      </div></>}
      {onContinue && progress?.outpatientCaseId && !['ended', 'finished', 'triage', 'registration'].includes(progress.stage) &&
        <Button type="button" agentResponsibility onClick={() => onContinue(progress.outpatientCaseId!)}>
          {zh ? '继续体验' : 'Continue'}
        </Button>}
      <Button type="button" agentResponsibility disabled={prepare.isPending || pack.isLoading || pack.isError} onClick={start}>
        <HeartPulseIcon aria-hidden="true" />{prepare.isPending ? zh ? '正在准备…' : 'Preparing…'
          : status ? zh ? '重新体验' : 'Start again' : zh ? '开始体验' : 'Start'}
      </Button>
      {selected && progress && !terminal && <Button type="button" agentResponsibility
        variant="outline" data-agent-confirm="" disabled={end.isPending || prepare.isPending}
        onClick={() => end.mutate(selected)}>{zh ? '结束演练' : 'End exercise'}</Button>}
      {aiPrevisitStatus && <p role="status" className="w-full rounded-lg border border-info/30 bg-info/5 px-3 py-2 text-sm text-info">
        {aiPrevisitStatus}
      </p>}
      <p role="status" className="w-full text-sm text-muted-foreground">{terminal
        ? zh ? '保留本次诊疗记录和审计。' : 'Clinical and audit records are retained.'
        : started
        ? zh ? '已挂号 · 在本次门诊中继续接诊。' : 'Registered. Continue the current encounter.'
        : ready ? zh ? '已就绪 · 请挂号员确认专病号。' : 'Ready. Confirm registration.'
        : zh ? '门诊挂号 → 预问诊 → 检查与复核 → 完诊' : 'Registration → Intake → Tests and review → Completion'}</p>
      {(previsitMode === 'human' || participation === 'human') && started && !terminal && progress?.registrationId && renderPrevisit
        ? renderPrevisit(progress.registrationId)
        : (previsitMode === 'human' || participation === 'human') && started && !terminal && <p className="text-sm">{zh ? '请有权职工在原挂号上签发诊前入口，患者可独立填写。' : 'Authorized staff can issue the intake link on this registration.'}</p>}
      {progress && <p className="text-sm">{zh ? ({
        registration: '等待挂号员', triage: '等待分诊', payment: '检查待缴费', unknown: '支付结果未知，请收费员查原单', declined: '支付被拒，请收费员核对原单',
        diagnostics: '检查中', doctor: '医生接诊与复核', blocked: '交接暂停，请联系管理员', finished: '已完诊', ended: '已结束演练',
      })[progress.stage] : progress.stage}</p>}
      {bridge && <JourneyControl zh={zh} />}
      {error && <p role="alert" className="w-full text-sm text-destructive">{getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))}</p>}
    </section>
  </WorkspaceCard>
}
