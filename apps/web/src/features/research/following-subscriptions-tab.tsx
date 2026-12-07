import type { ResearchDigest, ResearchSubscription } from '@clinmesh/contracts/retrieval'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Switch } from '@clinmesh/ui/components/switch'
import {
  FileTextIcon,
  PlusIcon,
  RefreshCwIcon,
  RssIcon,
  Trash2Icon,
} from 'lucide-react'
import type { ResearchLocale } from './source-config-sheet.tsx'

export interface FollowingSubscriptionsTabProps {
  readonly locale: ResearchLocale
  readonly subscriptions: readonly ResearchSubscription[]
  readonly digests: readonly ResearchDigest[]
  readonly isSyncing: boolean
  readonly isGeneratingDigest: boolean
  readonly onOpenSubscribeDialog: () => void
  readonly onToggleSubscription: (id: string, enabled: boolean) => void
  readonly onChangePushMode: (id: string, pushMode: ResearchSubscription['pushMode']) => void
  readonly onDeleteSubscription: (id: string) => void
  readonly onSyncSource: (sourceId: string) => void
  readonly onGenerateDigest: (period: 'daily' | 'weekly') => void
}

export function FollowingSubscriptionsTab({
  locale,
  subscriptions,
  digests,
  isSyncing,
  isGeneratingDigest,
  onOpenSubscribeDialog,
  onToggleSubscription,
  onChangePushMode,
  onDeleteSubscription,
  onSyncSource,
  onGenerateDigest,
}: FollowingSubscriptionsTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6" data-testid="radar-following-tab">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div>
            <CardTitle className="text-base">{zh ? '我关注的医学期刊与前沿源' : 'Followed Journals & Feeds'}</CardTitle>
            <CardDescription>
              {zh
                ? '每个关注项都会自动按设定频率去重抓取，仅向您推送命中关注关键词的新进展。'
                : 'Followed sources sync automatically with per-doctor keyword filters.'}
            </CardDescription>
          </div>
          <Button onClick={onOpenSubscribeDialog} size="sm" type="button">
            <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
            {zh ? '关注期刊 / RSS' : 'Follow Source'}
          </Button>
        </CardHeader>
        <CardContent className="pt-0">
          {subscriptions.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {zh ? '暂未关注任何期刊或 RSS 源，点击右上角按钮即可添加。' : 'Not following any journals or RSS feeds yet.'}
            </p>
          ) : (
            <div className="divide-y divide-border">
              {subscriptions.map(sub => (
                <div className="flex flex-wrap items-center justify-between gap-3 py-3.5 first:pt-1 last:pb-1" key={sub.id}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <RssIcon aria-hidden="true" className="size-3.5 text-primary" />
                      <span className="text-sm font-medium">{sub.sourceName ?? sub.sourceId}</span>
                      {sub.sourceKind ? <Badge variant="outline">{sub.sourceKind}</Badge> : null}
                      {sub.filterKeywords.map(kw => (
                        <Badge key={kw} variant="secondary">{kw}</Badge>
                      ))}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Select
                      onValueChange={(v) => {
                        if (v) onChangePushMode(sub.id, v as ResearchSubscription['pushMode'])
                      }}
                      value={sub.pushMode}
                    >
                      <SelectTrigger className="h-8 w-32 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="daily-digest">{zh ? '每日早报' : 'Daily digest'}</SelectItem>
                        <SelectItem value="weekly-digest">{zh ? '每周摘要' : 'Weekly digest'}</SelectItem>
                        <SelectItem value="instant">{zh ? '即时提醒' : 'Instant'}</SelectItem>
                        <SelectItem value="feed-only">{zh ? '仅动态流' : 'Feed only'}</SelectItem>
                      </SelectContent>
                    </Select>

                    <Switch
                      aria-label={zh ? `启停关注 ${sub.sourceName ?? sub.id}` : `Toggle ${sub.sourceName ?? sub.id}`}
                      checked={sub.enabled}
                      onCheckedChange={checked => onToggleSubscription(sub.id, checked)}
                    />

                    <Button
                      disabled={isSyncing}
                      onClick={() => onSyncSource(sub.sourceId)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <RefreshCwIcon aria-hidden="true" className="mr-1 size-3" />
                      {zh ? '同步' : 'Sync'}
                    </Button>

                    <Button
                      aria-label={zh ? '取消关注' : 'Unfollow'}
                      data-agent-confirm="true"
                      onClick={() => onDeleteSubscription(sub.id)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2Icon aria-hidden="true" className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Historical Briefings */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div>
            <CardTitle className="text-base">{zh ? '历史医学前沿简报' : 'Recent Briefings'}</CardTitle>
            <CardDescription>
              {zh ? '自动汇编未读前沿文献，同步投递至顶栏提醒与外部推送通道。' : 'Periodic summaries delivered to your inbox and webhooks.'}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button
              disabled={isGeneratingDigest}
              onClick={() => onGenerateDigest('daily')}
              size="xs"
              type="button"
              variant="outline"
            >
              <FileTextIcon aria-hidden="true" className="mr-1 size-3" />
              {zh ? '生成今日简报' : 'Daily'}
            </Button>
            <Button
              disabled={isGeneratingDigest}
              onClick={() => onGenerateDigest('weekly')}
              size="xs"
              type="button"
              variant="outline"
            >
              {zh ? '生成周报' : 'Weekly'}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          {digests.length === 0 ? (
            <p className="py-5 text-center text-xs text-muted-foreground">
              {zh ? '暂无已生成的简报，可点击右上角立即生成今日医学前沿简报。' : 'No briefings generated yet.'}
            </p>
          ) : (
            <div className="divide-y divide-border">
              {digests.map(digest => (
                <div className="space-y-1.5 py-3 first:pt-1 last:pb-1" key={digest.id}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{digest.title}</span>
                    <Badge variant="outline">{zh ? `收录 ${digest.itemIds.length} 篇` : `${digest.itemIds.length} items`}</Badge>
                  </div>
                  <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
                    {digest.summary}
                  </p>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
