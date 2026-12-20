import type {
  AgentDevReflectionCategory,
  AgentDevReflectionListItem,
  AgentDevReflectionSettings,
} from '@clinmesh/contracts/agent-sessions'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActivityIcon,
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  WrenchIcon,
} from 'lucide-react'
import { AgentContextTools } from './agent-context-tools.tsx'
import { useEffect, useState } from 'react'
import {
  agentQueryKeys,
  loadDevReflectionsApi,
  writeSessionDetailCache,
} from '../assistant/index.ts'
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

type ReflectionStatusFilter = 'all' | 'pending' | 'saved' | 'dismissed'

const devReflectionsRootKey = ['dev-reflections'] as const
const devReflectionsListKey = (statusFilter: ReflectionStatusFilter) => ['dev-reflections', statusFilter] as const

async function requireDevReflectionsApi() {
  if (!import.meta.env.DEV || loadDevReflectionsApi === null) {
    throw new Error('Dev reflections are only available in development mode')
  }
  return loadDevReflectionsApi()
}

const CATEGORY_LABELS: Record<AgentDevReflectionCategory, { zh: string; en: string }> = {
  'missing-field': { zh: '字段缺失', en: 'Missing field' },
  'schema-friction': { zh: '参数摩擦', en: 'Schema friction' },
  'version-conflict': { zh: '版本冲突', en: 'Version conflict' },
  'approval-fatigue': { zh: '审批疲劳', en: 'Approval fatigue' },
  'slow-loop': { zh: '慢循环', en: 'Slow loop' },
  'ui-bridge-mismatch': { zh: 'UI 桥接异常', en: 'UI bridge mismatch' },
  'prompt-gap': { zh: '引导不足', en: 'Prompt gap' },
  'tool-error': { zh: '工具报错', en: 'Tool error' },
}

function formatReflectionMarkdownBrief(item: AgentDevReflectionListItem): string {
  return [
    `## 工具调用开发反思：${item.title}`,
    `- ID：\`${item.reflectionId}\``,
    `- 会话：${item.sessionTitle}（\`${item.sessionId}\` · \`${item.roleCode}\`）`,
    `- 分类 / 来源：\`${item.category}\` / ${item.source === 'watchdog' ? '自动探针 (Watchdog)' : '助手自检'}`,
    `- 遥测：工具调用 ${item.telemetry.turnToolCalls} 次 / 失败 ${item.telemetry.turnErrors} 次（${item.telemetry.topErrorCode ?? '无'}） / 审批 ${item.telemetry.turnApprovals} 次 / 耗时 ${(item.telemetry.turnDurationMs / 1000).toFixed(1)}s`,
    `- 涉及工具：${item.affectedTools.join(', ') || '未指定'}`,
    `- 现象：${item.symptom}`,
    `- 根因：${item.rootCause}`,
    `- 建议优化：${item.suggestedFix}`,
  ].join('\n')
}

type NumericFieldKey =
  | 'consecutiveErrorThreshold'
  | 'maxTurnToolCalls'
  | 'maxTurnDurationSec'
  | 'minToolCallsForSlowTrigger'
  | 'maxTurnApprovals'
  | 'cooldownMinutes'

type SettingsFormDraft = {
  enabled: boolean
  allowModelSelfReflection: boolean
  consecutiveErrorThreshold: string
  maxTurnToolCalls: string
  maxTurnDurationSec: string
  minToolCallsForSlowTrigger: string
  maxTurnApprovals: string
  cooldownMinutes: string
}

const NUMERIC_BOUNDS: Record<NumericFieldKey, { min: number; max: number }> = {
  consecutiveErrorThreshold: { min: 2, max: 15 },
  maxTurnToolCalls: { min: 6, max: 60 },
  maxTurnDurationSec: { min: 15, max: 600 },
  minToolCallsForSlowTrigger: { min: 1, max: 30 },
  maxTurnApprovals: { min: 2, max: 15 },
  cooldownMinutes: { min: 0, max: 120 },
}

function toSettingsDraft(settings: AgentDevReflectionSettings): SettingsFormDraft {
  return {
    enabled: settings.enabled,
    allowModelSelfReflection: settings.allowModelSelfReflection,
    consecutiveErrorThreshold: String(settings.consecutiveErrorThreshold),
    maxTurnToolCalls: String(settings.maxTurnToolCalls),
    maxTurnDurationSec: String(settings.maxTurnDurationSec),
    minToolCallsForSlowTrigger: String(settings.minToolCallsForSlowTrigger),
    maxTurnApprovals: String(settings.maxTurnApprovals),
    cooldownMinutes: String(settings.cooldownMinutes),
  }
}

function parseIntField(raw: string, fallback: number, min: number, max: number): number {
  const num = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, num))
}

function materializeSettings(
  draft: SettingsFormDraft,
  fallback: AgentDevReflectionSettings,
): AgentDevReflectionSettings {
  return {
    enabled: draft.enabled,
    allowModelSelfReflection: draft.allowModelSelfReflection,
    consecutiveErrorThreshold: parseIntField(draft.consecutiveErrorThreshold, fallback.consecutiveErrorThreshold, 2, 15),
    maxTurnToolCalls: parseIntField(draft.maxTurnToolCalls, fallback.maxTurnToolCalls, 6, 60),
    maxTurnDurationSec: parseIntField(draft.maxTurnDurationSec, fallback.maxTurnDurationSec, 15, 600),
    minToolCallsForSlowTrigger: parseIntField(draft.minToolCallsForSlowTrigger, fallback.minToolCallsForSlowTrigger, 1, 30),
    maxTurnApprovals: parseIntField(draft.maxTurnApprovals, fallback.maxTurnApprovals, 2, 15),
    cooldownMinutes: parseIntField(draft.cooldownMinutes, fallback.cooldownMinutes, 0, 120),
  }
}

function formatTimestamp(iso: string, zh: boolean): string {
  try {
    return new Date(iso).toLocaleString(zh ? 'zh-CN' : 'en-US', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return iso
  }
}

export function DevReflectionsSettingsPage({
  locale,
}: {
  locale: WorkspaceLocale
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const [statusFilter, setStatusFilter] = useState<ReflectionStatusFilter>('all')
  const [draft, setDraft] = useState<SettingsFormDraft | null>(null)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const reflectionsQuery = useQuery({
    queryKey: devReflectionsListKey(statusFilter),
    queryFn: async ({ signal }) => {
      const api = await requireDevReflectionsApi()
      return api.listAgentDevReflections(statusFilter, signal)
    },
  })

  useEffect(() => {
    if (reflectionsQuery.data?.settings) {
      setDraft(toSettingsDraft(reflectionsQuery.data.settings))
    }
  }, [reflectionsQuery.data?.settings])

  const saveSettingsMutation = useMutation({
    mutationFn: async (next: AgentDevReflectionSettings) => {
      const api = await requireDevReflectionsApi()
      return api.updateAgentDevReflectionSettings(next)
    },
    onSuccess: (res) => {
      setDraft(toSettingsDraft(res.settings))
      setSaveNotice(zh ? '反思策略参数已保存并实时生效。' : 'Reflection thresholds saved and applied.')
      void queryClient.invalidateQueries({ queryKey: devReflectionsRootKey })
    },
  })

  const resetSettingsMutation = useMutation({
    mutationFn: async () => {
      const api = await requireDevReflectionsApi()
      return api.resetAgentDevReflectionSettings()
    },
    onSuccess: (res) => {
      setDraft(toSettingsDraft(res.settings))
      setSaveNotice(zh ? '已恢复默认保守反思策略。' : 'Restored default calm reflection thresholds.')
      void queryClient.invalidateQueries({ queryKey: devReflectionsRootKey })
    },
  })

  const resolveItemMutation = useMutation({
    mutationFn: async ({ sessionId, reflectionId, action }: {
      sessionId: string
      reflectionId: string
      action: 'save' | 'dismiss'
    }) => {
      const api = await requireDevReflectionsApi()
      return api.resolveAgentDevReflection(sessionId, reflectionId, { action })
    },
    onSuccess: (res, variables) => {
      writeSessionDetailCache(queryClient, res.detail)
      void queryClient.invalidateQueries({ queryKey: devReflectionsRootKey })
      void queryClient.invalidateQueries({
        queryKey: agentQueryKeys.sessionDetail(variables.sessionId),
        exact: true,
      })
    },
  })

  const savedSettings = reflectionsQuery.data?.settings ?? null
  const normalizedDraft = draft && savedSettings ? materializeSettings(draft, savedSettings) : null
  const isDirty = normalizedDraft !== null && savedSettings !== null && (
    normalizedDraft.enabled !== savedSettings.enabled
    || normalizedDraft.allowModelSelfReflection !== savedSettings.allowModelSelfReflection
    || normalizedDraft.consecutiveErrorThreshold !== savedSettings.consecutiveErrorThreshold
    || normalizedDraft.maxTurnToolCalls !== savedSettings.maxTurnToolCalls
    || normalizedDraft.maxTurnDurationSec !== savedSettings.maxTurnDurationSec
    || normalizedDraft.minToolCallsForSlowTrigger !== savedSettings.minToolCallsForSlowTrigger
    || normalizedDraft.maxTurnApprovals !== savedSettings.maxTurnApprovals
    || normalizedDraft.cooldownMinutes !== savedSettings.cooldownMinutes
  )

  const handleNumericBlur = (key: NumericFieldKey) => {
    if (!savedSettings) return
    const bounds = NUMERIC_BOUNDS[key]
    setDraft(curr => (curr
      ? { ...curr, [key]: String(parseIntField(curr[key], savedSettings[key], bounds.min, bounds.max)) }
      : curr))
  }

  const handleCopyBrief = async (item: AgentDevReflectionListItem) => {
    try {
      await navigator.clipboard.writeText(formatReflectionMarkdownBrief(item))
      setCopiedId(item.reflectionId)
      window.setTimeout(() => {
        setCopiedId(current => (current === item.reflectionId ? null : current))
      }, 1800)
    } catch {
      // Ignore clipboard permission errors
    }
  }

  const items = reflectionsQuery.data?.items ?? []

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-testid="dev-reflections-settings-page">
      <AgentContextTools zh={zh} />
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 pb-8">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <ActivityIcon aria-hidden="true" className="size-4 text-primary" />
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                {zh ? '工具调用反思与摩擦探针' : 'Tool Call Reflections & Friction Watchdog'}
              </h2>
              <SettingsScopeBadge locale={locale} scope="workspace" />
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {zh
                ? '查看当前岗位各会话捕获的工具调用反思记录，并调整自动摩擦探针（Dev Watchdog）触发阈值与冷却策略。长文本或可视化流式生成不会在缺少工具循环时误触发。'
                : 'Inspect captured tool friction reflections across sessions and tune Dev Watchdog thresholds & cooldowns. Pure text or GenUI streaming never triggers slow-loop alerts.'}
            </p>
          </div>
          <Button
            disabled={reflectionsQuery.isFetching}
            onClick={() => { void reflectionsQuery.refetch() }}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCwIcon aria-hidden="true" className={reflectionsQuery.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>{zh ? '刷新列表' : 'Refresh'}</span>
          </Button>
        </header>

        {reflectionsQuery.isError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '无法加载工具调用反思配置' : 'Failed to load reflection settings'}</AlertTitle>
            <AlertDescription>
              {reflectionsQuery.error instanceof Error ? reflectionsQuery.error.message : String(reflectionsQuery.error)}
            </AlertDescription>
          </Alert>
        ) : null}

        {saveNotice ? (
          <Alert>
            <CheckIcon aria-hidden="true" className="text-success" />
            <AlertTitle>{zh ? '配置已更新' : 'Settings updated'}</AlertTitle>
            <AlertDescription>{saveNotice}</AlertDescription>
          </Alert>
        ) : null}

        {/* Section 1: Policy & Threshold Controls */}
        <SettingsSection
          action={
            draft ? (
              <div className="flex items-center gap-2">
                <Button
                  agentResponsibility
                  data-testid="dev-reflection-reset-btn"
                  disabled={resetSettingsMutation.isPending || saveSettingsMutation.isPending}
                  onClick={() => {
                    setSaveNotice(null)
                    resetSettingsMutation.mutate()
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '恢复默认' : 'Reset defaults'}</span>
                </Button>
                <Button
                  agentResponsibility
                  data-testid="dev-reflection-save-settings-btn"
                  disabled={!isDirty || normalizedDraft === null || saveSettingsMutation.isPending}
                  onClick={() => {
                    if (!normalizedDraft) return
                    setSaveNotice(null)
                    saveSettingsMutation.mutate(normalizedDraft)
                  }}
                  size="sm"
                  type="button"
                  variant="default"
                >
                  <SaveIcon aria-hidden="true" className="size-3.5" />
                  <span>{saveSettingsMutation.isPending ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存参数' : 'Save settings')}</span>
                </Button>
              </div>
            ) : null
          }
          description={
            zh
              ? '降低触发频率可减少对话干扰；修改后立即作用于当前 Workspace 的后续轮次并持久保存。'
              : 'Tune thresholds to reduce noisy prompts; changes persist in the workspace and take effect immediately.'
          }
          title={
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? '反思触发策略与参数' : 'Reflection Policy & Thresholds'}
            </h3>
          }
        >
          {draft === null ? (
            <SettingsCard>
              <div className="space-y-3 p-4">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-2/3" />
              </div>
            </SettingsCard>
          ) : (
            <SettingsCard>
              <SettingsRow
                anchor="reflection-enabled"
                description={
                  zh
                    ? '关闭后彻底停止自动摩擦探针与模型反思卡片，适合纯演示或专注临床测试。'
                    : 'Disable both automated watchdog alerts and model-initiated reflection cards.'
                }
                label={zh ? '启用工具调用反思探针' : 'Enable tool friction reflections'}
              >
                <Switch
                  aria-label={zh ? '启用工具调用反思探针' : 'Enable tool friction reflections'}
                  checked={draft.enabled}
                  data-testid="dev-reflection-enabled-switch"
                  onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, enabled: checked } : curr))}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-model-tool"
                description={
                  zh
                    ? '允许助手在连续多次同错失败或命中熔断时主动调用 dev_reflect_friction；关闭后仅保留低频后端探针。'
                    : 'Allow the model to call dev_reflect_friction during severe repeated errors.'
                }
                label={zh ? '允许助手主动发起自检工具' : 'Allow model self-reflection tool'}
              >
                <Switch
                  aria-label={zh ? '允许助手主动发起自检工具' : 'Allow model self-reflection tool'}
                  checked={draft.allowModelSelfReflection}
                  data-testid="dev-reflection-model-tool-switch"
                  disabled={!draft.enabled}
                  onCheckedChange={checked => setDraft(curr => (curr ? { ...curr, allowModelSelfReflection: checked } : curr))}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-consecutive-errors"
                description={
                  zh
                    ? '同一工具连续返回相同错误码（或单轮累计失败）达到该次数才触发（范围 2–15，默认 4）。'
                    : 'Trigger after N consecutive identical tool failures or total errors in a turn (2–15, default 4).'
                }
                label={zh ? '连续报错触发阈值（次）' : 'Consecutive error threshold'}
              >
                <Input
                  aria-label={zh ? '连续报错触发阈值' : 'Consecutive error threshold'}
                  className="h-8 w-24 text-right font-mono tabular-nums"
                  data-testid="dev-reflection-consecutive-errors-input"
                  disabled={!draft.enabled}
                  max={15}
                  min={2}
                  onBlur={() => handleNumericBlur('consecutiveErrorThreshold')}
                  onChange={e => setDraft(curr => (curr ? { ...curr, consecutiveErrorThreshold: e.target.value } : curr))}
                  type="number"
                  value={draft.consecutiveErrorThreshold}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-max-tool-calls"
                description={
                  zh
                    ? '单轮累计工具调用达到该次数视为潜在死循环（范围 6–60，默认 24）。'
                    : 'Flag a slow loop when a single turn exceeds this many tool calls (6–60, default 24).'
                }
                label={zh ? '单轮工具调用上限（次）' : 'Max tool calls per turn'}
              >
                <Input
                  aria-label={zh ? '单轮工具调用上限' : 'Max tool calls per turn'}
                  className="h-8 w-24 text-right font-mono tabular-nums"
                  data-testid="dev-reflection-max-tool-calls-input"
                  disabled={!draft.enabled}
                  max={60}
                  min={6}
                  onBlur={() => handleNumericBlur('maxTurnToolCalls')}
                  onChange={e => setDraft(curr => (curr ? { ...curr, maxTurnToolCalls: e.target.value } : curr))}
                  type="number"
                  value={draft.maxTurnToolCalls}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-duration"
                description={
                  zh
                    ? '仅当本轮工具调用次数 ≥ 下方最低工具次数且耗时超过该秒数时才触发慢循环告警（15–600 秒，默认 120 秒）。'
                    : 'Only triggers slow-loop when tool calls meet the minimum count AND turn duration exceeds this limit (15–600s, default 120s).'
                }
                label={zh ? '慢回合耗时阈值（秒）' : 'Slow turn duration threshold (sec)'}
              >
                <Input
                  aria-label={zh ? '慢回合耗时阈值（秒）' : 'Slow turn duration threshold (sec)'}
                  className="h-8 w-24 text-right font-mono tabular-nums"
                  data-testid="dev-reflection-max-duration-input"
                  disabled={!draft.enabled}
                  max={600}
                  min={15}
                  onBlur={() => handleNumericBlur('maxTurnDurationSec')}
                  onChange={e => setDraft(curr => (curr ? { ...curr, maxTurnDurationSec: e.target.value } : curr))}
                  type="number"
                  value={draft.maxTurnDurationSec}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-min-tools-slow"
                description={
                  zh
                    ? '避免纯思考、长文本回复或生成 GenUI / Artifact 时误报「工具偏慢」（范围 1–30，默认 6）。'
                    : 'Minimum tool calls required before duration can trigger slow-loop (prevents false alerts on pure LLM/GenUI turns; 1–30, default 6).'
                }
                label={zh ? '耗时检测最低工具次数（次）' : 'Min tool calls for duration alert'}
              >
                <Input
                  aria-label={zh ? '耗时检测最低工具次数' : 'Min tool calls for duration alert'}
                  className="h-8 w-24 text-right font-mono tabular-nums"
                  data-testid="dev-reflection-min-tools-slow-input"
                  disabled={!draft.enabled}
                  max={30}
                  min={1}
                  onBlur={() => handleNumericBlur('minToolCallsForSlowTrigger')}
                  onChange={e => setDraft(curr => (curr ? { ...curr, minToolCallsForSlowTrigger: e.target.value } : curr))}
                  type="number"
                  value={draft.minToolCallsForSlowTrigger}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-max-approvals"
                description={
                  zh
                    ? '单轮连续弹出医生高危确认卡片达到该数量时提示合并批量确认（范围 2–15，默认 5）。'
                    : 'Flag approval fatigue when a turn parks this many confirmation cards (2–15, default 5).'
                }
                label={zh ? '单轮审批弹窗阈值（次）' : 'Approval fatigue threshold'}
              >
                <Input
                  aria-label={zh ? '单轮审批弹窗阈值' : 'Approval fatigue threshold'}
                  className="h-8 w-24 text-right font-mono tabular-nums"
                  data-testid="dev-reflection-max-approvals-input"
                  disabled={!draft.enabled}
                  max={15}
                  min={2}
                  onBlur={() => handleNumericBlur('maxTurnApprovals')}
                  onChange={e => setDraft(curr => (curr ? { ...curr, maxTurnApprovals: e.target.value } : curr))}
                  type="number"
                  value={draft.maxTurnApprovals}
                />
              </SettingsRow>

              <SettingsRow
                anchor="reflection-cooldown"
                description={
                  zh
                    ? '同一会话触发一次自动探针反思后，在该时间窗口内静默不再重复弹出（0–120 分钟，默认 10 分钟；设 0 关闭冷却）。'
                    : 'Suppress repeated watchdog alerts in the same session for this many minutes (0–120, default 10).'
                }
                label={zh ? '同会话静默冷却（分钟）' : 'Per-session cooldown (min)'}
              >
                <Input
                  aria-label={zh ? '同会话静默冷却（分钟）' : 'Per-session cooldown (min)'}
                  className="h-8 w-24 text-right font-mono tabular-nums"
                  data-testid="dev-reflection-cooldown-input"
                  disabled={!draft.enabled}
                  max={120}
                  min={0}
                  onBlur={() => handleNumericBlur('cooldownMinutes')}
                  onChange={e => setDraft(curr => (curr ? { ...curr, cooldownMinutes: e.target.value } : curr))}
                  type="number"
                  value={draft.cooldownMinutes}
                />
              </SettingsRow>
            </SettingsCard>
          )}
        </SettingsSection>

        {/* Section 2: Captured Reflections List */}
        <SettingsSection
          action={
            <SegmentedControl
              aria-label={zh ? '按状态筛选反思记录' : 'Filter reflections by status'}
              onValueChange={(val) => {
                if (val) setStatusFilter(val)
              }}
              value={statusFilter}
            >
              <SegmentedControlItem value="all">{zh ? '全部' : 'All'}</SegmentedControlItem>
              <SegmentedControlItem value="pending">{zh ? '待处理' : 'Pending'}</SegmentedControlItem>
              <SegmentedControlItem value="saved">{zh ? '已归档' : 'Saved'}</SegmentedControlItem>
              <SegmentedControlItem value="dismissed">{zh ? '已忽略' : 'Dismissed'}</SegmentedControlItem>
            </SegmentedControl>
          }
          description={
            reflectionsQuery.data
              ? (zh
                  ? `共 ${reflectionsQuery.data.total} 条记录 · 归档目录：${reflectionsQuery.data.outputDir}`
                  : `${reflectionsQuery.data.total} record(s) · Archive dir: ${reflectionsQuery.data.outputDir}`)
              : undefined
          }
          title={
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? '已捕获的工具调用反思' : 'Captured Reflections'}
            </h3>
          }
        >
          {reflectionsQuery.isLoading ? (
            <SettingsCard>
              <div className="space-y-3 p-4">
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
              </div>
            </SettingsCard>
          ) : items.length === 0 ? (
            <div className="rounded-lg border bg-card px-4 py-8 text-center text-xs text-muted-foreground">
              {zh
                ? '当前筛选条件下暂无工具调用反思记录。'
                : 'No tool friction reflections match the current filter.'}
            </div>
          ) : (
            <div className="flex flex-col gap-3" data-testid="dev-reflections-list">
              {items.map((item) => {
                const catLabel = CATEGORY_LABELS[item.category]
                return (
                  <article
                    className="flex flex-col gap-2.5 rounded-lg border bg-card p-3.5 text-xs"
                    data-testid="dev-reflection-list-item"
                    key={`${item.sessionId}:${item.reflectionId}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <WrenchIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
                          <span className="font-semibold text-foreground">{item.title}</span>
                          <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
                            {zh ? catLabel.zh : catLabel.en}
                          </Badge>
                          <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
                            {item.source === 'watchdog'
                              ? (zh ? '自动探针' : 'Watchdog')
                              : (zh ? '助手自检' : 'Self-check')}
                          </Badge>
                          <Badge
                            className="h-4 px-1.5 text-[10px]"
                            variant={item.status === 'saved' ? 'default' : item.status === 'pending' ? 'secondary' : 'outline'}
                          >
                            {item.status === 'saved'
                              ? (zh ? '已归档' : 'Saved')
                              : item.status === 'pending'
                                ? (zh ? '待处理' : 'Pending')
                                : (zh ? '已忽略' : 'Dismissed')}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <span className="truncate font-medium text-foreground/80">{item.sessionTitle}</span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">{formatTimestamp(item.createdAt, zh)}</span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            {zh
                              ? `调用 ${item.telemetry.turnToolCalls} 次 · 失败 ${item.telemetry.turnErrors} 次 · 审批 ${item.telemetry.turnApprovals} 次 · ${(item.telemetry.turnDurationMs / 1000).toFixed(1)}s`
                              : `${item.telemetry.turnToolCalls} calls · ${item.telemetry.turnErrors} errors · ${item.telemetry.turnApprovals} approvals · ${(item.telemetry.turnDurationMs / 1000).toFixed(1)}s`}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          onClick={() => { void handleCopyBrief(item) }}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {copiedId === item.reflectionId ? (
                            <CheckIcon aria-hidden="true" className="size-3 text-success" />
                          ) : (
                            <CopyIcon aria-hidden="true" className="size-3" />
                          )}
                          <span>{copiedId === item.reflectionId ? (zh ? '已复制' : 'Copied') : (zh ? '复制简报' : 'Copy')}</span>
                        </Button>
                        {item.status !== 'dismissed' ? (
                          <Button
                            agentResponsibility
                            disabled={resolveItemMutation.isPending}
                            onClick={() => resolveItemMutation.mutate({
                              sessionId: item.sessionId,
                              reflectionId: item.reflectionId,
                              action: 'dismiss',
                            })}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {zh ? '忽略' : 'Dismiss'}
                          </Button>
                        ) : null}
                        {item.status !== 'saved' ? (
                          <Button
                            agentResponsibility
                            disabled={resolveItemMutation.isPending}
                            onClick={() => resolveItemMutation.mutate({
                              sessionId: item.sessionId,
                              reflectionId: item.reflectionId,
                              action: 'save',
                            })}
                            size="xs"
                            type="button"
                            variant="default"
                          >
                            <CheckIcon aria-hidden="true" className="size-3" />
                            <span>{zh ? '归档到 .dev-reflections/' : 'Save to disk'}</span>
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <dl className="grid gap-1.5 rounded-md border bg-muted/30 p-2.5 text-[11px] leading-relaxed">
                      <div>
                        <dt className="inline font-semibold text-foreground">{zh ? '现象：' : 'Symptom: '}</dt>
                        <dd className="inline text-muted-foreground">{item.symptom}</dd>
                      </div>
                      <div>
                        <dt className="inline font-semibold text-foreground">{zh ? '根因：' : 'Root cause: '}</dt>
                        <dd className="inline text-muted-foreground">{item.rootCause}</dd>
                      </div>
                      <div>
                        <dt className="inline font-semibold text-foreground">{zh ? '建议：' : 'Suggested fix: '}</dt>
                        <dd className="inline text-foreground/90">{item.suggestedFix}</dd>
                      </div>
                    </dl>

                    {(item.affectedTools.length > 0 || item.savedPath) ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <div className="flex flex-wrap items-center gap-1">
                          {item.affectedTools.map(tool => (
                            <Badge className="h-4 px-1.5 font-mono text-[10px]" key={tool} variant="outline">
                              {tool}
                            </Badge>
                          ))}
                        </div>
                        {item.savedPath ? (
                          <span className="font-mono text-[10px] text-success">
                            {zh ? `已保存：${item.savedPath}` : `Saved: ${item.savedPath}`}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>
          )}
        </SettingsSection>
      </div>
    </div>
  )
}
