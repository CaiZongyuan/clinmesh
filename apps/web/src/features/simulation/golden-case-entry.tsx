import { JourneyControl } from './journey-control.tsx'
import type { SessionContext } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema, authoredCasePackSummarySchema } from '@clinmesh/contracts/inpatient-pci-data'
import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { HeartPulseIcon } from 'lucide-react'
import { apiGet, apiMutation, getRegistrationCatalog, newIdempotencyKey } from '../../shell/api-client.ts'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const path = '/api/sim/v1/synthetic-cases/golden-pack'

export function GoldenCaseEntry({ locale, session }: { locale: WorkspaceLocale; session: SessionContext }) {
  const zh = locale === 'zh-CN'
  const { workspaceId, epoch, practitionerRoleId } = session.actor
  const client = useQueryClient()
  const queryKey = ['golden-case-pack', workspaceId, epoch, practitionerRoleId]
  const pack = useQuery({
    queryKey, retry: false,
    queryFn: ({ signal }) => apiGet(path, authoredCasePackSummarySchema, signal),
  })
  const status = pack.data?.cases.find(item => item.draftId === 'fh-premature-cad-clue-v1')?.case?.status
  const catalog = useQuery({
    queryKey: ['registration-catalog', workspaceId, epoch], retry: false, enabled: status === 'brief-ready',
    queryFn: ({ signal }) => getRegistrationCatalog(signal),
  })
  const prepare = useMutation({
    retry: false,
    mutationFn: (key: string) => apiMutation(path + '/prepare', authoredCasePackPrepareResponseSchema,
      { input: { journey: 'coronary-outpatient', expectedEpoch: epoch } },
      { idempotencyKey: key, practitionerRoleId }),
    onSuccess: async () => {
      await Promise.all([queryKey, ['synthetic-patient-profiles'], ['registration-catalog', workspaceId, epoch],
        ['registration-synthetic-cases', workspaceId, epoch]].map(key => client.invalidateQueries({ queryKey: key })))
    },
  })
  const ready = status === 'brief-ready' && catalog.data?.visitTypes.some(item => item.id === 'visit-specialist-cad')
  const started = status === 'started' || status === 'completed'
  const error = prepare.error ?? pack.error ?? catalog.error
  return <WorkspaceCard>
    <section aria-label={zh ? '黄金案例' : 'Golden case'} className="flex flex-wrap items-center gap-4">
      <div className="min-w-0 flex-1">
        <h2 className="font-semibold">{zh ? '黄金案例' : 'Golden case'}</h2>
        <p role="status" className="mt-1 text-sm text-muted-foreground">{started
          ? zh ? '已挂号 · 在本次门诊中继续接诊。' : 'Registered. Continue the current encounter.'
          : ready ? zh ? '已就绪 · 挂号员确认专病号后即可签发诊前入口。' : 'Ready. Confirm registration and issue the previsit link.'
          : zh ? '门诊挂号 → 预问诊 → 检查与复核 → 完诊' : 'Registration → Intake → Tests and review → Completion'}</p>
      </div>
      <Button type="button" agentResponsibility disabled={started || prepare.isPending || pack.isPending || ready}
        onClick={() => prepare.mutate(newIdempotencyKey())}>
        <HeartPulseIcon aria-hidden="true" />{prepare.isPending ? zh ? '正在准备…' : 'Preparing…' : zh ? '冠心病门诊' : 'Coronary disease clinic'}
      </Button>
      {session.worldMode === 'sandbox' && <JourneyControl zh={zh} />}
      {error && <p role="alert" className="w-full text-sm text-destructive">{getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))}</p>}
    </section>
  </WorkspaceCard>
}
