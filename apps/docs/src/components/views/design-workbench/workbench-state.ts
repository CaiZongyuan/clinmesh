import type {
  UiComponentCategory,
  UiComponentInventoryItem,
} from '../../../../scripts/extractors/extract-design-system.ts'
import {
  CLINICAL_SUITE_SLUG,
  type CompletionPreset,
  type GatePreset,
} from './fixtures.ts'

export type CanvasBg = 'light' | 'dark' | 'card'
export type ViewportPreset = 'full' | 'tablet' | 'mobile'
export type FontScalePreset = 'standard' | 'larger' | 'large'

export const CATEGORY_ORDER: readonly { readonly id: UiComponentCategory; readonly label: string }[] = [
  { id: 'clinical', label: '临床业务组件' },
  { id: 'actions', label: '基础操作' },
  { id: 'forms', label: '表单与输入' },
  { id: 'feedback', label: '反馈与浮层' },
  { id: 'navigation', label: '导航与布局' },
  { id: 'data', label: '数据与时间线' },
]

export const QUICK_SWITCH_PILLS: readonly { readonly slug: string; readonly label: string }[] = [
  { slug: CLINICAL_SUITE_SLUG, label: '门诊临床组合（3 项）' },
  { slug: 'patient-banner', label: 'PatientBanner' },
  { slug: 'outpatient-order-gate', label: 'OutpatientOrderGateGuidance' },
  { slug: 'encounter-completion-checklist', label: 'EncounterCompletionChecklist' },
  { slug: 'button', label: 'Button' },
  { slug: 'badge', label: 'Badge' },
  { slug: 'alert', label: 'Alert' },
  { slug: 'tabs', label: 'Tabs' },
  { slug: 'timeline', label: 'Timeline' },
  { slug: 'waterfall', label: 'Waterfall' },
]

export interface WorkbenchPropsState {
  // Button
  readonly btnVariant: 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive' | 'link'
  readonly btnSize: 'xs' | 'sm' | 'default' | 'lg'
  readonly btnLabel: string
  readonly btnDisabled: boolean
  readonly btnLoading: boolean
  readonly btnWithIcon: boolean
  readonly btnAgentConfirm: boolean
  // Badge
  readonly badgeVariant: 'default' | 'secondary' | 'success' | 'warning' | 'info' | 'destructive' | 'outline' | 'ghost'
  readonly badgeText: string
  // Alert
  readonly alertVariant: 'default' | 'destructive'
  readonly alertTitle: string
  readonly alertDesc: string
  readonly alertIcon: boolean
  readonly alertAction: boolean
  // Tabs
  readonly tabsVariant: 'default' | 'line'
  readonly tabsOrientation: 'horizontal' | 'vertical'
  // Switch
  readonly swChecked: boolean
  readonly swDisabled: boolean
  readonly swLabel: string
  // Slider
  readonly slValue: number
  readonly slStep: number
  readonly slDisabled: boolean
  // Timeline
  readonly tlOrientation: 'horizontal' | 'vertical'
  readonly tlSelected: string
  // Waterfall
  readonly wfExpandContext: boolean
  readonly wfSelected: string
  // HoldButton
  readonly hbVariant: 'outline' | 'ghost' | 'destructive' | 'default'
  readonly hbSize: 'xs' | 'sm' | 'default'
  readonly hbDuration: number
  readonly hbDisabled: boolean
  readonly hbLabel: string
  // Meter
  readonly meterValue: number
  readonly meterTone: 'info' | 'success' | 'warning' | 'destructive'
  readonly meterLabel: string
  // AlertDialog
  readonly adPending: boolean
  readonly adSize: 'default' | 'sm'
  // Clinical components
  readonly gatePreset: GatePreset
  readonly showVitals: boolean
  readonly completionPreset: CompletionPreset
}

export const DEFAULT_PROPS_STATE: WorkbenchPropsState = {
  btnVariant: 'default',
  btnSize: 'default',
  btnLabel: '确认签署病历',
  btnDisabled: false,
  btnLoading: false,
  btnWithIcon: true,
  btnAgentConfirm: true,
  badgeVariant: 'info',
  badgeText: 'Agent 协作中',
  alertVariant: 'destructive',
  alertTitle: '青霉素药物过敏风险',
  alertDesc: '患者既往存在青霉素皮疹史，签发 β-内酰胺类抗菌药前请核对替代方案。',
  alertIcon: true,
  alertAction: true,
  tabsVariant: 'line',
  tabsOrientation: 'horizontal',
  swChecked: true,
  swDisabled: false,
  swLabel: '启用临床助手存在感边缘流光',
  slValue: 14,
  slStep: 1,
  slDisabled: false,
  tlOrientation: 'horizontal',
  tlSelected: 't3',
  wfExpandContext: true,
  wfSelected: 'reasoning',
  hbVariant: 'destructive',
  hbSize: 'sm',
  hbDuration: 650,
  hbDisabled: false,
  hbLabel: '长按重置演示病例',
  meterValue: 74,
  meterTone: 'warning',
  meterLabel: '病区床位占用率',
  adPending: false,
  adSize: 'default',
  gatePreset: 'unsigned-and-unconfirmed',
  showVitals: true,
  completionPreset: 'blocked',
}

export function resolveComponentSelection(
  components: readonly UiComponentInventoryItem[],
  rawParam: string | null,
): string {
  if (rawParam === null || rawParam.trim() === '') return CLINICAL_SUITE_SLUG
  const needle = rawParam.trim().toLowerCase()
  if (needle === CLINICAL_SUITE_SLUG || needle === 'clinical-suite') {
    return CLINICAL_SUITE_SLUG
  }
  const matched = components.find(
    item =>
      item.slug.toLowerCase() === needle
      || item.displayName.toLowerCase() === needle
      || item.exports.some(sym => sym.toLowerCase() === needle),
  )
  return matched?.slug ?? CLINICAL_SUITE_SLUG
}

export function generateJsxSnippet(
  selectedSlug: string,
  entry: UiComponentInventoryItem | null,
  s: WorkbenchPropsState,
): string {
  if (selectedSlug === CLINICAL_SUITE_SLUG || entry === null) {
    return [
      `import { PatientBanner${s.showVitals ? ', PatientVitals' : ''} } from '@clinmesh/web/outpatient-patient-summary'`,
      `import { OutpatientOrderGateGuidance, resolveOutpatientOrderPrerequisiteGate } from '@clinmesh/web/outpatient-order-gate'`,
      `import { EncounterCompletionChecklist } from '@clinmesh/web/outpatient-completion-checklist'`,
      '',
      `// 合成临床状态：gatePreset="${s.gatePreset}" · completionPreset="${s.completionPreset}"`,
      `const gate = resolveOutpatientOrderPrerequisiteGate(detail, onNavigate)`,
      '',
      `<PatientBanner detail={detail} messages={messages} statusText="${s.gatePreset === 'ready' ? '接诊中 · 已签署首版病历并确认主诊断' : '接诊中 · 待完成病历签署与主诊断确认'}" />`,
      ...(s.showVitals ? ['<PatientVitals detail={detail} messages={messages} />'] : []),
      '{gate.blocked ? <OutpatientOrderGateGuidance gate={gate} locale="zh-CN" /> : <OrderForm />}',
      '<EncounterCompletionChecklist completion={completionPreview} locale="zh-CN" messages={messages} onNavigate={onNavigate} />',
    ].join('\n')
  }

  switch (entry.slug) {
    case 'button': {
      const attrs: string[] = []
      if (s.btnVariant !== 'default') attrs.push(`variant="${s.btnVariant}"`)
      if (s.btnSize !== 'default') attrs.push(`size="${s.btnSize}"`)
      if (s.btnDisabled || s.btnLoading) attrs.push('disabled')
      if (s.btnAgentConfirm) attrs.push(`data-agent-confirm="${s.btnLabel}"`)
      attrs.push('type="button"')
      const inner = s.btnLoading
        ? `\n  <Spinner aria-hidden="true" data-icon="inline-start" />\n  正在提交…\n`
        : s.btnWithIcon
          ? `\n  <CheckIcon data-icon="inline-start" />\n  ${s.btnLabel}\n`
          : s.btnLabel
      return `import { Button } from '@clinmesh/ui/components/button'${s.btnLoading ? "\nimport { Spinner } from '@clinmesh/ui/components/spinner'" : ''}\n\n<Button ${attrs.join(' ')}>${inner}</Button>`
    }
    case 'badge':
      return `import { Badge } from '@clinmesh/ui/components/badge'\n\n<Badge${s.badgeVariant !== 'default' ? ` variant="${s.badgeVariant}"` : ''}>${s.badgeText}</Badge>`
    case 'alert':
      return `import { Alert, AlertTitle, AlertDescription${s.alertAction ? ', AlertAction' : ''} } from '@clinmesh/ui/components/alert'\n\n<Alert${s.alertVariant !== 'default' ? ` variant="${s.alertVariant}"` : ''}>${s.alertIcon ? '\n  <CircleAlertIcon aria-hidden="true" />' : ''}\n  <AlertTitle>${s.alertTitle}</AlertTitle>\n  <AlertDescription>${s.alertDesc}</AlertDescription>${s.alertAction ? '\n  <AlertAction><Button size="xs" variant="outline">查看详情</Button></AlertAction>' : ''}\n</Alert>`
    case 'tabs':
      return `import { Tabs, TabsList, TabsTrigger, TabsContent } from '@clinmesh/ui/components/tabs'\n\n<Tabs defaultValue="record"${s.tabsOrientation === 'vertical' ? ' orientation="vertical"' : ''}>\n  <TabsList${s.tabsVariant === 'line' ? ' variant="line"' : ''}>\n    <TabsTrigger value="record">病历记录</TabsTrigger>\n    <TabsTrigger value="diagnosis">诊断</TabsTrigger>\n    <TabsTrigger value="rx">处方</TabsTrigger>\n  </TabsList>\n  <TabsContent value="record">12 字段结构化病历</TabsContent>\n</Tabs>`
    case 'switch':
      return `import { Switch } from '@clinmesh/ui/components/switch'\n\n<label className="flex items-center gap-2 text-sm">\n  <Switch checked={${s.swChecked}}${s.swDisabled ? ' disabled' : ''} onCheckedChange={setChecked} />\n  <span>${s.swLabel}</span>\n</label>`
    case 'slider':
      return `import { Slider } from '@clinmesh/ui/components/slider'\n\n<Slider\n  value={${s.slValue}}\n  min={12}\n  max={20}\n  step={${s.slStep}}${s.slDisabled ? '\n  disabled' : ''}\n  thumbLabel="临床字号预览"\n  onValueChange={setValue}\n/>`
    case 'timeline':
      return `import { Timeline, TimelineItem, TimelineMarker, TimelineConnector, TimelineTitle, TimelineTime } from '@clinmesh/ui/components/timeline'\n\n<Timeline orientation="${s.tlOrientation}" aria-label="患者就诊轨迹">\n  <TimelineItem value="${s.tlSelected}" status="current">\n    <TimelineMarker />\n    <TimelineConnector />\n    <TimelineTitle>确认主诊断</TimelineTitle>\n    <TimelineTime>09:24</TimelineTime>\n  </TimelineItem>\n</Timeline>`
    case 'waterfall':
      return `import { Waterfall, WaterfallHeaderRow, WaterfallRow, WaterfallBar, visibleWaterfallRows } from '@clinmesh/ui/components/waterfall'\n\n<Waterfall\n  items={spans}\n  expanded={${s.wfExpandContext ? "['context']" : '[]'}}\n  value="${s.wfSelected}"\n  onExpandedChange={setExpanded}\n  onValueChange={setSelected}\n>...</Waterfall>`
    case 'hold-button':
      return `import { HoldButton } from '@clinmesh/ui/components/hold-button'\n\n<HoldButton\n  label="${s.hbLabel}"\n  holdingLabel="继续按住确认…"\n  durationMs={${s.hbDuration}}\n  variant="${s.hbVariant}"\n  size="${s.hbSize}"${s.hbDisabled ? '\n  disabled' : ''}\n  onConfirmed={handleReset}\n/>`
    case 'meter':
      return `import { Meter } from '@clinmesh/ui/components/meter'\n\n<Meter\n  label="${s.meterLabel}"\n  value={${s.meterValue}}\n  min={0}\n  max={100}\n  tone="${s.meterTone}"\n  unitText="%"\n/>`
    case 'alert-dialog':
      return `import { AlertDialog, AlertDialogTrigger, AlertDialogContent, AlertDialogAction, AlertDialogCancel } from '@clinmesh/ui/components/alert-dialog'\n\n// 共享规则：写操作弹窗必须显式传入 pending，等待期间拦截 Esc/遮罩/取消\n<AlertDialog pending={${s.adPending}}>\n  <AlertDialogTrigger render={<Button variant="destructive" />}>撤回处方</AlertDialogTrigger>\n  <AlertDialogContent size="${s.adSize}">\n    ...\n    <AlertDialogAction data-agent-confirm="确认撤回处方" variant="destructive">确认撤回</AlertDialogAction>\n  </AlertDialogContent>\n</AlertDialog>`
    case 'patient-banner':
      return `import { PatientBanner${s.showVitals ? ', PatientVitals' : ''} } from '@clinmesh/web/outpatient-patient-summary'\n\n<PatientBanner detail={detail} messages={messages} statusText="${s.gatePreset === 'ready' ? '接诊中 · 已签署首版病历并确认主诊断' : '接诊中 · 待完成病历签署与主诊断确认'}" />${s.showVitals ? '\n<PatientVitals detail={detail} messages={messages} />' : ''}`
    case 'outpatient-order-gate':
      return `import { OutpatientOrderGateGuidance, resolveOutpatientOrderPrerequisiteGate } from '@clinmesh/web/outpatient-order-gate'\n\n// 当前合成预设: "${s.gatePreset}"\nconst gate = resolveOutpatientOrderPrerequisiteGate(detail, onNavigate)\n{gate.blocked ? <OutpatientOrderGateGuidance gate={gate} locale="zh-CN" /> : <OrderForm />}`
    case 'encounter-completion-checklist':
      return `import { EncounterCompletionChecklist } from '@clinmesh/web/outpatient-completion-checklist'\n\n// 当前合成预设: "${s.completionPreset}"\n<EncounterCompletionChecklist\n  completion={completionPreview}\n  locale="zh-CN"\n  messages={messages}\n  onNavigate={section => setActiveTab(section)}\n/>`
    default: {
      const topExports = entry.exports.slice(0, 4).join(', ') || entry.displayName
      return `import { ${topExports} } from '${entry.importPath}'\n\n// 源码位置: ${entry.sourcePath}${entry.uiSdkPrimitive !== undefined ? `\n// 底层原语: ${entry.uiSdkPrimitive}` : ''}`
    }
  }
}
