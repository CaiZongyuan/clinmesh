import {
  auditBuiltInTheme,
  exportThemeArchive,
  findBuiltInTheme,
  FONT_SIZES,
  fontSizePxToLegacy,
  inspectThemeZipBytes,
  isBuiltInThemeId,
  resolveLocalizedText,
  type AppRailMode,
  type CjkFont,
  type ColorMode,
  type ContentLeading,
  type Density,
  type FontSize,
  type MotionMode,
  type ResolvedColorMode,
  type ThemeCheckReport,
  type ThemeOption,
  type ThemeOptionValue,
  type UiFont,
} from '@clinmesh/ui/appearance'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ClinicalColorPicker } from '@clinmesh/ui/components/color-picker'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { HoldButton } from '@clinmesh/ui/components/hold-button'
import { Input } from '@clinmesh/ui/components/input'
import { Popover, PopoverContent, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Slider } from '@clinmesh/ui/components/slider'
import { Switch } from '@clinmesh/ui/components/switch'
import { ThemePreviewSvg, ThemeSwatch } from '@clinmesh/ui/components/theme-swatch'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import {
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CopyIcon,
  EyeIcon,
  MonitorIcon,
  MoonIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SunIcon,
  Trash2Icon,
  UploadIcon,
  Volume2Icon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useAgentPresenceStore } from '../../shell/agent-presence-store.ts'
import { useAppearance } from '../../shell/appearance-context.tsx'
import { previewAssistantSoundCue } from '../assistant/index.ts'
import {
  setReasoningDisplayPreference,
  updateAssistantUxPreferences,
  useAssistantUxPreferences,
  useEffectiveReasoningDisplay,
  type AssistantMessageEnter,
  type AssistantOngoingIndicator,
  type AssistantReasoningDisplay,
  type AssistantSoundCueMode,
} from '../assistant/index.ts'
import {
  CONSULTATION_PEEK_OPACITY_BOUNDS,
  resetConsultationPipPreferences,
  setConsultationDefaultSnap,
  setConsultationPeekOpacityPct,
  useConsultationPipPreferences,
  type ConsultationPipSnapPreset,
} from '../../shell/consultation-pip-preferences.ts'
import { MedicalSpatialViewerPreferencesSettingsSlot } from '../../shell/plugin-registry.tsx'
import type { FontSizePreference } from '../../shell/preferences.ts'
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export function AppearanceSettingsPage({
  locale,
  onLocaleChange,
  highlightAnchor,
}: {
  locale: WorkspaceLocale
  onLocaleChange: (locale: WorkspaceLocale) => void
  highlightAnchor?: string | null
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const agentEffectsPaused = useAgentPresenceStore(s => s.effectsPaused)
  const setAgentEffectsPaused = useAgentPresenceStore(s => s.setEffectsPaused)
  const assistantUx = useAssistantUxPreferences()
  const effectiveReasoningDisplay = useEffectiveReasoningDisplay()
  const consultationPipPrefs = useConsultationPipPreferences()
  const {
    appearance,
    resolvedColorMode,
    resolvedMotionMode,
    allThemes,
    activeTheme,
    previewThemeId,
    safeMode,
    setColorMode,
    setTheme,
    setThemeOption,
    resetThemeOptions,
    setFontSize,
    setLegacyFontSize,
    setUiFont,
    setUiCjkFont,
    setContentLeading,
    setDensity,
    setRailMode,
    setMotionMode,
    setHighContrast,
    resetAllAppearance,
    startThemePreview,
    stopThemePreview,
    exitSafeMode,
    installTheme,
    uninstallTheme,
  } = useAppearance()

  const [themePickerOpen, setThemePickerOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [importReport, setImportReport] = useState<ThemeCheckReport | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [flashingAnchor, setFlashingAnchor] = useState<string | null>(null)

  useEffect(() => {
    if (!highlightAnchor) return
    setFlashingAnchor(highlightAnchor)
    const target = document.querySelector(`[data-settings-anchor="${highlightAnchor}"]`)
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: resolvedMotionMode === 'reduced' ? 'auto' : 'smooth', block: 'center' })
    }
    const timer = window.setTimeout(() => setFlashingAnchor(null), 1600)
    return () => window.clearTimeout(timer)
  }, [highlightAnchor, resolvedMotionMode])

  const legacyFontSize: FontSizePreference = fontSizePxToLegacy(appearance.fontSize)

  const contrastSummary = useMemo(() => {
    const builtIn = findBuiltInTheme(activeTheme.id)
    if (!builtIn) return null
    const report = auditBuiltInTheme(builtIn)
    const modeChecks = report.contrast.filter(c => c.mode === resolvedColorMode)
    const minRatio = modeChecks.reduce((acc, item) => Math.min(acc, item.ratio), 21)
    return { ok: report.ok, minRatio: Number.isFinite(minRatio) ? minRatio : null }
  }, [activeTheme.id, resolvedColorMode])

  const handleExportTemplate = () => {
    const copyId = `${activeTheme.id}-custom`
    const bytes = exportThemeArchive(activeTheme, {
      id: copyId,
      name: `${activeTheme.name} (Copy)`,
    })
    const copyBytes = new Uint8Array(bytes.byteLength)
    copyBytes.set(bytes)
    const blob = new Blob([copyBytes.buffer], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${copyId}.zip`
    anchor.click()
    URL.revokeObjectURL(url)
    setFeedback(zh ? `已导出主题模板 ${copyId}.zip` : `Exported theme template ${copyId}.zip`)
  }

  const handleChooseZip = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip,application/zip'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return
      setImportBusy(true)
      try {
        const buffer = await file.arrayBuffer()
        const report = await inspectThemeZipBytes(new Uint8Array(buffer))
        setImportReport(report)
      } finally {
        setImportBusy(false)
      }
    }
    input.click()
  }

  const handleConfirmInstall = async () => {
    if (!importReport?.ok || !importReport.theme) return
    await installTheme(importReport.theme)
    setFeedback(zh ? `已安装并启用主题「${importReport.theme.name}」` : `Installed and applied "${importReport.theme.name}"`)
    setImportReport(null)
  }

  const previewThemeObj = previewThemeId ? allThemes.find(t => t.id === previewThemeId) : null

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
      <div className="mx-auto flex max-w-3xl flex-col gap-7 pb-10">
        {/* Page Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold text-foreground" id="settings-appearance-heading">
              {messages.appearanceLabel}
            </h2>
            <SettingsScopeBadge locale={locale} scope="device" />
            {contrastSummary?.ok ? (
              <Badge variant="outline">
                <ShieldCheckIcon aria-hidden="true" className="size-3 text-success" />
                <span>WCAG AA · ≥ {contrastSummary.minRatio}:1</span>
              </Badge>
            ) : null}
          </div>
          <HoldButton
            durationMs={650}
            holdingLabel={zh ? '继续按住…' : 'Keep holding…'}
            icon={<RotateCcwIcon aria-hidden="true" className="size-3.5" />}
            label={zh ? '长按恢复默认' : 'Hold to reset'}
            onConfirmed={() => {
              resetAllAppearance()
              resetConsultationPipPreferences()
              setFeedback(zh ? '已恢复全部外观为 ClinMesh 默认配置' : 'Reset all appearance settings to ClinMesh defaults')
            }}
            size="sm"
            title={zh ? '长按 0.65 秒恢复全部外观设置（防误触）' : 'Press and hold 0.65s to reset appearance'}
            variant="outline"
          />
        </div>

        {safeMode ? (
          <Alert>
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '主题安全模式（Theme Safe Mode）已启用' : 'Theme Safe Mode active'}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
              <span>
                {zh
                  ? '当前标签页临时回退至临床默认主题，你的已安装主题和选项均未被删除。'
                  : 'Temporarily using Clinical Default for this tab; installed themes and preferences remain intact.'}
              </span>
              <Button onClick={exitSafeMode} size="xs" type="button" variant="outline">
                {zh ? '退出安全模式' : 'Exit Safe Mode'}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        {feedback ? (
          <div className="flex items-center justify-between rounded-md border bg-card px-3 py-2 text-xs text-foreground" role="status">
            <span>{feedback}</span>
            <Button onClick={() => setFeedback(null)} size="xs" type="button" variant="ghost">
              {zh ? '关闭' : 'Dismiss'}
            </Button>
          </div>
        ) : null}

        {/* Section 1: Color Mode, Language & Theme (preserves region name "外观" for existing E2E!) */}
        <SettingsSection
          ariaLabelledBy="settings-appearance-heading"
          description={zh ? '色彩模式与主题皮肤彼此正交；悬停主题下拉项可全页实时试穿。' : 'Color mode and theme are orthogonal; hover theme options for live preview.'}
          title={<h3 className="text-sm font-semibold">{zh ? '色彩、语言与主题' : 'Color, Language & Theme'}</h3>}
        >
          <SettingsCard>
            <SettingsRow
              anchor="color-mode"
              description={zh ? '独立切换亮色、暗色或跟随操作系统。' : 'Switch between light, dark, or system color mode.'}
              flashing={flashingAnchor === 'color-mode'}
              label={zh ? '色彩模式' : 'Color Mode'}
            >
              <ToggleGroup
                aria-label={messages.themeLabel}
                onValueChange={values => {
                  const next = (values as ColorMode[])[0]
                  if (next !== undefined) setColorMode(next)
                }}
                size="sm"
                spacing={0}
                value={[appearance.colorMode]}
                variant="outline"
              >
                <ToggleGroupItem aria-label={messages.themeLight} value="light">
                  <SunIcon aria-hidden="true" className="size-3.5" />
                  <span>{messages.themeLight}</span>
                </ToggleGroupItem>
                <ToggleGroupItem aria-label={messages.themeDark} value="dark">
                  <MoonIcon aria-hidden="true" className="size-3.5" />
                  <span>{messages.themeDark}</span>
                </ToggleGroupItem>
                <ToggleGroupItem aria-label={messages.themeSystem} value="system">
                  <MonitorIcon aria-hidden="true" className="size-3.5" />
                  <span>{messages.themeSystem}</span>
                </ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="language"
              description={zh ? '切换界面显示语言（中文 / English）。' : 'Switch workspace display language.'}
              flashing={flashingAnchor === 'language'}
              label={messages.languageLabel}
            >
              <ToggleGroup
                aria-label={messages.languageLabel}
                onValueChange={values => {
                  const next = (values as WorkspaceLocale[])[0]
                  if (next !== undefined) onLocaleChange(next)
                }}
                size="sm"
                spacing={0}
                value={[locale]}
                variant="outline"
              >
                <ToggleGroupItem value="zh-CN">{messages.chinese}</ToggleGroupItem>
                <ToggleGroupItem value="en-US">{messages.english}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="theme"
              description={zh
                ? '默认严格保持原版 ClinMesh 样式不变；其余 5 套为原创临床主题，悬停实时预览。'
                : 'Default preserves original ClinMesh styling; 5 additional clean-room clinical presets included.'}
              flashing={flashingAnchor === 'theme'}
              label={(
                <>
                  <span>{zh ? '界面主题' : 'Interface Theme'}</span>
                  <Badge variant="secondary">{zh ? '悬停实时预览' : 'Live preview'}</Badge>
                </>
              )}
            >
              <Popover
                onOpenChange={open => {
                  setThemePickerOpen(open)
                  if (!open) stopThemePreview()
                }}
                open={themePickerOpen}
              >
                <PopoverTrigger
                  render={(
                    <Button
                      aria-label={zh ? '选择界面主题' : 'Select interface theme'}
                      className="min-w-48 justify-between"
                      size="sm"
                      type="button"
                      variant="outline"
                    />
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <ThemeSwatch mode={resolvedColorMode} theme={activeTheme} />
                    <span className="truncate">{zh ? activeTheme.name : (activeTheme.enName ?? activeTheme.name)}</span>
                  </span>
                  <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  className="w-72 p-1.5"
                  onMouseLeave={stopThemePreview}
                >
                  <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    <span>{zh ? '原创内置与本地主题' : 'Built-in & Installed Themes'}</span>
                    <span>{zh ? '悬停试穿' : 'Hover to preview'}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {allThemes.map(theme => {
                      const active = theme.id === activeTheme.id
                      return (
                        <Button
                          className="h-8 w-full justify-start gap-2 px-2 font-normal"
                          key={theme.id}
                          onClick={() => {
                            setTheme(theme.id)
                            setThemePickerOpen(false)
                            setFeedback(zh ? `已切换主题：${theme.name}` : `Switched theme: ${theme.enName ?? theme.name}`)
                          }}
                          onFocus={() => startThemePreview(theme.id)}
                          onMouseEnter={() => startThemePreview(theme.id)}
                          size="sm"
                          type="button"
                          variant={active ? 'secondary' : 'ghost'}
                        >
                          <ThemeSwatch mode={resolvedColorMode} theme={theme} />
                          <span className="truncate">{zh ? theme.name : (theme.enName ?? theme.name)}</span>
                          <span className="ml-auto text-[11px] text-muted-foreground">
                            {theme.id === 'default' ? (zh ? '原版' : 'Default') : (theme.author ?? 'Local')}
                          </span>
                          {active ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
                        </Button>
                      )
                    })}
                  </div>
                </PopoverContent>
              </Popover>
              <Button onClick={() => setManageOpen(true)} size="sm" type="button" variant="outline">
                {zh ? '主题库' : 'Manage'}
              </Button>
            </SettingsRow>

            <SettingsRow
              anchor="custom-theme"
              description={zh
                ? '零 JS 本地主题包（.zip）：导入前自动净化外部请求、锁定采血管色标并校验 WCAG AA；异常时访问 ?theme=default 进入安全模式。'
                : 'Zero-JS local .zip themes with CSS sanitization, clinical guardrails, and WCAG AA validation. Use ?theme=default for Safe Mode.'}
              flashing={flashingAnchor === 'custom-theme'}
              label={(
                <>
                  <span>{zh ? '自定义主题包' : 'Custom Theme Package'}</span>
                  <Badge variant="outline">{zh ? '零 JS · 本地' : 'Zero-JS · Local'}</Badge>
                </>
              )}
            >
              <Button
                onClick={handleExportTemplate}
                size="sm"
                title={zh ? '复制当前主题为可编辑模板 .zip' : 'Export current theme as editable .zip template'}
                type="button"
                variant="ghost"
              >
                <CopyIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '导出模板' : 'Export .zip'}</span>
              </Button>
              <Button disabled={importBusy} onClick={handleChooseZip} size="sm" type="button" variant="outline">
                <UploadIcon aria-hidden="true" className="size-3.5" />
                <span>{importBusy ? (zh ? '校验中…' : 'Checking…') : (zh ? '导入 .zip' : 'Import .zip')}</span>
              </Button>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        {/* Section 2: Dynamic Theme Options */}
        {activeTheme.options && activeTheme.options.length > 0 ? (
          <SettingsSection
            action={(
              <Button
                onClick={() => resetThemeOptions(activeTheme.id)}
                size="xs"
                type="button"
                variant="ghost"
              >
                {zh ? '重置本主题选项' : 'Reset options'}
              </Button>
            )}
            description={zh
              ? `由「${activeTheme.name}」清单声明的局部可调项，各主题独立记忆。`
              : `Options declared by "${activeTheme.enName ?? activeTheme.name}", saved per theme.`}
            title={<h3 className="text-sm font-semibold">{zh ? '主题选项' : 'Theme Options'}</h3>}
          >
            <SettingsCard>
              {activeTheme.options.map(option => (
                <ThemeOptionRow
                  key={option.id}
                  locale={locale}
                  onChange={val => setThemeOption(activeTheme.id, option.id, val)}
                  option={option}
                  resolvedColorMode={resolvedColorMode}
                  value={appearance.themeOptions[activeTheme.id]?.[option.id]}
                />
              ))}
            </SettingsCard>
          </SettingsSection>
        ) : null}

        {/* Section 3: Navigation Rail & Layout */}
        <SettingsSection
          description={zh ? '控制左侧顶层应用导航轨宽度与临床表格信息密度。' : 'Control Left Primary Navigation Rail form factor and clinical density.'}
          title={<h3 className="text-sm font-semibold">{zh ? '布局与导航轨' : 'Layout & Navigation Rail'}</h3>}
        >
          <SettingsCard>
            <SettingsRow
              anchor="rail-mode"
              description={zh ? '默认 56px 极窄图标轨最省临床三栏宽度；也可展开显示完整名称或专注隐藏（Ctrl+B）。' : '56px slim icon rail maximizes clinical viewport width; expand or hide anytime (Ctrl+B).'}
              flashing={flashingAnchor === 'rail-mode'}
              label={zh ? '左侧应用导航轨形态' : 'Primary Navigation Rail'}
            >
              <ToggleGroup
                aria-label={zh ? '左侧应用导航轨形态' : 'Primary Navigation Rail'}
                onValueChange={values => {
                  const next = (values as AppRailMode[])[0]
                  if (next !== undefined) setRailMode(next)
                }}
                size="sm"
                spacing={0}
                value={[appearance.railMode]}
                variant="outline"
              >
                <ToggleGroupItem value="rail">{zh ? '图标轨 56px' : 'Rail 56px'}</ToggleGroupItem>
                <ToggleGroupItem value="expanded">{zh ? '展开 198px' : 'Expanded'}</ToggleGroupItem>
                <ToggleGroupItem value="hidden">{zh ? '专注隐藏' : 'Hidden'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="density"
              description={zh ? '调整检验表格、列表行距与面板留白。' : 'Adjust table row padding and workspace spacing.'}
              flashing={flashingAnchor === 'density'}
              label={zh ? '信息密度' : 'Information Density'}
            >
              <ToggleGroup
                aria-label={zh ? '信息密度' : 'Information Density'}
                onValueChange={values => {
                  const next = (values as Density[])[0]
                  if (next !== undefined) setDensity(next)
                }}
                size="sm"
                spacing={0}
                value={[appearance.density]}
                variant="outline"
              >
                <ToggleGroupItem value="compact">{zh ? '紧凑' : 'Compact'}</ToggleGroupItem>
                <ToggleGroupItem value="default">{zh ? '默认' : 'Default'}</ToggleGroupItem>
                <ToggleGroupItem value="comfortable">{zh ? '舒适' : 'Comfortable'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        {/* Section 4: Typography & Accessibility */}
        <SettingsSection
          description={zh ? '字号仅缩放语义字体 Token，不破坏控件高度与布局几何。' : 'Scales semantic typography tokens without breaking control heights.'}
          title={<h3 className="text-sm font-semibold">{zh ? '排版与无障碍' : 'Typography & Accessibility'}</h3>}
        >
          <SettingsCard>
            <SettingsRow
              anchor="font-size"
              description={zh ? '支持三档快捷切换（标准 / 较大 / 大）或 12–18px 连续微调。' : 'Use 3 quick presets or fine-tune between 12 and 18px.'}
              flashing={flashingAnchor === 'font-size'}
              label={messages.fontSizeLabel}
            >
              <div className="flex flex-wrap items-center gap-3">
                <ToggleGroup
                  aria-label={messages.fontSizeLabel}
                  onValueChange={values => {
                    const next = (values as FontSizePreference[])[0]
                    if (next !== undefined) setLegacyFontSize(next)
                  }}
                  size="sm"
                  spacing={0}
                  value={[legacyFontSize]}
                  variant="outline"
                >
                  <ToggleGroupItem value="standard">{messages.fontSizeStandard}</ToggleGroupItem>
                  <ToggleGroupItem value="larger">{messages.fontSizeLarger}</ToggleGroupItem>
                  <ToggleGroupItem value="large">{messages.fontSizeLarge}</ToggleGroupItem>
                </ToggleGroup>
                <div className="flex w-36 items-center gap-2">
                  <Slider
                    max={FONT_SIZES[FONT_SIZES.length - 1]}
                    min={FONT_SIZES[0]}
                    onValueChange={val => {
                      const num = Array.isArray(val) ? val[0] : val
                      if (typeof num === 'number' && (FONT_SIZES as readonly number[]).includes(num)) {
                        setFontSize(num as FontSize)
                      }
                    }}
                    step={1}
                    thumbLabel={zh ? '精细字号滑块' : 'Fine font size slider'}
                    value={appearance.fontSize}
                  />
                  <span className="w-10 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {appearance.fontSize}px
                  </span>
                </div>
              </div>
            </SettingsRow>

            <SettingsRow
              anchor="ui-font"
              label={zh ? '拉丁与中文字体' : 'Latin & CJK Fonts'}
            >
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  onValueChange={val => { if (val) setUiFont(val as UiFont) }}
                  value={appearance.uiFont}
                >
                  <SelectTrigger aria-label={zh ? '拉丁字体' : 'Latin font'} className="w-36" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="system">{zh ? '系统默认' : 'System'}</SelectItem>
                    <SelectItem value="inter">Inter</SelectItem>
                    <SelectItem value="serif">Source Serif</SelectItem>
                    <SelectItem value="mono">{zh ? '等宽字体' : 'Monospace'}</SelectItem>
                  </SelectContent>
                </Select>
                <Select
                  onValueChange={val => { if (val) setUiCjkFont(val as CjkFont) }}
                  value={appearance.uiCjkFont}
                >
                  <SelectTrigger aria-label={zh ? '中文字体' : 'CJK font'} className="w-36" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sans">{zh ? '无衬线黑体' : 'CJK Sans'}</SelectItem>
                    <SelectItem value="serif">{zh ? '衬线宋体' : 'CJK Serif'}</SelectItem>
                    <SelectItem value="kai">{zh ? '楷体' : 'CJK Kai'}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </SettingsRow>

            <SettingsRow
              anchor="content-leading"
              description={zh ? '作用于病历正文、问诊对话与临床助手长文本。' : 'Applies to clinical prose, consultation history, and assistant markdown.'}
              label={zh ? '临床阅读行距' : 'Clinical Reading Line Height'}
            >
              <ToggleGroup
                aria-label={zh ? '临床阅读行距' : 'Clinical Reading Line Height'}
                onValueChange={values => {
                  const next = (values as ContentLeading[])[0]
                  if (next !== undefined) setContentLeading(next)
                }}
                size="sm"
                spacing={0}
                value={[appearance.contentLeading]}
                variant="outline"
              >
                <ToggleGroupItem value="compact">{zh ? '紧凑' : 'Compact'}</ToggleGroupItem>
                <ToggleGroupItem value="default">{zh ? '常规' : 'Regular'}</ToggleGroupItem>
                <ToggleGroupItem value="relaxed">{zh ? '宽松' : 'Relaxed'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="high-contrast"
              description={zh ? '在任意主题之上增强辅助文字与控件边框反差。' : 'Boosts text and border contrast above any active theme.'}
              label={zh ? '高对比度' : 'High Contrast'}
            >
              <Switch
                aria-label={zh ? '高对比度' : 'High Contrast'}
                checked={appearance.highContrast}
                onCheckedChange={setHighContrast}
              />
            </SettingsRow>

            <SettingsRow
              anchor="reduce-motion"
              description={zh ? '关闭界面过渡动画与位移动效。' : 'Disables interface transition and motion animations.'}
              label={zh ? '减弱动效' : 'Reduce Motion'}
            >
              <ToggleGroup
                aria-label={zh ? '动画效果档位' : 'Motion preference'}
                data-testid="motion-mode-toggle"
                onValueChange={values => {
                  const next = (values as MotionMode[])[0]
                  if (next) setMotionMode(next)
                }}
                size="sm"
                spacing={0}
                value={[appearance.motionMode]}
                variant="outline"
              >
                <ToggleGroupItem value="system">{zh ? '随系统' : 'System'}</ToggleGroupItem>
                <ToggleGroupItem value="reduced">{zh ? '减弱' : 'Reduced'}</ToggleGroupItem>
                <ToggleGroupItem value="full">{zh ? '总是' : 'Always'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="agent-presence-fx"
              description={zh ? '控制临床助手操作工作台时的流光边框、感知扫描线、目标高亮与虚拟光标提示（操作完成后自动退出）。' : 'Toggle the active border, perception scan, element highlight, and virtual cursor while the assistant works.'}
              label={zh ? '智能体工作特效' : 'Agent Presence Visual Effects'}
            >
              <Switch
                aria-label={zh ? '智能体工作特效' : 'Agent Presence Visual Effects'}
                checked={!agentEffectsPaused}
                data-testid="agent-presence-settings-switch"
                onCheckedChange={checked => setAgentEffectsPaused(!checked)}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          description={zh ? '自定义门诊诊室悬浮问诊窗的默认贴边位置与「轻透」失焦穿看不透明度（本机持久化，仍可在悬浮窗工具栏内随时临时切换）。' : 'Customize default edge docking and translucent peek opacity for the outpatient floating consultation window.'}
          title={<h3 className="text-sm font-semibold">{zh ? '诊室悬浮问诊窗' : 'Floating Consultation Window'}</h3>}
        >
          <SettingsCard>
            <SettingsRow
              anchor="consultation-default-snap"
              description={zh ? '展开门诊悬浮问诊窗时默认吸附的屏幕边缘位置，避免遮挡常用病历列。' : 'Default screen edge when expanding the floating consultation window.'}
              flashing={flashingAnchor === 'consultation-default-snap'}
              label={zh ? '默认贴边位置' : 'Default Edge Snap'}
            >
              <ToggleGroup
                aria-label={zh ? '悬浮问诊窗默认贴边位置' : 'Floating consultation default snap position'}
                data-testid="consultation-default-snap-toggle"
                onValueChange={values => {
                  const next = (values as ConsultationPipSnapPreset[])[0]
                  if (next !== undefined) setConsultationDefaultSnap(next)
                }}
                size="sm"
                spacing={0}
                value={[consultationPipPrefs.defaultSnap]}
                variant="outline"
              >
                <ToggleGroupItem value="left-bottom">{zh ? '左下' : 'Bottom left'}</ToggleGroupItem>
                <ToggleGroupItem value="mid-bottom">{zh ? '中下' : 'Bottom center'}</ToggleGroupItem>
                <ToggleGroupItem value="right-bottom">{zh ? '右下' : 'Bottom right'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="consultation-peek-opacity"
              description={zh ? '开启「轻透」后，移开鼠标且失焦时悬浮窗的不透明度；悬停或聚焦自动恢复 100% 清晰。' : 'Opacity of the floating consultation window when Peek is enabled, unfocused, and unhovered.'}
              flashing={flashingAnchor === 'consultation-peek-opacity'}
              label={zh ? '轻透不透明度' : 'Peek Opacity'}
            >
              <div className="flex flex-wrap items-center justify-end gap-3">
                <div
                  aria-hidden="true"
                  className="relative h-9 w-32 overflow-hidden rounded-md border border-border bg-background px-2 py-1 text-[10px] leading-tight text-foreground select-none"
                  data-testid="consultation-peek-preview"
                >
                  <div className="truncate font-medium">{zh ? '现病史：胸闷 3 天' : 'HPI: Chest tightness'}</div>
                  <div className="truncate text-muted-foreground">{zh ? '休息约 2 分钟缓解' : 'Relieved with rest'}</div>
                  <div
                    className="pointer-events-none absolute inset-1 flex items-center justify-center rounded border border-border bg-card text-[10px] font-medium text-card-foreground shadow-xs"
                    style={{ opacity: consultationPipPrefs.peekOpacityPct / 100 }}
                  >
                    {zh ? '悬浮问诊' : 'Consult'}
                  </div>
                </div>
                <div className="flex w-40 items-center gap-2">
                  <Slider
                    data-testid="consultation-peek-opacity-slider"
                    max={CONSULTATION_PEEK_OPACITY_BOUNDS.max}
                    min={CONSULTATION_PEEK_OPACITY_BOUNDS.min}
                    onValueChange={val => {
                      const num = Array.isArray(val) ? val[0] : val
                      if (typeof num === 'number') setConsultationPeekOpacityPct(num)
                    }}
                    step={CONSULTATION_PEEK_OPACITY_BOUNDS.step}
                    thumbLabel={zh ? '轻透不透明度滑块' : 'Peek opacity slider'}
                    value={consultationPipPrefs.peekOpacityPct}
                  />
                  <span
                    className="w-10 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums"
                    data-testid="consultation-peek-opacity-value"
                  >
                    {consultationPipPrefs.peekOpacityPct}%
                  </span>
                </div>
              </div>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          description={zh ? '微调临床助手与全屏聊天的流式阅读质感、思考过程展示、后台运行态指示与纯前端提示音；减弱动效档位下自动收敛为静态展示。' : 'Fine-tune streaming reveal, reasoning display, background status animation, and optional local Web Audio chimes.'}
          title={<h3 className="text-sm font-semibold">{zh ? '助手交互与动效' : 'Assistant UX & Motion'}</h3>}
        >
          <SettingsCard>
            <SettingsRow
              anchor="assistant-stream-reveal"
              description={zh ? '流式输出文字按段落/增量柔和淡入，配合合成器平滑跟底减少跳行感。' : 'Softly fade in newly streamed text segments with compositor-driven smooth follow.'}
              label={zh ? '流式文字渐显' : 'Streaming text reveal'}
            >
              <Switch
                aria-label={zh ? '流式文字渐显' : 'Streaming text reveal'}
                checked={assistantUx.streamReveal}
                onCheckedChange={streamReveal => updateAssistantUxPreferences({ streamReveal })}
              />
            </SettingsRow>

            <SettingsRow
              anchor="assistant-smooth-follow"
              description={zh ? '回复增长时采用合成器位移平滑跟底，用户上滑阅览时立即交出滚动控制权。' : 'Glide viewport with compositor transforms while following bottom; yields immediately on manual scroll.'}
              label={zh ? '流式平滑跟底' : 'Compositor smooth follow'}
            >
              <Switch
                aria-label={zh ? '流式平滑跟底' : 'Compositor smooth follow'}
                checked={assistantUx.smoothFollow}
                onCheckedChange={smoothFollow => updateAssistantUxPreferences({ smoothFollow })}
              />
            </SettingsRow>

            <SettingsRow
              anchor="assistant-message-enter"
              description={zh ? '发送消息进入对话流时的入场过渡效果。' : 'Entrance transition when sending a new user message.'}
              label={zh ? '发送消息动效' : 'Sent message motion'}
            >
              <ToggleGroup
                aria-label={zh ? '发送消息动效' : 'Sent message motion'}
                onValueChange={values => {
                  const next = (values as AssistantMessageEnter[])[0]
                  if (next) updateAssistantUxPreferences({ messageEnter: next })
                }}
                size="sm"
                spacing={0}
                value={[assistantUx.messageEnter]}
                variant="outline"
              >
                <ToggleGroupItem value="grow">{zh ? '弹性长入' : 'Grow'}</ToggleGroupItem>
                <ToggleGroupItem value="flight">{zh ? '飞入' : 'Flight'}</ToggleGroupItem>
                <ToggleGroupItem value="off">{zh ? '关闭' : 'Off'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="assistant-reasoning-display"
              description={zh ? '控制模型深度思考时的默认呈现形式；两行步进窗可在窄临床侧栏中实时追踪最新思路而不挤占正文。' : 'Choose how model reasoning is presented while streaming.'}
              label={zh ? '思考过程展示' : 'Reasoning display'}
            >
              <ToggleGroup
                aria-label={zh ? '思考过程展示' : 'Reasoning display'}
                onValueChange={values => {
                  const next = (values as AssistantReasoningDisplay[])[0]
                  if (next) setReasoningDisplayPreference(next)
                }}
                size="sm"
                spacing={0}
                value={[effectiveReasoningDisplay]}
                variant="outline"
              >
                <ToggleGroupItem value="stepped">{zh ? '两行步进' : 'Stepped'}</ToggleGroupItem>
                <ToggleGroupItem value="continuous">{zh ? '连续展开' : 'Continuous'}</ToggleGroupItem>
                <ToggleGroupItem value="collapsed">{zh ? '默认折叠' : 'Collapsed'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="assistant-ongoing-indicator"
              description={zh ? '侧栏与会话列表中正在运行会话的动态提示样式。' : 'Indicator style for running sessions in the sidebar and session list.'}
              label={zh ? '进行中会话动效' : 'Running session indicator'}
            >
              <ToggleGroup
                aria-label={zh ? '进行中会话动效' : 'Running session indicator'}
                onValueChange={values => {
                  const next = (values as AssistantOngoingIndicator[])[0]
                  if (next) updateAssistantUxPreferences({ ongoingIndicator: next })
                }}
                size="sm"
                spacing={0}
                value={[assistantUx.ongoingIndicator]}
                variant="outline"
              >
                <ToggleGroupItem value="breathe">{zh ? '呼吸点' : 'Breathing dot'}</ToggleGroupItem>
                <ToggleGroupItem value="ring">{zh ? '转圈' : 'Spinning ring'}</ToggleGroupItem>
                <ToggleGroupItem value="shimmer">{zh ? '标题扫光' : 'Title shimmer'}</ToggleGroupItem>
              </ToggleGroup>
            </SettingsRow>

            <SettingsRow
              anchor="assistant-turn-nav"
              description={zh ? '在多轮长对话中显示轮次快速跳转胶囊，点击定位并轻亮落点轮次。' : 'Show quick turn-jump navigator in long multi-turn conversations.'}
              label={zh ? '对话轮次快速导航' : 'Conversation turn navigator'}
            >
              <Switch
                aria-label={zh ? '对话轮次快速导航' : 'Conversation turn navigator'}
                checked={assistantUx.showTurnNav}
                onCheckedChange={showTurnNav => updateAssistantUxPreferences({ showTurnNav })}
              />
            </SettingsRow>

            <SettingsRow
              anchor="assistant-sound-cues"
              description={zh ? '在回复完成或命中高危临床审批等待确认时通过纯前端 Web Audio 轻响提示（默认关闭）。' : 'Play gentle local Web Audio chimes when replies finish or approvals await confirmation.'}
              label={zh ? '柔和提示音' : 'Subtle sound cues'}
            >
              <div className="flex items-center gap-2">
                <ToggleGroup
                  aria-label={zh ? '柔和提示音' : 'Subtle sound cues'}
                  onValueChange={values => {
                    const next = (values as AssistantSoundCueMode[])[0]
                    if (next) updateAssistantUxPreferences({ soundCueMode: next })
                  }}
                  size="sm"
                  spacing={0}
                  value={[assistantUx.soundCueMode]}
                  variant="outline"
                >
                  <ToggleGroupItem value="off">{zh ? '关闭' : 'Off'}</ToggleGroupItem>
                  <ToggleGroupItem value="background">{zh ? '仅后台' : 'Background'}</ToggleGroupItem>
                  <ToggleGroupItem value="always">{zh ? '总是' : 'Always'}</ToggleGroupItem>
                </ToggleGroup>
                <Button
                  aria-label={zh ? '试听完成提示音' : 'Preview completion chime'}
                  onClick={() => previewAssistantSoundCue('complete')}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <Volume2Icon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '试听' : 'Test'}</span>
                </Button>
              </div>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <MedicalSpatialViewerPreferencesSettingsSlot locale={locale} />
      </div>

      {/* Live Preview Floating Pill */}
      {previewThemeObj ? (
        <div
          className="pointer-events-none fixed bottom-5 left-1/2 z-50 inline-flex -translate-x-1/2 items-center gap-2 rounded-full bg-foreground px-3.5 py-1.5 text-xs font-medium text-background shadow-lg"
          role="status"
        >
          <EyeIcon aria-hidden="true" className="size-3.5" />
          <span>
            {zh
              ? `实时试穿预览：${previewThemeObj.name}（点击应用，移开还原）`
              : `Live preview: ${previewThemeObj.enName ?? previewThemeObj.name}`}
          </span>
        </div>
      ) : null}

      {/* Manage Themes Modal (3x2 SVG Gallery with Live Hover Preview) */}
      <Dialog
        onOpenChange={open => {
          setManageOpen(open)
          if (!open) stopThemePreview()
        }}
        open={manageOpen}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{zh ? '主题库与本地管理' : 'Theme Library & Local Themes'}</DialogTitle>
            <DialogDescription>
              {zh
                ? '全部内置主题均为面向临床场景独立调色的原创方案（author: ClinMesh，零第三方商标）；悬停卡片可全页实时试穿。'
                : 'All built-in themes are original clinical palettes (author: ClinMesh). Hover any card for live preview.'}
            </DialogDescription>
          </DialogHeader>
          <div
            className="grid max-h-[62vh] grid-cols-1 gap-3 overflow-y-auto sm:grid-cols-2 md:grid-cols-3"
            onMouseLeave={stopThemePreview}
          >
            {allThemes.map(theme => {
              const active = theme.id === activeTheme.id
              const custom = !isBuiltInThemeId(theme.id)
              return (
                <article
                  className="flex flex-col overflow-hidden rounded-lg border bg-card transition-colors hover:border-info"
                  key={theme.id}
                  onMouseEnter={() => startThemePreview(theme.id)}
                >
                  <ThemePreviewSvg mode={resolvedColorMode} theme={theme} />
                  <div className="flex flex-1 flex-col gap-1.5 p-2.5">
                    <div className="flex items-center gap-1.5">
                      <strong className="truncate text-xs font-semibold">
                        {zh ? theme.name : (theme.enName ?? theme.name)}
                      </strong>
                      {active ? (
                        <Badge variant="secondary">{zh ? '使用中' : 'Active'}</Badge>
                      ) : null}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {theme.author ?? 'Local'}
                    </div>
                    <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                      {resolveLocalizedText(theme.description, locale)}
                    </p>
                    <div className="mt-auto flex items-center justify-end gap-1.5 pt-2">
                      {custom ? (
                        <Button
                          aria-label={zh ? `卸载主题 ${theme.name}` : `Uninstall ${theme.name}`}
                          onClick={() => void uninstallTheme(theme.id)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2Icon aria-hidden="true" className="size-3.5" />
                        </Button>
                      ) : null}
                      <Button
                        onClick={() => {
                          setTheme(theme.id)
                          setFeedback(zh ? `已应用主题：${theme.name}` : `Applied theme: ${theme.enName ?? theme.name}`)
                        }}
                        size="xs"
                        type="button"
                        variant={active ? 'outline' : 'default'}
                      >
                        {active ? (zh ? '当前使用' : 'Active') : (zh ? '应用主题' : 'Apply')}
                      </Button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        </DialogContent>
      </Dialog>

      {/* Import Theme Confirmation / Validation Report Dialog */}
      <Dialog onOpenChange={open => { if (!open) setImportReport(null) }} open={importReport !== null}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {importReport?.ok && importReport.theme
                ? (zh ? `安装自定义主题「${importReport.theme.name}」` : `Install "${importReport.theme.name}"`)
                : (zh ? '主题包校验未通过' : 'Theme Validation Failed')}
            </DialogTitle>
            <DialogDescription>
              {zh
                ? '自定义主题仅保存于本机浏览器 IndexedDB，无法执行脚本或覆盖临床安全护栏。'
                : 'Custom themes are stored locally in IndexedDB and cannot run scripts or override clinical guardrails.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 text-xs">
            {importReport?.ok && importReport.theme ? (
              <div className="rounded-md border bg-muted/50 p-3">
                <div className="font-medium text-foreground">
                  {importReport.theme.name} ({importReport.theme.id})
                </div>
                <div className="mt-1 text-muted-foreground">
                  {zh ? '作者' : 'Author'}: {importReport.theme.author ?? 'Local'} · v{importReport.theme.version ?? '1.0.0'}
                </div>
                <div className="mt-2 font-medium text-success">
                  {zh ? '✓ CSS 净化通过 · ✓ 采血管与确认门禁未越权 · ✓ WCAG AA 对比度达标' : '✓ CSS sanitized · ✓ Clinical guardrails intact · ✓ WCAG AA passed'}
                </div>
              </div>
            ) : (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? '发现以下安全或可读性问题' : 'Validation errors'}</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-4">
                    {(importReport?.issues ?? []).map((issue, idx) => (
                      <li key={idx}>{issue.message}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
          </div>
          <DialogFooter>
            <Button onClick={() => setImportReport(null)} size="sm" type="button" variant="outline">
              {zh ? '关闭' : 'Close'}
            </Button>
            {importReport?.ok ? (
              <Button onClick={() => void handleConfirmInstall()} size="sm" type="button">
                {zh ? '安装并启用' : 'Install & Apply'}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ThemeOptionRow({
  option,
  value,
  locale,
  resolvedColorMode,
  onChange,
}: {
  option: ThemeOption
  value: unknown
  locale: WorkspaceLocale
  resolvedColorMode: ResolvedColorMode
  onChange: (next: ThemeOptionValue) => void
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const label = resolveLocalizedText(option.label, locale)
  const desc = resolveLocalizedText(option.description, locale)

  if (option.type === 'heading') {
    return (
      <div className="border-b border-border/60 bg-muted/30 px-4 py-2.5 first:rounded-t-lg">
        <div className="text-xs font-semibold text-foreground">{label}</div>
        {desc ? (
          <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{desc}</div>
        ) : null}
      </div>
    )
  }

  if (option.type === 'toggle') {
    const checked = typeof value === 'boolean' ? value : option.default
    return (
      <SettingsRow description={desc || undefined} label={label}>
        <Switch aria-label={label} checked={checked} onCheckedChange={onChange} />
      </SettingsRow>
    )
  }

  if (option.type === 'select' || option.type === 'variable-select') {
    const selected = typeof value === 'string' ? value : option.default
    const allSwatches = option.type === 'select' && option.choices.every(c => typeof c.swatch === 'string')
    return (
      <SettingsRow description={desc || undefined} label={label}>
        {allSwatches ? (
          <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label={label}>
            {option.choices.map(choice => {
              const choiceLabel = resolveLocalizedText(choice.label, locale)
              const active = selected === choice.value
              return (
                <Button
                  aria-checked={active}
                  aria-label={choiceLabel}
                  className={active ? 'size-6 rounded-full p-0 ring-2 ring-foreground ring-offset-2' : 'size-6 rounded-full p-0'}
                  key={choice.value}
                  onClick={() => onChange(choice.value)}
                  role="radio"
                  size="icon-xs"
                  style={{ backgroundColor: choice.swatch }}
                  title={choiceLabel}
                  type="button"
                  variant="outline"
                />
              )
            })}
          </div>
        ) : (
          <ToggleGroup
            aria-label={label}
            onValueChange={values => {
              const next = values[0]
              if (next !== undefined) onChange(next)
            }}
            size="sm"
            spacing={0}
            value={[selected]}
            variant="outline"
          >
            {option.choices.map(choice => (
              <ToggleGroupItem key={choice.value} value={choice.value}>
                {resolveLocalizedText(choice.label, locale)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
      </SettingsRow>
    )
  }

  if (option.type === 'color') {
    const obj = (typeof value === 'object' && value !== null ? value : {}) as {
      light?: unknown
      dark?: unknown
    }
    const lightHex = typeof obj.light === 'string' ? obj.light : option.default.light
    const darkHex = typeof obj.dark === 'string' ? obj.dark : option.default.dark
    const currentHex = resolvedColorMode === 'dark' ? darkHex : lightHex

    return (
      <SettingsRow description={desc || undefined} label={label}>
        <div className="flex items-center gap-2">
          <Popover>
            <PopoverTrigger
              render={(
                <Button
                  aria-label={zh
                    ? `${label}（当前${resolvedColorMode === 'dark' ? '深色' : '浅色'}：${currentHex}）`
                    : `${label} (${resolvedColorMode}: ${currentHex})`}
                  className="h-8 gap-2 px-2.5 font-mono text-xs"
                  size="sm"
                  type="button"
                  variant="outline"
                />
              )}
            >
              <span
                aria-hidden="true"
                className="size-4 shrink-0 rounded-full border border-border"
                style={{ backgroundColor: currentHex }}
              />
              <span className="tabular-nums">{currentHex}</span>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-auto p-2" sideOffset={6}>
              <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] text-muted-foreground">
                <span>{zh ? `正在调节${resolvedColorMode === 'dark' ? '深色' : '浅色'}模式色值` : `Editing ${resolvedColorMode} mode seed`}</span>
              </div>
              <ClinicalColorPicker
                onValueChange={hex => {
                  onChange({
                    light: resolvedColorMode === 'light' ? hex : lightHex,
                    dark: resolvedColorMode === 'dark' ? hex : darkHex,
                  })
                }}
                value={currentHex}
              />
            </PopoverContent>
          </Popover>
        </div>
      </SettingsRow>
    )
  }

  if (option.type === 'slider' || option.type === 'number') {
    const num = typeof value === 'number' && Number.isFinite(value) ? value : option.default
    const min = option.min ?? 0
    const max = option.max ?? 100
    const step = option.step ?? 1
    return (
      <SettingsRow description={desc || undefined} label={label}>
        <div className="flex w-44 items-center gap-2.5">
          <Slider
            aria-label={label}
            className="flex-1"
            max={max}
            min={min}
            onValueChange={next => {
              const picked = Array.isArray(next) ? next[0] : next
              if (typeof picked === 'number' && Number.isFinite(picked)) onChange(picked)
            }}
            step={step}
            value={[num]}
          />
          <span className="w-11 text-right font-mono text-xs text-muted-foreground tabular-nums">
            {num}{option.unit ?? ''}
          </span>
        </div>
      </SettingsRow>
    )
  }

  if (option.type === 'text' || option.type === 'font') {
    const strVal = typeof value === 'string' ? value : option.default
    return (
      <SettingsRow description={desc || undefined} label={label}>
        <Input
          aria-label={label}
          className="h-8 w-48 text-xs"
          onChange={e => onChange(e.target.value)}
          value={strVal}
        />
      </SettingsRow>
    )
  }

  return null
}
