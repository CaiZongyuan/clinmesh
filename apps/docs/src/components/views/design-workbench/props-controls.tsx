import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Slider } from '@clinmesh/ui/components/slider'
import { Switch } from '@clinmesh/ui/components/switch'
import type { UiComponentInventoryItem } from '../../../../scripts/extractors/extract-design-system.ts'
import {
  CLINICAL_SUITE_SLUG,
  SYNTHETIC_TIMELINE_EVENTS,
  type CompletionPreset,
  type GatePreset,
} from './fixtures.ts'
import type { WorkbenchPropsState } from './workbench-state.ts'

export type UpdateWorkbenchProp = <K extends keyof WorkbenchPropsState>(
  key: K,
  value: WorkbenchPropsState[K],
) => void

function GatePresetButtons({
  value,
  onChange,
}: {
  readonly value: GatePreset
  readonly onChange: (next: GatePreset) => void
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <Button
        onClick={() => { onChange('unsigned-and-unconfirmed') }}
        size="xs"
        type="button"
        variant={value === 'unsigned-and-unconfirmed' ? 'default' : 'outline'}
      >
        未签病历 + 未确诊断（阻断）
      </Button>
      <Button
        onClick={() => { onChange('signed-only') }}
        size="xs"
        type="button"
        variant={value === 'signed-only' ? 'default' : 'outline'}
      >
        已签病历 · 缺主诊断（阻断）
      </Button>
      <Button
        onClick={() => { onChange('ready') }}
        size="xs"
        type="button"
        variant={value === 'ready' ? 'default' : 'outline'}
      >
        门禁已满足（放行）
      </Button>
    </div>
  )
}

function CompletionPresetButtons({
  value,
  onChange,
}: {
  readonly value: CompletionPreset
  readonly onChange: (next: CompletionPreset) => void
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <Button
        onClick={() => { onChange('blocked') }}
        size="xs"
        type="button"
        variant={value === 'blocked' ? 'default' : 'outline'}
      >
        部分未完（缺报告已阅 &amp; 用药结论）
      </Button>
      <Button
        onClick={() => { onChange('empty-draft') }}
        size="xs"
        type="button"
        variant={value === 'empty-draft' ? 'default' : 'outline'}
      >
        初诊草稿态（多项未完）
      </Button>
      <Button
        onClick={() => { onChange('ready') }}
        size="xs"
        type="button"
        variant={value === 'ready' ? 'default' : 'outline'}
      >
        全部七项通过（可完诊）
      </Button>
    </div>
  )
}

export function WorkbenchPropsControls({
  selectedSlug,
  selectedEntry,
  propsState,
  updateProp,
}: {
  readonly selectedSlug: string
  readonly selectedEntry: UiComponentInventoryItem | null
  readonly propsState: WorkbenchPropsState
  readonly updateProp: UpdateWorkbenchProp
}): React.JSX.Element {
  if (selectedSlug === CLINICAL_SUITE_SLUG || selectedEntry === null) {
    return (
      <div className="space-y-4 text-xs">
        <div className="space-y-1.5">
          <span className="font-medium text-foreground">1. 开单前置门禁状态</span>
          <GatePresetButtons
            onChange={next => { updateProp('gatePreset', next) }}
            value={propsState.gatePreset}
          />
        </div>

        <label className="flex cursor-pointer items-center justify-between">
          <span>显示 PatientVitals 体征条</span>
          <Switch
            aria-label="显示 PatientVitals 体征条"
            checked={propsState.showVitals}
            onCheckedChange={v => { updateProp('showVitals', v) }}
          />
        </label>

        <div className="space-y-1.5 border-t border-border pt-3">
          <span className="font-medium text-foreground">2. 七项完诊检查单合成态</span>
          <CompletionPresetButtons
            onChange={next => { updateProp('completionPreset', next) }}
            value={propsState.completionPreset}
          />
        </div>
      </div>
    )
  }

  switch (selectedEntry.slug) {
    case 'button':
      return (
        <div className="space-y-3.5 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">variant 变体</span>
            <div className="flex flex-wrap gap-1">
              {(['default', 'secondary', 'outline', 'ghost', 'destructive', 'link'] as const).map(v => (
                <Button
                  key={v}
                  onClick={() => { updateProp('btnVariant', v) }}
                  size="xs"
                  type="button"
                  variant={propsState.btnVariant === v ? 'default' : 'outline'}
                >
                  {v}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">size 高度档位</span>
            <SegmentedControl
              aria-label="按钮尺寸档位"
              onValueChange={v => {
                if (v === 'xs' || v === 'sm' || v === 'default' || v === 'lg') updateProp('btnSize', v)
              }}
              value={propsState.btnSize}
            >
              <SegmentedControlItem value="xs">xs</SegmentedControlItem>
              <SegmentedControlItem value="sm">sm</SegmentedControlItem>
              <SegmentedControlItem value="default">default</SegmentedControlItem>
              <SegmentedControlItem value="lg">lg</SegmentedControlItem>
            </SegmentedControl>
          </div>
          <div className="space-y-1">
            <span className="font-medium text-foreground">按钮文案</span>
            <Input
              aria-label="按钮文案"
              className="h-7 text-xs"
              onChange={e => { updateProp('btnLabel', e.currentTarget.value) }}
              value={propsState.btnLabel}
            />
          </div>
          <label className="flex cursor-pointer items-center justify-between">
            <span>显示前置 Lucide 图标</span>
            <Switch aria-label="显示前置 Lucide 图标" checked={propsState.btnWithIcon} onCheckedChange={v => { updateProp('btnWithIcon', v) }} />
          </label>
          <label className="flex cursor-pointer items-center justify-between">
            <span>disabled（不可点击）</span>
            <Switch aria-label="disabled 不可点击" checked={propsState.btnDisabled} onCheckedChange={v => { updateProp('btnDisabled', v) }} />
          </label>
          <label className="flex cursor-pointer items-center justify-between">
            <span>提交中防重入（Spinner）</span>
            <Switch aria-label="提交中防重入 Spinner" checked={propsState.btnLoading} onCheckedChange={v => { updateProp('btnLoading', v) }} />
          </label>
          <label className="flex cursor-pointer items-center justify-between">
            <span className="font-mono text-destructive">data-agent-confirm</span>
            <Switch aria-label="切换 data-agent-confirm 确认护栏" checked={propsState.btnAgentConfirm} onCheckedChange={v => { updateProp('btnAgentConfirm', v) }} />
          </label>
        </div>
      )

    case 'badge':
      return (
        <div className="space-y-3.5 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">variant 语义态</span>
            <div className="flex flex-wrap gap-1">
              {(['default', 'secondary', 'success', 'warning', 'info', 'destructive', 'outline', 'ghost'] as const).map(v => (
                <Button
                  key={v}
                  onClick={() => { updateProp('badgeVariant', v) }}
                  size="xs"
                  type="button"
                  variant={propsState.badgeVariant === v ? 'default' : 'outline'}
                >
                  {v}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <span className="font-medium text-foreground">标签文案</span>
            <Input
              aria-label="徽章标签文案"
              className="h-7 text-xs"
              onChange={e => { updateProp('badgeText', e.currentTarget.value) }}
              value={propsState.badgeText}
            />
          </div>
        </div>
      )

    case 'alert':
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">variant</span>
            <SegmentedControl
              aria-label="Alert 语义变体"
              onValueChange={v => {
                if (v === 'default' || v === 'destructive') updateProp('alertVariant', v)
              }}
              value={propsState.alertVariant}
            >
              <SegmentedControlItem value="default">default</SegmentedControlItem>
              <SegmentedControlItem value="destructive">destructive</SegmentedControlItem>
            </SegmentedControl>
          </div>
          <div className="space-y-1">
            <span className="font-medium text-foreground">标题</span>
            <Input aria-label="警示标题" className="h-7 text-xs" onChange={e => { updateProp('alertTitle', e.currentTarget.value) }} value={propsState.alertTitle} />
          </div>
          <div className="space-y-1">
            <span className="font-medium text-foreground">说明正文</span>
            <Input aria-label="警示说明正文" className="h-7 text-xs" onChange={e => { updateProp('alertDesc', e.currentTarget.value) }} value={propsState.alertDesc} />
          </div>
          <label className="flex cursor-pointer items-center justify-between">
            <span>显示警示图标</span>
            <Switch aria-label="显示警示图标" checked={propsState.alertIcon} onCheckedChange={v => { updateProp('alertIcon', v) }} />
          </label>
          <label className="flex cursor-pointer items-center justify-between">
            <span>显示右上角 AlertAction</span>
            <Switch aria-label="显示右上角 AlertAction" checked={propsState.alertAction} onCheckedChange={v => { updateProp('alertAction', v) }} />
          </label>
        </div>
      )

    case 'tabs':
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">TabsList variant</span>
            <SegmentedControl
              aria-label="Tabs 样式变体"
              onValueChange={v => { if (v === 'default' || v === 'line') updateProp('tabsVariant', v) }}
              value={propsState.tabsVariant}
            >
              <SegmentedControlItem value="default">default 滑块</SegmentedControlItem>
              <SegmentedControlItem value="line">line 底线</SegmentedControlItem>
            </SegmentedControl>
          </div>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">orientation</span>
            <SegmentedControl
              aria-label="Tabs 排列方向"
              onValueChange={v => { if (v === 'horizontal' || v === 'vertical') updateProp('tabsOrientation', v) }}
              value={propsState.tabsOrientation}
            >
              <SegmentedControlItem value="horizontal">horizontal</SegmentedControlItem>
              <SegmentedControlItem value="vertical">vertical</SegmentedControlItem>
            </SegmentedControl>
          </div>
        </div>
      )

    case 'switch':
      return (
        <div className="space-y-3 text-xs">
          <label className="flex cursor-pointer items-center justify-between">
            <span>checked 选中态</span>
            <Switch aria-label="Switch 选中态" checked={propsState.swChecked} onCheckedChange={v => { updateProp('swChecked', v) }} />
          </label>
          <label className="flex cursor-pointer items-center justify-between">
            <span>disabled 禁用态</span>
            <Switch aria-label="Switch 禁用态" checked={propsState.swDisabled} onCheckedChange={v => { updateProp('swDisabled', v) }} />
          </label>
          <div className="space-y-1">
            <span className="font-medium text-foreground">标签文案</span>
            <Input aria-label="开关标签文案" className="h-7 text-xs" onChange={e => { updateProp('swLabel', e.currentTarget.value) }} value={propsState.swLabel} />
          </div>
        </div>
      )

    case 'slider':
      return (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <span>当前数值</span>
            <span className="font-mono text-info">{propsState.slValue}px</span>
          </div>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">step 步长</span>
            <SegmentedControl
              aria-label="滑块步长"
              onValueChange={v => { if (v === '1' || v === '2') updateProp('slStep', Number(v)) }}
              value={String(propsState.slStep)}
            >
              <SegmentedControlItem value="1">1px</SegmentedControlItem>
              <SegmentedControlItem value="2">2px</SegmentedControlItem>
            </SegmentedControl>
          </div>
          <label className="flex cursor-pointer items-center justify-between">
            <span>disabled 禁用</span>
            <Switch aria-label="Slider 禁用态" checked={propsState.slDisabled} onCheckedChange={v => { updateProp('slDisabled', v) }} />
          </label>
        </div>
      )

    case 'timeline':
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">orientation 方向</span>
            <SegmentedControl
              aria-label="Timeline 方向"
              onValueChange={v => { if (v === 'horizontal' || v === 'vertical') updateProp('tlOrientation', v) }}
              value={propsState.tlOrientation}
            >
              <SegmentedControlItem value="horizontal">水平 horizontal</SegmentedControlItem>
              <SegmentedControlItem value="vertical">纵向 vertical</SegmentedControlItem>
            </SegmentedControl>
          </div>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">激活节点</span>
            <div className="flex flex-wrap gap-1">
              {SYNTHETIC_TIMELINE_EVENTS.map(ev => (
                <Button
                  key={ev.id}
                  onClick={() => { updateProp('tlSelected', ev.id) }}
                  size="xs"
                  type="button"
                  variant={propsState.tlSelected === ev.id ? 'default' : 'outline'}
                >
                  {ev.title}
                </Button>
              ))}
            </div>
          </div>
        </div>
      )

    case 'waterfall':
      return (
        <div className="space-y-3 text-xs">
          <label className="flex cursor-pointer items-center justify-between">
            <span>展开 build_clinical_context 子阶段</span>
            <Switch aria-label="展开 build_clinical_context 子阶段" checked={propsState.wfExpandContext} onCheckedChange={v => { updateProp('wfExpandContext', v) }} />
          </label>
          <div className="rounded-md bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
            当前选中 Span：<strong className="text-foreground">{propsState.wfSelected}</strong>
          </div>
        </div>
      )

    case 'hold-button':
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">variant</span>
            <div className="flex flex-wrap gap-1">
              {(['outline', 'destructive', 'default', 'ghost'] as const).map(v => (
                <Button
                  key={v}
                  onClick={() => { updateProp('hbVariant', v) }}
                  size="xs"
                  type="button"
                  variant={propsState.hbVariant === v ? 'default' : 'outline'}
                >
                  {v}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">durationMs（蓄力时长：{propsState.hbDuration}ms）</span>
            <Slider
              max={1500}
              min={300}
              onValueChange={v => { updateProp('hbDuration', Array.isArray(v) ? (v[0] ?? 650) : v) }}
              step={50}
              thumbLabel="蓄力时长"
              value={propsState.hbDuration}
            />
          </div>
          <div className="space-y-1">
            <span className="font-medium text-foreground">文案</span>
            <Input aria-label="长按按钮文案" className="h-7 text-xs" onChange={e => { updateProp('hbLabel', e.currentTarget.value) }} value={propsState.hbLabel} />
          </div>
          <label className="flex cursor-pointer items-center justify-between">
            <span>disabled</span>
            <Switch aria-label="HoldButton 禁用态" checked={propsState.hbDisabled} onCheckedChange={v => { updateProp('hbDisabled', v) }} />
          </label>
        </div>
      )

    case 'meter':
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">tone 语义色</span>
            <div className="flex flex-wrap gap-1">
              {(['info', 'success', 'warning', 'destructive'] as const).map(t => (
                <Button
                  key={t}
                  onClick={() => { updateProp('meterTone', t) }}
                  size="xs"
                  type="button"
                  variant={propsState.meterTone === t ? 'default' : 'outline'}
                >
                  {t}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">占用值：{propsState.meterValue}%</span>
            <Slider
              max={100}
              min={0}
              onValueChange={v => { updateProp('meterValue', Array.isArray(v) ? (v[0] ?? 50) : v) }}
              step={2}
              thumbLabel="计量值"
              value={propsState.meterValue}
            />
          </div>
          <div className="space-y-1">
            <span className="font-medium text-foreground">指标标题</span>
            <Input aria-label="Meter 指标标题" className="h-7 text-xs" onChange={e => { updateProp('meterLabel', e.currentTarget.value) }} value={propsState.meterLabel} />
          </div>
        </div>
      )

    case 'alert-dialog':
      return (
        <div className="space-y-3 text-xs">
          <label className="flex cursor-pointer items-center justify-between">
            <span>pending 写入锁（拦截 Esc/取消）</span>
            <Switch aria-label="AlertDialog pending 写入锁" checked={propsState.adPending} onCheckedChange={v => { updateProp('adPending', v) }} />
          </label>
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">Dialog size</span>
            <SegmentedControl
              aria-label="AlertDialog 尺寸"
              onValueChange={v => { if (v === 'default' || v === 'sm') updateProp('adSize', v) }}
              value={propsState.adSize}
            >
              <SegmentedControlItem value="default">default</SegmentedControlItem>
              <SegmentedControlItem value="sm">sm</SegmentedControlItem>
            </SegmentedControl>
          </div>
        </div>
      )

    case 'patient-banner':
    case 'outpatient-order-gate':
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="font-medium text-foreground">临床前置门禁状态</span>
            <GatePresetButtons
              onChange={next => { updateProp('gatePreset', next) }}
              value={propsState.gatePreset}
            />
          </div>
          {selectedEntry.slug === 'patient-banner' ? (
            <label className="flex cursor-pointer items-center justify-between">
              <span>附带 PatientVitals 体征条</span>
              <Switch
                aria-label="附带 PatientVitals 体征条"
                checked={propsState.showVitals}
                onCheckedChange={v => { updateProp('showVitals', v) }}
              />
            </label>
          ) : null}
        </div>
      )

    case 'encounter-completion-checklist':
      return (
        <div className="space-y-2 text-xs">
          <span className="font-medium text-foreground">完诊检查单合成态</span>
          <CompletionPresetButtons
            onChange={next => { updateProp('completionPreset', next) }}
            value={propsState.completionPreset}
          />
        </div>
      )

    default:
      return (
        <div className="space-y-2 text-xs text-muted-foreground">
          <p>
            该组件已从源码实时扫描收录（共 {selectedEntry.lineCount} 行，导出 {selectedEntry.exports.length} 个符号）。
          </p>
          {selectedEntry.uiSdkPrimitive !== undefined ? (
            <p>
              底层原语：<code className="font-mono text-foreground">{selectedEntry.uiSdkPrimitive}</code>
            </p>
          ) : null}
          <p>
            点击左侧带蓝色圆点的核心组件（如 Button / Badge / Alert / Tabs / Switch / Slider / Timeline / Waterfall / PatientBanner 等）或顶部「门诊临床组合」可进入完整 Props 实时调参台。
          </p>
        </div>
      )
  }
}
