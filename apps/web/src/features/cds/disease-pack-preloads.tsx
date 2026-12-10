import type { DiseasePackPreload } from '@clinmesh/contracts/disease-pack-preload'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@clinmesh/ui/components/sheet'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { getGuidelineTopics, type DiseasePackTarget } from '../../shell/api-client.ts'
import { useConsultationAmbientStore } from '../../shell/consultation-ambient-store.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { diseasePackKeys, useDismissDiseasePackPreload } from './disease-pack-queries.ts'
import { SynchronousGuidelineTopicCard } from './inpatient-guideline-topics.tsx'

export function DiseasePackPreloads({ canWrite, expectedVersion, locale, onOpenGuidelines, preloads, scope, target }: {
  canWrite: boolean
  expectedVersion: number
  locale: WorkspaceLocale
  onOpenGuidelines: (preload: DiseasePackPreload) => void
  preloads: readonly DiseasePackPreload[]
  scope: unknown
  target: DiseasePackTarget
}): React.JSX.Element | null {
  const [showAll, setShowAll] = useState(false)
  const dismiss = useDismissDiseasePackPreload(target, scope)
  const requestLocateTurn = useConsultationAmbientStore(state => state.requestLocateTurn)
  const requestAskPatient = useConsultationAmbientStore(state => state.requestAskPatient)
  const t = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  if (target.kind !== 'outpatient' || preloads.length === 0) return null
  const visible = showAll ? preloads : preloads.slice(0, 2)

  return <section aria-label={t('待排专病辅助', 'Possible specialty pathways')} className="flex min-w-0 flex-col gap-2 text-xs">
    {visible.map(preload => <article className="flex min-w-0 flex-col gap-1.5 rounded-md border border-info/25 bg-info/5 p-2" data-testid={`disease-pack-preload-${preload.packId}`} key={preload.packId}>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <strong className="min-w-0 break-words">{locale === 'zh-CN' ? preload.titleZh : preload.titleEn}</strong>
        <Badge variant="outline">{t('待排 · 已预加载', 'Possible · Preloaded')}</Badge>
      </div>
      <p className="break-words text-muted-foreground">{preload.reasonZh}</p>
      {preload.hasConflictingEvidence ? <p className="text-warning">{t('问诊线索存在矛盾，请先核实原话。', 'Conflicting consultation clues; verify the source first.')}</p> : null}
      {preload.sourceRefs.map(source => <div className="flex items-start justify-between gap-1" key={`${source.turnId}:${source.quote}`}>
        <blockquote className="min-w-0 break-words text-muted-foreground">{source.speaker === 'patient' ? t('患者', 'Patient') : t('医生', 'Doctor')}：“{source.quote}”</blockquote>
        <Button aria-label={t(`查看第 ${source.sequence} 轮原话`, `Locate turn ${source.sequence}`)} className="shrink-0" onClick={() => requestLocateTurn(target.caseId, source.turnId)} size="xs" type="button" variant="link">
          {t('原话', 'Source')}
        </Button>
      </div>)}
      {preload.questionnaireItems.length === 0 ? null : <div className="flex flex-col gap-1">
        <span className="text-muted-foreground">{t('建议追问', 'Suggested questions')}</span>
        <div className="flex flex-wrap gap-1">{preload.questionnaireItems.map(item => canWrite ? <Button className="h-auto max-w-full whitespace-normal text-left" key={item.code} onClick={() => requestAskPatient(target.caseId, item.labelZh)} size="xs" type="button" variant="outline">{item.labelZh}</Button> : <span key={item.code}>{item.labelZh}</span>)}</div>
      </div>}
      {preload.ruleOutChecklist.map(checklist => <details key={checklist.id}>
        <summary className="cursor-pointer font-medium">{checklist.titleZh}{t(' · 排查建议', ' · Suggested workup')}</summary>
        <div className="flex flex-col gap-1 pt-1 text-muted-foreground">
          <p>{checklist.actionHintZh}</p>
          <ul className="flex list-disc flex-col gap-1 pl-4">{checklist.checkItems.map(item => <li key={item.id}>
            <span className="text-foreground">{item.labelZh}</span> · {item.purposeZh}{item.noteZh ? <p>{item.noteZh}</p> : null}
          </li>)}</ul>
        </div>
      </details>)}
      <div className="flex flex-wrap items-center justify-end gap-1">
        {preload.topicIds.length === 0 ? null : <Button onClick={() => onOpenGuidelines(preload)} size="xs" type="button" variant="link">{t('查阅排查指南', 'Assessment guidelines')}</Button>}
        {canWrite ? <Button disabled={dismiss.isPending} onClick={() => dismiss.mutate({ expectedVersion, packId: preload.packId, sourceRevision: preload.sourceRevision })} size="xs" type="button" variant="ghost">{t('本次忽略', 'Dismiss for this visit')}</Button> : null}
      </div>
      {dismiss.error !== null && dismiss.variables?.packId === preload.packId ? <p className="text-destructive" role="alert">{getWorkspaceErrorMessage(dismiss.error, getWorkspaceMessages(locale))}</p> : null}
    </article>)}
    {preloads.length <= 2 ? null : <Button onClick={() => setShowAll(!showAll)} size="xs" type="button" variant="ghost">{showAll ? t('收起其他待排', 'Show fewer') : t(`其他待排 ${preloads.length - 2} 项`, `${preloads.length - 2} more possible pathways`)}</Button>}
  </section>
}

/** Keeps the read-only drawer mounted outside the anchored popover so opening it does not steal or lose the source card. */
export function DiseasePackPreloadGuidelines({ locale, onClose, preload, scope, target }: {
  locale: WorkspaceLocale
  onClose: () => void
  preload: DiseasePackPreload | null
  scope: unknown
  target: DiseasePackTarget
}): React.JSX.Element {
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null)
  const topicIds = preload?.topicIds ?? []
  const topicId = selectedTopic !== null && topicIds.includes(selectedTopic) ? selectedTopic : topicIds[0]
  const topics = useQuery({
    enabled: preload !== null && topicId !== undefined,
    queryFn: ({ signal }) => getGuidelineTopics(target, { topicId }, signal),
    queryKey: [...diseasePackKeys.subject(scope, target), 'preload-guideline', preload?.packId, preload?.packVersion, topicId] as const,
    retry: false,
    staleTime: 0,
  })
  const read = topics.data?.items.find(item => item.topic.id === topicId)
  const t = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  return <Sheet onOpenChange={open => { if (!open) onClose() }} open={preload !== null}>
    <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg" side="right">
      <SheetHeader className="border-b pr-12">
        <SheetTitle>{t('待排专病指南核对', 'Possible pathway guideline sources')}</SheetTitle>
        <SheetDescription>{preload === null ? '' : locale === 'zh-CN' ? preload.titleZh : preload.titleEn}</SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
        {topicIds.length <= 1 ? null : <div aria-label={t('切换排查指南', 'Switch assessment guideline')} className="flex flex-wrap gap-1" role="group">{topicIds.map((id, index) => <Button key={id} onClick={() => setSelectedTopic(id)} size="xs" type="button" variant={id === topicId ? 'default' : 'outline'}>{t(`专题 ${index + 1}`, `Topic ${index + 1}`)}</Button>)}</div>}
        <SynchronousGuidelineTopicCard error={topics.error} loading={topics.isPending} locale={locale} read={read} />
        {!topics.isPending && topics.error === null && read === undefined ? <p className="text-muted-foreground">{t('当前排查指南暂不可用。', 'Assessment guidelines are unavailable.')}</p> : null}
      </div>
    </SheetContent>
  </Sheet>
}
