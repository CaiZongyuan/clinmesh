import type { ActorInboxItem } from '@clinmesh/contracts/automation'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@clinmesh/ui/components/popover'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Separator } from '@clinmesh/ui/components/separator'
import { Tabs, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BellIcon,
  BookOpenIcon,
  CheckCheckIcon,
  CheckCircle2Icon,
  ClockIcon,
  ExternalLinkIcon,
} from 'lucide-react'
import { useState } from 'react'
import {
  listActorInbox,
  markActorInboxState,
  snoozeActorInboxItem,
} from './retrieval-automation-api.ts'
import type { WorkspaceLocale } from './workspace-i18n.ts'

export interface InboxBellPopoverProps {
  readonly locale: WorkspaceLocale
  readonly workspaceId: string
  readonly actorId: string
  readonly onNavigate: (path: string) => void
}

function inboxKindBadge(kind: ActorInboxItem['kind'], zh: boolean): { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' } {
  switch (kind) {
    case 'alert':
      return { label: zh ? '重要警示' : 'Alert', variant: 'destructive' }
    case 'approval':
      return { label: zh ? '待确认' : 'Approval', variant: 'default' }
    case 'digest':
      return { label: zh ? '前沿简报' : 'Briefing', variant: 'secondary' }
    case 'reminder':
      return { label: zh ? '定时提醒' : 'Reminder', variant: 'outline' }
    default:
      return { label: zh ? '通知' : 'Notice', variant: 'outline' }
  }
}

function targetRouteForItem(item: ActorInboxItem): string {
  if (item.kind === 'approval' || item.targetSpace === 'reminders') return '/settings/reminders'
  if (item.targetSpace === 'research') return '/research'
  if (item.targetSpace.startsWith('/')) return item.targetSpace
  return '/research'
}

export function InboxBellPopover({
  locale,
  workspaceId,
  actorId,
  onNavigate,
}: InboxBellPopoverProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [filterTab, setFilterTab] = useState<'unread' | 'snoozed' | 'all'>('unread')

  const inboxQuery = useQuery({
    queryKey: ['actor-inbox', workspaceId, actorId, filterTab],
    queryFn: ({ signal }) => listActorInbox(filterTab, signal),
    staleTime: 20_000,
    retry: false,
  })

  const markReadMutation = useMutation({
    mutationFn: (id: string) => markActorInboxState(id, 'read'),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId, actorId] })
    },
  })

  const snoozeMutation = useMutation({
    mutationFn: (id: string) => snoozeActorInboxItem(id, 180),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId, actorId] })
    },
  })

  const unreadCount = inboxQuery.data?.unreadCount ?? 0
  const items = inboxQuery.data?.items ?? []

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            aria-label={zh ? `消息与提醒（${unreadCount} 条未读）` : `Notifications (${unreadCount} unread)`}
            className="relative"
            data-testid="topbar-inbox-bell"
            size="icon"
            title={zh ? '消息与简报提醒' : 'Notifications & Briefings'}
            type="button"
            variant="ghost"
          />
        }
      >
        <BellIcon aria-hidden="true" className="size-4" />
        {unreadCount > 0 ? (
          <span
            aria-hidden="true"
            className="absolute top-1.5 right-1.5 size-2 rounded-full bg-destructive ring-2 ring-card"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[360px] p-0" data-testid="topbar-inbox-popover">
        <div className="flex items-center justify-between px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">{zh ? '消息与简报' : 'Notifications'}</span>
            {unreadCount > 0 ? (
              <Badge variant="secondary">{unreadCount}</Badge>
            ) : null}
          </div>
          <Button
            onClick={() => {
              setOpen(false)
              onNavigate('/settings/reminders')
            }}
            size="xs"
            type="button"
            variant="ghost"
          >
            <span>{zh ? '定时与简报' : 'Schedules'}</span>
            <ExternalLinkIcon aria-hidden="true" className="ml-1 size-3" />
          </Button>
        </div>

        <div className="px-3 pb-2">
          <Tabs onValueChange={value => setFilterTab(value as 'unread' | 'snoozed' | 'all')} value={filterTab}>
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="unread">{zh ? '未读' : 'Unread'}</TabsTrigger>
              <TabsTrigger value="snoozed">{zh ? '稍后提醒' : 'Snoozed'}</TabsTrigger>
              <TabsTrigger value="all">{zh ? '全部' : 'All'}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <Separator />

        <ScrollArea className="max-h-80">
          {items.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center text-muted-foreground">
              <CheckCircle2Icon aria-hidden="true" className="size-5 opacity-60" />
              <p className="text-xs">
                {filterTab === 'unread'
                  ? (zh ? '目前没有未读提醒，保持专注接诊。' : 'All caught up.')
                  : (zh ? '暂无符合条件的提醒记录。' : 'No notifications here.')}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {items.map((item) => {
                const badge = inboxKindBadge(item.kind, zh)
                return (
                  <div className="flex flex-col gap-1.5 px-3.5 py-3 transition-colors hover:bg-muted/40" key={item.id}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        {item.kind === 'alert' ? (
                          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
                        ) : (
                          <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                      </div>
                      <span className="text-[11px] text-muted-foreground">{item.createdAt.slice(5, 16).replace('T', ' ')}</span>
                    </div>
                    <Button
                      className="h-auto justify-start p-0 text-left font-medium text-foreground whitespace-normal hover:underline"
                      onClick={() => {
                        if (item.state === 'unread') markReadMutation.mutate(item.id)
                        setOpen(false)
                        onNavigate(targetRouteForItem(item))
                      }}
                      type="button"
                      variant="link"
                    >
                      {item.title}
                    </Button>
                    {item.body ? (
                      <p className="line-clamp-2 text-xs text-muted-foreground">{item.body}</p>
                    ) : null}
                    <div className="flex items-center justify-between pt-0.5">
                      <span className="truncate text-[11px] text-muted-foreground">{item.reason}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        {item.state === 'unread' ? (
                          <>
                            <Button
                              aria-label={zh ? '3小时后再提醒' : 'Snooze 3 hours'}
                              onClick={() => snoozeMutation.mutate(item.id)}
                              size="xs"
                              title={zh ? '3小时后再提醒' : 'Snooze 3h'}
                              type="button"
                              variant="ghost"
                            >
                              <ClockIcon aria-hidden="true" className="size-3" />
                            </Button>
                            <Button
                              aria-label={zh ? '标记已读' : 'Mark as read'}
                              onClick={() => markReadMutation.mutate(item.id)}
                              size="xs"
                              title={zh ? '标记已读' : 'Mark read'}
                              type="button"
                              variant="ghost"
                            >
                              <CheckCheckIcon aria-hidden="true" className="size-3" />
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}
