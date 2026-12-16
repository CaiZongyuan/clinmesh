import type { SessionContext } from '@clinmesh/contracts/his'
import type { DiseasePackPreload } from '@clinmesh/contracts/disease-pack-preload'
import type { GuidelineTopicRead } from '@clinmesh/contracts/guideline-topics'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQuery } from '@tanstack/react-query'
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  StethoscopeIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ActiveEncounterContext } from '../../shell/active-encounter-context.tsx'
import {
  getClinicalScores,
  getGuidelineTopics,
  type DiseasePackTarget,
} from '../../shell/api-client.ts'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import {
  diseasePackKeys,
  DiseasePackPreloadGuidelines,
  DiseasePackPreloads,
  useClinicalPrompts,
  useDiseasePacks,
} from '../cds/index.ts'
import {
  deriveDynamicStarterPrompts,
  deriveSpecialtySummary,
  selectScopedGuidelineTopics,
  type AssistantSpecialtyFactRow,
  type AssistantSpecialtyPackPill,
  type AssistantSpecialtySummary,
  type AssistantStarterPromptItem,
} from './assistant-specialty-model.ts'

function resolveSpecialtyTarget(
  activeEncounter: ActiveEncounterContext,
  roleCode: SessionContext['actor']['roleCode'],
): DiseasePackTarget | null {
  if (activeEncounter.caseId === null) return null
  if (activeEncounter.targetKind === 'outpatient' && roleCode === 'outpatient-doctor') {
    return { kind: 'outpatient', caseId: activeEncounter.caseId }
  }
  if (activeEncounter.targetKind === 'inpatient' && roleCode === 'inpatient-doctor') {
    return { kind: 'inpatient', admissionId: activeEncounter.caseId }
  }
  return null
}

function resolveSpecialtyScope(
  activeEncounter: ActiveEncounterContext,
  session: SessionContext,
): unknown {
  if (activeEncounter.queryScope !== undefined && activeEncounter.queryScope !== null) {
    return activeEncounter.queryScope
  }
  return [
    session.actor.workspaceId,
    session.actor.epoch,
    session.actor.actorId,
    session.actor.practitionerRoleId,
  ]
}

export interface AssistantSpecialtyContextData {
  readonly enabled: boolean
  readonly canWrite: boolean
  readonly loading: boolean
  readonly summary: AssistantSpecialtySummary
  readonly starterPrompts: readonly AssistantStarterPromptItem[]
  readonly guidelineTopics: ReturnType<typeof useQuery<Awaited<ReturnType<typeof getGuidelineTopics>>>>
  readonly scopedGuidelineTopics: readonly GuidelineTopicRead[]
  readonly preloads: readonly DiseasePackPreload[]
  readonly consultationCluesVersion: number
  readonly scope: unknown
  readonly target: DiseasePackTarget
}

export function useAssistantSpecialtyContext(input: {
  activeEncounter: ActiveEncounterContext
  session: SessionContext
  fallbackStarters: readonly AssistantStarterPromptItem[]
  open?: boolean
}): AssistantSpecialtyContextData {
  const target = useMemo(
    () => resolveSpecialtyTarget(input.activeEncounter, input.session.actor.roleCode),
    [input.activeEncounter, input.session.actor.roleCode],
  )
  const scope = useMemo(
    () => resolveSpecialtyScope(input.activeEncounter, input.session),
    [input.activeEncounter, input.session],
  )
  const enabled = (input.open ?? true) && target !== null
  const safeTarget: DiseasePackTarget = target ?? { kind: 'outpatient', caseId: '__none__' }

  // 与中部 DiseasePackPopover 共享完全一致的 diseasePackKeys，开关专病包时双向实时同步。
  const packsQuery = useDiseasePacks(safeTarget, scope, { enabled })
  const promptsQuery = useClinicalPrompts(safeTarget, scope, { timing: 'encounter-open' }, { enabled })
  const subjectKey = diseasePackKeys.subject(scope, safeTarget)

  const scoresQuery = useQuery({
    enabled,
    queryFn: ({ signal }) => getClinicalScores(safeTarget, signal),
    queryKey: [...subjectKey, 'clinical-scores'] as const,
    refetchOnMount: 'always',
    retry: false,
    staleTime: 0,
  })

  const guidelineTopics = useQuery({
    enabled,
    queryFn: ({ signal }) => getGuidelineTopics(safeTarget, undefined, signal),
    queryKey: [...subjectKey, 'guideline-topics'] as const,
    refetchOnMount: 'always',
    retry: false,
    staleTime: 0,
  })

  const summary = useMemo(
    () => deriveSpecialtySummary({
      packs: enabled ? packsQuery.data : undefined,
      prompts: enabled ? promptsQuery.data : undefined,
      scores: enabled ? scoresQuery.data : undefined,
      guidelineTopics: enabled ? guidelineTopics.data : undefined,
    }),
    [enabled, guidelineTopics.data, packsQuery.data, promptsQuery.data, scoresQuery.data],
  )

  const starterPrompts = useMemo(
    () => deriveDynamicStarterPrompts({
      hasBoundEncounter: enabled,
      packs: enabled ? packsQuery.data : undefined,
      prompts: enabled ? promptsQuery.data : undefined,
      guidelineTopics: enabled ? guidelineTopics.data : undefined,
      fallbackStarters: input.fallbackStarters,
    }),
    [enabled, guidelineTopics.data, input.fallbackStarters, packsQuery.data, promptsQuery.data],
  )

  const scopedGuidelineTopics = useMemo(
    () => (enabled
      ? selectScopedGuidelineTopics({
          packs: packsQuery.data,
          prompts: promptsQuery.data,
          guidelineTopics: guidelineTopics.data,
        })
      : []),
    [enabled, guidelineTopics.data, packsQuery.data, promptsQuery.data],
  )

  return {
    enabled,
    canWrite: input.activeEncounter.canWrite ?? true,
    loading: enabled && packsQuery.isPending && packsQuery.data === undefined,
    summary,
    starterPrompts,
    guidelineTopics,
    scopedGuidelineTopics,
    preloads: enabled ? (packsQuery.data?.preloads ?? []) : [],
    consultationCluesVersion: packsQuery.data?.consultationCluesVersion ?? 0,
    scope,
    target: safeTarget,
  }
}

function pillVariant(phase: AssistantSpecialtyPackPill['phase']): 'success' | 'warning' | 'outline' {
  if (phase === 'active') return 'success'
  if (phase === 'inapplicable') return 'warning'
  return 'outline'
}

function factRowClasses(tone: AssistantSpecialtyFactRow['tone']): string {
  switch (tone) {
    case 'critical':
      return 'border-destructive/30 bg-destructive/5 text-destructive'
    case 'warning':
      return 'border-warning/35 bg-warning/10 text-warning'
    case 'info':
      return 'border-info/30 bg-info/5 text-info'
    default:
      return 'border-border bg-muted/40 text-foreground'
  }
}

export function AssistantSpecialtyDock({
  context,
  openGuidelineNonce = 0,
  zh,
}: {
  context: AssistantSpecialtyContextData
  openGuidelineNonce?: number | undefined
  zh: boolean
}): React.JSX.Element | null {
  const expanded = useSpaceNavigationStore(s => s.specialtyDockExpanded)
  const setExpanded = useSpaceNavigationStore(s => s.setSpecialtyDockExpanded)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null)
  const [preloadGuide, setPreloadGuide] = useState<{ subjectId: string; packId: string } | null>(null)
  const preloadSubjectId = context.target.kind === 'outpatient' ? context.target.caseId : context.target.admissionId
  const lastHandledGuidelineNonceRef = useRef(openGuidelineNonce)
  const topics = context.scopedGuidelineTopics
  const hasScopedTopics = topics.length > 0

  useEffect(() => {
    if (openGuidelineNonce === 0) {
      lastHandledGuidelineNonceRef.current = 0
      return
    }
    if (openGuidelineNonce !== lastHandledGuidelineNonceRef.current && context.enabled && hasScopedTopics) {
      lastHandledGuidelineNonceRef.current = openGuidelineNonce
      setDrawerOpen(true)
    }
  }, [context.enabled, hasScopedTopics, openGuidelineNonce])

  useEffect(() => {
    if (!hasScopedTopics && drawerOpen) {
      setDrawerOpen(false)
    }
  }, [drawerOpen, hasScopedTopics])

  useEffect(() => {
    setDrawerOpen(false)
  }, [preloadSubjectId])

  if (!context.enabled) return null

  const resolvedTopicId = selectedTopicId !== null && topics.some(item => item.topic.id === selectedTopicId)
    ? selectedTopicId
    : (context.summary.primaryTopicId ?? topics[0]?.topic.id ?? null)
  const activeTopic = topics.find(item => item.topic.id === resolvedTopicId) ?? topics[0]

  const openGuidelineDrawer = (topicId?: string) => {
    setSelectedTopicId(topicId ?? context.summary.primaryTopicId ?? topics[0]?.topic.id ?? null)
    setDrawerOpen(true)
  }

  return (
    <>
      <section
        aria-label={zh ? '专病感知伴随区' : 'Specialty companion dock'}
        className="shrink-0 border-b border-border bg-muted/25 px-3 py-2"
        data-testid="assistant-specialty-dock"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <StethoscopeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            {context.loading ? (
              <span className="text-xs text-muted-foreground">
                {zh ? '正在同步专病状态…' : 'Syncing specialty state…'}
              </span>
            ) : (
              <>
                {context.summary.activePills.map(pill => (
                  <Badge
                    className="max-w-full truncate text-[0.6875rem]"
                    data-testid={`assistant-specialty-pill-${pill.packId}`}
                    key={pill.packId}
                    variant={pillVariant(pill.phase)}
                  >
                    {zh ? pill.titleZh : pill.titleEn}
                    {pill.phase === 'recognition'
                      ? (zh ? ' · 早筛' : ' · Screening')
                      : pill.phase === 'inapplicable'
                        ? (zh ? ' · 超出范围' : ' · Out of scope')
                        : null}
                  </Badge>
                ))}
                {context.preloads.length > 0 ? (
                  <Badge className="text-[0.6875rem]" data-testid="assistant-specialty-preload-pill" variant="outline">
                    {zh ? `待排 ${context.preloads.length} 项` : `${context.preloads.length} possible pathways`}
                  </Badge>
                ) : null}
                {context.summary.activePills.length === 0 && context.preloads.length === 0 ? (
                  <Badge className="text-[0.6875rem]" data-testid="assistant-specialty-empty-pill" variant="outline">
                    {zh ? '无启用专病' : 'No active packs'}
                  </Badge>
                ) : null}
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {topics.length > 0 ? (
              <Button
                className="h-6 px-1.5 text-[0.6875rem]"
                data-testid="assistant-specialty-guide-btn"
                onClick={() => openGuidelineDrawer()}
                size="xs"
                type="button"
                variant="ghost"
              >
                <BookOpenIcon aria-hidden="true" className="size-3" />
                {zh ? '指南原文' : 'Guidelines'}
              </Button>
            ) : null}
            <Button
              aria-expanded={expanded}
              aria-label={expanded ? (zh ? '收起专病区' : 'Collapse specialty dock') : (zh ? '展开专病区' : 'Expand specialty dock')}
              className="h-6 px-1.5 text-[0.6875rem] text-muted-foreground"
              data-testid="assistant-specialty-dock-toggle"
              onClick={() => setExpanded(!expanded)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {expanded ? (
                <>
                  {zh ? '收起专病' : 'Hide'}
                  <ChevronUpIcon aria-hidden="true" className="size-3" />
                </>
              ) : (
                <>
                  {zh ? '展开专病' : 'Show'}
                  <ChevronDownIcon aria-hidden="true" className="size-3" />
                </>
              )}
            </Button>
          </div>
        </div>

        {expanded ? (
          <div className="mt-2 flex max-h-80 flex-col gap-1.5 overflow-y-auto tabular-nums" data-testid="assistant-specialty-facts">
            {context.summary.activePills.length === 0 && context.preloads.length === 0 && !context.loading ? (
              <div className="rounded-md border border-border bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground">
                {zh
                  ? '当前未启用专病包（可在患者头部「专病包」按钮中重新开启）'
                  : 'No specialty pack active (re-enable from the patient header Disease Packs menu).'}
              </div>
            ) : context.summary.factRows.length > 0 ? (
              context.summary.factRows.map(row => (
                <div
                  className={cn(
                    'flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs',
                    factRowClasses(row.tone),
                  )}
                  data-testid={`assistant-specialty-fact-${row.id}`}
                  key={row.id}
                >
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {zh ? row.labelZh : row.labelEn}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {row.statusZh ? (
                      <span className="text-[0.6875rem] opacity-85">
                        {zh ? row.statusZh : row.statusEn ?? row.statusZh}
                      </span>
                    ) : null}
                    {row.topicId && topics.length > 0 ? (
                      <Button
                        className="h-5 px-1.5 text-[0.6875rem]"
                        data-testid={`assistant-specialty-fact-guide-${row.id}`}
                        onClick={() => openGuidelineDrawer(row.topicId)}
                        size="xs"
                        type="button"
                        variant="link"
                      >
                        {zh ? '原文' : 'Source'}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))
            ) : !context.loading && context.preloads.length === 0 ? (
              <div className="rounded-md border border-border bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground">
                {zh
                  ? '已同步当前专病上下文，可直接提问或点击下方快捷协助。'
                  : 'Specialty context synced. Ask below or choose a quick prompt.'}
              </div>
            ) : null}
            <DiseasePackPreloads canWrite={context.canWrite} expectedVersion={context.consultationCluesVersion} key={preloadSubjectId} locale={zh ? 'zh-CN' : 'en-US'} onOpenGuidelines={preload => setPreloadGuide({ subjectId: preloadSubjectId, packId: preload.packId })} preloads={context.preloads} scope={context.scope} target={context.target} />
          </div>
        ) : null}
      </section>

      <Sheet onOpenChange={setDrawerOpen} open={drawerOpen}>
        <SheetContent
          className="flex w-full flex-col gap-0 p-0 sm:max-w-lg"
          data-testid="assistant-guideline-drawer"
          side="right"
        >
          <SheetHeader className="border-b border-border pr-12">
            <SheetTitle>{zh ? '循证指南原文核对' : 'Verified Guideline Sources'}</SheetTitle>
            <SheetDescription>
              {zh
                ? '只读展示经锁定校验的指南逐字原文与实体页码，不经模型改写。'
                : 'Read-only verbatim passages and physical page locators from locked guideline sources.'}
            </SheetDescription>
          </SheetHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
            {topics.length > 1 ? (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={zh ? '切换指南专题' : 'Switch guideline topic'}>
                {topics.map(item => (
                  <Button
                    key={item.topic.id}
                    onClick={() => setSelectedTopicId(item.topic.id)}
                    size="xs"
                    type="button"
                    variant={item.topic.id === activeTopic?.topic.id ? 'default' : 'outline'}
                  >
                    {zh ? item.topic.titleZh : item.topic.titleEn}
                  </Button>
                ))}
              </div>
            ) : null}

            {context.guidelineTopics.isPending ? (
              <p className="text-muted-foreground" role="status">
                {zh ? '正在加载指南原文…' : 'Loading verified guideline passages…'}
              </p>
            ) : context.guidelineTopics.error !== null ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? '指南原文读取失败' : 'Failed to load guideline passages'}</AlertTitle>
                <AlertDescription>{context.guidelineTopics.error.message}</AlertDescription>
              </Alert>
            ) : activeTopic === undefined ? (
              <p className="text-muted-foreground">
                {zh ? '当前接诊暂无关联指南专题。' : 'No guideline topic linked to this encounter.'}
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    {zh ? activeTopic.topic.titleZh : activeTopic.topic.titleEn}
                  </h3>
                  <Badge variant={activeTopic.status === 'available' ? 'success' : 'warning'}>
                    {activeTopic.status === 'available'
                      ? (zh ? '原文已核验 · 零 AI 调用' : 'Verified · 0 AI calls')
                      : (zh ? '原文暂不可用 · 建议已保护' : 'Sources unavailable · Protected')}
                  </Badge>
                </div>

                {activeTopic.status === 'unavailable' && activeTopic.degradedReason ? (
                  <Alert data-testid="assistant-guideline-unavailable-alert" variant="destructive">
                    <CircleAlertIcon aria-hidden="true" />
                    <AlertTitle>{zh ? '本专题原文暂不可用' : 'Topic sources unavailable'}</AlertTitle>
                    <AlertDescription>{activeTopic.degradedReason}</AlertDescription>
                  </Alert>
                ) : null}

                {activeTopic.patientIndicators.length > 0 ? (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/30 p-3">
                    <span className="font-medium text-muted-foreground">
                      {zh ? '当前患者客观指标核对' : 'Patient objective indicators'}
                    </span>
                    <ul className="space-y-1">
                      {activeTopic.patientIndicators.map(indicator => (
                        <li className="flex flex-wrap items-center gap-1.5" key={indicator.code}>
                          <Badge variant={indicator.status === 'present' ? 'secondary' : 'outline'}>
                            {indicator.status === 'present'
                              ? (zh ? '已记录' : 'Present')
                              : (zh ? '待补充' : 'Missing')}
                          </Badge>
                          <span className="text-foreground">{zh ? indicator.labelZh : indicator.labelEn}</span>
                          {indicator.valueText ? (
                            <span className="text-muted-foreground tabular-nums">· {indicator.valueText}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {activeTopic.guidelines.length > 0 ? (
                  <div className="flex flex-col gap-2.5" data-testid="assistant-guideline-passages">
                    {activeTopic.guidelines.map(source => (
                      <article
                        className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-3"
                        key={source.id}
                      >
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h4 className="font-semibold text-foreground">{source.title}</h4>
                          <Badge variant="outline">{source.locator}</Badge>
                        </div>
                        <p className="text-muted-foreground">
                          {source.version} · {source.publisher}
                        </p>
                        <blockquote className="border-l-2 border-border pl-3 leading-relaxed whitespace-pre-wrap text-foreground">
                          {source.text}
                        </blockquote>
                      </article>
                    ))}
                  </div>
                ) : null}

                {activeTopic.limitations.length > 0 ? (
                  <div className="rounded-md border border-border/80 bg-muted/20 p-3 text-muted-foreground">
                    <span className="font-medium text-foreground">{zh ? '适用边界与说明' : 'Limitations'}</span>
                    <ul className="mt-1 list-disc space-y-1 pl-4">
                      {activeTopic.limitations.map(item => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>
      <DiseasePackPreloadGuidelines locale={zh ? 'zh-CN' : 'en-US'} onClose={() => setPreloadGuide(null)} preload={preloadGuide?.subjectId === preloadSubjectId ? context.preloads.find(item => item.packId === preloadGuide.packId) ?? null : null} scope={context.scope} target={context.target} />
    </>
  )
}
