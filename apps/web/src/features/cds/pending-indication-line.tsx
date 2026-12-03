import { CircleAlertIcon } from 'lucide-react'
import type { DiseasePackTarget } from '../../shell/api-client.ts'
import { useClinicalPrompts } from './disease-pack-queries.ts'

/** 待开具行下的“缺项待补”提示：按 order-sign 预检读取，仅提示、不拦截开具；每个项目随修订换 key 取一次，不轮询。 */
export function PendingIndicationLine({ catalogItemId, revision, scope, target }: {
  catalogItemId: string
  revision?: string | undefined
  scope: unknown
  target: DiseasePackTarget
}) {
  const prompts = useClinicalPrompts(target, scope, { catalogItemId, timing: 'order-sign' }, { revision })
  const items = prompts.data?.pendingIndications?.filter(item => item.catalogItemId === undefined || item.catalogItemId === catalogItemId) ?? []
  return items.length === 0 ? null : <div className="flex min-w-0 flex-col gap-0.5" data-pending-indication="">
    {items.map(item => <p className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground" key={item.messageZh}>
      <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{item.messageZh}</span>
    </p>)}
  </div>
}
