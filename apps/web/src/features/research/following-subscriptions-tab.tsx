import type { ResearchDigest, ResearchSubscription } from '@clinmesh/contracts/retrieval'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { Switch } from '@clinmesh/ui/components/switch'
import {
  FileTextIcon,
  PlusIcon,
  RefreshCwIcon,
  RssIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react'
import { useState } from 'react'
import { formatSourceKindLabel, type ResearchLocale } from './types.ts'

export interface FollowingSubscriptionsTabProps {
  readonly locale: ResearchLocale
  readonly subscriptions: readonly ResearchSubscription[]
  readonly digests: readonly ResearchDigest[]
  readonly isSyncing: boolean
  readonly isGeneratingDigest: boolean
  readonly isBootstrapping?: boolean | undefined
  readonly onOpenSubscribeDialog: () => void
  readonly onBootstrapDefaults?: (() => void) | undefined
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
  isBootstrapping = false,
  onOpenSubscribeDialog,
  onBootstrapDefaults,
  onToggleSubscription,
  onChangePushMode,
  onDeleteSubscription,
  onSyncSource,
  onGenerateDigest,
}: FollowingSubscriptionsTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [selectedDigest, setSelectedDigest] = useState<ResearchDigest | null>(null)

  return (
    <div className="flex w-full flex-col gap-5" data-testid="radar-following-tab">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div>
            <CardTitle className="text-base">{zh ? '我关注的医学期刊与专题雷达' : 'Followed Journals & Clinical Topics'}</CardTitle>
            <CardDescription>
              {zh
                ? '按设定节奏自动去重追踪顶刊与疾病专题，仅向您推送命中临床关注词的新进展。'
                : 'Followed sources sync automatically with per-doctor keyword filters.'}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {subscriptions.length === 0 && onBootstrapDefaults ? (
              <Button disabled={isBootstrapping} onClick={onBootstrapDefaults} size="sm" type="button" variant="outline">
                <SparklesIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                {zh ? '加载推荐默认订阅' : 'Load Defaults'}
              </Button>
            ) : null}
            <Button onClick={onOpenSubscribeDialog} size="sm" type="button">
              <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              {zh ? '关注期刊 / 专题' : 'Follow Source'}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          {subscriptions.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-8 text-center">
              <p className="max-w-md text-sm text-muted-foreground">
                {zh ? '暂未关注任何医学期刊或临床专题，可一键启用推荐默认关注并载入精选前沿，或手动搜索任意期刊添加。' : 'Not following any journals or topics yet.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {onBootstrapDefaults ? (
                  <Button disabled={isBootstrapping} onClick={onBootstrapDefaults} size="sm" type="button">
                    <SparklesIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    {isBootstrapping ? (zh ? '正在启用…' : 'Configuring...') : (zh ? '一键启用推荐默认关注与精选前沿' : 'Enable Starter Defaults')}
                  </Button>
                ) : null}
                <Button onClick={onOpenSubscribeDialog} size="sm" type="button" variant="outline">
                  <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  {zh ? '搜索并关注期刊' : 'Search & Follow'}
                </Button>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {subscriptions.map(sub => (
                <div className="flex flex-wrap items-center justify-between gap-3 py-3.5 first:pt-1 last:pb-1" key={sub.id}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <RssIcon aria-hidden="true" className="size-3.5 text-info" />
                      <span className="text-sm font-medium text-foreground">{sub.sourceName ?? sub.sourceId}</span>
                      {sub.sourceKind ? (
                        <Badge variant="outline">{formatSourceKindLabel(sub.sourceKind, zh)}</Badge>
                      ) : null}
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

      {/* Historical Briefings — clickable to open full reader sheet */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div>
            <CardTitle className="text-base">{zh ? '历史医学前沿简报' : 'Recent Briefings'}</CardTitle>
            <CardDescription>
              {zh ? '点击任意简报展开全文阅读；系统会自动投递至顶栏消息信箱与已配置的外部推送通道。' : 'Click any briefing to read full details.'}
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
              {zh ? '生成今日早报' : 'Daily'}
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
              {zh ? '暂无已生成的简报，可点击右上角立即生成今日医学前沿早报。' : 'No briefings generated yet.'}
            </p>
          ) : (
            <div className="divide-y divide-border">
              {digests.map(digest => (
                <div className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-1 last:pb-1" key={digest.id}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        className="h-auto p-0 text-left text-sm font-medium text-foreground hover:text-info"
                        onClick={() => setSelectedDigest(digest)}
                        type="button"
                        variant="link"
                      >
                        {digest.title}
                      </Button>
                      <Badge className="tabular-nums" variant="outline">
                        {zh ? `收录 ${digest.itemIds.length} 篇` : `${digest.itemIds.length} items`}
                      </Badge>
                    </div>
                    <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
                      {digest.summary.replaceAll('**', '')}
                    </p>
                  </div>
                  <Button onClick={() => setSelectedDigest(digest)} size="xs" type="button" variant="ghost">
                    {zh ? '展开全文' : 'Read'}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Sheet onOpenChange={open => { if (!open) setSelectedDigest(null) }} open={selectedDigest !== null}>
        <SheetContent className="flex w-full flex-col p-0 sm:max-w-xl" side="right">
          {selectedDigest ? (
            <>
              <SheetHeader className="border-b px-6 py-4 text-left">
                <SheetTitle className="font-serif text-lg font-semibold">{selectedDigest.title}</SheetTitle>
                <SheetDescription className="text-xs text-muted-foreground tabular-nums">
                  {selectedDigest.createdAt.slice(0, 16).replace('T', ' ')} · {zh ? `共收录 ${selectedDigest.itemIds.length} 篇文献` : `${selectedDigest.itemIds.length} items`}
                </SheetDescription>
              </SheetHeader>
              <ScrollArea className="min-h-0 flex-1">
                <div className="px-6 py-5">
                  <div className="rounded-lg border border-border bg-muted/20 p-4 text-sm leading-7 whitespace-pre-wrap">
                    {selectedDigest.summary.replaceAll('**', '')}
                  </div>
                </div>
              </ScrollArea>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  )
}
