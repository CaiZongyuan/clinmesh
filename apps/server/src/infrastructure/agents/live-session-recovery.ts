import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { defineDoc, type ConversationId, type Cursor, type Storage } from '@earendil-works/pi-durable'
import { z } from 'zod'

export const recoveryStateSchema = z.object({
  pendingConversationIds: z.array(z.number().int().positive()),
}).strict()
export const LiveSessionRecoveryDoc = defineDoc<{ pendingConversationIds: number[] }>({
  kind: 'clinmesh.live_session_recovery', version: 1, scope: 'session',
  initial: () => ({ pendingConversationIds: [] }), checkpointWhen: () => true,
})

/** Keep quarantined tasks out of the scheduler before Harness.open can reconcile them. */
export async function guardLiveRecoveryStorage(storage: Storage): Promise<{ storage: Storage; pending: Set<ConversationId> }> {
  const pending = new Set<ConversationId>()
  let cursor: Cursor | undefined
  do {
    const page = await storage.scanConversations({}, 128, cursor, BACKGROUND_CONTEXT)
    for (const conversation of page.items) pending.add(conversation.id)
    cursor = page.next
  } while (cursor !== undefined)
  const scanTasks: Storage['scanTasks'] = async (query, limit, cursor, context) => {
    let next = cursor
    do {
      const page = await storage.scanTasks(query, limit, next, context)
      const items = page.items.filter(task => !pending.has(task.conversationId))
      if (items.length > 0 || page.next === undefined) return { ...page, items }
      next = page.next
    } while (next !== undefined)
    return { items: [] }
  }
  const scanSubmissions: Storage['scanSubmissions'] = async (query, limit, cursor, context) => {
    let next = cursor
    do {
      const page = await storage.scanSubmissions(query, limit, next, context)
      const items = page.items.filter(submission => !pending.has(submission.conversationId))
      if (items.length > 0 || page.next === undefined) return { ...page, items }
      next = page.next
    } while (next !== undefined)
    return { items: [] }
  }
  const commit: Storage['commit'] = async (batches, receive, context) => {
    for (const batch of batches) {
      for (const write of batch) {
        const id = write.type === 'conversation' ? write.value.id
          : write.type === 'task' || write.type === 'entry' || write.type === 'submission' ? write.value.conversationId : undefined
        if (id !== undefined && pending.has(id)) {
          return { kind: 'refused', stored: 0, refused: new Error('AGENT_SESSION_RECOVERY_PENDING') }
        }
      }
    }
    return storage.commit(batches, receive, context)
  }
  return {
    pending,
    storage: new Proxy(storage, {
      get(target, property) {
        // The service owns the adapter; the preflight Harness can close before the verified Harness opens.
        if (property === 'close') return async () => {}
        if (property === 'scanTasks') return scanTasks
        if (property === 'scanSubmissions') return scanSubmissions
        if (property === 'commit') return commit
        const member: unknown = Reflect.get(target, property)
        return typeof member === 'function' ? member.bind(target) : member
      },
    }),
  }
}
