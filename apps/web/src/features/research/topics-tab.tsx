import type {
  AcademicApiSourceKind,
  CreateResearchTopicRequest,
  ResearchRefreshPolicy,
  ResearchSourceConfig,
  ResearchTopic,
  SyncResearchTopicResponse,
} from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Empty, EmptyDescription, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { PlusIcon, RefreshCwIcon, Settings2Icon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'
import type { ResearchLocale } from './source-config-sheet.tsx'

const TOPIC_SOURCE_OPTIONS: readonly {
  readonly kind: AcademicApiSourceKind
  readonly labelZh: string
  readonly labelEn: string
}[] = [
  { kind: 'pubmed', labelZh: 'PubMed', labelEn: 'PubMed' },
  { kind: 'europe-pmc', labelZh: 'Europe PMC (JATS)', labelEn: 'Europe PMC (JATS)' },
  { kind: 'openalex', labelZh: 'OpenAlex', labelEn: 'OpenAlex' },
  { kind: 'clinicaltrials', labelZh: 'ClinicalTrials.gov', labelEn: 'ClinicalTrials.gov' },
  { kind: 'preprints', labelZh: '预印本 (arXiv/bioRxiv/medRxiv)', labelEn: 'Preprints (arXiv/bioRxiv/medRxiv)' },
  { kind: 'zotero-local', labelZh: 'Zotero Local', labelEn: 'Zotero Local' },
]

export function TopicsTab({
  locale,
  topics,
  sourceConfig,
  creating,
  syncingTopicId,
  lastSyncSummary,
  errorMessage,
  onCreateTopic,
  onSyncTopic,
  onDeleteTopic,
  onOpenSourceConfig,
}: {
  locale: ResearchLocale
  topics: readonly ResearchTopic[]
  sourceConfig: ResearchSourceConfig | undefined
  creating: boolean
  syncingTopicId: string | null
  lastSyncSummary: SyncResearchTopicResponse | null
  errorMessage: string | null
  onCreateTopic: (input: CreateResearchTopicRequest, callbacks?: { readonly onSuccess?: () => void }) => void
  onSyncTopic: (topicId: string) => void
  onDeleteTopic: (topicId: string) => void
  onOpenSourceConfig: () => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [queriesText, setQueriesText] = useState('')
  const [meshText, setMeshText] = useState('')
  const [journalsText, setJournalsText] = useState('')
  const [refreshPolicy, setRefreshPolicy] = useState<ResearchRefreshPolicy>('daily')
  const [enabledSources, setEnabledSources] = useState<AcademicApiSourceKind[]>([
    'pubmed',
    'europe-pmc',
    'openalex',
    'clinicaltrials',
  ])

  const toggleTopicSource = (sourceKind: AcademicApiSourceKind, checked: boolean) => {
    setEnabledSources((prev) => {
      if (checked) return prev.includes(sourceKind) ? prev : [...prev, sourceKind]
      return prev.filter(s => s !== sourceKind)
    })
  }

  const handleCreate = () => {
    const queries = queriesText
      .split(/[\n;]/)
      .map(s => s.trim())
      .filter(Boolean)
    if (!title.trim() || queries.length === 0 || enabledSources.length === 0) return

    const meshTerms = meshText.split(/[,;，]/).map(s => s.trim()).filter(Boolean)
    const preferredJournals = journalsText.split(/[,;，]/).map(s => s.trim()).filter(Boolean)

    onCreateTopic(
      {
        title: title.trim(),
        description: description.trim(),
        queries,
        meshTerms,
        preferredJournals,
        relatedDatasetIds: [],
        enabledSources: [...enabledSources],
        refreshPolicy,
      },
      {
        onSuccess: () => {
          setTitle('')
          setDescription('')
          setQueriesText('')
          setMeshText('')
          setJournalsText('')
        },
      },
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Connector Summary Banner */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div>
            <CardTitle className="text-sm">
              {zh ? '科研数据源连接器状态' : 'Academic & Web Connector Status'}
            </CardTitle>
            <CardDescription className="text-xs">
              {zh
                ? '免费官方学术 API 开箱即用；可选配置本机 Firecrawl Local 扩展公开指南/网页采集能力。'
                : 'Free official APIs work out of the box; optionally connect Firecrawl Local for allowlisted web markdown capture.'}
            </CardDescription>
          </div>
          <Button
            data-testid="open-source-config-drawer-btn"
            onClick={onOpenSourceConfig}
            size="sm"
            type="button"
            variant="outline"
          >
            <Settings2Icon aria-hidden="true" className="size-4" />
            <span>{zh ? '数据源配置' : 'Source Settings'}</span>
          </Button>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-1.5">
          <Badge variant={sourceConfig?.pubmed.enabled !== false ? 'success' : 'secondary'}>
            PubMed {sourceConfig?.pubmed.hasApiKey ? '(Key)' : '(Free)'}
          </Badge>
          <Badge variant={sourceConfig?.europePmc.enabled !== false ? 'success' : 'secondary'}>
            Europe PMC {sourceConfig?.europePmc.preferFullTextXml !== false ? '(JATS XML)' : ''}
          </Badge>
          <Badge variant={sourceConfig?.openalex.enabled !== false ? 'success' : 'secondary'}>
            OpenAlex
          </Badge>
          <Badge variant={sourceConfig?.clinicalTrials.enabled !== false ? 'success' : 'secondary'}>
            ClinicalTrials.gov
          </Badge>
          <Badge variant={sourceConfig?.preprints.enabled !== false ? 'success' : 'secondary'}>
            {zh ? '预印本' : 'Preprints'}
          </Badge>
          <Badge variant={sourceConfig?.zoteroLocal.enabled ? 'info' : 'outline'}>
            Zotero Local: {sourceConfig?.zoteroLocal.enabled ? 'ON' : 'OFF'}
          </Badge>
          <Badge variant={sourceConfig?.firecrawl.enabled ? 'info' : 'outline'}>
            Firecrawl Local: {sourceConfig?.firecrawl.enabled ? 'ON' : 'OFF'}
          </Badge>
        </CardContent>
      </Card>

      {errorMessage ? (
        <Alert variant="destructive">
          <AlertTitle>{zh ? '操作失败' : 'Operation Failed'}</AlertTitle>
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {lastSyncSummary ? (
        <Alert data-testid="topic-sync-summary-alert">
          <AlertTitle>
            {zh ? `课题「${lastSyncSummary.topic.title}」同步完成` : `Synced topic "${lastSyncSummary.topic.title}"`}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {zh
              ? `新增 ${lastSyncSummary.insertedCount} 篇 · 更新版本/撤稿信息 ${lastSyncSummary.updatedCount} 篇 · 按 PMID/DOI 去重跳过 ${lastSyncSummary.deduplicatedCount} 篇。`
              : `Inserted ${lastSyncSummary.insertedCount} · Updated ${lastSyncSummary.updatedCount} · Deduplicated ${lastSyncSummary.deduplicatedCount}.`}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Create New Research Topic */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">{zh ? '新建科研关注课题' : 'Create Research Topic'}</CardTitle>
          <CardDescription className="text-xs">
            {zh
              ? '定义检索式、MeSH 主题词与目标期刊，一键跨源增量同步并自动按 PMID/DOI 去重。'
              : 'Configure search queries, MeSH terms, and target journals for one-click deduplicated syncing.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="research-topic-title">{zh ? '课题名称' : 'Topic Title'}</Label>
            <Input
              data-testid="topic-title-input"
              id="research-topic-title"
              onChange={e => setTitle(e.currentTarget.value)}
              placeholder={zh ? '例如：心肾综合征与 SGLT2i 长期结局' : 'e.g. Cardiorenal Syndrome & SGLT2i Outcomes'}
              value={title}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>{zh ? '刷新频率' : 'Refresh Policy'}</Label>
            <Select
              items={[
                { value: 'manual', label: zh ? '手动触发' : 'Manual' },
                { value: 'daily', label: zh ? '每日简报' : 'Daily' },
                { value: 'weekly', label: zh ? '每周汇总' : 'Weekly' },
              ]}
              onValueChange={(val) => {
                if (val === 'manual' || val === 'daily' || val === 'weekly') {
                  setRefreshPolicy(val)
                }
              }}
              value={refreshPolicy}
            >
              <SelectTrigger aria-label={zh ? '刷新频率' : 'Refresh Policy'} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="manual">{zh ? '手动触发' : 'Manual'}</SelectItem>
                <SelectItem value="daily">{zh ? '每日简报' : 'Daily'}</SelectItem>
                <SelectItem value="weekly">{zh ? '每周汇总' : 'Weekly'}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5 md:col-span-2">
            <Label htmlFor="research-topic-queries">{zh ? '检索关键词 / 检索式（每行或分号分隔）' : 'Queries (one per line or semicolon-separated)'}</Label>
            <Textarea
              data-testid="topic-queries-input"
              id="research-topic-queries"
              onChange={e => setQueriesText(e.currentTarget.value)}
              placeholder={zh ? 'empagliflozin chronic kidney disease\nSGLT2 inhibitor heart failure' : 'empagliflozin chronic kidney disease'}
              rows={2}
              value={queriesText}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="research-topic-mesh">{zh ? 'MeSH 主题词（逗号分隔）' : 'MeSH Terms (comma-separated)'}</Label>
            <Input
              id="research-topic-mesh"
              onChange={e => setMeshText(e.currentTarget.value)}
              placeholder="Heart Failure, Renal Insufficiency, Chronic"
              value={meshText}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="research-topic-journals">{zh ? '重点关注期刊（逗号分隔）' : 'Preferred Journals'}</Label>
            <Input
              id="research-topic-journals"
              onChange={e => setJournalsText(e.currentTarget.value)}
              placeholder="NEJM, Lancet, JAMA, Circulation"
              value={journalsText}
            />
          </div>

          <div className="flex flex-col gap-1.5 md:col-span-2">
            <Label htmlFor="research-topic-desc">{zh ? '课题说明' : 'Description'}</Label>
            <Input
              id="research-topic-desc"
              onChange={e => setDescription(e.currentTarget.value)}
              placeholder={zh ? '可选：记录研究假设或关联数据集背景' : 'Optional research hypothesis or dataset notes'}
              value={description}
            />
          </div>

          <div className="flex flex-col gap-1.5 md:col-span-2">
            <Label>{zh ? '启用学术数据源（至少勾选 1 项）' : 'Enabled Academic Sources (select at least 1)'}</Label>
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted/20 px-3 py-2">
              {TOPIC_SOURCE_OPTIONS.map((opt) => {
                const checkboxId = `topic-source-${opt.kind}`
                const checked = enabledSources.includes(opt.kind)
                return (
                  <div className="flex items-center gap-1.5" key={opt.kind}>
                    <Checkbox
                      aria-label={zh ? opt.labelZh : opt.labelEn}
                      checked={checked}
                      data-testid={`topic-source-checkbox-${opt.kind}`}
                      id={checkboxId}
                      onCheckedChange={next => toggleTopicSource(opt.kind, next)}
                    />
                    <Label className="cursor-pointer text-xs font-normal" htmlFor={checkboxId}>
                      {zh ? opt.labelZh : opt.labelEn}
                    </Label>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="flex justify-end md:col-span-2">
            <Button
              data-testid="create-topic-btn"
              disabled={creating || title.trim().length === 0 || queriesText.trim().length === 0 || enabledSources.length === 0}
              onClick={handleCreate}
              type="button"
            >
              <PlusIcon aria-hidden="true" className="size-4" />
              <span>{creating ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建关注课题' : 'Create Topic')}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Topic List */}
      {topics.length === 0 ? (
        <Empty>
          <EmptyTitle>{zh ? '尚未创建科研关注课题' : 'No research topics yet'}</EmptyTitle>
          <EmptyDescription>
            {zh
              ? '创建 1 个或多个专科关注课题，系统可定期或手动跨学术源抓取新论文并自动去重。'
              : 'Create specialty topics to track and sync new literature with automatic deduplication.'}
          </EmptyDescription>
        </Empty>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {topics.map(topic => (
            <Card data-testid={`topic-card-${topic.id}`} key={topic.id}>
              <CardHeader className="pb-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <CardTitle className="text-sm">{topic.title}</CardTitle>
                    {topic.description ? (
                      <CardDescription className="mt-0.5 text-xs">{topic.description}</CardDescription>
                    ) : null}
                  </div>
                  <Badge variant="outline">{topic.refreshPolicy}</Badge>
                </div>
              </CardHeader>
              <CardContent className="flex flex-col gap-2.5 text-xs">
                <div className="flex flex-wrap gap-1">
                  {topic.queries.map(q => (
                    <Badge key={q} variant="secondary">{q}</Badge>
                  ))}
                  {topic.meshTerms.map(m => (
                    <Badge key={`mesh-${m}`} variant="outline">MeSH: {m}</Badge>
                  ))}
                </div>
                <div className="flex items-center justify-between text-muted-foreground">
                  <span>
                    {zh ? `已追踪 ${topic.paperCount} 篇文献` : `${topic.paperCount} tracked papers`}
                  </span>
                  <span>
                    {topic.lastSyncedAt
                      ? (zh ? `上次同步：${topic.lastSyncedAt.slice(0, 16).replace('T', ' ')}` : `Last sync: ${topic.lastSyncedAt.slice(0, 16)}`)
                      : (zh ? '尚未同步' : 'Never synced')}
                  </span>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button
                    data-testid={`sync-topic-btn-${topic.id}`}
                    disabled={syncingTopicId === topic.id}
                    onClick={() => onSyncTopic(topic.id)}
                    size="xs"
                    type="button"
                  >
                    <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                    <span>
                      {syncingTopicId === topic.id
                        ? (zh ? '同步中…' : 'Syncing…')
                        : (zh ? '立即同步' : 'Sync Now')}
                    </span>
                  </Button>
                  <Button
                    aria-label={zh ? '删除课题' : 'Delete topic'}
                    data-agent-confirm=""
                    data-testid={`delete-topic-btn-${topic.id}`}
                    onClick={() => onDeleteTopic(topic.id)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2Icon aria-hidden="true" className="size-3.5" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}
