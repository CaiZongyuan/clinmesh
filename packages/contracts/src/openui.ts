import { z } from 'zod'

export const OPENUI_LIBRARY_VERSION = 'cm-openui-v1' as const
export type OpenUiLibraryVersion = typeof OPENUI_LIBRARY_VERSION

export const SUPPORTED_OPENUI_LIBRARY_VERSIONS: readonly string[] = [
  OPENUI_LIBRARY_VERSION,
]

export const widgetFormatSchema = z.enum(['html', 'openui'])
export type WidgetFormat = z.infer<typeof widgetFormatSchema>

export const genUiModeSchema = z.enum(['auto', 'openui', 'html'])
export type GenUiMode = z.infer<typeof genUiModeSchema>

export const OPENUI_BUDGETS = {
  maxProgramBytes: 64 * 1024,
  maxStatements: 120,
  maxAstNodes: 2_000,
  maxNestingDepth: 16,
  maxArrayItems: 200,
  maxStringLength: 4_000,
  maxEachCalls: 8,
  maxSeriesCount: 8,
  maxSeriesPoints: 200,
  maxTableColumns: 12,
  maxTableRows: 200,
  maxTimelineItems: 100,
} as const

export const CLINMESH_OPENUI_ALLOWED_COMPONENTS = [
  'Col',
  'Row',
  'Grid',
  'Card',
  'Title',
  'Text',
  'Caption',
  'Badge',
  'Divider',
  'Callout',
  'Metric',
  'Chart',
  'Table',
  'Timeline',
  'Select',
  'Slider',
  'Checkbox',
  'Button',
] as const
export type ClinMeshOpenUiComponentName = (typeof CLINMESH_OPENUI_ALLOWED_COMPONENTS)[number]

export const CLINMESH_OPENUI_ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_ALLOWED_COMPONENTS,
)

export const CLINMESH_OPENUI_ALLOWED_FUNCTIONS = [
  'Count',
  'First',
  'Last',
  'Sum',
  'Avg',
  'Min',
  'Max',
  'Sort',
  'Filter',
  'Round',
  'Abs',
  'Floor',
  'Ceil',
  'Each',
] as const
export type ClinMeshOpenUiFunctionName = (typeof CLINMESH_OPENUI_ALLOWED_FUNCTIONS)[number]

export const CLINMESH_OPENUI_ALLOWED_FUNCTION_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_ALLOWED_FUNCTIONS,
)

export const CLINMESH_OPENUI_ALLOWED_ACTIONS = [
  'Action',
  'Set',
  'Reset',
] as const
export type ClinMeshOpenUiActionName = (typeof CLINMESH_OPENUI_ALLOWED_ACTIONS)[number]

export const CLINMESH_OPENUI_ALLOWED_ACTION_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_ALLOWED_ACTIONS,
)

export const CLINMESH_OPENUI_ALLOWED_ACTION_STEP_SET: ReadonlySet<string> = new Set([
  'Set',
  'Reset',
])

export const CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
])

/**
 * Raw-source framing patterns rejected BEFORE tokenization on both server and client
 * to eliminate parser-differential bypasses (Markdown fence stripping & OpenUI Cloud
 * `]]>openui:` bundle splitting).
 */
export const CLINMESH_OPENUI_FORBIDDEN_RAW_RULES: readonly OpenUiForbiddenStringRule[] = [
  { code: 'forbidden-markdown-fence', regex: /```/, label: 'Markdown 代码围栏（禁止在 OpenUI 正文中使用 ```）' },
  { code: 'forbidden-framing-marker', regex: /\]\]>\s*openui\s*:|\]\]>/i, label: 'OpenUI 协议帧分隔标记（]]>）' },
]

export const CLINMESH_OPENUI_FORBIDDEN_CALLS = [
  'Query',
  'Mutation',
  'Run',
  'OpenUrl',
  'ToAssistant',
  'HtmlView',
  'SearchImage',
  'Image',
  'Map',
  'Iframe',
  'Script',
  'Link',
] as const

export const CLINMESH_OPENUI_FORBIDDEN_CALL_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_FORBIDDEN_CALLS,
)

export interface OpenUiForbiddenStringRule {
  readonly code: string
  readonly regex: RegExp
  readonly label: string
}

/** Shared string-literal security deny rules enforced identically on server and client. */
export const CLINMESH_OPENUI_FORBIDDEN_STRING_RULES: readonly OpenUiForbiddenStringRule[] = [
  { code: 'forbidden-uri-scheme', regex: /(?:javascript|vbscript)\s*:/i, label: '脚本协议 URI' },
  { code: 'forbidden-data-html', regex: /data\s*:\s*text\/html/i, label: 'HTML data URI' },
  { code: 'forbidden-html-tag', regex: /<\s*(?:script|iframe|object|embed|svg|style)\b/i, label: '危险 HTML/脚本标签' },
  { code: 'forbidden-inline-handler', regex: /\bon(?:error|load|click|mouseover|focus|submit)\s*=/i, label: '内联事件处理器' },
  { code: 'forbidden-external-url', regex: /https?:\/\/\S+/i, label: '外部 URL 引用' },
]

export const CLINMESH_OPENUI_FORBIDDEN_LEGACY_ACTION_TYPES: ReadonlySet<string> = new Set([
  'open_url',
  'continue_conversation',
  'run',
])

export const openUiGapSchema = z.enum(['xs', 'sm', 'md', 'lg'])
export type OpenUiGap = z.infer<typeof openUiGapSchema>

export const openUiToneSchema = z.enum([
  'default',
  'muted',
  'info',
  'success',
  'warning',
  'destructive',
])
export type OpenUiTone = z.infer<typeof openUiToneSchema>

export const openUiCalloutToneSchema = z.enum([
  'info',
  'success',
  'warning',
  'destructive',
])
export type OpenUiCalloutTone = z.infer<typeof openUiCalloutToneSchema>

export const openUiChartColorSchema = z.enum([
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'destructive',
])
export type OpenUiChartColor = z.infer<typeof openUiChartColorSchema>

export const openUiChartSeriesItemSchema = z.object({
  name: z.string(),
  values: z.array(z.number().nullable()),
  colorToken: openUiChartColorSchema.optional(),
})
export type OpenUiChartSeriesItem = z.infer<typeof openUiChartSeriesItemSchema>

export const openUiTableColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  align: z.enum(['left', 'right', 'center']).optional(),
  numeric: z.boolean().optional(),
})
export type OpenUiTableColumn = z.infer<typeof openUiTableColumnSchema>

export const openUiTableCellValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
])
export type OpenUiTableCellValue = z.infer<typeof openUiTableCellValueSchema>

export const openUiTimelineItemSchema = z.object({
  time: z.string(),
  title: z.string(),
  category: z.string().optional(),
  detail: z.string().optional(),
  tone: openUiToneSchema.optional(),
  badge: z.string().optional(),
})
export type OpenUiTimelineItem = z.infer<typeof openUiTimelineItemSchema>

export const openUiSelectOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
})
export type OpenUiSelectOption = z.infer<typeof openUiSelectOptionSchema>

export interface OpenUiComponentSchemaDeps {
  readonly markReactive: <T extends z.ZodType>(schema: T) => T
  readonly actionSchema: z.ZodType
}

export function createClinMeshOpenUiLeafSchemas(deps: OpenUiComponentSchemaDeps) {
  const reactiveString = deps.markReactive(z.string())
  const reactiveNumber = deps.markReactive(z.number())
  const reactiveBoolean = deps.markReactive(z.boolean())

  return {
    Title: z.object({
      text: z.string(),
      size: z.enum(['sm', 'md', 'lg']).optional(),
    }),
    Text: z.object({
      text: z.string(),
      tone: openUiToneSchema.optional(),
    }),
    Caption: z.object({
      text: z.string(),
    }),
    Badge: z.object({
      label: z.string(),
      tone: openUiToneSchema.optional(),
    }),
    Divider: z.object({
      label: z.string().optional(),
    }),
    Callout: z.object({
      title: z.string(),
      body: z.string(),
      tone: openUiCalloutToneSchema.optional(),
    }),
    Metric: z.object({
      label: z.string(),
      value: z.union([z.string(), z.number()]),
      unit: z.string().optional(),
      delta: z.string().optional(),
      tone: openUiToneSchema.optional(),
    }),
    Chart: z.object({
      title: z.string(),
      kind: z.enum(['line', 'bar']),
      labels: z.array(z.string()),
      series: z.array(openUiChartSeriesItemSchema),
      unit: z.string().optional(),
      referenceLow: z.number().optional(),
      referenceHigh: z.number().optional(),
    }),
    Table: z.object({
      columns: z.array(openUiTableColumnSchema),
      rows: z.array(z.record(z.string(), openUiTableCellValueSchema)),
      emptyText: z.string().optional(),
    }),
    Timeline: z.object({
      items: z.array(openUiTimelineItemSchema),
      emptyText: z.string().optional(),
    }),
    Select: z.object({
      value: reactiveString,
      options: z.array(openUiSelectOptionSchema),
      label: z.string().optional(),
    }),
    Slider: z.object({
      value: reactiveNumber,
      min: z.number(),
      max: z.number(),
      label: z.string().optional(),
      step: z.number().optional(),
      unit: z.string().optional(),
    }),
    Checkbox: z.object({
      checked: reactiveBoolean,
      label: z.string(),
    }),
    Button: z.object({
      label: z.string(),
      action: deps.actionSchema,
      variant: z.enum(['default', 'secondary', 'outline', 'ghost']).optional(),
    }),
  }
}

export function createClinMeshOpenUiContainerSchemas<ChildRef extends z.ZodType>(childRef: ChildRef) {
  return {
    Col: z.object({
      children: z.array(childRef),
      gap: openUiGapSchema.optional(),
    }),
    Row: z.object({
      children: z.array(childRef),
      gap: openUiGapSchema.optional(),
      wrap: z.boolean().optional(),
    }),
    Grid: z.object({
      children: z.array(childRef),
      columns: z.number().int().min(1).max(4).optional(),
      gap: openUiGapSchema.optional(),
    }),
    Card: z.object({
      title: z.string(),
      children: z.array(childRef),
      subtitle: z.string().optional(),
    }),
  }
}

export const CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS: Readonly<Record<ClinMeshOpenUiComponentName, string>> = {
  Col: 'Vertical stack container (required root component). Args: (children, gap?)',
  Row: 'Horizontal flex row container. Args: (children, gap?, wrap?)',
  Grid: 'Responsive multi-column grid (1-4 cols). Args: (children, columns?, gap?)',
  Card: 'Grouped clinical section card with header. Args: (title, children, subtitle?)',
  Title: 'Section or card heading. Args: (text, size?)',
  Text: 'Clinical text paragraph or derived expression output. Args: (text, tone?)',
  Caption: 'Compact secondary unit, footnote, or reference interval caption. Args: (text)',
  Badge: 'Compact status or category pill. Args: (label, tone?)',
  Divider: 'Horizontal section separator with optional centered label. Args: (label?)',
  Callout: 'Prominent clinical notice or scenario assumption disclaimer. Args: (title, body, tone?)',
  Metric: 'High-density clinical KPI card with tabular numerals. Args: (label, value, unit?, delta?, tone?)',
  Chart: 'Interactive clinical trend line or comparison bar chart (Chart.js). Args: (title, kind, labels, series, unit?, referenceLow?, referenceHigh?)',
  Table: 'Structured clinical data table preserving units, missing values, and abnormal flags. Args: (columns, rows, emptyText?)',
  Timeline: 'Chronological clinical course or follow-up event timeline. Args: (items, emptyText?)',
  Select: 'Local reactive dropdown filter bound to a $var. Args: ($value, options, label?)',
  Slider: 'Local reactive numeric slider bound to a $var. Args: ($value, min, max, label?, step?, unit?)',
  Checkbox: 'Local reactive boolean toggle bound to a $var. Args: ($checked, label)',
  Button: 'Local state action button (ONLY @Set / @Reset / Action([...]) allowed; never formal clinical submission). Args: (label, action, variant?)',
}

export const openUiValidationIssueSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  component: z.string().optional(),
  statementId: z.string().optional(),
}).strict()
export type OpenUiValidationIssue = z.infer<typeof openUiValidationIssueSchema>
