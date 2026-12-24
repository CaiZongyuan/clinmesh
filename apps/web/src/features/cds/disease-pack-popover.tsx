import type { ClinicalPromptCard } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DiseasePackMatchedCondition, DiseasePackRuntimeEntry, DiseasePackTaskReadinessResult } from '@clinmesh/contracts/disease-pack'
import { isDemoProfileCapabilityDisabled } from '@clinmesh/contracts/runtime-assembly'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon, StethoscopeIcon } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DiseasePackTarget } from '../../shell/api-client.ts'
import { useClinicalPrompts, useDiseasePacks, useToggleDiseasePack } from './disease-pack-queries.ts'
import { PatientPackManagement } from './patient-pack-management.tsx'
import { useActiveDemoProfile } from '../../shell/module-availability.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const PackChoices = lazyWorkspace(() => import('./pack-choices.tsx'))
type Phase = 'active' | 'disabled' | 'exited' | 'inactive' | 'inapplicable' | 'recognition' | 'suggested'
type PopoverPlacement = { left: number; maxHeight: number; top: number; width: number }

function packPhase(entry: DiseasePackRuntimeEntry): Phase {
  if (entry.exited === true || entry.activationReason === 'pack-exited') return 'exited'
  if (entry.manualOverride === 'disabled') return 'disabled'
  if (entry.activationStatus === 'inapplicable') return 'inapplicable'
  if (entry.activationStatus === 'active' && entry.packType === 'recognition') return 'recognition'
  if (entry.bindingStatus === 'suggested' && (entry.bindingSource === 'trigger-suggestion' || entry.matchedTriggerIds.length > 0)) return 'suggested'
  if (entry.activationStatus === 'active') return 'active'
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

function Comparison({ card, locale, packTitle }: { card: ClinicalPromptCard; locale: WorkspaceLocale; packTitle: string }) {
  const comparison = card.longitudinalComparison
  if (!comparison?.operatorResult) return null
  const evidence = comparison.operatorResult
  const result = evidence.result
  const zh = locale === 'zh-CN'
  return <div className="flex flex-col gap-1" data-pack-comparison="">
    <span className="font-medium">{comparison.labelZh}</span>
    <p>{`${result.baseline.value} → ${result.latest.value} ${result.unit}`}</p>
    <p>{`${zh ? result.delta <= 0 ? '下降' : '上升' : result.delta <= 0 ? 'Decrease' : 'Increase'} ${Math.abs(result.delta)} ${result.unit}`}</p>
    <p className="text-muted-foreground"><time dateTime={result.baseline.measuredAt}>{result.baseline.measuredAt}</time>{' → '}<time dateTime={result.latest.measuredAt}>{result.latest.measuredAt}</time></p>
    <details className="min-w-0 break-words text-muted-foreground">
      <summary className="cursor-pointer">{zh ? '来源' : 'Sources'}</summary>
      <p>{packTitle}</p>
      {([['baseline', zh ? '基线' : 'Baseline'], ['latest', zh ? '复查' : 'Follow-up']] as const).map(([key, label]) => {
        const measurement = result[key]
        const ref = evidence.basedOnFactVersions.find(item => item.factId === measurement.factId)
        const source = ref?.recordType === 'Observation' ? zh ? '检验结果' : 'lab result'
          : ref?.recordType === 'DiagnosticReport' ? zh ? '检验报告' : 'lab report' : zh ? '临床记录' : 'clinical record'
        return <div key={key}>
          <p>{`${label}${zh ? '' : ' '}${source}${ref === undefined ? '' : ` · ${zh ? '版本' : 'version'} ${ref.recordVersion}`}`}</p>
          <time dateTime={measurement.measuredAt}>{measurement.measuredAt}</time>
        </div>
      })}
    </details>
  </div>
}

const diffLabels: Record<string, string> = { added: '新增', 'retired-hidden': '退役', updated: '更新' }

function isButtonVisibleInAncestors(button: HTMLElement): boolean {
  const rect = button.getBoundingClientRect()
  // JSDOM 未执行真实布局时 rect 宽高均为 0，不据此误关弹层。
  if (rect.width === 0 && rect.height === 0) return true
  if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) {
    return false
  }
  let current: HTMLElement | null = button
  while (current !== null) {
    let parent: HTMLElement | null = current.parentElement
    if (parent === null) {
      const root = current.getRootNode()
      if (root instanceof ShadowRoot && root.host instanceof HTMLElement) parent = root.host
    }
    if (parent === null) break
    const style = window.getComputedStyle(parent)
    const clipsX = /(auto|scroll|hidden|clip)/.test(style.overflowX)
    const clipsY = /(auto|scroll|hidden|clip)/.test(style.overflowY)
    if (clipsX || clipsY) {
      const container = parent.getBoundingClientRect()
      if (container.width > 0 || container.height > 0) {
        if ((clipsY && (rect.bottom <= container.top || rect.top >= container.bottom))
          || (clipsX && (rect.right <= container.left || rect.left >= container.right))) {
          return false
        }
      }
    }
    current = parent
  }
  return true
}

function measurePlacement(button: HTMLElement): PopoverPlacement {
  const rect = button.getBoundingClientRect()
  const width = Math.min(340, Math.max(0, window.innerWidth - 16))
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
  const top = rect.bottom + 4
  const maxHeight = Math.max(96, window.innerHeight - rect.bottom - 12)
  return { left, maxHeight, top, width }
}

/**
 * 按钮下方的 fixed 弹层：定位、外点与 Esc 关闭，外层滚动/缩放时紧贴按钮跟随移动，仅当按钮滚出可视区再关闭。
 * fixed 定位：头部容器带 overflow 裁剪，绝对定位会被切掉；不走 portal，ShadowRoot 内同样成立。
 */
function useAnchoredPopover() {
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState<PopoverPlacement | null>(null)
  // 宿主给祖先设 contain/transform 时 fixed 会相对它定位：打开后量出实际偏差，从定位里扣掉。
  const [skew, setSkew] = useState({ x: 0, y: 0 })
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)

  const syncPosition = useCallback(() => {
    const button = buttonRef.current
    if (button === null) return
    if (!isButtonVisibleInAncestors(button)) {
      setOpen(false)
      return
    }
    const next = measurePlacement(button)
    setPlace(prev => (
      prev !== null
      && prev.left === next.left
      && prev.top === next.top
      && prev.maxHeight === next.maxHeight
      && prev.width === next.width
        ? prev
        : next
    ))
  }, [])

  // 宿主 ShadowRoot 内：文档层看到的事件目标被重定向为宿主，外点判断用 composedPath；scroll 不跨 ShadowRoot 冒泡，另在所在根上监听。
  useEffect(() => {
    if (!open) return
    const insideRoot = (event: Event) => rootRef.current !== null && event.composedPath().includes(rootRef.current)
    const insideDialog = (event: Event) => dialogRef.current !== null && event.composedPath().includes(dialogRef.current)
    const onPointerDown = (event: PointerEvent) => { if (!insideRoot(event)) setOpen(false) }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    const onViewportChange = (event: Event) => {
      if (event.type === 'scroll' && insideDialog(event)) return
      syncPosition()
    }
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
  }, [open, syncPosition])

  useLayoutEffect(() => {
    const rect = dialogRef.current?.getBoundingClientRect()
    if (!open || place === null || rect === undefined || rect.width === 0) return
    const x = Math.round(rect.left - (place.left - skew.x)), y = Math.round(rect.top - (place.top - skew.y))
    if (x !== skew.x || y !== skew.y) setSkew({ x, y })
  }, [open, place, skew])

  const toggle = () => {
    if (!open && buttonRef.current !== null) {
      setPlace(measurePlacement(buttonRef.current))
    }
    setOpen(prev => !prev)
  }
  const style = place === null ? undefined : { left: place.left - skew.x, maxHeight: place.maxHeight, top: place.top - skew.y, width: place.width }
  return { buttonRef, dialogRef, open, rootRef, style, syncPosition, toggle }
}

/**
 * 「专病包 n」按钮与弹层：门诊患者头部、已完诊回看与住院工作台头部共用。
 * 弹层与“完诊清单”同类：外点与 Esc 关闭，不用 portal（ShadowRoot 内也成立）。
 * 关闭人与时间不在本弹层显示（后端不暴露）。
 */
export function DiseasePackPopover(props: React.ComponentProps<typeof SubjectPackPopover>) {
  return <SubjectPackPopover key={JSON.stringify([props.scope, props.target, props.patientId, props.canWrite, props.asOf])} {...props} />
}

function SubjectPackPopover({ asOf, canWrite: writable, chipClassName, locale, patientId, revision, scope, target }: {
  patientId?: string | undefined
  /** 回看病例时的就诊时间：知识版本按它读取，并提供“用最新知识重看”。 */
  asOf?: string | undefined
  canWrite: boolean
  chipClassName?: string | undefined
  locale: WorkspaceLocale
  revision?: string | undefined
  scope: unknown
  target: DiseasePackTarget
}): React.JSX.Element | null {
  const canWrite = writable && asOf === undefined
  const activeDemoProfile = useActiveDemoProfile()
  const longitudinalEnrollmentDisabled = isDemoProfileCapabilityDisabled(activeDemoProfile, 'longitudinal-enrollment-and-multi-pack')
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => zh ? cn : en
  const { buttonRef, dialogRef, open, rootRef, style, syncPosition, toggle: toggleOpen } = useAnchoredPopover()
  const [closing, setClosing] = useState<string | null>(null)
  const [closeNote, setCloseNote] = useState('')
  const [adding, setAdding] = useState(false)
  const [addPick, setAddPick] = useState<string | null>(null)
  const [addNote, setAddNote] = useState('')
  const [relook, setRelook] = useState(false)
  const packs = useDiseasePacks(target, scope, { revision })
  const baseQuery = { timing: 'encounter-open' as const, ...(asOf === undefined ? {} : { asOf }) }
  const baseline = useClinicalPrompts(target, scope, baseQuery, { enabled: open, revision })
  const latest = useClinicalPrompts(target, scope, { ...baseQuery, reevaluateWithLatestKnowledge: true }, { enabled: open && relook && asOf !== undefined, revision })
  const toggle = useToggleDiseasePack(target, scope)
  const { isPending: togglePending, reset: resetToggle } = toggle
  const wasOpenRef = useRef(false)

  // 关闭弹层时重置内部编辑状态与历史错误；重新打开时若无进行中请求也清空关闭后迟到报错。
  useEffect(() => {
    if (open) {
      if (!wasOpenRef.current && !togglePending) resetToggle()
      wasOpenRef.current = true
      return
    }
    if (!wasOpenRef.current) return
    wasOpenRef.current = false
    setClosing(null)
    setCloseNote('')
    setAdding(false)
    setAddPick(null)
    setAddNote('')
    resetToggle()
  }, [open, resetToggle, togglePending])

  const entries = packs.data?.packs
  const shownCount = entries === undefined ? 0 : entries.filter(entry => packPhase(entry) !== 'inactive').length

  // 展开/收起子表单或列表项变化时重算锚点与可用高度。
  useLayoutEffect(() => {
    if (open) syncPosition()
  }, [adding, closing, open, shownCount, syncPosition])

  if (entries === undefined) return null
  const phases = entries.map(entry => [entry, packPhase(entry)] as const)
  const activeCount = phases.filter(([, phase]) => phase === 'active' || phase === 'recognition').length
  const adoptedFullPack = entries.find(entry => entry.bindingStatus === 'adopted' && entry.packType !== 'recognition')
  const outOfScope = phases.some(([, phase]) => phase === 'inapplicable')
  const shown = phases.filter(([, phase]) => phase !== 'inactive')
  const candidates = canWrite ? phases.filter(([entry, phase]) => phase === 'inactive' && entry.status === 'active') : []
  const pending = toggle.isPending
  const send = (
    packId: string,
    version: number,
    overrideMode: 'auto' | 'disabled' | 'enabled',
    note: string,
    done: () => void,
    replace?: { readonly packId: string; readonly expectedVersion: number },
  ) => {
    const trimmed = note.trim()
    toggle.mutate(
      {
        expectedVersion: version,
        overrideMode,
        packId,
        ...(trimmed === '' ? {} : { note: trimmed }),
        ...(replace === undefined ? {} : { replace }),
      },
      { onSuccess: done },
    )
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
      {outOfScope ? t('专病包 · 超出范围', 'Disease packs · out of scope') : <>{t('专病包', 'Disease packs')}{target.kind !== 'outpatient' || activeCount > 0 ? <> <strong>{activeCount}</strong></> : null}</>}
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
        const overrideNote = entry.manualOverrideNote?.trim() || undefined
        const replaceTarget = longitudinalEnrollmentDisabled
          && target.kind === 'outpatient'
          && entry.packType !== 'recognition'
          && adoptedFullPack !== undefined
          && adoptedFullPack.packId !== entry.packId
          ? { packId: adoptedFullPack.packId, expectedVersion: adoptedFullPack.manualOverrideVersion }
          : undefined
        return <section aria-label={entry.titleZh} className="flex min-w-0 flex-col gap-1 border-b pb-2 last:border-b-0 last:pb-0" key={entry.packId}>
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm">{entry.titleZh}</strong>
            <div className="flex shrink-0 items-center gap-1">
              {entry.manualOverride === 'enabled' ? <Badge variant="secondary">{t('手动', 'Manual')}</Badge> : null}
              {entry.bindingStatus === 'adopted' && entry.manualOverride === null ? <Badge variant="secondary">{t('自动采用', 'Automatic')}</Badge> : null}
              <Badge variant={phase === 'inapplicable' ? 'warning' : phase === 'active' ? 'success' : 'outline'}>
                {{ suggested: t('建议采用', 'Suggested'), active: t('已启用', 'Enabled'), disabled: t('已关闭', 'Closed'), exited: t('已退出', 'Exited'), inactive: '', inapplicable: t('超出范围', 'Out of scope'), recognition: t('只提示', 'Prompt only') }[phase]}
              </Badge>
            </div>
          </div>
          {phase === 'exited' ? <p>{entry.exitReasonZh ?? t('排查已完成。', 'Screening completed.')}</p> : null}
          {phase === 'disabled' ? <p className="text-muted-foreground">{t('已关闭，本次就诊不再提示。', 'Closed; no more prompts for this visit.')}</p> : null}
          {entry.reviewReason ? <p role="status">{entry.reviewReason === 'hospital-revoked' ? t('医院已撤销入组来源，请复查。', 'Hospital enrollment was revoked. Review required.') : t('专病管理依据已变化，请复查。', 'The basis for care has changed. Review required.')}</p> : null}
          {(phase === 'disabled' || live) && overrideNote !== undefined ? <p className="break-words text-muted-foreground">{overrideNote}</p> : null}
          {(live || phase === 'suggested') && entry.matchedTriggers.length > 0 ? <>
            <span className="text-muted-foreground">{phase === 'suggested' ? t('建议依据', 'Basis') : t('为什么启用', 'Why enabled')}</span>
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
          {phase === 'active' || phase === 'recognition' ? (relook ? latest.data : baseline.data)?.cards
            .filter(card => card.packId === entry.packId && card.category === 'longitudinal-comparison' && !card.stale && card.status === 'active')
            .map(card => <Comparison card={card} key={card.cardId} locale={locale} packTitle={zh ? entry.titleZh : entry.titleEn} />) : null}
          {live && version !== undefined ? <p><span className="text-muted-foreground">{t('知识库 ', 'Knowledge ')}</span>{`${versionLabel} ${version}`}</p> : null}
          {packDiffs.length > 0 ? <ul className="list-disc pl-4">
            {packDiffs.filter(diff => diff.diffStatus !== 'unchanged').map(diff => <li key={diff.cardId}>{`${diffLabels[diff.diffStatus] ?? diff.diffStatus}：${diff.summary}`}</li>)}
            <li className="list-none text-muted-foreground">{t(`其余 ${packDiffs.filter(diff => diff.diffStatus === 'unchanged').length} 条未变`, `${packDiffs.filter(diff => diff.diffStatus === 'unchanged').length} unchanged`)}</li>
          </ul> : null}
          {!canWrite ? null : closing === entry.packId ? <div className="flex flex-col gap-1.5">
            {longitudinalEnrollmentDisabled ? null : <span className="text-muted-foreground">{t('本次停用不改变长期入组。', 'Disabling for this visit keeps long-term enrollment unchanged.')}</span>}
            <Textarea aria-label={t('关闭说明（选填）', 'Closing note (optional)')} className="min-h-12 text-xs md:text-xs" maxLength={500} onChange={event => setCloseNote(event.currentTarget.value)}
              placeholder={t('关闭说明（选填，记入审计）', 'Closing note (optional, audited)')} value={closeNote} />
            <div className="flex justify-end gap-1.5">
              <Button disabled={pending} onClick={() => setClosing(null)} size="sm" type="button" variant="ghost">{t('取消', 'Cancel')}</Button>
              <Button data-agent-confirm={t(`关闭专病包：${entry.titleZh}`, `Close disease pack: ${entry.titleZh}`)} disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'disabled', closeNote, () => { setClosing(null); setCloseNote('') })} size="sm" type="button">{t('确认关闭', 'Confirm close')}</Button>
            </div>
          </div> : phase === 'disabled' ? <div className="flex justify-end">
            <Button data-agent-confirm={t(`恢复专病包自动评估：${entry.titleZh}`, `Restore auto evaluation: ${entry.titleZh}`)} disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'auto', '', () => undefined)} size="sm" type="button">{t('恢复自动', 'Restore auto')}</Button>
          </div> : phase === 'exited' ? <div className="flex justify-end">
            <Button data-agent-confirm={replaceTarget ? t(`更换为专病包：${entry.titleZh}`, `Switch to disease pack: ${entry.titleZh}`) : t(`重新启用专病包：${entry.titleZh}`, `Re-enable disease pack: ${entry.titleZh}`)} disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'enabled', '', () => undefined, replaceTarget)} size="sm" type="button">{replaceTarget ? t('更换为此包', 'Switch to this pack') : t('重新启用', 'Re-enable')}</Button>
          </div> : entry.manualOverride === 'enabled' ? <div className="flex items-center justify-end gap-1.5">
            <Button data-agent-confirm={t(`恢复专病包自动评估：${entry.titleZh}`, `Restore auto evaluation: ${entry.titleZh}`)} disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'auto', '', () => undefined)} size="sm" type="button" variant="outline">{t('恢复自动', 'Restore auto')}</Button>
            <Button agentResponsibility disabled={pending} onClick={() => { setClosing(entry.packId); setCloseNote('') }} size="sm" type="button" variant="ghost">{target.kind === 'outpatient' ? t('本次停用', 'Disable for visit') : t('关闭', 'Close')}</Button>
          </div> : <div className="flex items-center justify-between gap-2">
            {phase === 'suggested' ? <Button data-agent-confirm={replaceTarget ? t(`更换为专病包：${entry.titleZh}`, `Switch to disease pack: ${entry.titleZh}`) : t(`本次采用：${entry.titleZh}`, `Adopt: ${entry.titleZh}`)} disabled={pending} onClick={() => send(entry.packId, entry.manualOverrideVersion, 'enabled', '', () => undefined, replaceTarget)} size="sm" type="button">{replaceTarget ? t('更换为此包', 'Switch to this pack') : t('本次采用', 'Adopt for visit')}</Button>
              : <span className="text-muted-foreground">{entry.version}</span>}
            <Button agentResponsibility disabled={pending} onClick={() => { setClosing(entry.packId); setCloseNote('') }} size="sm" type="button" variant="ghost">{target.kind === 'outpatient' ? t('本次停用', 'Disable for visit') : t('关闭', 'Close')}</Button>
          </div>}
        </section>
      })}
      {!longitudinalEnrollmentDisabled && canWrite && target.kind === 'outpatient' && patientId ? <PatientPackManagement caseId={target.caseId} patientId={patientId} scope={scope} packs={packs.data?.packs ?? []} zh={zh} /> : null}
      {asOf === undefined ? null : <div className="flex items-center justify-end">
        <Button onClick={() => setRelook(!relook)} size="sm" type="button" variant="ghost">{relook ? t('回到当时', 'Back to the visit') : t('用最新知识重看', 'Re-read with latest knowledge')}</Button>
      </div>}
      {!canWrite || candidates.length === 0 || (longitudinalEnrollmentDisabled && adoptedFullPack !== undefined) ? null : adding ? <fieldset className="flex flex-col gap-1.5 border-t pt-2">
        <legend className="text-muted-foreground">{t('手动启用（条件没命中、但你判断需要时）', 'Enable manually')}</legend>
        <PackChoices entries={candidates.map(([entry]) => entry)} onChange={setAddPick} value={addPick ?? ''} />
        <Textarea aria-label={t('启用说明（选填）', 'Enable note (optional)')} className="min-h-12 text-xs md:text-xs" maxLength={500} onChange={event => setAddNote(event.currentTarget.value)}
          placeholder={t('启用说明（选填，记入审计）', 'Enable note (optional, audited)')} value={addNote} />
        <div className="flex justify-end gap-1.5">
          <Button disabled={pending} onClick={() => setAdding(false)} size="sm" type="button" variant="ghost">{t('取消', 'Cancel')}</Button>
          <Button data-agent-confirm={t('手动启用所选专病包', 'Manually enable selected disease pack')} disabled={pending || addPick === null} onClick={() => {
            const picked = candidates.find(([entry]) => entry.packId === addPick)?.[0]
            if (picked !== undefined) send(picked.packId, picked.manualOverrideVersion, 'enabled', addNote, () => { setAdding(false); setAddPick(null); setAddNote('') })
          }} size="sm" type="button">{t('启用', 'Enable')}</Button>
        </div>
      </fieldset> : <Button className="self-start" disabled={pending} onClick={() => setAdding(true)} size="sm" type="button" variant="link">{t('＋ 手动启用其他专病包', '+ Enable another disease pack')}</Button>}
      {toggle.error === null ? null : <p className="text-destructive" role="alert">{getWorkspaceErrorMessage(toggle.error, getWorkspaceMessages(locale))}</p>}
    </div>}
  </div>
}
