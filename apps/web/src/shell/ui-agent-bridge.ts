import type {
  StagedDraftEditDiffInput,
  StagedDraftFieldDiff,
} from '@clinmesh/contracts/clinical-trajectory'
import { createAgent, registerTools, type AgentAction, type AgentComponent } from '@ui-sdk/react/agent'
import { createHistory, stageChanges, type ObservedChange } from '@clinmesh/ui/lib/ui-sdk-bridge'

export type { StagedDraftEditDiffInput, StagedDraftFieldDiff }

export interface StagedDraftDiffSummary {
  readonly fieldDiffs: StagedDraftFieldDiff[]
  readonly totalProposedFields: number
  readonly changedFieldCount: number
  readonly editDiffRatio: number
}

export interface ReportStagedDraftEditDiffOptions {
  readonly endpoint?: string | undefined
  readonly fetchImpl?: typeof globalThis.fetch | undefined
  readonly reportUnchanged?: boolean | undefined
  readonly onReported?: ((payload: StagedDraftEditDiffInput) => void) | undefined
}

export interface StagedDraftContext {
  readonly surfaceId?: string | undefined
  readonly targetKind?: string | undefined
  readonly sessionId?: string | undefined
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly initiatorId?: string | undefined
  readonly commandId?: string | undefined
  readonly reportOptions?: ReportStagedDraftEditDiffOptions | undefined
}

interface ActiveStagedDraft {
  readonly surfaceId: string
  readonly targetKind: string
  readonly sessionId?: string | undefined
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly initiatorId?: string | undefined
  readonly commandId?: string | undefined
  readonly reportOptions?: ReportStagedDraftEditDiffOptions | undefined
  readonly refToFieldKey: Map<string, string>
  readonly fieldKeyToRef: Map<string, string>
  readonly agentProposed: Record<string, unknown>
  readonly humanEdited: Record<string, unknown>
}

export interface ActiveStagedDraftSnapshot {
  readonly surfaceId: string
  readonly targetKind: string
  readonly agentProposed: Readonly<Record<string, unknown>>
  readonly humanEdited: Readonly<Record<string, unknown>>
}

function stableSerializeForDiff(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableSerializeForDiff).join(',')}]`
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableSerializeForDiff(entryValue)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function calculateEditDiffRatio(totalProposedFields: number, changedFieldCount: number): number {
  if (totalProposedFields === 0) return 0
  return Math.min(1, Number((changedFieldCount / totalProposedFields).toFixed(4)))
}

/**
 * Pure field-level diff between an Agent-proposed Staged Draft and the clinician's edited/committed values.
 * Zero keystroke logging, deterministic key ordering, and returns only fields actually changed alongside ratio metrics.
 */
export function computeStagedDraftFieldDiffs(
  agentProposed: Readonly<Record<string, unknown>>,
  humanEdited: Readonly<Record<string, unknown>>,
  finalCommitted?: Readonly<Record<string, unknown>>,
): StagedDraftDiffSummary {
  const keys = new Set<string>([
    ...Object.keys(agentProposed),
    ...Object.keys(humanEdited),
    ...(finalCommitted ? Object.keys(finalCommitted) : []),
  ])
  const sortedKeys = [...keys].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const diffs: StagedDraftFieldDiff[] = []

  for (const field of sortedKeys) {
    const proposedValue = agentProposed[field]
    const editedValue = humanEdited[field]
    const committedValue = finalCommitted?.[field]

    const proposedNorm = stableSerializeForDiff(proposedValue ?? null)
    const editedNorm = stableSerializeForDiff(editedValue ?? null)
    const committedNorm = finalCommitted !== undefined
      ? stableSerializeForDiff(committedValue ?? null)
      : undefined

    if (proposedNorm !== editedNorm || (committedNorm !== undefined && proposedNorm !== committedNorm)) {
      diffs.push({
        field,
        agentProposed: proposedValue ?? null,
        humanEdited: editedValue ?? null,
        ...(finalCommitted !== undefined ? { finalCommitted: committedValue ?? null } : {}),
      })
    }
  }

  const totalProposedFields = Object.keys(agentProposed).length
  const changedFieldCount = diffs.length
  const editDiffRatio = calculateEditDiffRatio(totalProposedFields, changedFieldCount)

  return {
    fieldDiffs: diffs,
    totalProposedFields,
    changedFieldCount,
    editDiffRatio,
  }
}

/**
 * Fire-and-forget reporter for structured Staged Draft human edits submitted at commit time.
 * Never throws or blocks clinical UI; skips network I/O when no fields changed unless `reportUnchanged` is true.
 */
export function reportStagedDraftEditDiff(
  input: Omit<
    StagedDraftEditDiffInput,
    'fieldDiffs' | 'totalProposedFields' | 'changedFieldCount' | 'editDiffRatio'
  > & {
    readonly fieldDiffs?: StagedDraftFieldDiff[] | undefined
    readonly totalProposedFields?: number | undefined
    readonly changedFieldCount?: number | undefined
    readonly editDiffRatio?: number | undefined
  },
  options: ReportStagedDraftEditDiffOptions = {},
): Promise<boolean> {
  const computed = computeStagedDraftFieldDiffs(
    input.agentProposed,
    input.humanEdited,
    input.finalCommitted,
  )
  const fieldDiffs = input.fieldDiffs ?? computed.fieldDiffs
  const totalProposedFields = input.totalProposedFields ?? Object.keys(input.agentProposed).length
  const changedFieldCount = input.changedFieldCount ?? fieldDiffs.length
  const editDiffRatio = input.editDiffRatio ?? calculateEditDiffRatio(totalProposedFields, changedFieldCount)

  if (fieldDiffs.length === 0 && options.reportUnchanged !== true) {
    return Promise.resolve(false)
  }

  const payload: StagedDraftEditDiffInput = {
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
    ...(input.patientId !== undefined ? { patientId: input.patientId } : {}),
    targetKind: input.targetKind,
    ...(input.initiatorId !== undefined ? { initiatorId: input.initiatorId } : {}),
    ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
    fieldDiffs,
    totalProposedFields,
    changedFieldCount,
    editDiffRatio,
    agentProposed: input.agentProposed,
    humanEdited: input.humanEdited,
    ...(input.finalCommitted !== undefined ? { finalCommitted: input.finalCommitted } : {}),
  }

  try {
    options.onReported?.(payload)
  } catch {
    // Non-blocking observer hook
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return Promise.resolve(false)
  }

  const endpoint = options.endpoint ?? '/api/clinical-data/v1/draft-edits'
  return Promise.resolve()
    .then(() => fetchImpl(endpoint, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    }))
    .then(response => response.ok)
    .catch(() => false)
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
    options?: {
      protectHumanEdits?: boolean
      signal?: AbortSignal
      commitSurfaceId?: string
      commitContext?: StagedDraftContext
    },
  ): Promise<{
    result: Awaited<ReturnType<ReturnType<typeof createAgent>['act']>>
    blockedHumanEdits: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }>
    needsClinicianConfirm?: { confirmMessage: string; ref: string; label?: string }
  }>
  stage(
    changes: Array<{ ref: string; key?: string; value: unknown }>,
    options?: {
      protectHumanEdits?: boolean
      surfaceId?: string
      targetKind?: string
      sessionId?: string
      encounterId?: string
      patientId?: string
      initiatorId?: string
      commandId?: string
      reportOptions?: ReportStagedDraftEditDiffOptions
    },
  ): Promise<{
    applied: ReadonlyArray<{ ref: string; key: string; before: unknown; value: unknown }>
    skippedHumanEdited: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }>
    revert: () => Promise<unknown>
  }>
  commitStagedDraft(
    surfaceId?: string,
    committedValues?: Readonly<Record<string, unknown>>,
    context?: StagedDraftContext,
  ): Promise<boolean>
  recordHumanDraftChange(change: ObservedChange): void
  getActiveStagedDraft(surfaceId?: string): ActiveStagedDraftSnapshot | undefined
  clearStagedDrafts(): void
  configureStagedDraftReporting(options?: ReportStagedDraftEditDiffOptions): void
  undoAgent(): Promise<unknown>
  drainHumanChanges(): ObservedChange[]
  getHumanEditedLabels(): string[]
  clearHumanEdits(): void
  setConfirmPolicy(mode: ConfirmPolicyMode): void
  getConfirmLog(): Array<{ confirm: string; ref: string; label?: string; action: string; approved: boolean }>
  getPendingConfirmations(): Array<Omit<PendingUiConfirmation, 'resolve'>>
  resolveConfirmation(id: string, approved: boolean): boolean
  computeStagedDraftFieldDiffs: typeof computeStagedDraftFieldDiffs
  reportStagedDraftEditDiff: typeof reportStagedDraftEditDiff
}

let confirmPolicy: ConfirmPolicyMode = 'deny'
let defaultStagedDraftReportOptions: ReportStagedDraftEditDiffOptions | undefined
const confirmLog: Array<{ confirm: string; ref: string; label?: string; action: string; approved: boolean }> = []
const pendingConfirmations = new Map<string, PendingUiConfirmation>()
const recentHumanChanges: ObservedChange[] = []
const humanEditedByLabel = new Map<string, { ref: string; value: unknown }>()
const humanEditedByRef = new Map<string, { label: string; value: unknown }>()
const activeStagedDrafts = new Map<string, ActiveStagedDraft>()

const COMMIT_ACTION_KEYWORDS = [
  'submit',
  'commit',
  'save',
  'sign',
  'confirm',
  'finalize',
  'order',
  '提交',
  '保存',
  '签署',
  '确认',
  '开立',
  '下达',
]

const NAVIGABLE_SWITCH_COMPONENTS = new Set([
  'tabs',
  'segmented-control',
  'toggle-group',
])

const SECTION_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  // ── Clinical Workbench ──
  ['consultation', '问诊记录', '问诊对话', '患者对话', '患者问诊', '问诊', '对话', '接诊对话'],
  ['record', '病历记录', '结构化病历', '门诊病历', '病历文书', '病历', 'medical record', 'clinical document'],
  ['diagnosis', '诊断', '临床诊断', '初步诊断'],
  ['laboratory', '检验检查', '检验', '检查', '化验', '辅助检查', '影像', '病理'],
  ['prescription', '处方', '用药', '门诊处方', '开药', '药物治疗'],
  ['orders', '医嘱', '医嘱管理', '长期医嘱', '临时医嘱'],
  ['discharge', '出院', '出院办理', '出院小结'],

  // ── Data Studio (/data) ──
  ['overview', '数据目录与资产', 'catalog & assets', '数据目录', '资产目录', '目录'],
  ['explorer', 'explore', '队列探索与 table 1', '队列探索与table1', 'explore & table 1', '队列探索', 'table 1', '数据探索', '探索'],
  ['quality-jobs', '质量体检与作业', 'quality & jobs', '质量体检', '体检作业', '数据体检', '作业'],
  ['clinical-exports', '脱敏导出', 'clinical exports', '数据导出', '导出'],
  ['sources', '数据源接入', '数据源', '接入', 'data sources'],
  ['virtual-patients', '虚拟患者与合成', 'virtual patients', '虚拟患者', '合成患者', '合成'],
  ['sample', '概览与样本数据', 'sample data', '样本数据', '样本预览'],
  ['schema', '字段与质量体检', 'schema & quality', '字段结构', '字段schema'],
  ['lineage', '数据血缘', '血缘', '血缘图'],
  ['governance', '合规与权限策略', '合规策略', '权限策略', '数据治理'],
  ['chartjs', 'chart.js', 'chart.js 基线', '分组对比图', 'bar / line', '柱状图'],
  ['vegalite', 'vega-lite', '分布与散点', 'distributions', '散点图'],
  ['perspective', '多维透视表', 'pivot table', '透视表'],
  ['mosaic', '高维联动钻取', 'cross-filter', '联动钻取', 'duckdb'],

  // ── Research (/research) ──
  ['intelligence', '医学前沿与课题研究', 'evidence & studies', '前沿研究', '科研情报'],
  ['cohort', '院内患者队列', 'hospital cohort', '患者队列', '合成队列'],
  ['today', '今日前沿', '今日雷达', '医学早报', '前沿动态'],
  ['following', '我的关注', '期刊关注', '订阅管理', '关注列表', 'topics'],
  ['library', '我的文献库', '文献库', '统一文献库', '已存文献'],
  ['evidence-wiki', '证据与笔记', 'evidence & notes', '证据笔记', 'pico', 'llm wiki', 'wiki'],
  ['projects', '临床研究', 'studies', '科研项目', '课题研究', '研究课题', '实验'],

  // ── Apps (/apps) ──
  ['manifest', 'manifest json', '清单配置', '应用清单'],
  ['tsx', 'react 19 tsx', 'tsx 源码', '代码编辑'],
  ['builder', 'ai 构建助手', 'ai builder', '构建助手'],
  ['health', '静态体检', '体检与观测', 'health & impact', '应用体检'],
  ['versions', '版本', '版本历史', '版本回滚'],

  // ── Personal Agents (/agents) ──
  ['profiles', '智能体画像', '助手配置', 'profiles'],
  ['artifacts', '我的产物', '产物库', 'artifacts'],
  ['open-artifact', '协作画布', 'canvas', '画布'],
  ['memory', '临床偏好记忆', '偏好记忆', '记忆'],
  ['skills', '能力与边界', '权限清单', 'skills'],

  // ── Settings (/settings/*) ──
  ['settingsGeneral', '外观与主题', 'appearance', '主题皮肤', '常规设置'],
  ['settingsShortcuts', '快捷键', 'shortcuts', '热键'],
  ['modelsProvider', '模型与服务商', 'models', 'byok', '模型配置'],
  ['searchSources', '搜索与知识源', 'search sources', '知识源', '检索源'],
  ['remindersAndBriefs', '定时与简报', 'reminders', 'briefings', '定时简报', '提醒'],
  ['modelUsage', '模型用量', 'model usage', 'token 用量'],
  ['modulesAndPacks', '模块与数据包', 'modules', 'packs', '模块装配'],
  ['artifactRemotes', '远端分发仓库', 'remotes', '远端仓库'],
  ['devReflections', '开发反思', 'reflections', '摩擦探针'],
  ['openArtifactStudio', '协作画布设置', 'canvas settings'],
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

function extractTabItems(entry: AgentComponent): Array<{ value: string; label: string }> {
  const items = 'items' in entry && Array.isArray(entry.items) ? entry.items : []
  const parsed: Array<{ value: string; label: string }> = []
  for (const raw of items) {
    if (typeof raw === 'string') {
      parsed.push({ value: raw, label: raw })
    } else if (raw !== null && typeof raw === 'object') {
      const rawValue = 'value' in raw ? raw.value : undefined
      const rawLabel = 'label' in raw ? raw.label : undefined
      const value = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '')
      const label = typeof rawLabel === 'string' && rawLabel.trim().length > 0 ? rawLabel.trim() : value
      if (value || label) parsed.push({ value: value || label, label })
    }
  }
  return parsed
}

function findVisibleElementInMain(targetText: string, preferRole?: 'tab' | 'field'): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const root: ParentNode = document.querySelector('main') ?? document.body
  const aliases = expandTargetAliases(targetText)

  const checkCandidates = (selector: string): HTMLElement | null => {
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
    return bestScore >= 60 ? bestEl : null
  }

  if (preferRole === 'tab') {
    const tab = checkCandidates('[role="tab"], [role="radio"][data-slot="segmented-control-item"], [role="tablist"] button, [data-agent-nav-tab]')
    if (tab) return tab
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
    const ctrl = checkCandidates('input, textarea, select, [role="combobox"]')
    if (ctrl) return ctrl
  }

  return (
    checkCandidates('[role="tab"], [role="radio"][data-slot="segmented-control-item"], [data-agent-nav-tab]')
    ?? checkCandidates('input, textarea, select, [role="combobox"], [role="switch"], [role="checkbox"]')
    ?? checkCandidates('button, a, [role="button"]')
  )
}

function findMatchingTabStep(
  target: string,
  snapshot: AgentComponent[],
  container?: string,
): { tabs: AgentComponent; value: string; label: string; score: number } | null {
  const aliases = expandTargetAliases(target)
  const containerNorm = container ? normalizeNavText(container) : ''
  const tabsComponents = snapshot.filter(entry => NAVIGABLE_SWITCH_COMPONENTS.has(entry.component))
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

  // Fallback: inspect live tab/segmented-control elements in DOM if ui-sdk snapshot omitted items
  if ((best === null || best.score < 60) && typeof document !== 'undefined' && tabsComponents.length > 0) {
    const root: ParentNode = document.querySelector('main') ?? document.body
    for (const tabEl of root.querySelectorAll<HTMLElement>('[role="tab"], [role="radio"][data-slot="segmented-control-item"], [data-agent-nav-tab]')) {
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

function updateActiveStagedDraftsOnHumanChange(change: ObservedChange): void {
  if (change.key !== 'value' && change.key !== 'checked') return
  const labelKey = change.label?.trim().toLowerCase()
  for (const draft of activeStagedDrafts.values()) {
    const matchedField =
      draft.refToFieldKey.get(change.ref)
      ?? (labelKey !== undefined ? draft.refToFieldKey.get(labelKey) : undefined)
    if (matchedField !== undefined) {
      draft.humanEdited[matchedField] = change.value
    }
  }
}

function recordHumanChange(change: ObservedChange): void {
  if (change.source === 'agent' || change.source === 'programmatic') return
  recentHumanChanges.push(change)
  if (recentHumanChanges.length > 50) recentHumanChanges.shift()
  if (change.key === 'value' || change.key === 'checked') {
    const label = change.label ?? change.ref
    humanEditedByLabel.set(label.toLowerCase(), { ref: change.ref, value: change.value })
    humanEditedByRef.set(change.ref, { label, value: change.value })
    updateActiveStagedDraftsOnHumanChange(change)
  }
}

function isCommitSubmitStep(
  step: { readonly ref: string; readonly action: string },
  snapshot: readonly AgentComponent[],
): boolean {
  if (step.action !== 'press' && step.action !== 'click' && step.action !== 'submit') {
    return false
  }
  const matched = snapshot.find(
    c => c.ref === step.ref || c.label?.toLowerCase() === step.ref.trim().toLowerCase(),
  )
  if (matched !== undefined && 'confirm' in matched && typeof matched.confirm === 'string' && matched.confirm.length > 0) {
    return true
  }
  const haystack = `${step.ref} ${matched?.label ?? ''}`.toLowerCase()
  return COMMIT_ACTION_KEYWORDS.some(keyword => haystack.includes(keyword))
}

function collectCurrentDraftValuesFromSnapshot(
  draft: ActiveStagedDraft,
  snapshot: readonly AgentComponent[],
): Record<string, unknown> {
  const collected: Record<string, unknown> = { ...draft.humanEdited }
  for (const [fieldKey, ref] of draft.fieldKeyToRef.entries()) {
    const humanEdit = humanEditedByRef.get(ref)
    if (humanEdit !== undefined) {
      collected[fieldKey] = humanEdit.value
    }
    const comp = snapshot.find(entry => entry.ref === ref)
    if (comp !== undefined && 'value' in comp && comp.value !== undefined) {
      collected[fieldKey] = comp.value
    }
  }
  return collected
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

async function handleAllow(step: AgentAction, { signal }: { signal: AbortSignal }): Promise<boolean> {
  // Blacklist-first default-allow: ONLY controls explicitly marked data-agent-confirm require gating
  if (!step.confirm) return true
  if (confirmPolicy === 'allow') {
    confirmLog.push({ confirm: step.confirm, ref: step.ref, ...(step.label ? { label: step.label } : {}), action: step.action, approved: true })
    return true
  }
  if (confirmPolicy === 'deny') {
    confirmLog.push({ confirm: step.confirm, ref: step.ref, ...(step.label ? { label: step.label } : {}), action: step.action, approved: false })
    return false
  }
  return new Promise<boolean>((resolve) => {
    const id = `confirm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const cleanup = () => {
      pendingConfirmations.delete(id)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (approved: boolean) => {
      cleanup()
      confirmLog.push({ confirm: step.confirm!, ref: step.ref, ...(step.label ? { label: step.label } : {}), action: step.action, approved })
      resolve(approved)
    }
    const onAbort = () => finish(false)
    signal.addEventListener('abort', onAbort, { once: true })
    pendingConfirmations.set(id, {
      id,
      confirm: step.confirm!,
      label: step.label,
      ref: step.ref,
      action: step.action,
      args: step.args,
      resolve: finish,
    })
  })
}

const agent = createAgent({ allow: handleAllow })
const history = createHistory(agent)
agent.subscribe(recordHumanChange)

const unregisterWebMcp = registerTools(agent, { allow: () => true })
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unregisterWebMcp()
    history.destroy()
  })
}

async function commitStagedDraftInternal(
  surfaceId = 'default',
  committedValues?: Readonly<Record<string, unknown>>,
  context?: StagedDraftContext,
): Promise<boolean> {
  const draft = activeStagedDrafts.get(surfaceId)
  if (draft === undefined) {
    return false
  }
  activeStagedDrafts.delete(surfaceId)

  const snap = agent.snapshot().filter(entry => !entry.offPage)
  const mergedHumanEdited = collectCurrentDraftValuesFromSnapshot(draft, snap)
  if (committedValues !== undefined) {
    for (const [key, value] of Object.entries(committedValues)) {
      if (
        !(key in mergedHumanEdited)
        || stableSerializeForDiff(mergedHumanEdited[key] ?? null) === stableSerializeForDiff(draft.agentProposed[key] ?? null)
      ) {
        mergedHumanEdited[key] = value
      }
    }
  }

  const finalCommitted = committedValues !== undefined
    ? { ...committedValues }
    : { ...mergedHumanEdited }

  const diffSummary = computeStagedDraftFieldDiffs(
    draft.agentProposed,
    mergedHumanEdited,
    finalCommitted,
  )

  const mergedReportOptions: ReportStagedDraftEditDiffOptions = {
    ...defaultStagedDraftReportOptions,
    ...draft.reportOptions,
    ...context?.reportOptions,
  }

  return reportStagedDraftEditDiff(
    {
      sessionId: context?.sessionId ?? draft.sessionId,
      encounterId: context?.encounterId ?? draft.encounterId,
      patientId: context?.patientId ?? draft.patientId,
      targetKind: context?.targetKind ?? draft.targetKind,
      initiatorId: context?.initiatorId ?? draft.initiatorId,
      commandId: context?.commandId ?? draft.commandId,
      fieldDiffs: diffSummary.fieldDiffs,
      totalProposedFields: diffSummary.totalProposedFields,
      changedFieldCount: diffSummary.changedFieldCount,
      editDiffRatio: diffSummary.editDiffRatio,
      agentProposed: { ...draft.agentProposed },
      humanEdited: mergedHumanEdited,
      finalCommitted,
    },
    mergedReportOptions,
  )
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
      // Always retain workspace tabs & segmented controls so the assistant can see and switch sections immediately
      if (NAVIGABLE_SWITCH_COMPONENTS.has(entry.component)) return true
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
    const snap = agent.snapshot().filter(entry => !entry.offPage)
    const matchedComp = snap.find(entry => entry.ref === ref || entry.label === ref)
    const searchLabel = matchedComp?.label ?? ref
    const preferRole = matchedComp && NAVIGABLE_SWITCH_COMPONENTS.has(matchedComp.component)
      ? 'tab'
      : matchedComp && ['input', 'textarea', 'select', 'combobox', 'number-input'].includes(matchedComp.component)
        ? 'field'
        : undefined
    return findVisibleElementInMain(searchLabel, preferRole)
  },
  async navigate(target: string, container?: string): Promise<UiNavigateResult> {
    const snap = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    const matched = findMatchingTabStep(target, snap, container)

    if (matched !== null) {
      const previousValue = 'value' in matched.tabs ? matched.tabs.value : undefined
      const targetElement = findVisibleElementInMain(matched.label, 'tab')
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
      if (targetElement && !targetElement.hasAttribute('data-agent-confirm') && !isHiddenFromAgent(targetElement)) {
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

    // Fallback: locate a safe non-confirm button/tab in <main>
    const el = findVisibleElementInMain(target, 'tab')
    if (el && !el.hasAttribute('data-agent-confirm') && !el.closest('[data-agent-confirm]') && !isHiddenFromAgent(el)) {
      el.click()
      return {
        ok: true,
        matchedLabel: el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 60),
        targetElement: el,
      }
    }

    const availableTargets = snap
      .filter(entry => NAVIGABLE_SWITCH_COMPONENTS.has(entry.component))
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
    const snap = agent.snapshot().filter(entry => !entry.offPage)
    const confirmBeforeCount = confirmLog.length

    const normalizedSteps: typeof input.steps = []
    for (const step of input.steps) {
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
      if (protect && (step.action === 'setValue' || step.action === 'setChecked' || step.action === 'clear')) {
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
      normalizedSteps.push(step)
    }

    if (normalizedSteps.length === 0) {
      return {
        result: { ok: true, appeared: [], steps: [], values: {} },
        blockedHumanEdits,
      }
    }

    const result = await agent.act({ steps: normalizedSteps }, options?.signal ? { signal: options.signal } : undefined)
    const newDeniedConfirm = !result.ok
      ? confirmLog.slice(confirmBeforeCount).find(item => !item.approved)
      : undefined

    // Live capture: if a commit/submit action succeeded while staged drafts exist, report diffs non-blockingly
    if (result.ok && activeStagedDrafts.size > 0) {
      const triggeredCommit =
        options?.commitSurfaceId !== undefined
        || normalizedSteps.some(step => isCommitSubmitStep(step, snap))
      if (triggeredCommit) {
        const surfaceIds = options?.commitSurfaceId !== undefined
          ? [options.commitSurfaceId]
          : [...activeStagedDrafts.keys()]
        const postSnap = agent.snapshot().filter(entry => !entry.offPage)
        for (const sid of surfaceIds) {
          const active = activeStagedDrafts.get(sid)
          if (active === undefined) continue
          const committedValues = collectCurrentDraftValuesFromSnapshot(active, postSnap)
          void commitStagedDraftInternal(sid, committedValues, options?.commitContext)
        }
      }
    }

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
    const snap = agent.snapshot().filter(entry => !entry.offPage)
    const skippedHumanEdited: Array<{ ref: string; label: string; attemptedValue: unknown; preservedValue: unknown }> = []
    const safeChanges: typeof changes = []
    for (const item of changes) {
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
      safeChanges.push(item)
    }
    const staged = await stageChanges(agent, safeChanges)

    // Snapshot agent-proposed values on the surface for live staged_draft_edit_diff capture on commit
    const entriesToRecord: ReadonlyArray<{ readonly ref: string; readonly value: unknown }> =
      staged.applied.length > 0 ? staged.applied : safeChanges
    if (entriesToRecord.length > 0) {
      const surfaceId = options?.surfaceId ?? 'default'
      const existing = activeStagedDrafts.get(surfaceId)
      const refToFieldKey = existing ? new Map(existing.refToFieldKey) : new Map<string, string>()
      const fieldKeyToRef = existing ? new Map(existing.fieldKeyToRef) : new Map<string, string>()
      const agentProposed: Record<string, unknown> = existing ? { ...existing.agentProposed } : {}
      const humanEdited: Record<string, unknown> = existing ? { ...existing.humanEdited } : {}

      for (const item of entriesToRecord) {
        const matchedComp = snap.find(c => c.ref === item.ref || c.label === item.ref)
        const fieldKey = item.ref
        refToFieldKey.set(item.ref, fieldKey)
        fieldKeyToRef.set(fieldKey, matchedComp?.ref ?? item.ref)
        if (matchedComp !== undefined) {
          refToFieldKey.set(matchedComp.ref, fieldKey)
          if (matchedComp.label !== undefined && matchedComp.label.trim().length > 0) {
            refToFieldKey.set(matchedComp.label.trim().toLowerCase(), fieldKey)
          }
        }
        agentProposed[fieldKey] = item.value
        humanEdited[fieldKey] = item.value
      }

      activeStagedDrafts.set(surfaceId, {
        surfaceId,
        targetKind: options?.targetKind ?? existing?.targetKind ?? surfaceId,
        sessionId: options?.sessionId ?? existing?.sessionId,
        encounterId: options?.encounterId ?? existing?.encounterId,
        patientId: options?.patientId ?? existing?.patientId,
        initiatorId: options?.initiatorId ?? existing?.initiatorId,
        commandId: options?.commandId ?? existing?.commandId,
        reportOptions: options?.reportOptions ?? existing?.reportOptions,
        refToFieldKey,
        fieldKeyToRef,
        agentProposed,
        humanEdited,
      })
    }

    return {
      applied: staged.applied,
      skippedHumanEdited,
      revert: () => {
        if (options?.surfaceId !== undefined) {
          activeStagedDrafts.delete(options.surfaceId)
        }
        return staged.revert()
      },
    }
  },
  commitStagedDraft(surfaceId, committedValues, context) {
    return commitStagedDraftInternal(surfaceId, committedValues, context)
  },
  recordHumanDraftChange(change: ObservedChange) {
    recordHumanChange(change)
  },
  getActiveStagedDraft(surfaceId = 'default'): ActiveStagedDraftSnapshot | undefined {
    const draft = activeStagedDrafts.get(surfaceId)
    if (draft === undefined) return undefined
    return {
      surfaceId: draft.surfaceId,
      targetKind: draft.targetKind,
      agentProposed: { ...draft.agentProposed },
      humanEdited: { ...draft.humanEdited },
    }
  },
  clearStagedDrafts() {
    activeStagedDrafts.clear()
  },
  configureStagedDraftReporting(options?: ReportStagedDraftEditDiffOptions) {
    defaultStagedDraftReportOptions = options
  },
  undoAgent() {
    return history.undoSource('agent')
  },
  drainHumanChanges() {
    return recentHumanChanges.splice(0)
  },
  getHumanEditedLabels() {
    return [...new Set([...humanEditedByRef.values()].map(v => v.label))]
  },
  clearHumanEdits() {
    recentHumanChanges.length = 0
    humanEditedByLabel.clear()
    humanEditedByRef.clear()
  },
  setConfirmPolicy(mode: ConfirmPolicyMode) {
    confirmPolicy = mode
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
  computeStagedDraftFieldDiffs,
  reportStagedDraftEditDiff,
}

declare global {
  interface Window {
    __clinmeshAgent?: ClinMeshUiAgentBridge
  }
}

if (typeof window !== 'undefined') {
  window.__clinmeshAgent = clinmeshUiAgentBridge
}
