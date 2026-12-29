import { highlightAgentTarget, responsibilityTarget } from '@clinmesh/ui/lib/agent-responsibility'
import { createAgent, registerTools, type AgentAction, type AgentComponent } from '@ui-sdk/react/agent'
import { createHistory, elementOf, stageChanges, type ObservedChange } from '@clinmesh/ui/lib/ui-sdk-bridge'
import { registerSignOutCleanup } from './sign-out-cleanup.ts'

export const AGENT_SINGLE_TRACK_SURFACE_ATTR = 'data-agent-single-track' as const
export const AGENT_FORM_AUTOFILL_ATTR = 'data-agent-autofill' as const

export type FormAutofillBoundaryErrorCode =
  | 'FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE'
  | 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED'
  | 'FORM_AUTOFILL_SUBMIT_CONTROL_FORBIDDEN'

export interface BlockedFormAutofillItem {
  readonly ref: string
  readonly code: FormAutofillBoundaryErrorCode
  readonly message: string
}

export interface PendingUiConfirmation {
  id: string
  confirm: string
  label: string | undefined
  ref: string
  action: string
  args: unknown[]
  resolve: (approved: boolean) => void
}

export type ConfirmPolicyMode = 'deny' | 'allow' | 'interactive'

export interface UiNavigateResult {
  ok: boolean
  matchedLabel?: string
  matchedValue?: string
  previousValue?: unknown
  tabsRef?: string
  tabsLabel?: string
  targetElement?: HTMLElement | null
  availableTargets?: string[]
  error?: string
}

export interface UiUndoAgentFailure {
  readonly ref: string
  readonly key: string
  readonly value: unknown
}

export interface UiUndoAgentResult {
  readonly ok: boolean
  readonly undone: boolean
  readonly partial: boolean
  readonly undoneCount: number
  readonly remainingCount: number
  readonly failed: readonly UiUndoAgentFailure[]
  readonly reason?: 'no-agent-edits' | 'partial-failure' | 'total-failure'
  readonly message?: string
}

export interface ClinMeshUiAgentBridge {
  readonly agent: ReturnType<typeof createAgent>
  readonly history: ReturnType<typeof createHistory>
  snapshot(): AgentComponent[]
  scopedSnapshot(selector?: string): AgentComponent[]
  query(input: Parameters<ReturnType<typeof createAgent>['query']>[0]): ReturnType<ReturnType<typeof createAgent>['query']>
  navigate(target: string, container?: string): Promise<UiNavigateResult>
  findTargetElement(ref: string, itemLabel?: string): HTMLElement | null
  act(
    input: Parameters<ReturnType<typeof createAgent>['act']>[0],
    options?: { protectHumanEdits?: boolean; signal?: AbortSignal },
  ): Promise<{
    result: Awaited<ReturnType<ReturnType<typeof createAgent>['act']>>
    blockedHumanEdits: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }>
    needsClinicianConfirm?: { confirmMessage: string; ref: string; label?: string }
  }>
  stage(
    changes: Array<{ ref: string; key?: string; value: unknown }>,
    options?: { protectHumanEdits?: boolean },
  ): Promise<{
    applied: ReadonlyArray<{ ref: string; key: string; before: unknown; value: unknown }>
    skippedHumanEdited: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }>
    blockedBoundary?: BlockedFormAutofillItem[]
    unmatchedRefs: string[]
    revert: () => Promise<unknown>
  }>
  undoAgent(): Promise<UiUndoAgentResult>
  drainHumanChanges(): ObservedChange[]
  getHumanEditedLabels(): string[]
  clearHumanEdits(): void
  resetScope(): void
  setConfirmPolicy(mode: ConfirmPolicyMode): void
  getConfirmLog(): Array<{ confirm: string; ref: string; label?: string; action: string; approved: boolean }>
  getPendingConfirmations(): Array<Omit<PendingUiConfirmation, 'resolve'>>
  resolveConfirmation(id: string, approved: boolean): boolean
}

const confirmLog: Array<{ confirm: string; ref: string; label?: string; action: string; approved: boolean }> = []
const pendingConfirmations = new Map<string, PendingUiConfirmation>()
const recentHumanChanges: ObservedChange[] = []
const humanEditedByLabel = new Map<string, { ref: string; key: 'value' | 'checked'; value: unknown }>()
const humanEditedByRef = new Map<string, { label: string; key: 'value' | 'checked'; value: unknown }>()

const SECTION_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['consultation', '问诊记录', '问诊对话', '患者对话', '患者问诊', '问诊', '对话', '接诊对话'],
  ['record', '病历记录', '结构化病历', '门诊病历', '病历文书', '病历', 'medical record', 'clinical document'],
  ['diagnosis', '诊断', '临床诊断', '初步诊断'],
  ['laboratory', '检验检查', '检验', '检查', '化验', '辅助检查', '影像', '病理'],
  ['prescription', '处方', '用药', '门诊处方', '开药', '药物治疗'],
  ['orders', '医嘱', '医嘱管理', '长期医嘱', '临时医嘱'],
  ['discharge', '出院', '出院办理', '出院小结'],
]

function normalizeNavText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[「」『』【】[\]()（）\s·•:：]/g, '')
    .replace(/(页签|标签页|标签|分区|面板|栏位|栏目|页面|栏|tab|panel|section)$/i, '')
}

function expandTargetAliases(target: string): string[] {
  const norm = normalizeNavText(target)
  const rawLower = target.trim().toLowerCase()
  const aliases = new Set<string>([rawLower, norm].filter(Boolean))
  for (const group of SECTION_SYNONYM_GROUPS) {
    const normalizedGroup = group.map(normalizeNavText)
    if (
      normalizedGroup.some(g => g === norm || (norm.length >= 2 && (g.includes(norm) || norm.includes(g))))
    ) {
      for (const item of group) {
        aliases.add(item.toLowerCase())
        aliases.add(normalizeNavText(item))
      }
    }
  }
  return [...aliases]
}

function scoreTargetMatch(candidateValue: string, candidateLabel: string, aliases: readonly string[]): number {
  const valNorm = normalizeNavText(candidateValue)
  const labelNorm = normalizeNavText(candidateLabel)
  const valLower = candidateValue.trim().toLowerCase()
  const labelLower = candidateLabel.trim().toLowerCase()

  let best = 0
  for (const alias of aliases) {
    if (!alias) continue
    if (alias === valLower || alias === labelLower || alias === valNorm || alias === labelNorm) {
      best = Math.max(best, 100)
    } else if (alias.length >= 2 && (labelNorm.includes(alias) || valNorm.includes(alias))) {
      best = Math.max(best, 75)
    } else if (labelNorm.length >= 2 && alias.includes(labelNorm)) {
      best = Math.max(best, 60)
    }
  }
  return best
}

function isHiddenFromAgent(el: Element | null): boolean {
  if (!el) return true
  if (el.closest('[data-agent-hidden]')) return true
  return false
}

const PHYSICAL_EXAM_FIELD_PATTERN = /体格检查|查体|physical[\s_-]*exam(?:ination)?|physicalexam/i

export function isElementOnSingleTrackSurface(el: Element | null): boolean {
  if (!el) return false
  return el.closest(`[${AGENT_SINGLE_TRACK_SURFACE_ATTR}="true"], [${AGENT_FORM_AUTOFILL_ATTR}="disabled"]`) !== null
}

function isSubmitControlTarget(el: Element | null, comp: AgentComponent | undefined): boolean {
  if (comp?.confirm) return true
  if (comp?.component === 'button') return true
  if (!el) return false
  return el.matches('button, input[type="submit"], input[type="button"], [role="button"], [data-agent-confirm]')
    || el.closest('[data-agent-confirm]') !== null
}

function isPhysicalExamFieldTarget(ref: string, label: string | undefined): boolean {
  return PHYSICAL_EXAM_FIELD_PATTERN.test(ref) || (label !== undefined && PHYSICAL_EXAM_FIELD_PATTERN.test(label))
}

function extractTabItems(entry: AgentComponent): Array<{ value: string; label: string }> {
  const items = 'items' in entry && Array.isArray(entry.items) ? entry.items : []
  const parsed: Array<{ value: string; label: string }> = []
  for (const raw of items) {
    if (typeof raw === 'string') {
      parsed.push({ value: raw, label: raw })
    } else if (raw && typeof raw === 'object') {
      const rec = raw as { value?: unknown; label?: unknown }
      const value = typeof rec.value === 'string' ? rec.value : String(rec.value ?? '')
      const label = typeof rec.label === 'string' && rec.label.trim().length > 0 ? rec.label.trim() : value
      if (value || label) parsed.push({ value: value || label, label })
    }
  }
  return parsed
}

const INTERACTIVE_CONTROL_SELECTOR =
  'input, textarea, select, [role="combobox"], [role="switch"], [role="checkbox"], button, a, [role="button"]'

function findScoredVisibleElementInMain(
  targetText: string,
  selector: string,
): { readonly el: HTMLElement; readonly score: number } | null {
  if (typeof document === 'undefined') return null
  const root: ParentNode = document.querySelector('main') ?? document.body
  const aliases = expandTargetAliases(targetText)
  let bestEl: HTMLElement | null = null
  let bestScore = 0
  for (const node of root.querySelectorAll<HTMLElement>(selector)) {
    if (isHiddenFromAgent(node)) continue
    if (node.closest('[hidden]')) continue
    const aria = node.getAttribute('aria-label') ?? ''
    const id = node.id ?? ''
    const text = (node.textContent ?? '').trim().slice(0, 60)
    const score = Math.max(
      scoreTargetMatch(id, aria, aliases),
      scoreTargetMatch('', text, aliases),
    )
    if (score > bestScore) {
      bestScore = score
      bestEl = node
    }
  }
  return bestScore >= 60 && bestEl !== null ? { el: bestEl, score: bestScore } : null
}

function findVisibleElementInMain(targetText: string, preferRole?: 'tab' | 'field'): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const root: ParentNode = document.querySelector('main') ?? document.body
  const aliases = expandTargetAliases(targetText)

  if (preferRole === 'tab') {
    const tab = findScoredVisibleElementInMain(targetText, '[role="tab"]')
    if (tab !== null) return tab.el
  }

  if (preferRole === 'field') {
    for (const labelEl of root.querySelectorAll<HTMLLabelElement>('label')) {
      if (isHiddenFromAgent(labelEl)) continue
      const text = (labelEl.textContent ?? '').trim()
      if (scoreTargetMatch('', text, aliases) >= 60) {
        if (labelEl.htmlFor) {
          const ctrl = document.getElementById(labelEl.htmlFor)
          if (ctrl instanceof HTMLElement && !isHiddenFromAgent(ctrl)) return ctrl
        }
        const nested = labelEl.querySelector<HTMLElement>('input, textarea, select, [role="combobox"]')
        if (nested && !isHiddenFromAgent(nested)) return nested
      }
    }
    const ctrl = findScoredVisibleElementInMain(targetText, 'input, textarea, select, [role="combobox"]')
    if (ctrl !== null) return ctrl.el
  }

  const tab = findScoredVisibleElementInMain(targetText, '[role="tab"]')
  const ctrl = findScoredVisibleElementInMain(targetText, INTERACTIVE_CONTROL_SELECTOR)
  if (ctrl !== null && (tab === null || ctrl.score > tab.score)) return ctrl.el
  return tab?.el ?? null
}

function findMatchingTabStep(
  target: string,
  snapshot: AgentComponent[],
  container?: string,
): { tabs: AgentComponent; value: string; label: string; score: number } | null {
  const aliases = expandTargetAliases(target)
  const containerNorm = container ? normalizeNavText(container) : ''
  const tabsComponents = snapshot.filter(entry => entry.component === 'tabs')
  let best: { tabs: AgentComponent; value: string; label: string; score: number } | null = null

  for (const tabs of tabsComponents) {
    if (containerNorm && tabs.label && !normalizeNavText(tabs.label).includes(containerNorm)) {
      continue
    }
    const items = extractTabItems(tabs)
    for (const item of items) {
      const score = scoreTargetMatch(item.value, item.label, aliases)
      if (score > (best?.score ?? 0)) {
        best = { tabs, value: item.value, label: item.label, score }
      }
    }
  }

  // Fallback: inspect live [role="tab"] elements in DOM if ui-sdk snapshot omitted items (e.g. >10 items or overflow)
  if ((best === null || best.score < 60) && typeof document !== 'undefined' && tabsComponents.length > 0) {
    const root: ParentNode = document.querySelector('main') ?? document.body
    for (const tabEl of root.querySelectorAll<HTMLElement>('[role="tab"]')) {
      if (isHiddenFromAgent(tabEl)) continue
      const aria = tabEl.getAttribute('aria-label')?.trim() ?? ''
      const visibleText = (tabEl.textContent ?? '').trim().slice(0, 60)
      const dataVal = tabEl.getAttribute('data-value') ?? tabEl.id.split('-').at(-1) ?? ''
      const label = aria || visibleText
      const score = Math.max(
        scoreTargetMatch(dataVal, label, aliases),
        scoreTargetMatch('', visibleText, aliases),
      )
      if (score > (best?.score ?? 0)) {
        const primaryTabs = tabsComponents[0]!
        best = { tabs: primaryTabs, value: dataVal || label, label, score }
      }
    }
  }

  return best && best.score >= 60 ? best : null
}

function isEmptyControlValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim().length === 0
  return false
}

function removeHumanEditTrackingForRef(ref: string, key?: 'value' | 'checked'): void {
  const existing = humanEditedByRef.get(ref)
  if (existing !== undefined && (key === undefined || existing.key === key)) {
    humanEditedByRef.delete(ref)
    const labelKey = existing.label.toLowerCase()
    if (humanEditedByLabel.get(labelKey)?.ref === ref) {
      humanEditedByLabel.delete(labelKey)
    }
  }
  for (let i = recentHumanChanges.length - 1; i >= 0; i -= 1) {
    const item = recentHumanChanges[i]!
    if (item.ref === ref && (key === undefined || item.key === key)) {
      recentHumanChanges.splice(i, 1)
    }
  }
}

function upsertRecentHumanChange(change: ObservedChange): void {
  const existingIdx = recentHumanChanges.findIndex(
    item => item.ref === change.ref && item.key === change.key,
  )
  if (existingIdx >= 0) {
    recentHumanChanges.splice(existingIdx, 1)
  }
  recentHumanChanges.push(change)
  if (recentHumanChanges.length > 50) recentHumanChanges.shift()
}

function isControlClearedInDomOrSnapshot(
  ref: string,
  byRef: ReadonlyMap<string, AgentComponent>,
): boolean {
  const current = byRef.get(ref)
  if (current !== undefined && 'value' in current) {
    return isEmptyControlValue(current.value)
  }
  const el: unknown = elementOf(ref)
  if (
    typeof HTMLElement !== 'undefined'
    && el instanceof HTMLElement
    && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)
  ) {
    return isEmptyControlValue(el.value)
  }
  return false
}

function reconcileClearedHumanEdits(snapshot: readonly AgentComponent[] = agent.snapshot()): void {
  if (humanEditedByRef.size === 0 && recentHumanChanges.length === 0) return
  const byRef = new Map<string, AgentComponent>()
  for (const entry of snapshot) {
    byRef.set(entry.ref, entry)
  }
  const candidateRefs = new Set<string>()
  for (const [ref, tracked] of humanEditedByRef.entries()) {
    if (tracked.key === 'value') candidateRefs.add(ref)
  }
  for (const change of recentHumanChanges) {
    if (change.key === 'value') candidateRefs.add(change.ref)
  }
  for (const ref of candidateRefs) {
    if (isControlClearedInDomOrSnapshot(ref, byRef)) {
      removeHumanEditTrackingForRef(ref, 'value')
    }
  }
}

function recordHumanChange(change: ObservedChange): void {
  if (change.source === 'agent') return
  if (change.key === 'value' && isEmptyControlValue(change.value)) {
    removeHumanEditTrackingForRef(change.ref, 'value')
    return
  }
  if (change.source === 'programmatic') return
  upsertRecentHumanChange(change)
  if (change.key === 'value' || change.key === 'checked') {
    const label = change.label ?? change.ref
    const previous = humanEditedByRef.get(change.ref)
    if (previous !== undefined && previous.label.toLowerCase() !== label.toLowerCase()) {
      const oldLabelKey = previous.label.toLowerCase()
      if (humanEditedByLabel.get(oldLabelKey)?.ref === change.ref) {
        humanEditedByLabel.delete(oldLabelKey)
      }
    }
    humanEditedByLabel.set(label.toLowerCase(), { ref: change.ref, key: change.key, value: change.value })
    humanEditedByRef.set(change.ref, { label, key: change.key, value: change.value })
  }
}

function isStepTargetingHumanEdit(ref: string, snapshot: AgentComponent[]): { label: string; preservedValue: unknown } | null {
  const byRef = humanEditedByRef.get(ref)
  if (byRef !== undefined) {
    const current = snapshot.find(c => c.ref === ref)
    return { label: byRef.label, preservedValue: current && 'value' in current ? current.value : byRef.value }
  }
  const lower = ref.trim().toLowerCase()
  const byLabel = humanEditedByLabel.get(lower)
  if (byLabel !== undefined) {
    const current = snapshot.find(c => c.ref === byLabel.ref || c.label?.toLowerCase() === lower)
    return { label: current?.label ?? ref, preservedValue: current && 'value' in current ? current.value : byLabel.value }
  }
  const matched = snapshot.find(c => c.label?.toLowerCase().includes(lower) && humanEditedByRef.has(c.ref))
  if (matched !== undefined) {
    return { label: matched.label ?? matched.ref, preservedValue: 'value' in matched ? matched.value : undefined }
  }
  return null
}

type ResponsibilityAction = Pick<AgentAction, 'ref' | 'action'> & {
  args?: unknown[]
  label?: string
  confirm?: string
}

function isSearchField(element: Element | null): boolean {
  return element !== null && (element.closest('[data-agent-search]') !== null
    || element.matches('input[type="search"], [role="searchbox"]')
    || (element.matches('input') && /搜索|检索|search/i.test(element.getAttribute('placeholder') ?? element.getAttribute('aria-label') ?? '')))
}

function clinicalEditTarget(element: HTMLElement | null, step?: ResponsibilityAction): HTMLElement | null {
  if (element === null) return null
  const field = element.closest<HTMLElement>('input, textarea, select, [role="combobox"], [role="checkbox"], [role="switch"], [role="radio"], [role="radiogroup"], [role="slider"], [role="spinbutton"], [data-slot="toggle"], [data-slot="toggle-group"]')
  if (field === null || isSearchField(field)) return null
  return isElementOnSingleTrackSurface(field) || isPhysicalExamFieldTarget(step?.ref ?? '', step?.label ?? field.getAttribute('aria-label') ?? undefined) ? field : null
}

function blockResponsibility(element: HTMLElement | null, step?: ResponsibilityAction): boolean {
  const submitAction = step !== undefined && (/submit|requestSubmit|key|enter/i.test(step.action) || step.args?.some(arg => typeof arg === 'string' && /^(Enter|Return|Space| )$/.test(arg)))
  const target = responsibilityTarget(element)
    ?? clinicalEditTarget(element, step)
    ?? (submitAction ? element?.closest('form')?.querySelector<HTMLElement>('[type="submit"], [data-agent-responsibility], [data-agent-confirm]') : null)
  if (target === null || target === undefined) {
    if (!step?.confirm && !submitAction) return false
  }
  highlightAgentTarget(target ?? element)
  if (step !== undefined) confirmLog.push({
    confirm: '请由本人核对并操作该控件，助手只能定位与说明。',
    ref: step.ref, ...(step.label ? { label: step.label } : {}), action: step.action, approved: false,
  })
  return true
}

async function handleAllow(step: AgentAction, { signal, targets }: { signal: AbortSignal; targets: readonly HTMLElement[] }): Promise<boolean> {
  if (signal.aborted || targets.length === 0) return false
  if (targets.some(target => blockResponsibility(target, step))) return false
  const target = targets.find(element => element.matches('input, textarea, select')) ?? targets[0]!
  highlightAgentTarget(target)
  return true
}

const agent = createAgent({ allow: handleAllow })
const history = createHistory(agent)
agent.subscribe(recordHumanChange)

const unregisterWebMcp = registerTools(agent, { allow: handleAllow })
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unregisterWebMcp()
    history.destroy()
  })
}

export const clinmeshUiAgentBridge: ClinMeshUiAgentBridge = {
  agent,
  history,
  snapshot() {
    return agent.snapshot().filter(entry => !entry.offPage)
  },
  scopedSnapshot(selector?: string) {
    const all = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    if (!selector) return all
    const container = document.querySelector(selector)
    if (!container) return all
    const labelsInScope = new Set<string>()
    for (const el of container.querySelectorAll('label, [aria-label], button, [role="tab"], [role="tablist"], [role="combobox"], h1, h2, h3, legend')) {
      if (isHiddenFromAgent(el)) continue
      const aria = el.getAttribute('aria-label')?.trim()
      if (aria) labelsInScope.add(aria.toLowerCase())
      const txt = el.textContent?.trim()
      if (txt && txt.length <= 80) labelsInScope.add(txt.toLowerCase())
    }
    const filtered = all.filter(entry => {
      // Always retain workspace tabs so the assistant can see and switch sections immediately
      if (entry.component === 'tabs') return true
      if (!entry.label) return false
      const lower = entry.label.toLowerCase()
      return labelsInScope.has(lower) || [...labelsInScope].some(l => l.includes(lower) || lower.includes(l))
    })
    return filtered.length > 0 ? filtered : all
  },
  query(input) {
    return agent.query(input)
  },
  findTargetElement(ref: string, itemLabel?: string) {
    if (itemLabel) {
      const byItem = findVisibleElementInMain(itemLabel, 'tab')
      if (byItem) return byItem
    }
    const exact = elementOf(ref)
    if (exact instanceof HTMLElement) return exact
    const snap = agent.snapshot().filter(entry => !entry.offPage)
    const matchedComp = snap.find(entry => entry.ref === ref || entry.label === ref)
    if (matchedComp !== undefined) {
      const matchedEl = elementOf(matchedComp.ref)
      if (matchedEl instanceof HTMLElement) return matchedEl
    }
    const searchLabel = matchedComp?.label ?? ref
    const preferRole = matchedComp?.component === 'tabs'
      ? 'tab'
      : matchedComp && ['input', 'textarea', 'select', 'combobox', 'number-input'].includes(matchedComp.component)
        ? 'field'
        : undefined
    return findVisibleElementInMain(searchLabel, preferRole)
  },
  async navigate(target: string, container?: string): Promise<UiNavigateResult> {
    const snap = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    const matched = findMatchingTabStep(target, snap, container)

    if (container === undefined) {
      const directControl = findScoredVisibleElementInMain(target, INTERACTIVE_CONTROL_SELECTOR)
      if (
        directControl !== null
        && (matched === null || directControl.score > matched.score)
        && blockResponsibility(directControl.el)
      ) {
        return { ok: false, error: '请由本人核对并操作该控件。', targetElement: directControl.el }
      }
    }

    if (matched !== null) {
      const previousValue = 'value' in matched.tabs ? matched.tabs.value : undefined
      const targetElement = findVisibleElementInMain(matched.label, 'tab')
      if (blockResponsibility(targetElement)) return { ok: false, error: '请由本人核对并操作该控件。', targetElement }
      // Try switching via ui-sdk Tabs setValue using value first, then label
      let res = await agent.act({
        steps: [{ ref: matched.tabs.ref, action: 'setValue', args: [matched.value] }],
      })
      if (!res.ok && matched.label !== matched.value) {
        res = await agent.act({
          steps: [{ ref: matched.tabs.ref, action: 'setValue', args: [matched.label] }],
        })
      }
      if (res.ok) {
        return {
          ok: true,
          matchedLabel: matched.label,
          matchedValue: matched.value,
          previousValue,
          tabsRef: matched.tabs.ref,
          ...(matched.tabs.label ? { tabsLabel: matched.tabs.label } : {}),
          targetElement,
        }
      }
      // Fallback: click the live non-confirm tab element directly (e.g. responsive hidden tab)
      if (targetElement && !blockResponsibility(targetElement) && !isHiddenFromAgent(targetElement)) {
        highlightAgentTarget(targetElement)
        targetElement.click()
        return {
          ok: true,
          matchedLabel: matched.label,
          matchedValue: matched.value,
          previousValue,
          tabsRef: matched.tabs.ref,
          ...(matched.tabs.label ? { tabsLabel: matched.tabs.label } : {}),
          targetElement,
        }
      }
      return {
        ok: false,
        error: res.error?.message ?? `Failed to switch tab to "${target}"`,
      }
    }

    // Fallback: if floating consultation window is already open and target refers to consultation, return it directly
    if (scoreTargetMatch('consultation', '问诊记录', expandTargetAliases(target)) >= 60 && typeof document !== 'undefined') {
      const floating = document.querySelector<HTMLElement>('[data-consultation-pip]')
      if (floating && !isHiddenFromAgent(floating)) {
        return {
          ok: true,
          matchedLabel: '问诊记录',
          matchedValue: 'consultation',
          targetElement: floating,
        }
      }
    }

    // Fallback: locate a safe non-confirm button/tab in <main>
    const el = findVisibleElementInMain(target)
    if (el && !blockResponsibility(el) && !isHiddenFromAgent(el)) {
      highlightAgentTarget(el)
      el.click()
      return {
        ok: true,
        matchedLabel: el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 60),
        targetElement: el,
      }
    }

    const availableTargets = snap
      .filter(entry => entry.component === 'tabs')
      .flatMap(entry => extractTabItems(entry).map(item => `${item.label} (${item.value})`))

    return {
      ok: false,
      availableTargets,
      error: availableTargets.length > 0
        ? `未找到与「${target}」匹配的栏位。当前可切换栏位：${availableTargets.join('、')}。`
        : `当前页面未检测到可切换的栏位或页签「${target}」。`,
    }
  },
  async act(input, options) {
    const protect = options?.protectHumanEdits ?? true
    const blockedHumanEdits: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }> = []
    const fullSnap = agent.snapshot()
    reconcileClearedHumanEdits(fullSnap)
    const snap = fullSnap.filter(entry => !entry.offPage)
    const confirmBeforeCount = confirmLog.length

    const normalizedSteps: typeof input.steps = []
    for (const [index, step] of input.steps.entries()) {
      if (!options?.signal?.aborted && blockResponsibility(this.findTargetElement(step.ref), step)) {
        const message = '请由本人核对并操作该控件，助手只能定位与说明。'
        return {
          result: { ok: false, appeared: [], steps: [], values: {}, error: { step: index, message } },
          blockedHumanEdits,
          needsClinicianConfirm: { confirmMessage: message, ref: step.ref },
        }
      }
      // Auto-translate LLM "press" on a tab label (e.g. { ref: "病历记录", action: "press" }) into Tabs setValue!
      const directMatch = snap.find(c => c.ref === step.ref || c.label?.toLowerCase() === step.ref.trim().toLowerCase())
      if (directMatch === undefined && (step.action === 'press' || step.action === 'select' || step.action === 'click')) {
        const tabMatch = findMatchingTabStep(step.ref, snap)
        if (tabMatch !== null) {
          normalizedSteps.push({
            ref: tabMatch.tabs.ref,
            action: 'setValue',
            args: [tabMatch.value],
          })
          continue
        }
      }
      if (step.action === 'setValue' || step.action === 'setChecked' || step.action === 'clear') {
        if (protect) {
          const conflict = isStepTargetingHumanEdit(step.ref, snap)
          if (conflict !== null) {
            blockedHumanEdits.push({
              ref: step.ref,
              label: conflict.label,
              attemptedValue: step.args?.[0],
              preservedValue: conflict.preservedValue,
            })
            continue
          }
        }
      }
      normalizedSteps.push(step)
    }

    if (normalizedSteps.length === 0) {
      if (blockedHumanEdits.length > 0) {
        const labels = blockedHumanEdits.map(item => item.label || item.ref).join('、')
        return {
          result: {
            ok: false,
            appeared: [],
            steps: [],
            values: {},
            error: { step: 0, message: `所有操作均被人工编辑保护拦截（${labels}），未修改任何控件。` },
          },
          blockedHumanEdits,
        }
      }
      return {
        result: {
          ok: false,
          appeared: [],
          steps: [],
          values: {},
          error: { step: 0, message: '未提供可执行的界面操作步骤。' },
        },
        blockedHumanEdits,
      }
    }

    const result = await agent.act({ steps: normalizedSteps }, options?.signal ? { signal: options.signal } : undefined)
    const newDeniedConfirm = !result.ok
      ? confirmLog.slice(confirmBeforeCount).find(item => !item.approved)
      : undefined
    return {
      result,
      blockedHumanEdits,
      ...(newDeniedConfirm
        ? {
            needsClinicianConfirm: {
              confirmMessage: newDeniedConfirm.confirm,
              ref: newDeniedConfirm.ref,
              ...(newDeniedConfirm.label ? { label: newDeniedConfirm.label } : {}),
            },
          }
        : {}),
    }
  },
  async stage(changes, options) {
    const protect = options?.protectHumanEdits ?? true
    const fullSnap = agent.snapshot()
    reconcileClearedHumanEdits(fullSnap)
    const snap = fullSnap.filter(entry => !entry.offPage)
    const skippedHumanEdited: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }> = []
    const blockedBoundary: BlockedFormAutofillItem[] = []
    const unmatchedRefs: string[] = []
    const safeChanges: typeof changes = []
    for (const item of changes) {
      const matchedComp = snap.find(
        c => c.ref === item.ref || c.label?.toLowerCase() === item.ref.trim().toLowerCase(),
      )
      const targetEl = this.findTargetElement(item.ref)
      if (isPhysicalExamFieldTarget(item.ref, matchedComp?.label)) {
        blockedBoundary.push({
          ref: item.ref,
          code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
          message: '体格检查发现必须由医生亲自录入，禁止通过表单代填起草或填写体格检查内容。',
        })
        continue
      }
      const responsibility = responsibilityTarget(targetEl)
      if (responsibility !== null || isSubmitControlTarget(targetEl, matchedComp)) {
        highlightAgentTarget(responsibility ?? targetEl)
        blockedBoundary.push({
          ref: item.ref,
          code: 'FORM_AUTOFILL_SUBMIT_CONTROL_FORBIDDEN',
          message: `表单代填仅限浏览器内暂存表单字段，禁止作用于提交或按钮控件「${item.ref}」。`,
        })
        continue
      }
      if (
        isElementOnSingleTrackSurface(targetEl)
        || (
          targetEl === null
          && matchedComp === undefined
          && typeof document !== 'undefined'
          && document.querySelector(`[${AGENT_SINGLE_TRACK_SURFACE_ATTR}="true"]`) !== null
        )
      ) {
        blockedBoundary.push({
          ref: item.ref,
          code: 'FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE',
          message: `当前工作面已切入待签批变更单轨，禁止对「${item.ref}」执行表单代填，请改用 clinical_changeset_propose。`,
        })
        continue
      }
      if (protect) {
        const conflict = isStepTargetingHumanEdit(item.ref, snap)
        if (conflict !== null) {
          skippedHumanEdited.push({
            ref: item.ref,
            label: conflict.label,
            attemptedValue: item.value,
            preservedValue: conflict.preservedValue,
          })
          continue
        }
      }
      if (matchedComp === undefined && targetEl === null) {
        unmatchedRefs.push(item.ref)
        continue
      }
      safeChanges.push(item)
    }
    if (safeChanges.length === 0) {
      return {
        applied: [],
        skippedHumanEdited,
        ...(blockedBoundary.length > 0 ? { blockedBoundary } : {}),
        unmatchedRefs,
        revert: async () => undefined,
      }
    }
    const staged = await stageChanges(agent, safeChanges)
    const appliedRefs = new Set(staged.applied.map(entry => entry.ref))
    for (const item of safeChanges) {
      const comp = snap.find(
        c => c.ref === item.ref || c.label?.toLowerCase() === item.ref.trim().toLowerCase(),
      )
      if (!appliedRefs.has(item.ref) && !(comp !== undefined && appliedRefs.has(comp.ref))) {
        unmatchedRefs.push(item.ref)
      }
    }
    return {
      applied: staged.applied,
      skippedHumanEdited,
      ...(blockedBoundary.length > 0 ? { blockedBoundary } : {}),
      unmatchedRefs,
      revert: () => staged.revert(),
    }
  },
  async undoAgent() {
    const beforeActive = history.entries().filter(entry => entry.source === 'agent' && !entry.reverted)
    if (beforeActive.length === 0) {
      return {
        ok: true,
        undone: false,
        partial: false,
        undoneCount: 0,
        remainingCount: 0,
        failed: [],
        reason: 'no-agent-edits' as const,
        message: '当前没有可撤销的助手填写记录。',
      }
    }
    const failed = await history.undoSource('agent')
    const afterActive = history.entries().filter(entry => entry.source === 'agent' && !entry.reverted)
    const remainingCount = afterActive.length
    const undoneCount = Math.max(0, beforeActive.length - remainingCount)
    if (failed.length === 0 && remainingCount === 0) {
      return {
        ok: true,
        undone: undoneCount > 0,
        partial: false,
        undoneCount,
        remainingCount: 0,
        failed: [],
      }
    }
    if (undoneCount > 0) {
      return {
        ok: false,
        undone: false,
        partial: true,
        undoneCount,
        remainingCount,
        failed,
        reason: 'partial-failure' as const,
        message: `已撤销 ${undoneCount} 项，仍有 ${remainingCount || failed.length} 项助手修改无法撤销。`,
      }
    }
    return {
      ok: false,
      undone: false,
      partial: false,
      undoneCount: 0,
      remainingCount,
      failed,
      reason: 'total-failure' as const,
      message: `未能撤销任何助手修改（共 ${failed.length || remainingCount} 项无法恢复）。`,
    }
  },
  drainHumanChanges() {
    reconcileClearedHumanEdits()
    return recentHumanChanges.splice(0)
  },
  getHumanEditedLabels() {
    reconcileClearedHumanEdits()
    return [...new Set([...humanEditedByRef.values()].map(v => v.label))]
  },
  clearHumanEdits() {
    recentHumanChanges.length = 0
    humanEditedByLabel.clear()
    humanEditedByRef.clear()
  },
  resetScope() {
    this.clearHumanEdits()
    history.clear()
  },
  setConfirmPolicy(mode: ConfirmPolicyMode) {
    void mode
  },
  getConfirmLog() {
    return [...confirmLog]
  },
  getPendingConfirmations() {
    return [...pendingConfirmations.values()].map(({ resolve: _r, ...rest }) => rest)
  },
  resolveConfirmation(id: string, approved: boolean) {
    const pending = pendingConfirmations.get(id)
    if (!pending) return false
    pending.resolve(approved)
    return true
  },
}

declare global {
  interface Window {
    __clinmeshAgent?: ClinMeshUiAgentBridge
  }
}

if (typeof window !== 'undefined') {
  window.__clinmeshAgent = clinmeshUiAgentBridge
}

registerSignOutCleanup(() => {
  clinmeshUiAgentBridge.resetScope()
})
