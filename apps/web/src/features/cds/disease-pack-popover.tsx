import type { DiseasePackMatchedCondition, DiseasePackRuntimeEntry, DiseasePackTaskReadinessResult } from '@clinmesh/contracts/disease-pack'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { RadioGroup, RadioGroupItem } from '@clinmesh/ui/components/radio-group'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon, StethoscopeIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DiseasePackTarget } from '../../shell/api-client.ts'
import { useClinicalPrompts, useDiseasePacks, useToggleDiseasePack } from './disease-pack-queries.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

type Phase = 'active' | 'disabled' | 'exited' | 'inactive' | 'inapplicable' | 'recognition'

function packPhase(entry: DiseasePackRuntimeEntry): Phase {
  if (entry.exited === true || entry.activationReason === 'pack-exited') return 'exited'
  if (entry.manualOverride === 'disabled') return 'disabled'
  if (entry.activationStatus === 'inapplicable') return 'inapplicable'
  if (entry.activationStatus === 'active') return entry.packType === 'recognition' ? 'recognition' : 'active'
  return 'inactive'
}

/** 按缺项名合并，附上需要它的任务名；任务只取当前阶段声明的任务。 */
function missingByLabel(tasks: readonly DiseasePackTaskReadinessResult[], tier: 'missingCriticalItems' | 'missingSecondaryItems'): Array<[string, string[]]> {
  const byLabel = new Map<string, string[]>()
  for (const task of tasks) for (const item of task[tier]) byLabel.set(item.labelZh, [...byLabel.get(item.labelZh) ?? [], task.titleZh])
  return [...byLabel]
}

/** 优先显示后端给出的可读事实摘要（`factSummaryZh`），没有时退回规则描述。 */
export function conditionText(condition: DiseasePackMatchedCondition): string {
  return condition.factSummaryZh ?? condition.descriptionZh
}

const diffLabels: Record<string, string> = { added: '新增', 'retired-hidden': '退役', updated: '更新' }

/**
 * 按钮下方的 fixed 弹层：定位、外点、Esc 与视口变化时关闭。
 * fixed 定位：头部容器带 overflow 裁剪，绝对定位会被切掉；位置在打开时按按钮量取，滚动或缩放时关闭。
 */
function useAnchoredPopover() {
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState<{ left: number; maxHeight: number; top: number; width: number } | null>(null)
  // 宿主给祖先设 contain/transform 时 fixed 会相对它定位：打开后量出实际偏差，从定位里扣掉。
  const [skew, setSkew] = useState({ x: 0, y: 0 })
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  // 宿主 ShadowRoot 内：文档层看到的事件目标被重定向为宿主，外点判断用 composedPath；scroll 不跨 ShadowRoot 冒泡，另在所在根上监听。
  useEffect(() => {
    if (!open) return
    const inside = (event: Event) => rootRef.current !== null && event.composedPath().includes(rootRef.current)
    const onPointerDown = (event: PointerEvent) => { if (!inside(event)) setOpen(false) }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    const onViewportChange = (event: Event) => { if (!inside(event)) setOpen(false) }
    const scrollRoot = rootRef.current?.getRootNode()
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    if (scrollRoot instanceof ShadowRoot) scrollRoot.addEventListener('scroll', onViewportChange, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
      if (scrollRoot instanceof ShadowRoot) scrollRoot.removeEventListener('scroll', onViewportChange, true)
    }
  }, [open])
  useLayoutEffect(() => {
    const rect = dialogRef.current?.getBoundingClientRect()
    if (!open || place === null || rect === undefined || rect.width === 0) return
    const x = Math.round(rect.left - (place.left - skew.x)), y = Math.round(rect.top - (place.top - skew.y))
    if (x !== skew.x || y !== skew.y) setSkew({ x, y })
  }, [open, place, skew])
  const toggle = () => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (rect !== undefined) {
      const width = Math.min(340, window.innerWidth - 16)
      setPlace({ left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)), maxHeight: window.innerHeight - rect.bottom - 12, top: rect.bottom + 4, width })
    }
    setOpen(!open)
  }
  const style = place === null ? undefined : { left: place.left - skew.x, maxHeight: place.maxHeight, top: place.top - skew.y, width: place.width }
  return { buttonRef, dialogRef, open, rootRef, style, toggle }
}

/**
 * 「专病包 n」按钮与弹层：门诊患者头部与已完诊回看共用。
 * 弹层与“完诊清单”同类：外点与 Esc 关闭，不用 portal（ShadowRoot 内也成立）。
 * 关闭人与时间不在本弹层显示（后端目前不给）。
 */
export function DiseasePackPopover({ asOf, canWrite, chipClassName, locale, revision, scope, target }: {
  /** 回看病例时的就诊时间：知识版本按它读取，并提供“用最新知识重看”。 */
  asOf?: string | undefined
  canWrite: boolean
  chipClassName?: string | undefined
  locale: WorkspaceLocale
  revision?: string | undefined
  scope: unknown
  target: DiseasePackTarget
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => zh ? cn : en
  const { buttonRef, dialogRef, open, rootRef, style, toggle: toggleOpen } = useAnchoredPopover()
  const [closing, setClosing] = useState<string | null>(null)
  const [closeNote, setCloseNote] = useState('')
  const [adding, setAdding] = useState(false)
  const [addPick, setAddPick] = useState<string | null>(null)
  const [addNote, setAddNote] = useState('')
  const [relook, setRelook] = useState(false)
  const packs = useDiseasePacks(target, scope, { revision })
  const baseQuery = { timing: 'encounter-open' as const, ...(asOf === undefined ? {} : { asOf }) }
  const baseline = useClinicalPrompts(target, scope, baseQuery, { enabled: open })
  const latest = useClinicalPrompts(target, scope, { ...baseQuery, reevaluateWithLatestKnowledge: true }, { enabled: open && relook && asOf !== undefined })
  const toggle = useToggleDiseasePack(target, scope)

  const entries = packs.data?.packs
  if (entries === undefined) return null
  const phases = entries.map(entry => [entry, packPhase(entry)] as const)
  const activeCount = phases.filter(([, phase]) => phase === 'active' || phase === 'recognition').length
  const outOfScope = phases.some(([, phase]) => phase === 'inapplicable')
  const shown = phases.filter(([, phase]) => phase !== 'inactive')
  const candidates = canWrite ? phases.filter(([entry, phase]) => phase === 'inactive' && entry.status === 'active') : []
  const pending = toggle.isPending
  const send = (packId: string, version: number, overrideMode: 'disabled' | 'enabled', note: string, done: () => void) => {
    const trimmed = note.trim()
    toggle.mutate({ expectedVersion: version, overrideMode, packId, ...(trimmed === '' ? {} : { note: trimmed }) }, { onSuccess: done })
  }
  const versionLabel = asOf === undefined ? t('当前', 'Current') : relook ? t('最新', 'Latest') : t('就诊当时', 'At the visit')
  const versionOf = (packId: string): string | undefined => {
    if (asOf !== undefined) {
      const replay = (relook ? latest.data : baseline.data)?.historicalReplay
      return (relook ? replay?.latestSnapshotVersions : replay?.baselineSnapshotVersions)?.[packId]
    }
    return baseline.data?.cards.find(card => card.packId === packId && card.knowledgeSnapshotVersion !== null)?.knowledgeSnapshotVersion ?? undefined
  }
  const diffs = relook ? latest.data?.reevaluateDiffs ?? [] : []

  return <div className="relative" ref={rootRef}>
    <Button aria-expanded={open} aria-haspopup="dialog" className={cn(chipClassName, outOfScope ? 'border-warning/50 bg-warning/10 text-warning' : null)}
      onClick={toggleOpen} ref={buttonRef} size="sm" type="button" variant="outline">
      <StethoscopeIcon aria-hidden="true" data-icon="inline-start" />
      {outOfScope ? t('专病包 · 超出范围', 'Disease packs · out of scope') : <>{t('专病包 ', 'Disease packs ')}<strong>{activeCount}</strong></>}
      <ChevronDownIcon aria-hidden="true" className={cn('size-3 transition-transform', open ? 'rotate-180' : null)} />
    </Button>
    {!open ? null : <div aria-label={t('专病包', 'Disease packs')} ref={dialogRef} role="dialog"
      className="fixed z-50 flex flex-col gap-2 overflow-y-auto rounded-lg border bg-popover p-2.5 text-xs text-popover-foreground shadow-md"
      style={style}>
      {shown.length === 0 ? <p className="text-muted-foreground">{t('当前没有命中的专病包。', 'No disease pack is active.')}</p> : null}
      {shown.map(([entry, phase]) => {
        const stage = entry.stages.find(item => item.id === entry.currentStageId)
        const stageTaskIds = new Set(stage?.taskIds ?? [])
        const stageTasks = entry.readinessTasks.filter(task => stageTaskIds.has(task.taskId))
        const readiness = ([['missingCriticalItems', '还缺 ', 'Missing '], ['missingSecondaryItems', '次要项还缺 ', 'Optional missing ']] as const)
          .map(([tier, cn, en]) => ({ cn, en, items: missingByLabel(stageTasks, tier) }))
        const version = versionOf(entry.packId)
        const packDiffs = diffs.filter(diff => diff.packId === entry.packId)
        const live = phase === 'active' || phase === 'recognition' || phase === 'inapplicable'
        return <section aria-label={entry.titleZh} className="flex min-w-0 flex-col gap-1 border-b pb-2 last:border-b-0 last:pb-0" key={entry.packId}>
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm">{entry.titleZh}</strong>
            <Badge variant={phase === 'inapplicable' ? 'warning' : phase === 'active' ? 'success' : 'outline'}>
              {{ active: t('已启用', 'Enabled'), disabled: t('已关闭', 'Closed'), exited: t('已退出', 'Exited'), inactive: '', inapplicable: t('超出范围', 'Out of scope'), recognition: t('只提示', 'Prompt only') }[phase]}
            </Badge>
          </div>
          {phase === 'exited' ? <p>{entry.exitReasonZh ?? t('排查已完成。', 'Screening completed.')}</p> : null}
          {phase === 'disabled' ? <p className="text-muted-foreground">{t('已关闭，本次就诊不再提示。', 'Closed; no more prompts for this visit.')}</p> : null}
          {live ? <>
            <span className="text-muted-foreground">{t('为什么启用', 'Why enabled')}</span>
            <ul className="list-disc pl-4">{entry.matchedTriggers.map(trigger => <li key={trigger.id}>{conditionText(trigger)}</li>)}</ul>
          </> : null}
          {phase === 'inapplicable' ? <p className="text-warning">
            {`${t('超出范围：', 'Out of scope: ')}${entry.matchedInapplicables.map(conditionText).join(t('；', '; '))}${t('；只保留排查，不出用药和介入建议。', '; screening only, no medication or intervention advice.')}`}
          </p> : null}
          {live && stage !== undefined ? <p><span className="text-muted-foreground">{t('当前阶段 ', 'Stage ')}</span>{zh ? stage.titleZh : stage.titleEn ?? stage.titleZh}</p> : null}
          {live ? readiness.map(({ cn, en, items }) => items.length === 0 ? null : <div key={cn}>
            <span className="text-muted-foreground">{t(cn, en)}</span>
            <ul className="list-disc pl-4">{items.map(([name, titles]) => <li key={name}>{t(`${name}（${titles.join('、')}要用）`, `${name} (needed for ${titles.join(', ')})`)}</li>)}</ul>
          </div>) : null}
          {live && version !== undefined ? <p><span className="text-muted-foreground">{t('知识库 ', 'Knowledge ')}</span>{`${versionLabel} ${version}`}</p> : null}
          {packDiffs.length > 0 ? <ul className="list-disc pl-4">
            {packDiffs.filter(diff => diff.diffStatus !== 'unchanged').map(diff => <li key={diff.cardId}>{`${diffLabels[diff.diffStatus] ?? diff.diffStatus}：${diff.summary}`}</li>)}
            <li className="list-none text-muted-foreground">{t(`其余 ${packDiffs.filter(diff => diff.diffStatus === 'unchanged').length} 条未变`, `${packDiffs.filter(diff => diff.diffStatus === 'unchanged').length} unchanged`)}</li>
          </ul> : null}
          {!canWrite ? null : closing === entry.packId ? <div className="flex flex-col gap-1.5">
            <Textarea aria-label={t('关闭说明（选填）', 'Closing note (optional)')} className="min-h-12 text-xs md:text-xs" maxLength={500} onChange={event => setCloseNote(event.currentTarget.value)}
              placeholder={t('关闭说明（选填，记入审计）', 'Closing note (optional, audited)')} value={closeNote} />
            <div className="flex justify-end gap-1.5">
              <Button onClick={() => setClosing(null)} size="sm" type="button" variant="ghost">{t('取消', 'Cancel')}</Button>
              <Button disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'disabled', closeNote, () => { setClosing(null); setCloseNote('') })} size="sm" type="button">{t('确认关闭', 'Confirm close')}</Button>
            </div>
          </div> : phase === 'disabled' || phase === 'exited' ? <div className="flex justify-end">
            <Button disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'enabled', '', () => undefined)} size="sm" type="button">{t('重新启用', 'Re-enable')}</Button>
          </div> : <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('关闭后本次就诊不再提示', 'Closing stops prompts for this visit')}</span>
            <Button onClick={() => { setClosing(entry.packId); setCloseNote('') }} size="sm" type="button" variant="ghost">{t('关闭', 'Close')}</Button>
          </div>}
        </section>
      })}
      {asOf === undefined ? null : <div className="flex items-center justify-end">
        <Button onClick={() => setRelook(!relook)} size="sm" type="button" variant="ghost">{relook ? t('回到当时', 'Back to the visit') : t('用最新知识重看', 'Re-read with latest knowledge')}</Button>
      </div>}
      {!canWrite || candidates.length === 0 ? null : adding ? <fieldset className="flex flex-col gap-1.5 border-t pt-2">
        <legend className="text-muted-foreground">{t('手动启用（条件没命中、但你判断需要时）', 'Enable manually')}</legend>
        <RadioGroup className="flex flex-col gap-1.5" name="disease-pack-add" onValueChange={value => setAddPick(value)} value={addPick ?? ''}>
          {candidates.map(([entry]) => <label className="flex items-center gap-1.5" key={entry.packId}>
            <RadioGroupItem aria-label={entry.titleZh} value={entry.packId} />{entry.titleZh}
          </label>)}
        </RadioGroup>
        <Textarea aria-label={t('启用说明（选填）', 'Enable note (optional)')} className="min-h-12 text-xs md:text-xs" maxLength={500} onChange={event => setAddNote(event.currentTarget.value)}
          placeholder={t('启用说明（选填，记入审计）', 'Enable note (optional, audited)')} value={addNote} />
        <div className="flex justify-end gap-1.5">
          <Button onClick={() => setAdding(false)} size="sm" type="button" variant="ghost">{t('取消', 'Cancel')}</Button>
          <Button disabled={pending || addPick === null} onClick={() => {
            const picked = candidates.find(([entry]) => entry.packId === addPick)?.[0]
            if (picked !== undefined) send(picked.packId, picked.manualOverrideVersion, 'enabled', addNote, () => { setAdding(false); setAddPick(null); setAddNote('') })
          }} size="sm" type="button">{t('启用', 'Enable')}</Button>
        </div>
      </fieldset> : <Button className="self-start" onClick={() => setAdding(true)} size="sm" type="button" variant="link">{t('＋ 手动启用其他专病包', '+ Enable another disease pack')}</Button>}
      {toggle.error === null ? null : <p className="text-destructive" role="alert">{getWorkspaceErrorMessage(toggle.error, getWorkspaceMessages(locale))}</p>}
    </div>}
  </div>
}
