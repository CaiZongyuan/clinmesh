import type { closureEventSchema, effectiveReleaseSchema, withdrawalSchema } from '@clinmesh/contracts/longitudinal-care'
import type { z } from 'zod'
import { ReviewError } from '../ports.ts'

export type ClosureEvent = z.infer<typeof closureEventSchema>
export function canConfirmResult(item: z.infer<typeof effectiveReleaseSchema>) {
  return item.notify && !['phone-verified', 'patient-confirmed'].includes(item.contact)
}

export function releaseHistory(log: ClosureEvent[]) {
  const active = new Map<string, z.infer<typeof effectiveReleaseSchema>>()
  const recalls = new Map<string, z.infer<typeof withdrawalSchema>>()
  for (const event of log) {
    if (event.kind === 'finish') continue
    const id = event.releaseId
    if (event.kind === 'release') {
      active.set(id, { ...event, contact: event.notify ? 'pending' : 'not-required', responsibility: event.needsFollowup ? 'open' : 'resolved' })
    } else if (event.kind === 'recall') {
      if (!recalls.delete(id)) throw new ReviewError(409)
    } else {
      const item = active.get(id)
      if (!item) throw new ReviewError(409)
      if (event.kind === 'withdraw') {
        active.delete(id)
        if (event.recall) recalls.set(id, event)
      } else if (event.kind === 'read') {
        item.readAt ??= event.at
      } else if (event.kind === 'confirmation') {
        if (!canConfirmResult(item)) throw new ReviewError(409)
        item.contact = 'patient-confirmed'
      } else if (event.kind === 'contact') {
        if (!canConfirmResult(item)
          || (item.contact === 'patient-read' && event.contact === 'message-sent')) throw new ReviewError(409)
        item.contact = event.contact
        item.contactNote = event.note
      } else {
        if (item.responsibility !== 'open' || (event.responsibility === 'transferred' && !event.acceptedBy)) throw new ReviewError(409)
        item.responsibility = event.responsibility
        item.acceptedBy = event.acceptedBy
      }
    }
  }
  const releases = [...active.values()]
  const unfinished = releases.find(item => !['not-required', 'phone-verified', 'patient-confirmed'].includes(item.contact))
  const informed = releases.findLast(item => item.contact === 'phone-verified' || item.contact === 'patient-confirmed')
  const contact = unfinished?.contact ?? informed?.contact ?? 'not-required'
  const openResponsibilities = [...recalls.keys(), ...releases.filter(item => item.responsibility === 'open'
    || !['not-required', 'phone-verified', 'patient-confirmed'].includes(item.contact)).map(item => item.releaseId)]
  return { releases, recalls: [...recalls.values()], openResponsibilities, contact: contact === 'pending' ? 'not-required' : contact, unfinished, informed }
}
