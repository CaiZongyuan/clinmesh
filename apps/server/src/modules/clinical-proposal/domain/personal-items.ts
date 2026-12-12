import { createHash } from 'node:crypto'
import type { PersonalDomainItem } from '@clinmesh/contracts/clinical-proposal'
import type { ActorContext } from '../../../kernel/index.ts'
import type { PersonalItemSource } from '../ports.ts'

export function collectPersonalItems(actor: ActorContext, sources: Iterable<PersonalItemSource>) {
  const items = new Map<string, PersonalDomainItem>()
  if (!actor.practitionerRoleId || (actor.actorKind && actor.actorKind !== 'human')) return []
  for (const source of sources) {
    for (const item of source.list(actor)) {
      if (item.practitionerRoleId !== actor.practitionerRoleId || !source.canAct(actor, item)) continue
      const { kind, target: { reference, revision } } = item
      const key = createHash('sha256').update(JSON.stringify([actor.workspaceId, actor.epoch, actor.scenarioRunId,
        actor.practitionerRoleId, kind, reference, revision])).digest('hex')
      items.set(key, { key, kind, target: { reference, revision } })
    }
  }
  return [...items.values()]
}
