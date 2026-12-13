import type { SessionContext } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import type { pendingClosureActions } from '../../shell/closure-intent-storage.ts'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'

type Intent = ReturnType<typeof pendingClosureActions>[number]

export default function ClosureReceiptRecovery({ session, intent, zh }: { session: SessionContext; intent: Intent; zh: boolean }) {
  const { mutation, pending } = useInpatientWriteIntent(session, () => {}, intent.closureScope)
  if (pending?.idempotencyKey !== intent.idempotencyKey) return null
  // The closure is no longer readable. A missing receipt must never turn into a new write.
  return <div data-agent-hidden="">
    <Button size="sm" data-agent-confirm="" disabled={mutation.isPending} onClick={() => mutation.mutate({
      ...intent.command, idempotencyKey: intent.idempotencyKey, recoverOriginal: true, canSend: () => false,
    })}>{zh ? '恢复原回执' : 'Recover original receipt'}</Button>
    {mutation.isError && <p role="alert">{zh ? '暂未取得原回执，请稍后重试。' : 'Receipt unavailable. Try again later.'}</p>}
  </div>
}
