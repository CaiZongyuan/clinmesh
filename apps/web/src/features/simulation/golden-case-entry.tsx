import type { SessionContext } from '@clinmesh/contracts/his'
import {
  authoredCasePackPrepareResponseSchema, authoredCasePackSummarySchema,
  coronarySelectionSchema, coronaryVersion, type CoronarySelection,
} from '@clinmesh/contracts/inpatient-pci-data'
import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { HeartPulseIcon } from 'lucide-react'
import { useState } from 'react'
import { apiGet, apiMutation, getRegistrationCatalog, newIdempotencyKey } from '../../shell/api-client.ts'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { JourneyControl } from './journey-control.tsx'

const path = '/api/sim/v1/synthetic-cases/golden-pack'
const options = coronarySelectionSchema.shape.draftId.options

function restore(key: string) {
  try {
    return coronarySelectionSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null')).data
  } catch { return undefined }
}

type Props = { locale: WorkspaceLocale; session: SessionContext }

export function GoldenCaseEntry(props: Props) {
  const { workspaceId, epoch, actorId, practitionerRoleId } = props.session.actor
  const scope = JSON.stringify(['golden-case', workspaceId, epoch, actorId, practitionerRoleId, coronaryVersion])
  return <CaseSelection key={scope} scope={scope} {...props} />
}

function CaseSelection({ locale, session, scope }: Props & { scope: string }) {
  const zh = locale === 'zh-CN'
  const { workspaceId, epoch, practitionerRoleId } = session.actor
  const client = useQueryClient()
  const [run, setRun] = useState(() => restore(scope))
  const [draftId, setDraftId] = useState(run?.draftId ?? options[0]!)
  const [participation, setParticipation] = useState<CoronarySelection['participation']>(run?.participation ?? 'human')
  const selected = run?.draftId === draftId && run.participation === participation ? run : undefined
  const queryKey = ['golden-case-pack', scope, selected]
  const pack = useQuery({
    queryKey, retry: false, enabled: !!selected,
    queryFn: ({ signal }) => apiGet(path + '?' + new URLSearchParams(selected), authoredCasePackSummarySchema, signal),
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
    onSuccess: async (_, selection) => {
      await Promise.all([['golden-case-pack', scope, selection], ['synthetic-patient-profiles'], ['registration-catalog', workspaceId, epoch],
        ['registration-synthetic-cases', workspaceId, epoch]].map(key => client.invalidateQueries({ queryKey: key })))
    },
  })
  function start() {
    const next: CoronarySelection = selected && !status ? selected : {
      draftId, participation, version: coronaryVersion, runId: newIdempotencyKey(),
    }
    try { sessionStorage.setItem(scope, JSON.stringify(next)) } catch { /* The mounted session retains the intent. */ }
    setRun(next)
    prepare.mutate(next)
  }
  const ready = status === 'brief-ready' && (session.actor.roleCode === 'outpatient-doctor' || catalog.data?.visitTypes.some(item => item.id === 'visit-specialist-cad'))
  const started = status === 'started' || status === 'completed'
  const error = prepare.error ?? pack.error ?? catalog.error
  return <WorkspaceCard>
    <section aria-label={zh ? '黄金案例' : 'Golden case'} className="flex flex-wrap items-center gap-4">
      <div className="w-full">
        <h2 className="font-semibold">{zh ? '黄金案例 · 活动后胸闷' : 'Golden case · Exertional chest tightness'}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{zh
          ? '38 岁，快走或上坡时胸闷三周，既往血脂升高。练习问诊、核对外院资料与复评。'
          : 'Age 38, chest tightness on exertion for three weeks and a history of high cholesterol. Practice intake, document review and reassessment.'}</p>
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label={zh ? '病例' : 'Case'}>
        {options.map((id, index) => <Button key={id} agentResponsibility type="button" variant={id === draftId ? 'default' : 'outline'}
          aria-pressed={id === draftId} disabled={prepare.isPending} onClick={() => setDraftId(id)}>
          {(zh ? ['主例', '对照一', '对照二'] : ['Main case', 'Comparison 1', 'Comparison 2'])[index]}
        </Button>)}
      </div>
      <div className="flex gap-1" role="group" aria-label={zh ? '患者参与方式' : 'Participant'}>
        {(['human', 'ai'] as const).map(mode => <Button key={mode} agentResponsibility type="button" variant={mode === participation ? 'default' : 'outline'}
          aria-pressed={mode === participation} disabled={prepare.isPending} onClick={() => setParticipation(mode)}>
          {mode === 'ai' ? zh ? 'AI 患者' : 'AI patient' : zh ? '真人填写' : 'Human patient'}
        </Button>)}
      </div>
      <Button type="button" agentResponsibility disabled={prepare.isPending || pack.isLoading || pack.isError} onClick={start}>
        <HeartPulseIcon aria-hidden="true" />{prepare.isPending ? zh ? '正在准备…' : 'Preparing…'
          : status ? zh ? '重新体验' : 'Start again' : zh ? '开始体验' : 'Start'}
      </Button>
      <p role="status" className="w-full text-sm text-muted-foreground">{started
        ? zh ? '已挂号 · 在本次门诊中继续接诊。' : 'Registered. Continue the current encounter.'
        : ready ? zh ? '已就绪 · 请挂号员确认专病号。' : 'Ready. Confirm registration.'
        : zh ? '门诊挂号 → 预问诊 → 检查与复核 → 完诊' : 'Registration → Intake → Tests and review → Completion'}</p>
      {session.worldMode === 'sandbox' && session.actor.roleCode === 'administrator' && <JourneyControl zh={zh} />}
      {error && <p role="alert" className="w-full text-sm text-destructive">{getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))}</p>}
    </section>
  </WorkspaceCard>
}
