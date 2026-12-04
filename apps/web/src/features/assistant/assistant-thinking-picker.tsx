import type {
  LlmProviderCatalogResponse,
  LlmReasoningEffort,
  LlmThinkingMode,
} from '@clinmesh/contracts/agent-sessions'
import type { GenUiMode } from '@clinmesh/contracts/openui'
import { Button } from '@clinmesh/ui/components/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@clinmesh/ui/components/popover'
import { Switch } from '@clinmesh/ui/components/switch'
import {
  BrainCircuitIcon,
  ChevronDownIcon,
  EyeIcon,
  SparklesIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { updateLlmSettings, useLlmSettings } from '../../shell/llm-settings-storage.ts'
import { AssistantEffortSlider } from './assistant-effort-slider.tsx'
import { resolveActiveModelSummary } from './assistant-model-picker.tsx'
import { AssistantSegmentedControl } from './assistant-segmented-control.tsx'
import {
  setReasoningDisplayPreference,
  setShowLiveThinkingPreference,
  useEffectiveReasoningDisplay,
  type AssistantReasoningDisplay,
} from './assistant-ux-storage.ts'

const ALL_THINKING_LEVELS: ReadonlyArray<{
  value: LlmReasoningEffort
  shortZh: string
  shortEn: string
  descZh: string
  descEn: string
}> = [
  { value: 'off', shortZh: '关', shortEn: 'Off', descZh: '关闭思考，直接快速回复', descEn: 'No extended thinking' },
  { value: 'minimal', shortZh: '极简', shortEn: 'Min', descZh: '轻量检查与快速核对', descEn: 'Brief verification' },
  { value: 'low', shortZh: '低', shortEn: 'Low', descZh: '低开销推理，适合常规问答', descEn: 'Light reasoning' },
  { value: 'medium', shortZh: '中', shortEn: 'Med', descZh: '均衡临床分析与响应速度', descEn: 'Balanced clinical depth' },
  { value: 'high', shortZh: '高', shortEn: 'High', descZh: '深入鉴别诊断与多步推理', descEn: 'Deep clinical reasoning' },
  { value: 'xhigh', shortZh: '极高', shortEn: 'XHigh', descZh: '复杂疑难病例深度推演', descEn: 'Maximum standard effort' },
  { value: 'max', shortZh: '最大', shortEn: 'Max', descZh: '无上限深度思考（支持模型）', descEn: 'Unconstrained max effort' },
]

const THINKING_MODES: ReadonlyArray<{
  value: LlmThinkingMode
  labelZh: string
  labelEn: string
  shortZh: string
  shortEn: string
  descZh: string
  descEn: string
}> = [
  {
    value: 'auto',
    labelZh: '自动 (Auto)',
    labelEn: 'Auto',
    shortZh: '自动',
    shortEn: 'Auto',
    descZh: '按模型特性自动选用自适应或原生推理',
    descEn: 'Follows model default (adaptive on Claude 4.6+)',
  },
  {
    value: 'adaptive',
    labelZh: '自适应 (Adaptive)',
    labelEn: 'Adaptive',
    shortZh: '自适应',
    shortEn: 'Adaptive',
    descZh: '由模型按问题复杂度动态分配思考深度',
    descEn: 'Dynamic thinking allocation (Claude adaptive)',
  },
  {
    value: 'budget',
    labelZh: '预算 (Budget)',
    labelEn: 'Budget',
    shortZh: '预算',
    shortEn: 'Budget',
    descZh: '按固定 Token 预算启用扩展思考',
    descEn: 'Fixed token-budget extended thinking',
  },
]

export function getThinkingEffortLabel(level: LlmReasoningEffort, zh: boolean): string {
  const matched = ALL_THINKING_LEVELS.find(item => item.value === level)
  if (!matched) return level
  return zh ? matched.shortZh : matched.shortEn
}

export function getThinkingModeLabel(mode: LlmThinkingMode, zh: boolean): string {
  const matched = THINKING_MODES.find(item => item.value === mode)
  if (!matched) return mode
  return zh ? matched.shortZh : matched.shortEn
}

export interface AssistantThinkingPickerProps {
  catalog: LlmProviderCatalogResponse | undefined
  presentationEnabled?: boolean | undefined
  onTogglePresentation?: ((enabled: boolean) => void) | undefined
  presentationToggleDisabled?: boolean | undefined
  genUiMode?: GenUiMode | undefined
  onChangeGenUiMode?: ((mode: GenUiMode) => void) | undefined
  zh: boolean
}

const GENUI_MODE_DESCRIPTIONS: Record<GenUiMode, { zh: string; en: string }> = {
  auto: {
    zh: '自动按内容选用智能视图（图表/检验表/时间轴）或交互画布（示意图/推演）',
    en: 'Auto-picks Intelligence UI for structured data or Canvas for bespoke diagrams',
  },
  openui: {
    zh: '优先使用原生流式智能视图，风格与医院工作台一致且支持钉选到应用',
    en: 'Prefers native streaming Intelligence UI cards with pin-to-app support',
  },
  html: {
    zh: '锁定隔离沙箱交互画布，适合自定义 SVG 示意图与离线 HTML 导出',
    en: 'Uses sandboxed Interactive Canvas for custom diagrams and offline HTML export',
  },
}

/**
 * Click-to-switch Thinking Effort (DSH-style luminous radiation capsule slider
 * + clickable ticks), Thinking Mode (Auto / Adaptive / Budget), Reasoning
 * Display Mode, and Intelligent Visualization preferences popover.
 */
export function AssistantThinkingPicker({
  catalog,
  presentationEnabled,
  onTogglePresentation,
  presentationToggleDisabled = false,
  genUiMode,
  onChangeGenUiMode,
  zh,
}: AssistantThinkingPickerProps): React.JSX.Element {
  const settings = useLlmSettings()
  const effectiveReasoningDisplay = useEffectiveReasoningDisplay()
  const [open, setOpen] = useState(false)

  const active = resolveActiveModelSummary(settings, catalog)
  const supportedLevels: readonly LlmReasoningEffort[] = active.activeCatalogModel
    ? active.activeCatalogModel.supportedThinkingLevels
    : ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const modelSupportsReasoning = active.activeCatalogModel ? active.activeCatalogModel.reasoning : true

  const effectiveLevels = useMemo(() => {
    const matched = ALL_THINKING_LEVELS.filter(item => supportedLevels.includes(item.value))
    return matched.length > 0 ? matched : [ALL_THINKING_LEVELS[0]!]
  }, [supportedLevels])

  const sliderLevels = useMemo(
    () =>
      effectiveLevels.map(item => ({
        value: item.value,
        label: zh ? item.shortZh : item.shortEn,
        description: zh ? item.descZh : item.descEn,
      })),
    [effectiveLevels, zh],
  )

  const currentEffort = settings.assistant.reasoningEffort
  const currentMode = settings.assistant.thinkingMode
  const currentIndex = Math.max(
    0,
    effectiveLevels.findIndex(item => item.value === currentEffort),
  )
  const currentDef = effectiveLevels[currentIndex] ?? effectiveLevels[0]!
  const currentModeDef = THINKING_MODES.find(item => item.value === currentMode) ?? THINKING_MODES[0]!

  const effortLabel = getThinkingEffortLabel(currentEffort, zh)
  const modeLabel = getThinkingModeLabel(currentMode, zh)

  const setEffort = (level: LlmReasoningEffort) => {
    updateLlmSettings(current => ({
      ...current,
      assistant: {
        ...current.assistant,
        reasoningEffort: level,
      },
    }))
  }

  const pillText = currentEffort === 'off'
    ? (zh ? '思考:关' : 'Think: Off')
    : currentMode === 'auto'
      ? (zh ? `思考:${effortLabel}` : `Think: ${effortLabel}`)
      : (zh ? `${effortLabel}·${modeLabel}` : `${effortLabel} · ${modeLabel}`)

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={(
          <Button
            aria-label={zh
              ? `切换思考强度与模式（当前：${effortLabel} · ${modeLabel}）`
              : `Switch thinking effort and mode (current: ${effortLabel} · ${modeLabel})`}
            className="h-6 shrink-0 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
            data-active={currentEffort !== 'off' ? 'true' : 'false'}
            data-testid="assistant-thinking-picker-trigger"
            size="xs"
            type="button"
            variant="ghost"
          />
        )}
      >
        <BrainCircuitIcon
          aria-hidden="true"
          className={currentEffort !== 'off' ? 'size-3 shrink-0 text-info' : 'size-3 shrink-0 opacity-65'}
        />
        <span className="whitespace-nowrap">{pillText}</span>
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
      </PopoverTrigger>

      <PopoverContent
        align="start"
        className="cm-assistant-scroll max-h-[min(34rem,calc(100vh-5rem))] w-80 overflow-y-auto p-0"
        data-testid="assistant-thinking-picker-popover"
        side="top"
        sideOffset={8}
      >
        {/* DSH-style Luminous Reasoning Effort Slider */}
        <div className="space-y-2.5 border-b border-border px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">
                {zh ? '思考强度' : 'Reasoning effort'}
              </span>
              {!modelSupportsReasoning ? (
                <span className="truncate text-[0.6875rem] text-muted-foreground">
                  {zh ? '（当前模型未报告推理）' : '(No reasoning reported)'}
                </span>
              ) : null}
            </div>
            <span
              className="shrink-0 text-xs font-semibold text-info tabular-nums"
              data-testid="assistant-thinking-current-label"
            >
              {zh ? currentDef.shortZh : currentDef.shortEn}
            </span>
          </div>

          {effectiveLevels.length > 1 ? (
            <div className="py-0.5">
              <AssistantEffortSlider
                ariaLabel={zh ? '思考强度滑块' : 'Reasoning effort slider'}
                levels={sliderLevels}
                onValueIndexChange={(idx) => {
                  const target = effectiveLevels[idx]
                  if (target) setEffort(target.value)
                }}
                testId="assistant-thinking-slider"
                valueIndex={currentIndex}
              />
            </div>
          ) : (
            <div className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-center text-[0.6875rem] text-muted-foreground">
              {zh ? '当前模型未提供思考强度档位' : 'The current model exposes no reasoning-effort levels.'}
            </div>
          )}

          <div
            className="grid gap-0.5"
            style={{ gridTemplateColumns: `repeat(${effectiveLevels.length}, minmax(0, 1fr))` }}
          >
            {effectiveLevels.map((item) => {
              const selected = currentEffort === item.value
              return (
                <Button
                  aria-label={zh ? `设置思考强度为 ${item.shortZh}` : `Set thinking effort to ${item.shortEn}`}
                  aria-pressed={selected}
                  className={selected
                    ? 'h-6 px-0.5 text-[0.6875rem] font-semibold text-info'
                    : 'h-6 px-0.5 text-[0.6875rem] text-muted-foreground hover:text-foreground'}
                  data-testid={`assistant-thinking-level-${item.value}`}
                  key={item.value}
                  onClick={() => setEffort(item.value)}
                  size="xs"
                  title={zh ? item.descZh : item.descEn}
                  type="button"
                  variant={selected ? 'secondary' : 'ghost'}
                >
                  {zh ? item.shortZh : item.shortEn}
                </Button>
              )
            })}
          </div>

          <p className="text-[0.6875rem] leading-snug text-muted-foreground">
            {zh ? currentDef.descZh : currentDef.descEn}
          </p>
        </div>

        {/* Thinking Mode */}
        <div className="space-y-1.5 border-b border-border px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.6875rem] font-medium text-muted-foreground">
              {zh ? '思考模式' : 'Thinking mode'}
            </span>
            <AssistantSegmentedControl<LlmThinkingMode>
              ariaLabel={zh ? '思考模式' : 'Thinking mode'}
              disabled={currentEffort === 'off'}
              onValueChange={(nextMode) => {
                updateLlmSettings(current => ({
                  ...current,
                  assistant: {
                    ...current.assistant,
                    thinkingMode: nextMode,
                  },
                }))
              }}
              options={THINKING_MODES.map(mode => ({
                value: mode.value,
                label: zh ? mode.shortZh : mode.shortEn,
                title: zh ? mode.descZh : mode.descEn,
                testId: `assistant-thinking-mode-${mode.value}`,
              }))}
              value={currentMode}
            />
          </div>
          <p className="text-[0.625rem] leading-snug text-muted-foreground">
            {zh ? currentModeDef.descZh : currentModeDef.descEn}
          </p>
        </div>

        {/* Reasoning Display Mode + Live Thinking Switch */}
        <div className="space-y-2.5 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.6875rem] font-medium text-muted-foreground">
              {zh ? '思考过程呈现' : 'Reasoning view'}
            </span>
            <AssistantSegmentedControl<AssistantReasoningDisplay>
              ariaLabel={zh ? '思考过程呈现模式' : 'Reasoning display mode'}
              onValueChange={setReasoningDisplayPreference}
              options={[
                { value: 'stepped', label: zh ? '两行步进' : 'Stepped' },
                { value: 'continuous', label: zh ? '展开' : 'Full' },
                { value: 'collapsed', label: zh ? '折叠' : 'Fold' },
              ]}
              value={effectiveReasoningDisplay}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <EyeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-xs text-foreground">
                {zh ? '生成时显示实时思考' : 'Show live thinking'}
              </span>
            </div>
            <Switch
              aria-label={zh ? '生成时显示实时思考' : 'Show live thinking while streaming'}
              checked={settings.showLiveThinking}
              data-testid="assistant-show-live-thinking-switch"
              onCheckedChange={setShowLiveThinkingPreference}
            />
          </div>
        </div>

        {/* Visualization & Artifacts controls (relocated from composer toolbar) */}
        {presentationEnabled !== undefined && onTogglePresentation !== undefined ? (
          <div className="space-y-2.5 border-t border-border px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <SparklesIcon
                  aria-hidden="true"
                  className={presentationEnabled ? 'size-3.5 shrink-0 text-info' : 'size-3.5 shrink-0 text-muted-foreground'}
                />
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">
                    {zh ? '智能可视化与产物' : 'Smart visuals & artifacts'}
                  </div>
                  <div className="truncate text-[0.625rem] text-muted-foreground">
                    {presentationEnabled
                      ? (zh ? '按内容自动生成图表、视图与分析产物' : 'Auto-generates charts, views & artifacts')
                      : (zh ? '已关闭（门诊极速纯文本，零额外工具开销）' : 'Off (fast text mode, zero tool overhead)')}
                  </div>
                </div>
              </div>
              <Switch
                aria-label={zh ? '开启或关闭智能可视化与产物' : 'Toggle smart visuals and artifacts'}
                checked={presentationEnabled}
                data-active={presentationEnabled ? 'true' : 'false'}
                data-testid="assistant-presentation-toggle"
                disabled={presentationToggleDisabled}
                onCheckedChange={onTogglePresentation}
              />
            </div>

            {presentationEnabled && genUiMode !== undefined && onChangeGenUiMode !== undefined ? (
              <div className="space-y-1.5 pt-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[0.6875rem] font-medium text-muted-foreground">
                    {zh ? '视图呈现方式' : 'Visual mode'}
                  </span>
                  <span className="text-[0.625rem] text-muted-foreground">
                    {genUiMode === 'auto'
                      ? (zh ? '推荐' : 'Recommended')
                      : genUiMode === 'openui'
                        ? (zh ? '原生组件' : 'Native')
                        : (zh ? '沙箱画布' : 'Sandbox')}
                  </span>
                </div>
                <AssistantSegmentedControl<GenUiMode>
                  ariaLabel={zh ? '视图呈现方式' : 'Visual presentation mode'}
                  dataAttributes={{ 'data-genui-mode': genUiMode }}
                  disabled={presentationToggleDisabled}
                  fullWidth
                  onValueChange={onChangeGenUiMode}
                  options={[
                    { value: 'auto', label: zh ? '自动' : 'Auto' },
                    { value: 'openui', label: zh ? '智能视图' : 'Intelligence UI' },
                    { value: 'html', label: zh ? '交互画布' : 'Canvas' },
                  ]}
                  testId="assistant-genui-mode-toggle"
                  value={genUiMode}
                />
                <p className="text-[0.625rem] leading-snug text-muted-foreground">
                  {zh ? GENUI_MODE_DESCRIPTIONS[genUiMode].zh : GENUI_MODE_DESCRIPTIONS[genUiMode].en}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
