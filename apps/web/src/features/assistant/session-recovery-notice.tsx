import { Button } from '@clinmesh/ui/components/button'

export function SessionRecoveryNotice({ status, zh, onNewConversation }: {
  status: 'pending' | 'unrecoverable'
  zh: boolean
  onNewConversation: () => void
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/50 p-3 text-sm" role="status" data-testid="session-recovery-notice">
      <span>{status === 'unrecoverable'
        ? (zh ? '此对话无法恢复，历史内容仅供查阅。请新建对话继续。' : 'This conversation cannot be recovered. Its history remains available. Start a new conversation to continue.')
        : (zh ? '此对话正在核查，历史内容仅供查阅。可新建对话继续。' : 'This conversation is being checked. Its history remains available. You can start a new conversation.')}</span>
      <Button onClick={onNewConversation} size="sm" variant="outline">{zh ? '新建对话' : 'New conversation'}</Button>
    </div>
  )
}
