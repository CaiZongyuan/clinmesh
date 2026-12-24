import { z } from 'zod'

export const OPENUI_LIBRARY_V1 = 'cm-openui-v1' as const
export const OPENUI_LIBRARY_V2 = 'cm-openui-v2' as const
export const OPENUI_LIBRARY_VERSION = OPENUI_LIBRARY_V2

export const SUPPORTED_OPENUI_LIBRARY_VERSIONS = [
  OPENUI_LIBRARY_V1,
  OPENUI_LIBRARY_V2,
] as const
export type OpenUiLibraryVersion = (typeof SUPPORTED_OPENUI_LIBRARY_VERSIONS)[number]

export function isSupportedOpenUiLibraryVersion(version: string): version is OpenUiLibraryVersion {
  return version === OPENUI_LIBRARY_V1 || version === OPENUI_LIBRARY_V2
}

export const widgetFormatSchema = z.enum(['html', 'openui'])
export type WidgetFormat = z.infer<typeof widgetFormatSchema>

export const genUiModeSchema = z.enum(['auto', 'openui', 'html'])
export type GenUiMode = z.infer<typeof genUiModeSchema>

export const openUiProfileSchema = z.enum(['clinical', 'patient-previsit'])
export type OpenUiProfile = z.infer<typeof openUiProfileSchema>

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
  maxTabItems: 8,
  maxAccordionItems: 16,
  maxKeyValueItems: 40,
  maxListItems: 50,
  maxSafeActionButtons: 8,
  maxAssistantPromptChars: 400,
  maxNavPathChars: 256,
} as const

export const CLINMESH_OPENUI_V1_ALLOWED_COMPONENTS = [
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
export type ClinMeshOpenUiV1ComponentName = (typeof CLINMESH_OPENUI_V1_ALLOWED_COMPONENTS)[number]

export const CLINMESH_OPENUI_V2_EXTRA_COMPONENTS = [
  'Tabs',
  'TabItem',
  'Accordion',
  'AccordionItem',
  'Progress',
  'KeyValue',
  'List',
  'EvidenceCard',
  'NavButton',
  'AskAssistantButton',
] as const
export type ClinMeshOpenUiV2ExtraComponentName = (typeof CLINMESH_OPENUI_V2_EXTRA_COMPONENTS)[number]

export const CLINMESH_OPENUI_ALLOWED_COMPONENTS = [
  ...CLINMESH_OPENUI_V1_ALLOWED_COMPONENTS,
  ...CLINMESH_OPENUI_V2_EXTRA_COMPONENTS,
] as const
export type ClinMeshOpenUiComponentName = (typeof CLINMESH_OPENUI_ALLOWED_COMPONENTS)[number]

export const CLINMESH_OPENUI_V1_ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_V1_ALLOWED_COMPONENTS,
)

export const CLINMESH_OPENUI_ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_ALLOWED_COMPONENTS,
)

export const CLINMESH_OPENUI_PATIENT_LAYOUT_COMPONENTS = [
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
  'List',
  'KeyValue',
  'Progress',
] as const

export const CLINMESH_OPENUI_PATIENT_INTAKE_COMPONENTS = [
  'BodyAtlas',
  'ChoiceCards',
  'TimelinePills',
  'ScaleSlider',
  'NumberInputCard',
  'MedicationCheckCard',
  'DocumentUploadCard',
  'ConflictResolveCard',
  'ConfirmCard',
] as const

export const CLINMESH_OPENUI_PATIENT_ALLOWED_COMPONENTS = [
  ...CLINMESH_OPENUI_PATIENT_LAYOUT_COMPONENTS,
  ...CLINMESH_OPENUI_PATIENT_INTAKE_COMPONENTS,
] as const
export type ClinMeshOpenUiPatientComponentName = (typeof CLINMESH_OPENUI_PATIENT_ALLOWED_COMPONENTS)[number]

export const CLINMESH_OPENUI_PATIENT_ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(
  CLINMESH_OPENUI_PATIENT_ALLOWED_COMPONENTS,
)

export function getOpenUiAllowedComponentsForVersion(
  version: OpenUiLibraryVersion,
  profile: OpenUiProfile = 'clinical',
): ReadonlySet<string> {
  if (profile === 'patient-previsit') {
    return CLINMESH_OPENUI_PATIENT_ALLOWED_COMPONENT_SET
  }
  return version === OPENUI_LIBRARY_V1
    ? CLINMESH_OPENUI_V1_ALLOWED_COMPONENT_SET
    : CLINMESH_OPENUI_ALLOWED_COMPONENT_SET
}

export const CLINMESH_OPENUI_SAFE_ACTION_COMPONENT_SET: ReadonlySet<string> = new Set([
  'NavButton',
  'AskAssistantButton',
])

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

/**
 * Allowlist regex for in-app navigation paths permitted in `NavButton` (cm-openui-v2).
 * Explicitly excludes `/api/*`, `/fhir/*`, external URLs, double-slashes, and traversal.
 */
export const CLINMESH_OPENUI_SAFE_NAV_PATH_RE =
  /^\/(clinical|outpatient|consultation|inpatient|registration|triage|billing|pharmacy|scenario-data|data|agents|chat|settings)(?:\/[a-zA-Z0-9._-]+)*(?:\?[a-zA-Z0-9_=&%.-]+)?$/

export function isSafeOpenUiNavPath(raw: string): boolean {
  if (raw.length === 0 || raw.length > OPENUI_BUDGETS.maxNavPathChars) return false
  if (!CLINMESH_OPENUI_SAFE_NAV_PATH_RE.test(raw)) return false
  if (raw.includes('..') || raw.includes('//') || /%2e|%2f|%5c/i.test(raw)) return false
  return true
}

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

export const openUiChartKindV1Schema = z.enum(['line', 'bar'])
export const openUiChartKindV2Schema = z.enum(['line', 'bar', 'pie', 'doughnut'])
export type OpenUiChartKind = z.infer<typeof openUiChartKindV2Schema>

export const openUiChartSeriesItemSchema = z.object({
  name: z.string(),
  values: z.array(z.number().nullable()),
  colorToken: openUiChartColorSchema.optional(),
  yAxisId: z.enum(['y', 'y1']).optional(),
  seriesType: z.enum(['line', 'bar']).optional(),
})
export type OpenUiChartSeriesItem = z.infer<typeof openUiChartSeriesItemSchema>

export const openUiChartOptionsV2Schema = z.object({
  secondaryUnit: z.string().max(32).optional(),
  stacked: z.boolean().optional(),
  showReferenceBand: z.boolean().optional(),
  referenceBandLabel: z.string().max(48).optional(),
})
export type OpenUiChartOptionsV2 = z.infer<typeof openUiChartOptionsV2Schema>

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

export const openUiKeyValueItemSchema = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  unit: z.string().optional(),
  tone: openUiToneSchema.optional(),
  mono: z.boolean().optional(),
})
export type OpenUiKeyValueItem = z.infer<typeof openUiKeyValueItemSchema>

export const openUiListItemSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  meta: z.string().optional(),
  badge: z.string().optional(),
  tone: openUiToneSchema.optional(),
})
export type OpenUiListItem = z.infer<typeof openUiListItemSchema>

export const openUiEvidenceJurisdictionSchema = z.enum([
  'cn-guideline',
  'intl-guideline',
  'pubmed',
  'preprint',
  'fda-label',
  'clinical-trial',
  'local-wiki',
])
export type OpenUiEvidenceJurisdiction = z.infer<typeof openUiEvidenceJurisdictionSchema>

export const openUiEvidencePicoSchema = z.object({
  population: z.string().optional(),
  intervention: z.string().optional(),
  comparator: z.string().optional(),
  outcome: z.string().optional(),
})
export type OpenUiEvidencePico = z.infer<typeof openUiEvidencePicoSchema>

export const openUiEvidenceFirewallTagSchema = z.enum([
  'exploratory-research',
  'verified-guideline',
  'reference-only',
])
export type OpenUiEvidenceFirewallTag = z.infer<typeof openUiEvidenceFirewallTagSchema>

export const openUiButtonVariantSchema = z.enum(['default', 'secondary', 'outline', 'ghost'])
export type OpenUiButtonVariant = z.infer<typeof openUiButtonVariantSchema>

export interface OpenUiComponentSchemaDeps {
  readonly markReactive: <T extends z.ZodType>(schema: T) => T
  readonly actionSchema: z.ZodType
  readonly version?: OpenUiLibraryVersion | undefined
}

export function createClinMeshOpenUiLeafSchemas(deps: OpenUiComponentSchemaDeps) {
  const version = deps.version ?? OPENUI_LIBRARY_VERSION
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
    Chart: version === OPENUI_LIBRARY_V1
      ? z.object({
          title: z.string(),
          kind: openUiChartKindV1Schema,
          labels: z.array(z.string()),
          series: z.array(openUiChartSeriesItemSchema),
          unit: z.string().optional(),
          referenceLow: z.number().optional(),
          referenceHigh: z.number().optional(),
        })
      : z.object({
          title: z.string(),
          kind: openUiChartKindV2Schema,
          labels: z.array(z.string()),
          series: z.array(openUiChartSeriesItemSchema),
          unit: z.string().optional(),
          referenceLow: z.number().optional(),
          referenceHigh: z.number().optional(),
          options: openUiChartOptionsV2Schema.optional(),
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
      variant: openUiButtonVariantSchema.optional(),
    }),
    // ── cm-openui-v2 leaf & safe-action components ──
    Progress: z.object({
      label: z.string(),
      value: z.number(),
      max: z.number().optional(),
      displayValue: z.string().optional(),
      tone: openUiToneSchema.optional(),
      helperText: z.string().optional(),
    }),
    KeyValue: z.object({
      items: z.array(openUiKeyValueItemSchema),
      columns: z.number().int().min(1).max(3).optional(),
      compact: z.boolean().optional(),
    }),
    List: z.object({
      items: z.array(openUiListItemSchema),
      emptyText: z.string().optional(),
      ordered: z.boolean().optional(),
    }),
    EvidenceCard: z.object({
      title: z.string(),
      source: z.string(),
      summary: z.string(),
      jurisdiction: openUiEvidenceJurisdictionSchema.optional(),
      evidenceLevel: z.string().optional(),
      pico: openUiEvidencePicoSchema.optional(),
      locator: z.string().optional(),
      firewallTag: openUiEvidenceFirewallTagSchema.optional(),
    }),
    NavButton: z.object({
      label: z.string(),
      path: z.string(),
      variant: openUiButtonVariantSchema.optional(),
    }),
    AskAssistantButton: z.object({
      label: z.string(),
      prompt: z.string(),
      variant: openUiButtonVariantSchema.optional(),
    }),
  }
}

export interface OpenUiContainerSchemaDeps<ChildRef extends z.ZodType> {
  readonly childRef: ChildRef
  readonly tabItemRef?: z.ZodType | undefined
  readonly accordionItemRef?: z.ZodType | undefined
  readonly markReactive?: (<T extends z.ZodType>(schema: T) => T) | undefined
}

export function createClinMeshOpenUiContainerSchemas<ChildRef extends z.ZodType>(
  input: ChildRef | OpenUiContainerSchemaDeps<ChildRef>,
) {
  const isDepsObj = typeof input === 'object' && input !== null && 'childRef' in input
  const childRef = isDepsObj ? input.childRef : input
  const tabItemRef = isDepsObj ? (input.tabItemRef ?? childRef) : childRef
  const accordionItemRef = isDepsObj ? (input.accordionItemRef ?? childRef) : childRef
  const reactiveOptString = isDepsObj && input.markReactive
    ? input.markReactive(z.string()).optional()
    : z.string().optional()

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
    TabItem: z.object({
      value: z.string(),
      label: z.string(),
      children: z.array(childRef),
      badge: z.string().optional(),
    }),
    Tabs: z.object({
      items: z.array(tabItemRef),
      value: reactiveOptString,
      variant: z.enum(['default', 'line']).optional(),
    }),
    AccordionItem: z.object({
      value: z.string(),
      title: z.string(),
      children: z.array(childRef),
      subtitle: z.string().optional(),
      badge: z.string().optional(),
    }),
    Accordion: z.object({
      items: z.array(accordionItemRef),
      defaultOpen: z.array(z.string()).optional(),
      multiple: z.boolean().optional(),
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
  Chart: 'Interactive clinical trend/comparison/composition chart (Chart.js: line, bar, pie, doughnut; dual Y-axis & reference band in v2). Args: (title, kind, labels, series, unit?, referenceLow?, referenceHigh?, options?)',
  Table: 'Structured clinical data table preserving units, missing values, and abnormal flags. Args: (columns, rows, emptyText?)',
  Timeline: 'Chronological clinical course or follow-up event timeline. Args: (items, emptyText?)',
  Select: 'Local reactive dropdown filter bound to a $var. Args: ($value, options, label?)',
  Slider: 'Local reactive numeric slider bound to a $var. Args: ($value, min, max, label?, step?, unit?)',
  Checkbox: 'Local reactive boolean toggle bound to a $var. Args: ($checked, label)',
  Button: 'Local state action button (ONLY @Set / @Reset / Action([...]) allowed; never formal clinical submission). Args: (label, action, variant?)',
  Tabs: 'Multi-tab interactive container (bind optional $tab var or use local state). Args: (items: TabItem[], value?, variant?)',
  TabItem: 'Single tab panel inside Tabs. Args: (value, label, children, badge?)',
  Accordion: 'Collapsible detail sections for protocols, evidence excerpts, or criteria. Args: (items: AccordionItem[], defaultOpen?, multiple?)',
  AccordionItem: 'Single collapsible section inside Accordion. Args: (value, title, children, subtitle?, badge?)',
  Progress: 'Labeled progress/attainment bar (e.g. target rate, cohort completion, verifier gates). Args: (label, value, max?, displayValue?, tone?, helperText?)',
  KeyValue: 'High-density key-value attribute grid (null renders as 暂无记录). Args: (items, columns?, compact?)',
  List: 'Structured summary list with optional ordering and status badges. Args: (items, emptyText?, ordered?)',
  EvidenceCard: 'Clinical/research evidence card with jurisdiction badge, PICO summary, locator, and mandatory clinical firewall notice. Args: (title, source, summary, jurisdiction?, evidenceLevel?, pico?, locator?, firewallTag?)',
  NavButton: 'Safe in-app navigation button (allowlisted internal paths only: /consultation, /outpatient, /inpatient, /data, /settings/...). Args: (label, path, variant?)',
  AskAssistantButton: 'Guided follow-up button that prefills the assistant input for clinician review (never auto-submits writes). Args: (label, prompt, variant?)',
}

export const CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS: Readonly<Record<ClinMeshOpenUiPatientComponentName, string>> = {
  Col: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Col,
  Row: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Row,
  Grid: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Grid,
  Card: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Card,
  Title: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Title,
  Text: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Text,
  Caption: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Caption,
  Badge: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Badge,
  Divider: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Divider,
  Callout: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Callout,
  List: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.List,
  KeyValue: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.KeyValue,
  Progress: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Progress,
  BodyAtlas: 'Interactive 3-view anatomical body diagram (front/back/abdomen). Args: (prompt, defaultView?)',
  ChoiceCards: 'Controlled single- or multi-choice option cards or quick-reply capsules. Args: (title, options, multi?, submitLabel?)',
  TimelinePills: 'Controlled onset timeline pills with optional exact date picker. Args: (title, options, allowExactDate?)',
  ScaleSlider: 'Controlled severity or temperature slider with visual tier face. Args: (title, min, max, options?)',
  NumberInputCard: 'Controlled bounded numeric input card with unit validation. Args: (title, unit, options?)',
  MedicationCheckCard: 'Controlled medication verification card listing authorized records. Args: (title, prompt?, records?)',
  DocumentUploadCard: 'Controlled external document upload prompt card. Args: (title, prompt?)',
  ConflictResolveCard: 'Controlled conflict comparison card for reconciling earlier facts. Args: (title, previousValue, currentQuote, options)',
  ConfirmCard: 'Patient previsit summary review and confirmation card. Args: (title, summary, confirmLabel?, editLabel?)',
}

export const openUiPatientChoiceOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(60),
  description: z.string().min(1).max(120).optional(),
  role: z.enum(['normal', 'deny', 'unknown', 'decline']).optional(),
  exclusive: z.boolean().optional(),
})
export type OpenUiPatientChoiceOption = z.infer<typeof openUiPatientChoiceOptionSchema>

export const openUiPatientSimpleOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(60),
})
export type OpenUiPatientSimpleOption = z.infer<typeof openUiPatientSimpleOptionSchema>

export const openUiPatientScaleTickSchema = z.object({
  value: z.number().finite(),
  label: z.string().min(1).max(24),
})
export type OpenUiPatientScaleTick = z.infer<typeof openUiPatientScaleTickSchema>

export const openUiPatientMedicationRecordSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  subtitle: z.string().max(240).optional(),
  meta: z.string().max(240).optional(),
})
export type OpenUiPatientMedicationRecord = z.infer<typeof openUiPatientMedicationRecordSchema>

export const openUiPatientScaleOptionsSchema = z.object({
  step: z.number().positive().finite().optional(),
  unit: z.string().min(1).max(16).optional(),
  scaleType: z.enum(['pain', 'symptom', 'severity', 'temperature']).optional(),
  ticks: z.array(openUiPatientScaleTickSchema).max(12).optional(),
})
export type OpenUiPatientScaleOptions = z.infer<typeof openUiPatientScaleOptionsSchema>

export const openUiPatientNumberOptionsSchema = z.object({
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().positive().finite().optional(),
  placeholder: z.string().min(1).max(60).optional(),
})
export type OpenUiPatientNumberOptions = z.infer<typeof openUiPatientNumberOptionsSchema>

export function createClinMeshOpenUiPatientLeafSchemas() {
  return {
    BodyAtlas: z.object({
      prompt: z.string(),
      defaultView: z.enum(['front', 'back', 'abdomen']).optional(),
    }),
    ChoiceCards: z.object({
      title: z.string().min(1).max(80),
      options: z.array(openUiPatientChoiceOptionSchema).min(2).max(10),
      multi: z.boolean().optional(),
      submitLabel: z.string().min(1).max(40).optional(),
    }),
    TimelinePills: z.object({
      title: z.string().min(1).max(80),
      options: z.array(openUiPatientSimpleOptionSchema).min(2).max(8),
      allowExactDate: z.boolean().optional(),
    }),
    ScaleSlider: z.object({
      title: z.string().min(1).max(80),
      min: z.number().finite(),
      max: z.number().finite(),
      options: openUiPatientScaleOptionsSchema.optional(),
    }),
    NumberInputCard: z.object({
      title: z.string().min(1).max(80),
      unit: z.string().min(1).max(20),
      options: openUiPatientNumberOptionsSchema.optional(),
    }),
    MedicationCheckCard: z.object({
      title: z.string().min(1).max(80),
      prompt: z.string().min(1).max(240).optional(),
      records: z.array(openUiPatientMedicationRecordSchema).max(32).optional(),
    }),
    DocumentUploadCard: z.object({
      title: z.string().min(1).max(80),
      prompt: z.string().min(1).max(240).optional(),
    }),
    ConflictResolveCard: z.object({
      title: z.string().min(1).max(80),
      previousValue: z.string().min(1).max(240),
      currentQuote: z.string().min(1).max(400),
      options: z.array(openUiPatientSimpleOptionSchema).min(2).max(6),
    }),
    ConfirmCard: z.object({
      title: z.string(),
      summary: z.string(),
      confirmLabel: z.string().optional(),
      editLabel: z.string().optional(),
    }),
  }
}

export const openUiValidationIssueSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  component: z.string().optional(),
  statementId: z.string().optional(),
  line: z.number().int().positive().optional(),
  argIndex: z.number().int().positive().optional(),
  argName: z.string().optional(),
  expectedSignature: z.string().optional(),
  suggestion: z.string().optional(),
}).strict()
export type OpenUiValidationIssue = z.infer<typeof openUiValidationIssueSchema>
