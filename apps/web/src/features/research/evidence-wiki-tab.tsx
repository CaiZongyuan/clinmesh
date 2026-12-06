import {
  researchStudyDesignSchema,
  type CreateEvidenceRecordRequest,
  type EvidenceRecord,
  type LlmWikiPage,
  type LlmWikiSearchHit,
  type OfflineKnowledgeCandidateDraft,
  type ResearchEvidenceReviewStatus,
  type ResearchPaper,
  type ResearchStudyDesign,
  type UpsertLlmWikiPageRequest,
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
import { Separator } from '@clinmesh/ui/components/separator'
import { Textarea } from '@clinmesh/ui/components/textarea'
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  DownloadIcon,
  PlusIcon,
  SearchIcon,
  ShieldAlertIcon,
  XCircleIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ResearchLocale } from './source-config-sheet.tsx'

export interface EvidencePrefill {
  readonly paperId?: string | null
  readonly guidelineId?: string | null
  readonly sourceLocator: string
  readonly sourceQuote?: string | null
  readonly claim?: string
}

export function EvidenceWikiTab({
  locale,
  evidenceRecords,
  wikiPages,
  wikiHits,
  savedPapers,
  prefill,
  savingEvidence,
  savingWiki,
  exportedDraft,
  errorMessage,
  onClearPrefill,
  onCreateEvidence,
  onUpdateEvidenceStatus,
  onExportOfflineDraft,
  onSearchWiki,
  onUpsertWikiPage,
}: {
  locale: ResearchLocale
  evidenceRecords: readonly EvidenceRecord[]
  wikiPages: readonly LlmWikiPage[]
  wikiHits: readonly LlmWikiSearchHit[] | undefined
  savedPapers: readonly ResearchPaper[]
  prefill: EvidencePrefill | null
  savingEvidence: boolean
  savingWiki: boolean
  exportedDraft: OfflineKnowledgeCandidateDraft | null
  errorMessage: string | null
  onClearPrefill: () => void
  onCreateEvidence: (input: CreateEvidenceRecordRequest, callbacks?: { readonly onSuccess?: () => void }) => void
  onUpdateEvidenceStatus: (evidenceId: string, reviewStatus: ResearchEvidenceReviewStatus) => void
  onExportOfflineDraft: (evidenceId: string) => void
  onSearchWiki: (query: string) => void
  onUpsertWikiPage: (
    slug: string,
    input: UpsertLlmWikiPageRequest,
    callbacks?: { readonly onSuccess?: () => void },
  ) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'

  // Evidence composer state
  const [claim, setClaim] = useState('')
  const [population, setPopulation] = useState('')
  const [intervention, setIntervention] = useState('')
  const [comparator, setComparator] = useState('')
  const [outcome, setOutcome] = useState('')
  const [studyDesign, setStudyDesign] = useState<ResearchStudyDesign>('rct')
  const [effectEstimate, setEffectEstimate] = useState('')
  const [confidenceInterval, setConfidenceInterval] = useState('')
  const [limitations, setLimitations] = useState('')
  const [sourceLocator, setSourceLocator] = useState('')
  const [sourceQuote, setSourceQuote] = useState('')
  const [linkedPaperId, setLinkedPaperId] = useState<string | null>(null)
  const [linkedGuidelineId, setLinkedGuidelineId] = useState<string | null>(null)

  // Wiki search & editor state
  const [wikiQuery, setWikiQuery] = useState('')
  const [selectedSlug, setSelectedSlug] = useState<string>('')
  const [wikiSlugInput, setWikiSlugInput] = useState('')
  const [wikiTitle, setWikiTitle] = useState('')
  const [wikiSummary, setWikiSummary] = useState('')
  const [wikiTags, setWikiTags] = useState('')
  const [wikiBody, setWikiBody] = useState('')
  const [wikiSourcePaperIds, setWikiSourcePaperIds] = useState<string[]>([])
  const [wikiEvidenceRecordIds, setWikiEvidenceRecordIds] = useState<string[]>([])

  useEffect(() => {
    if (!prefill) return
    setLinkedPaperId(prefill.paperId ?? null)
    setLinkedGuidelineId(prefill.guidelineId ?? null)
    setSourceLocator(prefill.sourceLocator)
    setSourceQuote(prefill.sourceQuote ?? '')
    if (prefill.claim) setClaim(prefill.claim)
  }, [prefill])

  const selectWikiForEditing = (page: LlmWikiPage) => {
    setSelectedSlug(page.slug)
    setWikiSlugInput(page.slug)
    setWikiTitle(page.title)
    setWikiSummary(page.summary)
    setWikiTags(page.tags.join(', '))
    setWikiBody(page.markdownBody)
    setWikiSourcePaperIds([...page.sourcePaperIds])
    setWikiEvidenceRecordIds([...page.evidenceRecordIds])
  }

  const toggleWikiPaperLink = (paperId: string, checked: boolean) => {
    setWikiSourcePaperIds((prev) => {
      if (checked) return prev.includes(paperId) ? prev : [...prev, paperId]
      return prev.filter(id => id !== paperId)
    })
  }

  const toggleWikiEvidenceLink = (evidenceId: string, checked: boolean) => {
    setWikiEvidenceRecordIds((prev) => {
      if (checked) return prev.includes(evidenceId) ? prev : [...prev, evidenceId]
      return prev.filter(id => id !== evidenceId)
    })
  }

  const resetEvidenceForm = () => {
    setClaim('')
    setPopulation('')
    setIntervention('')
    setComparator('')
    setOutcome('')
    setEffectEstimate('')
    setConfidenceInterval('')
    setLimitations('')
    setSourceLocator('')
    setSourceQuote('')
    setLinkedPaperId(null)
    setLinkedGuidelineId(null)
    onClearPrefill()
  }

  const handleCreateEvidence = () => {
    if (!claim.trim() || !sourceLocator.trim()) return
    onCreateEvidence(
      {
        paperId: linkedPaperId,
        guidelineId: linkedGuidelineId,
        claim: claim.trim(),
        population: population.trim() || null,
        intervention: intervention.trim() || null,
        comparator: comparator.trim() || null,
        outcome: outcome.trim() || null,
        studyDesign,
        effectEstimate: effectEstimate.trim() || null,
        confidenceInterval: confidenceInterval.trim() || null,
        limitations: limitations.trim(),
        sourceLocator: sourceLocator.trim(),
        sourceQuote: sourceQuote.trim() || null,
      },
      { onSuccess: resetEvidenceForm },
    )
  }

  const handleSaveWiki = () => {
    const slug = (wikiSlugInput.trim().toLowerCase() || selectedSlug.trim().toLowerCase())
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!slug || !wikiTitle.trim()) return

    const tags = wikiTags.split(/[,;，]/).map(s => s.trim()).filter(Boolean)
    onUpsertWikiPage(
      slug,
      {
        slug,
        title: wikiTitle.trim(),
        summary: wikiSummary.trim(),
        markdownBody: wikiBody,
        tags,
        sourcePaperIds: [...wikiSourcePaperIds],
        evidenceRecordIds: [...wikiEvidenceRecordIds],
      },
      {
        onSuccess: () => {
          setSelectedSlug(slug)
        },
      },
    )
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Mandatory Clinical Knowledge Firewall Banner */}
      <Alert data-testid="clinical-firewall-banner">
        <ShieldAlertIcon aria-hidden="true" />
        <AlertTitle>
          {zh ? '探索性科研知识（与临床规则隔离）' : 'Exploratory Research Knowledge (Isolated from Clinical Rules)'}
        </AlertTitle>
        <AlertDescription className="text-xs">
          {zh
            ? '本页维护的 Evidence Record 与 LLM Wiki 严格归属探索性科研知识层，对临床 Knowledge Claim 与疾病包零写权限；如需进入临床规则，仅支持导出只读离线候选草稿并由执业医生离线审核签署及通过 Activation Gate 考卷。'
            : 'Evidence Records and LLM Wiki belong strictly to the exploratory research layer with zero write access to clinical Knowledge Claims or Disease Packs. Clinical promotion is strictly via read-only offline candidate draft export and clinician sign-off.'}
        </AlertDescription>
      </Alert>

      {errorMessage ? (
        <Alert variant="destructive">
          <AlertTitle>{zh ? '操作异常' : 'Action Error'}</AlertTitle>
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* Section 1: PICO Evidence Records */}
      <div className="grid gap-4 lg:grid-cols-12">
        <Card className="lg:col-span-5">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">{zh ? '新建 PICO 证据记录' : 'New PICO Evidence Record'}</CardTitle>
            <CardDescription className="text-xs">
              {zh
                ? '每条证据强制绑定原文定位锚点（sourceLocator），保存时自动执行矛盾核查与撤稿检测。'
                : 'Every record requires an exact source locator and runs automated contradiction & retraction checks.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5">
            <div className="flex flex-col gap-1">
              <Label htmlFor="evidence-claim-input">{zh ? '核心结论（Claim）' : 'Claim'}</Label>
              <Textarea
                data-testid="evidence-claim-input"
                id="evidence-claim-input"
                onChange={e => setClaim(e.currentTarget.value)}
                placeholder={zh ? '例如：恩格列净显著降低慢性肾脏病患者心肾复合终点风险' : 'e.g. Empagliflozin significantly reduced kidney progression or CV death'}
                rows={2}
                value={claim}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <Input
                aria-label={zh ? '研究人群 (P)' : 'Population (P)'}
                onChange={e => setPopulation(e.currentTarget.value)}
                placeholder={zh ? 'P: 研究人群' : 'P: Population'}
                value={population}
              />
              <Input
                aria-label={zh ? '干预措施 (I)' : 'Intervention (I)'}
                onChange={e => setIntervention(e.currentTarget.value)}
                placeholder={zh ? 'I: 干预措施' : 'I: Intervention'}
                value={intervention}
              />
              <Input
                aria-label={zh ? '对照 (C)' : 'Comparator (C)'}
                onChange={e => setComparator(e.currentTarget.value)}
                placeholder={zh ? 'C: 对照' : 'C: Comparator'}
                value={comparator}
              />
              <Input
                aria-label={zh ? '结局指标 (O)' : 'Outcome (O)'}
                onChange={e => setOutcome(e.currentTarget.value)}
                placeholder={zh ? 'O: 结局指标' : 'O: Outcome'}
                value={outcome}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <Select
                items={[
                  { value: 'rct', label: 'RCT' },
                  { value: 'systematic-review', label: zh ? '系统综述' : 'Systematic Review' },
                  { value: 'meta-analysis', label: 'Meta-Analysis' },
                  { value: 'cohort', label: zh ? '队列研究' : 'Cohort' },
                  { value: 'guideline', label: zh ? '临床指南' : 'Guideline' },
                  { value: 'preprint', label: zh ? '预印本' : 'Preprint' },
                  { value: 'other', label: zh ? '其他' : 'Other' },
                ]}
                onValueChange={(val) => {
                  const parsed = researchStudyDesignSchema.safeParse(val)
                  if (parsed.success) setStudyDesign(parsed.data)
                }}
                value={studyDesign}
              >
                <SelectTrigger aria-label={zh ? '研究设计' : 'Study design'} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="rct">RCT</SelectItem>
                  <SelectItem value="systematic-review">{zh ? '系统综述' : 'Systematic Review'}</SelectItem>
                  <SelectItem value="meta-analysis">Meta-Analysis</SelectItem>
                  <SelectItem value="cohort">{zh ? '队列研究' : 'Cohort'}</SelectItem>
                  <SelectItem value="guideline">{zh ? '临床指南' : 'Guideline'}</SelectItem>
                  <SelectItem value="preprint">{zh ? '预印本' : 'Preprint'}</SelectItem>
                  <SelectItem value="other">{zh ? '其他' : 'Other'}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                aria-label={zh ? '效应量' : 'Effect estimate'}
                onChange={e => setEffectEstimate(e.currentTarget.value)}
                placeholder={zh ? '效应量 (如 HR 0.72)' : 'Effect (e.g. HR 0.72)'}
                value={effectEstimate}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <Input
                aria-label={zh ? '置信区间' : 'Confidence interval'}
                onChange={e => setConfidenceInterval(e.currentTarget.value)}
                placeholder="95% CI 0.64-0.82"
                value={confidenceInterval}
              />
              <Input
                aria-label={zh ? '原文定位锚点' : 'Source locator'}
                data-testid="evidence-locator-input"
                onChange={e => setSourceLocator(e.currentTarget.value)}
                placeholder={zh ? '定位锚点（如 PMCID:PMC999 §Results）' : 'Source locator (e.g. PMID:12345 §Results)'}
                value={sourceLocator}
              />
            </div>

            <Input
              aria-label={zh ? '局限性说明' : 'Limitations'}
              onChange={e => setLimitations(e.currentTarget.value)}
              placeholder={zh ? '局限性（如中位随访 2 年，部分亚组样本量有限）' : 'Study limitations'}
              value={limitations}
            />

            <Button
              data-testid="create-evidence-btn"
              disabled={savingEvidence || !claim.trim() || !sourceLocator.trim()}
              onClick={handleCreateEvidence}
              type="button"
            >
              <PlusIcon aria-hidden="true" className="size-4" />
              <span>{savingEvidence ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存证据记录' : 'Save Evidence Record')}</span>
            </Button>
          </CardContent>
        </Card>

        <div className="flex flex-col gap-3 lg:col-span-7" data-testid="evidence-records-list">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? `PICO 证据库 (${evidenceRecords.length})` : `PICO Evidence Library (${evidenceRecords.length})`}
            </h3>
            <Badge variant="warning">
              {zh ? '探索性科研知识（与临床规则隔离）' : 'Exploratory Research Only'}
            </Badge>
          </div>

          {evidenceRecords.length === 0 ? (
            <Empty>
              <EmptyTitle>{zh ? '暂无结构化证据记录' : 'No evidence records yet'}</EmptyTitle>
              <EmptyDescription>
                {zh
                  ? '在左侧填写 PICO 与原文定位锚点，或在「论文与指南检索」页点击任意论文的「提取证据」。'
                  : 'Create a PICO evidence record on the left or click "Evidence" on any paper in Feed & Library.'}
              </EmptyDescription>
            </Empty>
          ) : (
            evidenceRecords.map(ev => (
              <Card data-testid={`evidence-card-${ev.id}`} key={ev.id}>
                <CardHeader className="pb-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="warning">
                        {zh ? '探索性科研知识（与临床规则隔离）' : 'Exploratory Research Only'}
                      </Badge>
                      <Badge variant="outline">{ev.studyDesign}</Badge>
                      <Badge
                        variant={
                          ev.reviewStatus === 'reviewed'
                            ? 'success'
                            : ev.reviewStatus === 'rejected'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {ev.reviewStatus === 'reviewed'
                          ? (zh ? '已审核' : 'Reviewed')
                          : ev.reviewStatus === 'rejected'
                            ? (zh ? '已驳回' : 'Rejected')
                            : (zh ? '草稿' : 'Draft')}
                      </Badge>
                    </div>

                    <div className="flex items-center gap-1">
                      <Button
                        aria-label={zh ? '标记为已审核' : 'Mark reviewed'}
                        onClick={() => onUpdateEvidenceStatus(ev.id, 'reviewed')}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        <CheckCircle2Icon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '审核通过' : 'Review'}</span>
                      </Button>
                      <Button
                        aria-label={zh ? '驳回证据' : 'Reject evidence'}
                        onClick={() => onUpdateEvidenceStatus(ev.id, 'rejected')}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <XCircleIcon aria-hidden="true" className="size-3.5" />
                      </Button>
                      <Button
                        data-testid={`export-offline-draft-btn-${ev.id}`}
                        onClick={() => onExportOfflineDraft(ev.id)}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        <DownloadIcon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '导出离线候选草稿' : 'Export Offline Draft'}</span>
                      </Button>
                    </div>
                  </div>
                  <CardTitle className="mt-1 text-sm leading-snug">{ev.claim}</CardTitle>
                  <CardDescription className="font-mono text-xs">
                    {zh ? '原文定位：' : 'Locator: '}{ev.sourceLocator}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-2 text-xs">
                  <div className="grid grid-cols-2 gap-1.5 rounded-md border border-border bg-muted/30 p-2">
                    <div>
                      <span className="font-medium text-foreground">P: </span>
                      <span className="text-muted-foreground">{ev.population || '—'}</span>
                    </div>
                    <div>
                      <span className="font-medium text-foreground">I: </span>
                      <span className="text-muted-foreground">{ev.intervention || '—'}</span>
                    </div>
                    <div>
                      <span className="font-medium text-foreground">C: </span>
                      <span className="text-muted-foreground">{ev.comparator || '—'}</span>
                    </div>
                    <div>
                      <span className="font-medium text-foreground">O: </span>
                      <span className="text-muted-foreground">{ev.outcome || '—'}</span>
                    </div>
                  </div>
                  {ev.effectEstimate || ev.confidenceInterval ? (
                    <div className="font-mono text-xs text-foreground">
                      {[ev.effectEstimate, ev.confidenceInterval].filter(Boolean).join(' · ')}
                    </div>
                  ) : null}
                  {ev.limitations ? (
                    <p className="text-muted-foreground">
                      <span className="font-medium text-foreground">{zh ? '局限性：' : 'Limitations: '}</span>
                      {ev.limitations}
                    </p>
                  ) : null}
                  {ev.contradictionFlags.length > 0 ? (
                    <div className="flex flex-col gap-1 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-destructive">
                      {ev.contradictionFlags.map(flag => (
                        <div className="flex items-center gap-1.5" key={flag}>
                          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          <span>{flag}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            ))
          )}

          {exportedDraft ? (
            <Card data-testid="offline-candidate-draft-preview">
              <CardHeader className="pb-2">
                <CardTitle className="text-xs">
                  {zh
                    ? '离线知识管线候选草稿（只读 JSON，须人工审核签署）'
                    : 'Offline Knowledge Pipeline Candidate Draft (Read-Only JSON)'}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted p-2.5 font-mono text-[11px] text-foreground">
                  {JSON.stringify(exportedDraft, null, 2)}
                </pre>
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>

      <Separator />

      {/* Section 2: Searchable Markdown LLM Wiki */}
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="flex flex-col gap-3 lg:col-span-5">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <BookOpenIcon aria-hidden="true" className="size-4" />
              <span>{zh ? `科研 LLM Wiki (${wikiPages.length})` : `Research LLM Wiki (${wikiPages.length})`}</span>
            </h3>
            <Button
              onClick={() => {
                setSelectedSlug('')
                setWikiSlugInput('')
                setWikiTitle('')
                setWikiSummary('')
                setWikiTags('')
                setWikiBody('')
                setWikiSourcePaperIds([])
                setWikiEvidenceRecordIds([])
              }}
              size="xs"
              type="button"
              variant="outline"
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '新建词条' : 'New Page'}</span>
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <Input
              aria-label={zh ? '全文检索 LLM Wiki' : 'Full-text search LLM Wiki'}
              data-testid="wiki-search-input"
              onChange={e => setWikiQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSearchWiki(wikiQuery)
              }}
              placeholder={zh ? '检索 Wiki 词条（支持中英文 BM25 排序）…' : 'Search Wiki pages (bilingual ranked search)…'}
              value={wikiQuery}
            />
            <Button
              data-testid="wiki-search-btn"
              onClick={() => onSearchWiki(wikiQuery)}
              size="sm"
              type="button"
              variant="outline"
            >
              <SearchIcon aria-hidden="true" className="size-4" />
            </Button>
          </div>

          {wikiPages.length === 0 ? (
            <Empty>
              <EmptyTitle>{zh ? '暂无 LLM Wiki 页面' : 'No LLM Wiki pages yet'}</EmptyTitle>
              <EmptyDescription>
                {zh
                  ? '在右侧编写或由 Research Agent 维护基于原文锚点提炼的 Markdown 科研笔记。'
                  : 'Author or update evidence-backed Markdown research notes on the right.'}
              </EmptyDescription>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2" data-testid="wiki-page-list">
              {wikiPages.map((page) => {
                const hit = wikiHits?.find(h => h.page.id === page.id)
                return (
                  <Card
                    className={selectedSlug === page.slug ? 'border-primary' : undefined}
                    data-testid={`wiki-card-${page.slug}`}
                    key={page.id}
                  >
                    <CardHeader className="pb-2">
                      <div className="flex items-center justify-between gap-2">
                        <CardTitle className="text-sm">{page.title}</CardTitle>
                        <Badge variant="outline">v{page.version}</Badge>
                      </div>
                      <CardDescription className="font-mono text-[11px]">/{page.slug}</CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
                      <p className="line-clamp-2">{hit?.snippet ?? (page.summary || page.markdownBody)}</p>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-1">
                          {page.tags.map(t => (
                            <Badge key={t} variant="secondary">{t}</Badge>
                          ))}
                        </div>
                        <Button
                          data-testid={`wiki-edit-btn-${page.slug}`}
                          onClick={() => selectWikiForEditing(page)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {zh ? '查看 / 编辑' : 'Open / Edit'}
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          )}
        </div>

        <Card className="lg:col-span-7">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">
              {selectedSlug
                ? (zh ? `编辑 LLM Wiki：/${selectedSlug}` : `Edit LLM Wiki: /${selectedSlug}`)
                : (zh ? '撰写 / 更新 LLM Wiki 词条' : 'Author / Update LLM Wiki Page')}
            </CardTitle>
            <CardDescription className="text-xs">
              {zh
                ? 'Markdown 正文支持关联源论文与 Evidence Record 溯源，每次保存自动递增版本号。'
                : 'Markdown body linked to source papers and Evidence Records; each save increments the version.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5">
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="wiki-slug">{zh ? 'Slug（英文连字符）' : 'Slug'}</Label>
                <Input
                  data-testid="wiki-slug-input"
                  id="wiki-slug"
                  onChange={e => setWikiSlugInput(e.currentTarget.value)}
                  placeholder="sglt2-ckd-synthesis"
                  value={wikiSlugInput}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="wiki-title">{zh ? '词条标题' : 'Title'}</Label>
                <Input
                  data-testid="wiki-title-input"
                  id="wiki-title"
                  onChange={e => setWikiTitle(e.currentTarget.value)}
                  placeholder={zh ? 'SGLT2 抑制剂与心肾保护证据综述' : 'SGLT2i Cardiorenal Evidence Synthesis'}
                  value={wikiTitle}
                />
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                aria-label={zh ? '词条摘要' : 'Summary'}
                onChange={e => setWikiSummary(e.currentTarget.value)}
                placeholder={zh ? '一句话核心摘要' : 'One-line summary'}
                value={wikiSummary}
              />
              <Input
                aria-label={zh ? '标签' : 'Tags'}
                onChange={e => setWikiTags(e.currentTarget.value)}
                placeholder={zh ? '标签（逗号分隔，如 CKD, SGLT2i）' : 'Tags (comma-separated)'}
                value={wikiTags}
              />
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="wiki-markdown">{zh ? 'Markdown 知识正文' : 'Markdown Body'}</Label>
              <Textarea
                className="font-mono text-xs"
                data-testid="wiki-body-input"
                id="wiki-markdown"
                onChange={e => setWikiBody(e.currentTarget.value)}
                placeholder={zh ? '## 关键证据汇总\n- [PMID:12345678] ...' : '## Key Evidence\n- [PMID:12345678] ...'}
                rows={8}
                value={wikiBody}
              />
            </div>

            {/* Explicit Provenance Selection: Linked Source Papers & Evidence Records */}
            <div className="grid gap-3 rounded-md border border-border bg-muted/20 p-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5" data-testid="wiki-source-papers-selector">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {zh ? '溯源论文关联' : 'Linked Source Papers'}
                  </span>
                  <Badge variant="outline">{wikiSourcePaperIds.length}</Badge>
                </div>
                {savedPapers.length === 0 && wikiSourcePaperIds.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">
                    {zh ? '当前工作区暂无可关联的已保存论文。' : 'No saved papers available to link.'}
                  </p>
                ) : (
                  <div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto pr-1">
                    {savedPapers.map((paper) => {
                      const checked = wikiSourcePaperIds.includes(paper.id)
                      const checkboxId = `wiki-link-paper-${paper.id}`
                      return (
                        <div className="flex items-start gap-2 text-xs" key={paper.id}>
                          <Checkbox
                            aria-label={zh ? `关联论文 ${paper.title}` : `Link paper ${paper.title}`}
                            checked={checked}
                            data-testid={`wiki-paper-checkbox-${paper.id}`}
                            id={checkboxId}
                            onCheckedChange={next => toggleWikiPaperLink(paper.id, next)}
                          />
                          <Label className="line-clamp-1 cursor-pointer text-xs font-normal" htmlFor={checkboxId}>
                            {paper.pmid ? `PMID:${paper.pmid} · ${paper.title}` : paper.title}
                          </Label>
                        </div>
                      )
                    })}
                    {wikiSourcePaperIds
                      .filter(id => !savedPapers.some(p => p.id === id))
                      .map((orphanId) => {
                        const checkboxId = `wiki-link-paper-${orphanId}`
                        return (
                          <div className="flex items-start gap-2 text-xs" key={orphanId}>
                            <Checkbox
                              aria-label={zh ? `保留已关联论文 ${orphanId}` : `Keep linked paper ${orphanId}`}
                              checked
                              data-testid={`wiki-paper-checkbox-${orphanId}`}
                              id={checkboxId}
                              onCheckedChange={next => toggleWikiPaperLink(orphanId, next)}
                            />
                            <Label className="cursor-pointer font-mono text-[11px] font-normal text-muted-foreground" htmlFor={checkboxId}>
                              {orphanId}
                            </Label>
                          </div>
                        )
                      })}
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1.5" data-testid="wiki-evidence-records-selector">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {zh ? '溯源证据关联' : 'Linked Evidence Records'}
                  </span>
                  <Badge variant="outline">{wikiEvidenceRecordIds.length}</Badge>
                </div>
                {evidenceRecords.length === 0 && wikiEvidenceRecordIds.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">
                    {zh ? '当前工作区暂无可关联的证据记录。' : 'No evidence records available to link.'}
                  </p>
                ) : (
                  <div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto pr-1">
                    {evidenceRecords.map((ev) => {
                      const checked = wikiEvidenceRecordIds.includes(ev.id)
                      const checkboxId = `wiki-link-evidence-${ev.id}`
                      return (
                        <div className="flex items-start gap-2 text-xs" key={ev.id}>
                          <Checkbox
                            aria-label={zh ? `关联证据 ${ev.claim}` : `Link evidence ${ev.claim}`}
                            checked={checked}
                            data-testid={`wiki-evidence-checkbox-${ev.id}`}
                            id={checkboxId}
                            onCheckedChange={next => toggleWikiEvidenceLink(ev.id, next)}
                          />
                          <Label className="line-clamp-1 cursor-pointer text-xs font-normal" htmlFor={checkboxId}>
                            {`${ev.sourceLocator} · ${ev.claim}`}
                          </Label>
                        </div>
                      )
                    })}
                    {wikiEvidenceRecordIds
                      .filter(id => !evidenceRecords.some(e => e.id === id))
                      .map((orphanId) => {
                        const checkboxId = `wiki-link-evidence-${orphanId}`
                        return (
                          <div className="flex items-start gap-2 text-xs" key={orphanId}>
                            <Checkbox
                              aria-label={zh ? `保留已关联证据 ${orphanId}` : `Keep linked evidence ${orphanId}`}
                              checked
                              data-testid={`wiki-evidence-checkbox-${orphanId}`}
                              id={checkboxId}
                              onCheckedChange={next => toggleWikiEvidenceLink(orphanId, next)}
                            />
                            <Label className="cursor-pointer font-mono text-[11px] font-normal text-muted-foreground" htmlFor={checkboxId}>
                              {orphanId}
                            </Label>
                          </div>
                        )
                      })}
                  </div>
                )}
              </div>
            </div>

            <div className="flex justify-end">
              <Button
                data-testid="save-wiki-btn"
                disabled={savingWiki || !wikiSlugInput.trim() || !wikiTitle.trim()}
                onClick={handleSaveWiki}
                type="button"
              >
                {savingWiki ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存 Wiki 词条' : 'Save Wiki Page')}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
