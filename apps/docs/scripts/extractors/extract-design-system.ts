import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isForbiddenPublicSource } from '../../public-manifest.ts'

export type UiComponentCategory =
  | 'clinical'
  | 'actions'
  | 'forms'
  | 'feedback'
  | 'navigation'
  | 'data'

export interface UiComponentInventoryItem {
  readonly slug: string
  readonly displayName: string
  readonly category: UiComponentCategory
  readonly sourcePackage: '@clinmesh/ui' | '@clinmesh/web'
  readonly importPath: string
  readonly sourcePath: string
  readonly exports: readonly string[]
  readonly uiSdkPrimitive?: string
  readonly lineCount: number
  readonly hasAgentContract: boolean
  readonly hasPendingGuard: boolean
  readonly hasInteractiveStage: boolean
  readonly summary: string
}

export interface DesignSystemWorkbenchProjection {
  readonly extractedFrom: readonly string[]
  readonly stats: {
    readonly totalCount: number
    readonly uiComponentCount: number
    readonly clinicalComponentCount: number
    readonly interactiveStageCount: number
    readonly byCategory: Readonly<Record<UiComponentCategory, number>>
  }
  readonly components: readonly UiComponentInventoryItem[]
}

/**
 * Components with dedicated live interactive Props playgrounds in DesignWorkbench.
 * All remaining scanned workspace components remain browsable in contract-inspection mode.
 */
export const INTERACTIVE_STAGE_SLUGS: ReadonlySet<string> = new Set([
  'patient-banner',
  'outpatient-order-gate',
  'encounter-completion-checklist',
  'button',
  'badge',
  'alert',
  'tabs',
  'switch',
  'slider',
  'timeline',
  'waterfall',
  'hold-button',
  'meter',
  'alert-dialog',
])

const CATEGORY_SORT_ORDER: Readonly<Record<UiComponentCategory, number>> = {
  clinical: 0,
  actions: 1,
  forms: 2,
  feedback: 3,
  navigation: 4,
  data: 5,
}

/**
 * Optional Chinese catalog enrichment hints keyed by component slug.
 * Never acts as an inventory list: all entries are discovered strictly by live filesystem scanning.
 */
const COMPONENT_HINTS: Readonly<
  Record<string, { readonly category: UiComponentCategory; readonly displayName?: string; readonly summary: string }>
> = {
  // @clinmesh/web reusable clinical components
  'patient-banner': {
    category: 'clinical',
    displayName: 'PatientBanner & PatientVitals',
    summary: '门诊患者头部横幅（等宽门诊号、过敏警示、分诊级别、主诉与生命体征）',
  },
  'outpatient-order-gate': {
    category: 'clinical',
    displayName: 'OutpatientOrderGateGuidance',
    summary: '门诊开单前置门禁（未签病历 / 未确主诊断阻断与一键跳转引导）',
  },
  'encounter-completion-checklist': {
    category: 'clinical',
    displayName: 'EncounterCompletionChecklist',
    summary: '七项门诊完诊门禁检查单（展开缺项直达补齐、已完成项折叠归拢）',
  },

  // @clinmesh/ui actions
  button: { category: 'actions', displayName: 'Button', summary: '临床主/次/危险命令按钮（xs/sm/default/lg，支持 data-agent-confirm）' },
  'hold-button': { category: 'actions', displayName: 'HoldButton', summary: '长按蓄力防误触按钮（默认 650ms，适合重置/不可逆操作）' },
  toggle: { category: 'actions', displayName: 'Toggle', summary: '双态切换按钮（按压态 aria-pressed）' },
  'toggle-group': { category: 'actions', displayName: 'ToggleGroup', summary: '单选/多选开关按钮组（临床优先级、格式切换）' },
  toolbar: { category: 'actions', displayName: 'Toolbar', summary: '单一 Tab 停靠点的键盘方向键工具栏' },
  'dropdown-menu': { category: 'actions', displayName: 'DropdownMenu', summary: '对象就地操作菜单与岗位/住院信息下拉' },
  command: { category: 'actions', displayName: 'Command', summary: 'Ctrl+K 全局命令面板与模糊检索列表' },
  kbd: { category: 'actions', displayName: 'Kbd', summary: '键盘快捷键提示帽（严禁绑定高危写操作单键）' },

  // @clinmesh/ui forms
  field: { category: 'forms', displayName: 'Field / FieldGroup', summary: '结构化表单字段容器、标签、说明与 aria-invalid 错误提示' },
  input: { category: 'forms', displayName: 'Input', summary: '标准 14px 文本输入框（自动对齐语义字号与焦点环）' },
  'input-group': { category: 'forms', displayName: 'InputGroup', summary: '带前后缀图标或单位的组合输入框' },
  textarea: { category: 'forms', displayName: 'Textarea', summary: '多行病历/主诉文本域' },
  select: { category: 'forms', displayName: 'Select', summary: '受控下拉选择器（支持 items 映射与无障碍名称）' },
  checkbox: { category: 'forms', displayName: 'Checkbox', summary: '复选框（知情同意、报告集中已阅勾选）' },
  'radio-group': { category: 'forms', displayName: 'RadioGroup', summary: '单选组（用药结论、付款方式等排他业务项）' },
  switch: { category: 'forms', displayName: 'Switch', summary: '即时生效的配置开关（外观偏好、透视开关）' },
  slider: { category: 'forms', displayName: 'Slider', summary: '连续数值滑块（字号/阈值/宽度调节）' },
  combobox: { category: 'forms', displayName: 'Combobox', summary: '支持多选 Chip 与输入检索的编码选择器（ICD 诊断等）' },
  'number-input': { category: 'forms', displayName: 'NumberInput', summary: '带单位与步进的数值输入（给药剂量、检验阈值）' },
  'date-picker': { category: 'forms', displayName: 'DatePickerField', summary: '等宽日期输入 + 弹出日历选择器' },
  'password-input': { category: 'forms', displayName: 'PasswordInputField', summary: '显隐切换密钥输入（内置 secretAttribute → data-agent-secret）' },
  'token-input': { category: 'forms', displayName: 'MentionTokenInput', summary: '@ 实体提及输入框（患者、检验、影像上下文引用）' },
  'inline-edit': { category: 'forms', displayName: 'InlineEdit', summary: '就地点击编辑标题/队列名（Enter 提交、Esc 取消）' },
  'file-input': { category: 'forms', displayName: 'FileDropzone', summary: '本地拖拽文件区（.zip 主题包或脱敏 CSV 导入）' },
  'color-picker': { category: 'forms', displayName: 'ClinicalColorPicker', summary: 'OKLCH 主题配色与实时 WCAG 对比度测算器' },
  label: { category: 'forms', displayName: 'Label', summary: '表单关联标签原语' },

  // @clinmesh/ui feedback
  badge: { category: 'feedback', displayName: 'Badge', summary: '临床语义状态徽章（success/warning/info/destructive/secondary/outline）' },
  alert: { category: 'feedback', displayName: 'Alert', summary: '完整临床风险警示与门禁说明横幅' },
  'alert-dialog': { category: 'feedback', displayName: 'AlertDialog', summary: '高危二次确认弹窗（内置 pending 关闭保护与 aria-busy）' },
  dialog: { category: 'feedback', displayName: 'Dialog', summary: '共享模态弹窗（默认 16px 正文留白与 pending 关闭拦截）' },
  drawer: { category: 'feedback', displayName: 'Drawer', summary: '阻尼侧滑抽屉（药品说明书、参考面板）' },
  sheet: { category: 'feedback', displayName: 'Sheet', summary: '移动端空间导航与临床详情侧滑面板' },
  popover: { category: 'feedback', displayName: 'Popover', summary: '轻量定位浮层（列显示开关、快捷配置）' },
  'hover-card': { category: 'feedback', displayName: 'HoverCard', summary: '悬停患者/指标速览浮卡' },
  tooltip: { category: 'feedback', displayName: 'Tooltip', summary: '纯图标按钮与补充语义文字提示' },
  'truncated-tooltip': { category: 'feedback', displayName: 'TruncatedTooltip', summary: '仅在单行真正溢出截断时激活的智能提示' },
  toast: { category: 'feedback', displayName: 'Toast / Toaster', summary: '右下角最多 2 条、3.5s 消退、正文指针穿透的通知栈' },
  progress: { category: 'feedback', displayName: 'Progress', summary: '线性流程进度条（问诊/DRG 进度）' },
  meter: { category: 'feedback', displayName: 'Meter', summary: '带语义色阶的容量/占用率计量条（上下文/床位占用）' },
  spinner: { category: 'feedback', displayName: 'Spinner', summary: '提交中防重入加载旋转指示器' },
  skeleton: { category: 'feedback', displayName: 'Skeleton', summary: '列表与病例骨架屏占位' },
  empty: { category: 'feedback', displayName: 'Empty', summary: '空队列/无检索结果占位容器' },

  // @clinmesh/ui navigation
  tabs: { category: 'navigation', displayName: 'Tabs', summary: '滑动指示器页签（default 药丸 / line 下划线，键盘方向键导航）' },
  'segmented-control': { category: 'navigation', displayName: 'SegmentedControl', summary: '浅灰底槽 + 白色滑块视图筛选器（不带对勾）' },
  accordion: { category: 'navigation', displayName: 'Accordion', summary: '多段可折叠临床指南与问答面板' },
  collapsible: { category: 'navigation', displayName: 'Collapsible', summary: '单区渐进展开/收起容器' },
  breadcrumb: { category: 'navigation', displayName: 'Breadcrumb', summary: '工作台/设置中心层级面包屑' },
  tree: { category: 'navigation', displayName: 'Tree', summary: '支持键盘展开与选中的科室/组件目录树' },
  resizable: { category: 'navigation', displayName: 'Resizable', summary: '基于 CSS 变量零重渲染的拖拽分栏容器' },
  'scroll-area': { category: 'navigation', displayName: 'ScrollArea', summary: '独立纵向/横向细滚动条区域' },
  card: { category: 'navigation', displayName: 'Card', summary: '1px 细边框临床业务卡容器（default / sm）' },
  separator: { category: 'navigation', displayName: 'Separator', summary: '水平/垂直语义分割线' },
  sidebar: { category: 'navigation', displayName: 'Sidebar', summary: '工作台/设置中心侧边导航框架' },
  pagination: { category: 'navigation', displayName: 'Pagination', summary: '病案/药房/队列列表分页控件' },

  // @clinmesh/ui data
  table: { category: 'data', displayName: 'Table', summary: '13px 等宽数字（tabular-nums）基础临床数据表' },
  'data-table': { category: 'data', displayName: 'DataTable', summary: '排序 · 列显隐 · 勾选批量操作栏 · 分页一体化数据表' },
  'data-grid': { category: 'data', displayName: 'DataGrid', summary: '支持单元格区间框选、统计求和均值与 TSV 复制粘贴的检验网格' },
  timeline: { category: 'data', displayName: 'Timeline', summary: '支持方向键与擦洗定位的患者历次诊疗时间轴' },
  waterfall: { category: 'data', displayName: 'Waterfall', summary: '可展开子阶段的 Agent 调用与诊疗耗时瀑布图' },
  'highlight-text': { category: 'data', displayName: 'HighlightText', summary: '搜索关键词行内语义高亮' },
  avatar: { category: 'data', displayName: 'Avatar', summary: '角色/团队头像与 AvatarGroup（门诊医生队列不放头像）' },
  bubble: { category: 'data', displayName: 'Bubble', summary: '问诊/临床助手对话气泡' },
  message: { category: 'data', displayName: 'Message', summary: '含说话人、时间戳与气泡的会话消息容器' },
  'message-scroller': { category: 'data', displayName: 'MessageScroller', summary: '流式对话平滑跟底滚动视口' },
  marker: { category: 'data', displayName: 'Marker', summary: '会话阶段边界与系统事件分隔标记' },
  'theme-swatch': { category: 'data', displayName: 'ThemeSwatch / ThemePreviewSvg', summary: '6 套内置主题色板与缩略壳层预览' },
}

const WEB_EXPORT_SLUG_ALIASES: Readonly<Record<string, string>> = {
  './outpatient-patient-summary': 'patient-banner',
  './outpatient-order-gate': 'outpatient-order-gate',
  './outpatient-completion-checklist': 'encounter-completion-checklist',
}

const EXCLUDED_UI_COMPONENT_FILES = new Set(['portal-context.tsx'])
const EXCLUDED_WEB_EXPORT_KEYS = new Set(['./application', './runtime'])
const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function extractExportedSymbols(source: string): string[] {
  const componentSymbols = new Set<string>()
  const helperSymbols = new Set<string>()

  const recordSymbol = (name: string): void => {
    if (/^[A-Z][A-Za-z0-9_]*$/.test(name)) {
      componentSymbols.add(name)
    } else if (/^(?:resolve|create|visible)[A-Z][A-Za-z0-9_]*$/.test(name)) {
      helperSymbols.add(name)
    }
  }

  for (const match of source.matchAll(/export\s*\{([\s\S]*?)\}/g)) {
    const inside = match[1] ?? ''
    for (const part of inside.split(',')) {
      const cleaned = part.trim()
      if (cleaned === '' || cleaned.startsWith('type ')) continue
      const alias = /\bas\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(cleaned)
      const name = alias?.[1] ?? cleaned.split(/\s+/)[0]
      if (name !== undefined) recordSymbol(name)
    }
  }

  for (const match of source.matchAll(/export\s+(?:function|const)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (match[1] !== undefined) recordSymbol(match[1])
  }

  return [
    ...[...componentSymbols].sort(compareCodePoints),
    ...[...helperSymbols].sort(compareCodePoints),
  ]
}

function extractUiSdkPrimitive(source: string): string | undefined {
  const match = /from\s+["'](@ui-sdk\/(?:react|core)(?:\/[^"']+)?)["']/.exec(source)
  return match?.[1]
}

function countNormalizedLines(source: string): number {
  const normalized = source.replace(/\r\n/g, '\n').replace(/\n$/, '')
  return normalized === '' ? 0 : normalized.split('\n').length
}

function inferCategoryFromSlug(slug: string): UiComponentCategory {
  if (/input|select|field|checkbox|radio|switch|slider|picker|edit|combobox|label|textarea/.test(slug)) return 'forms'
  if (/alert|dialog|drawer|sheet|popover|tooltip|toast|progress|meter|spinner|skeleton|empty|badge|hover/.test(slug)) return 'feedback'
  if (/tab|accordion|collapsible|breadcrumb|tree|resizable|scroll|card|separator|sidebar|pagination|segmented/.test(slug)) return 'navigation'
  if (/table|grid|timeline|waterfall|avatar|bubble|message|marker|highlight|swatch/.test(slug)) return 'data'
  return 'actions'
}

function slugToPascal(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map(part => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join('')
}

function pickPrimaryDisplayName(slug: string, exports: readonly string[]): string {
  const hint = COMPONENT_HINTS[slug]?.displayName
  if (hint !== undefined) return hint
  const pascal = slugToPascal(slug)
  const exact = exports.find(sym => sym === pascal)
  if (exact !== undefined) return exact
  return exports[0] ?? pascal
}

function scanUiComponents(rootDir: string): UiComponentInventoryItem[] {
  const uiComponentsDir = resolve(rootDir, 'packages/ui/src/components')
  if (!existsSync(uiComponentsDir)) return []

  const files = readdirSync(uiComponentsDir)
    .filter(file => file.endsWith('.tsx') && !file.endsWith('.test.tsx') && !EXCLUDED_UI_COMPONENT_FILES.has(file))
    .sort(compareCodePoints)

  const items: UiComponentInventoryItem[] = []
  for (const file of files) {
    const sourcePath = `packages/ui/src/components/${file}`
    if (isForbiddenPublicSource(sourcePath)) continue

    const slug = file.replace(/\.tsx$/, '')
    const source = readFileSync(join(uiComponentsDir, file), 'utf8')
    const exports = extractExportedSymbols(source)
    const uiSdkPrimitive = extractUiSdkPrimitive(source)
    const hint = COMPONENT_HINTS[slug]

    items.push({
      slug,
      displayName: pickPrimaryDisplayName(slug, exports),
      category: hint?.category ?? inferCategoryFromSlug(slug),
      sourcePackage: '@clinmesh/ui',
      importPath: `@clinmesh/ui/components/${slug}`,
      sourcePath,
      exports,
      ...(uiSdkPrimitive !== undefined ? { uiSdkPrimitive } : {}),
      lineCount: countNormalizedLines(source),
      hasAgentContract: /data-agent-(?:confirm|hidden|secret)|secretAttribute/.test(source),
      hasPendingGuard: /DialogPendingContext|\bpending\?\s*:/.test(source),
      hasInteractiveStage: INTERACTIVE_STAGE_SLUGS.has(slug),
      summary: hint?.summary ?? `共享 UI 组件（导出 ${exports.slice(0, 3).join('、') || slug}）`,
    })
  }
  return items
}

function scanWebClinicalComponents(rootDir: string): UiComponentInventoryItem[] {
  const webPkgPath = resolve(rootDir, 'apps/web/package.json')
  if (!existsSync(webPkgPath)) return []

  const parsed = JSON.parse(readFileSync(webPkgPath, 'utf8')) as {
    readonly exports?: Record<string, string | Record<string, string>>
  }
  const exportEntries = Object.entries(parsed.exports ?? {})
    .sort(([left], [right]) => compareCodePoints(left, right))

  const items: UiComponentInventoryItem[] = []
  for (const [exportKey, rawTarget] of exportEntries) {
    if (!exportKey.startsWith('./') || EXCLUDED_WEB_EXPORT_KEYS.has(exportKey)) continue
    const target = typeof rawTarget === 'string' ? rawTarget : undefined
    if (target === undefined || !target.endsWith('.tsx')) continue

    const normalizedTarget = target.replace(/^\.\//, '').replaceAll('\\', '/')
    const sourcePath = `apps/web/${normalizedTarget}`
    if (isForbiddenPublicSource(sourcePath)) continue

    const absPath = resolve(rootDir, sourcePath)
    if (!existsSync(absPath)) continue

    const source = readFileSync(absPath, 'utf8')
    const exports = extractExportedSymbols(source)
    const uiSdkPrimitive = extractUiSdkPrimitive(source)
    const slug = WEB_EXPORT_SLUG_ALIASES[exportKey] ?? exportKey.slice(2)
    const hint = COMPONENT_HINTS[slug]

    items.push({
      slug,
      displayName: pickPrimaryDisplayName(slug, exports),
      category: 'clinical',
      sourcePackage: '@clinmesh/web',
      importPath: `@clinmesh/web/${exportKey.slice(2)}`,
      sourcePath,
      exports,
      ...(uiSdkPrimitive !== undefined ? { uiSdkPrimitive } : {}),
      lineCount: countNormalizedLines(source),
      hasAgentContract: /data-agent-(?:confirm|hidden|secret)|secretAttribute/.test(source),
      hasPendingGuard: /DialogPendingContext|\bpending\?\s*:/.test(source),
      hasInteractiveStage: INTERACTIVE_STAGE_SLUGS.has(slug),
      summary: hint?.summary ?? `复用临床业务组件（导出 ${exports.slice(0, 3).join('、') || slug}）`,
    })
  }
  return items
}

export function extractDesignSystemProjection(rootDir: string): DesignSystemWorkbenchProjection {
  const uiItems = scanUiComponents(rootDir)
  const clinicalItems = scanWebClinicalComponents(rootDir)

  const components = [...clinicalItems, ...uiItems].sort(
    (left, right) =>
      CATEGORY_SORT_ORDER[left.category] - CATEGORY_SORT_ORDER[right.category]
      || Number(right.hasInteractiveStage) - Number(left.hasInteractiveStage)
      || compareCodePoints(left.slug, right.slug),
  )

  const byCategory: Record<UiComponentCategory, number> = {
    clinical: 0,
    actions: 0,
    forms: 0,
    feedback: 0,
    navigation: 0,
    data: 0,
  }
  for (const item of components) {
    byCategory[item.category] += 1
  }

  return {
    extractedFrom: [
      'apps/web/package.json',
      'apps/web/src/features/outpatient/*.tsx',
      'docs/DESIGN.md',
      'packages/ui/src/components/*.tsx',
    ],
    stats: {
      totalCount: components.length,
      uiComponentCount: uiItems.length,
      clinicalComponentCount: clinicalItems.length,
      interactiveStageCount: components.filter(item => item.hasInteractiveStage).length,
      byCategory,
    },
    components,
  }
}
