import { utf8ByteLength } from '@clinmesh/contracts/artifacts'
import {
  CLINMESH_OPENUI_ALLOWED_ACTION_SET,
  CLINMESH_OPENUI_ALLOWED_ACTION_STEP_SET,
  CLINMESH_OPENUI_ALLOWED_FUNCTION_SET,
  CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS,
  CLINMESH_OPENUI_FORBIDDEN_CALL_SET,
  CLINMESH_OPENUI_FORBIDDEN_LEGACY_ACTION_TYPES,
  CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS,
  CLINMESH_OPENUI_FORBIDDEN_RAW_RULES,
  CLINMESH_OPENUI_FORBIDDEN_STRING_RULES,
  CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS,
  CLINMESH_OPENUI_SAFE_ACTION_COMPONENT_SET,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_V1,
  OPENUI_LIBRARY_VERSION,
  SUPPORTED_OPENUI_LIBRARY_VERSIONS,
  createClinMeshOpenUiContainerSchemas,
  createClinMeshOpenUiLeafSchemas,
  createClinMeshOpenUiPatientLeafSchemas,
  getOpenUiAllowedComponentsForVersion,
  isSafeOpenUiNavPath,
  isSupportedOpenUiLibraryVersion,
  type OpenUiLibraryVersion,
  type OpenUiProfile,
  type OpenUiValidationIssue,
} from '@clinmesh/contracts/openui'
import {
  action,
  autoClose,
  createLibrary,
  createParser,
  createStreamingParser,
  defineComponent,
  markReactive,
  parseExpression,
  split,
  tagSchemaId,
  tokenize,
  type ASTNode,
  type ElementNode,
  type Library,
  type ParseResult,
} from '@openuidev/lang-core'
import { z } from 'zod'

export interface OpenUiValidationOptions {
  readonly mode?: 'partial' | 'final'
  readonly libraryVersion?: string
  readonly profile?: OpenUiProfile
}

export interface OpenUiValidationMetrics {
  readonly contentBytes: number
  readonly statementCount: number
  readonly astNodeCount: number
  readonly maxDepth: number
  readonly eachCallCount: number
  readonly safeActionCount?: number
}

export interface OpenUiValidationResult {
  readonly ok: boolean
  readonly libraryVersion: string
  readonly issues: readonly OpenUiValidationIssue[]
  readonly metrics: OpenUiValidationMetrics
  readonly parseResult: ParseResult | null
}

const COMPONENT_REPLACEMENT_HINTS: Readonly<Record<string, string>> = {
  Stat: 'Metric',
  Kpi: 'Metric',
  KPI: 'Metric',
  StatCard: 'Metric',
  Heading: 'Title',
  Header: 'Title',
  H1: 'Title',
  H2: 'Title',
  SectionTitle: 'Title',
  Paragraph: 'Text',
  Label: 'Text',
  Span: 'Text',
  Tab: 'TabItem',
  TabPanel: 'TabItem',
  Collapse: 'Accordion',
  CollapseItem: 'AccordionItem',
  Alert: 'Callout',
  Banner: 'Callout',
  Notice: 'Callout',
  Stack: 'Col',
  VStack: 'Col',
  Box: 'Col',
  Container: 'Col',
  HStack: 'Row',
  Flex: 'Row',
  ProgressBar: 'Progress',
  Bar: 'Progress',
  DescriptionList: 'KeyValue',
  InfoGrid: 'KeyValue',
  KV: 'KeyValue',
  LinkButton: 'NavButton',
}

function buildClinMeshServerOpenUiLibrary(
  version: OpenUiLibraryVersion,
  profile: OpenUiProfile = 'clinical',
): Required<Library<() => null>> {
  const noop = () => null
  const reactiveHelper = <T extends z.ZodType>(schema: T): T => {
    markReactive(schema)
    return schema
  }
  const leafSchemas = createClinMeshOpenUiLeafSchemas({
    markReactive: reactiveHelper,
    actionSchema: action(),
    version,
  })
  const childNodeSchema = z.any()
  tagSchemaId(childNodeSchema, 'Component')
  const tabItemRefSchema = z.any()
  tagSchemaId(tabItemRefSchema, 'TabItem')
  const accordionItemRefSchema = z.any()
  tagSchemaId(accordionItemRefSchema, 'AccordionItem')
  const containerSchemas = createClinMeshOpenUiContainerSchemas({
    childRef: childNodeSchema,
    tabItemRef: tabItemRefSchema,
    accordionItemRef: accordionItemRefSchema,
    markReactive: reactiveHelper,
  })

  if (profile === 'patient-previsit') {
    const patientLeafSchemas = createClinMeshOpenUiPatientLeafSchemas()
    return createLibrary({
      id: `${version}-patient`,
      root: 'Col',
      components: [
        defineComponent({ name: 'Col', props: containerSchemas.Col, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Col, component: noop }),
        defineComponent({ name: 'Row', props: containerSchemas.Row, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Row, component: noop }),
        defineComponent({ name: 'Grid', props: containerSchemas.Grid, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Grid, component: noop }),
        defineComponent({ name: 'Card', props: containerSchemas.Card, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Card, component: noop }),
        defineComponent({ name: 'Title', props: leafSchemas.Title, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Title, component: noop }),
        defineComponent({ name: 'Text', props: leafSchemas.Text, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Text, component: noop }),
        defineComponent({ name: 'Caption', props: leafSchemas.Caption, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Caption, component: noop }),
        defineComponent({ name: 'Badge', props: leafSchemas.Badge, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Badge, component: noop }),
        defineComponent({ name: 'Divider', props: leafSchemas.Divider, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Divider, component: noop }),
        defineComponent({ name: 'Callout', props: leafSchemas.Callout, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Callout, component: noop }),
        defineComponent({ name: 'List', props: leafSchemas.List, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.List, component: noop }),
        defineComponent({ name: 'KeyValue', props: leafSchemas.KeyValue, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.KeyValue, component: noop }),
        defineComponent({ name: 'Progress', props: leafSchemas.Progress, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Progress, component: noop }),
        defineComponent({ name: 'BodyAtlas', props: patientLeafSchemas.BodyAtlas, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.BodyAtlas, component: noop }),
        defineComponent({ name: 'ChoiceCards', props: patientLeafSchemas.ChoiceCards, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ChoiceCards, component: noop }),
        defineComponent({ name: 'TimelinePills', props: patientLeafSchemas.TimelinePills, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.TimelinePills, component: noop }),
        defineComponent({ name: 'ScaleSlider', props: patientLeafSchemas.ScaleSlider, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ScaleSlider, component: noop }),
        defineComponent({ name: 'NumberInputCard', props: patientLeafSchemas.NumberInputCard, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.NumberInputCard, component: noop }),
        defineComponent({ name: 'MedicationCheckCard', props: patientLeafSchemas.MedicationCheckCard, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.MedicationCheckCard, component: noop }),
        defineComponent({ name: 'DocumentUploadCard', props: patientLeafSchemas.DocumentUploadCard, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.DocumentUploadCard, component: noop }),
        defineComponent({ name: 'ConflictResolveCard', props: patientLeafSchemas.ConflictResolveCard, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ConflictResolveCard, component: noop }),
        defineComponent({ name: 'ConfirmCard', props: patientLeafSchemas.ConfirmCard, description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ConfirmCard, component: noop }),
      ],
      componentGroups: [
        { name: 'Patient Layout & Typography', components: ['Col', 'Row', 'Grid', 'Card', 'Title', 'Text', 'Caption', 'Badge', 'Divider', 'Callout', 'List', 'KeyValue', 'Progress'] },
        {
          name: 'Patient Previsit Intake Controls',
          components: [
            'BodyAtlas',
            'ChoiceCards',
            'TimelinePills',
            'ScaleSlider',
            'NumberInputCard',
            'MedicationCheckCard',
            'DocumentUploadCard',
            'ConflictResolveCard',
            'ConfirmCard',
          ],
        },
      ],
    })
  }

  const v1Components = [
    defineComponent({ name: 'Col', props: containerSchemas.Col, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Col, component: noop }),
    defineComponent({ name: 'Row', props: containerSchemas.Row, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Row, component: noop }),
    defineComponent({ name: 'Grid', props: containerSchemas.Grid, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Grid, component: noop }),
    defineComponent({ name: 'Card', props: containerSchemas.Card, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Card, component: noop }),
    defineComponent({ name: 'Title', props: leafSchemas.Title, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Title, component: noop }),
    defineComponent({ name: 'Text', props: leafSchemas.Text, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Text, component: noop }),
    defineComponent({ name: 'Caption', props: leafSchemas.Caption, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Caption, component: noop }),
    defineComponent({ name: 'Badge', props: leafSchemas.Badge, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Badge, component: noop }),
    defineComponent({ name: 'Divider', props: leafSchemas.Divider, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Divider, component: noop }),
    defineComponent({ name: 'Callout', props: leafSchemas.Callout, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Callout, component: noop }),
    defineComponent({ name: 'Metric', props: leafSchemas.Metric, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Metric, component: noop }),
    defineComponent({ name: 'Chart', props: leafSchemas.Chart, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Chart, component: noop }),
    defineComponent({ name: 'Table', props: leafSchemas.Table, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Table, component: noop }),
    defineComponent({ name: 'Timeline', props: leafSchemas.Timeline, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Timeline, component: noop }),
    defineComponent({ name: 'Select', props: leafSchemas.Select, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Select, component: noop }),
    defineComponent({ name: 'Slider', props: leafSchemas.Slider, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Slider, component: noop }),
    defineComponent({ name: 'Checkbox', props: leafSchemas.Checkbox, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Checkbox, component: noop }),
    defineComponent({ name: 'Button', props: leafSchemas.Button, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Button, component: noop }),
  ]

  if (version === OPENUI_LIBRARY_V1) {
    return createLibrary({
      id: OPENUI_LIBRARY_V1,
      root: 'Col',
      components: v1Components,
      componentGroups: [
        { name: 'Layout & Typography', components: ['Col', 'Row', 'Grid', 'Card', 'Title', 'Text', 'Caption', 'Badge', 'Divider', 'Callout', 'Metric'] },
        { name: 'Clinical Data Display', components: ['Chart', 'Table', 'Timeline'] },
        { name: 'Local Read-Only Controls', components: ['Select', 'Slider', 'Checkbox', 'Button'] },
      ],
    })
  }

  const v2Components = [
    ...v1Components,
    defineComponent({ name: 'Tabs', props: containerSchemas.Tabs, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Tabs, component: noop }),
    defineComponent({ name: 'TabItem', props: containerSchemas.TabItem, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.TabItem, component: noop }),
    defineComponent({ name: 'Accordion', props: containerSchemas.Accordion, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Accordion, component: noop }),
    defineComponent({ name: 'AccordionItem', props: containerSchemas.AccordionItem, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.AccordionItem, component: noop }),
    defineComponent({ name: 'Progress', props: leafSchemas.Progress, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Progress, component: noop }),
    defineComponent({ name: 'KeyValue', props: leafSchemas.KeyValue, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.KeyValue, component: noop }),
    defineComponent({ name: 'List', props: leafSchemas.List, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.List, component: noop }),
    defineComponent({ name: 'EvidenceCard', props: leafSchemas.EvidenceCard, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.EvidenceCard, component: noop }),
    defineComponent({ name: 'NavButton', props: leafSchemas.NavButton, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.NavButton, component: noop }),
    defineComponent({ name: 'AskAssistantButton', props: leafSchemas.AskAssistantButton, description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.AskAssistantButton, component: noop }),
  ]

  return createLibrary({
    id: version,
    root: 'Col',
    components: v2Components,
    componentGroups: [
      { name: 'Layout & Typography', components: ['Col', 'Row', 'Grid', 'Card', 'Title', 'Text', 'Caption', 'Badge', 'Divider', 'Callout', 'Metric'] },
      { name: 'Clinical Data Display', components: ['Chart', 'Table', 'Timeline', 'Progress', 'KeyValue', 'List', 'EvidenceCard'] },
      { name: 'Structured Containers (v2)', components: ['Tabs', 'TabItem', 'Accordion', 'AccordionItem'] },
      { name: 'Local Read-Only & Safe Navigation Controls', components: ['Select', 'Slider', 'Checkbox', 'Button', 'NavButton', 'AskAssistantButton'] },
    ],
  })
}

const libraryCache = new Map<string, Required<Library<() => null>>>()
const schemaCache = new Map<string, ReturnType<Required<Library<() => null>>['toJSONSchema']>>()
const parserCache = new Map<string, ReturnType<typeof createParser>>()
const signatureCache = new Map<string, Readonly<Record<string, string>>>()
const guidelineCache = new Map<string, string>()

function cacheKey(version: OpenUiLibraryVersion, profile: OpenUiProfile): string {
  return `${profile}:${version}`
}

export function getClinMeshServerOpenUiLibrary(
  version: OpenUiLibraryVersion = OPENUI_LIBRARY_VERSION,
  profile: OpenUiProfile = 'clinical',
): Required<Library<() => null>> {
  const key = cacheKey(version, profile)
  let cached = libraryCache.get(key)
  if (cached === undefined) {
    cached = buildClinMeshServerOpenUiLibrary(version, profile)
    libraryCache.set(key, cached)
  }
  return cached
}

function getServerOpenUiSchema(version: OpenUiLibraryVersion, profile: OpenUiProfile) {
  const key = cacheKey(version, profile)
  let cached = schemaCache.get(key)
  if (cached === undefined) {
    cached = getClinMeshServerOpenUiLibrary(version, profile).toJSONSchema()
    schemaCache.set(key, cached)
  }
  return cached
}

function getServerOpenUiParser(version: OpenUiLibraryVersion, profile: OpenUiProfile) {
  const key = cacheKey(version, profile)
  let cached = parserCache.get(key)
  if (cached === undefined) {
    cached = createParser(getServerOpenUiSchema(version, profile), 'Col')
    parserCache.set(key, cached)
  }
  return cached
}

function getServerOpenUiSignatures(
  version: OpenUiLibraryVersion,
  profile: OpenUiProfile,
): Readonly<Record<string, string>> {
  const key = cacheKey(version, profile)
  let cached = signatureCache.get(key)
  if (cached === undefined) {
    const spec = getClinMeshServerOpenUiLibrary(version, profile).toSpec()
    const map: Record<string, string> = {}
    for (const [name, def] of Object.entries(spec.components)) {
      map[name] = def.signature
    }
    signatureCache.set(key, map)
    cached = map
  }
  return cached
}

export function buildClinMeshOpenUiGuideline(
  version: OpenUiLibraryVersion = OPENUI_LIBRARY_VERSION,
  profile: OpenUiProfile = 'clinical',
): string {
  const key = cacheKey(version, profile)
  const cached = guidelineCache.get(key)
  if (cached !== undefined) return cached

  const spec = getClinMeshServerOpenUiLibrary(version, profile).toSpec()
  const signatureLines = Object.values(spec.components).map(
    def => `- \`${def.signature}\`${def.description ? ` — ${def.description}` : ''}`,
  )
  const v2Note = profile === 'patient-previsit'
    ? '- **患者预问诊受控模式**：仅开放安全展示组件与 `BodyAtlas`、`ChoiceCards`、`TimelinePills`、`ScaleSlider`、`NumberInputCard`、`MedicationCheckCard`、`DocumentUploadCard`、`ConflictResolveCard`、`ConfirmCard`；禁止输出任何站内导航、图表、临床诊断指令或外部链接。'
    : version === OPENUI_LIBRARY_V1
      ? '- 当前为 `cm-openui-v1` 兼容版本（18 个基础组件，Chart 仅支持 `line` / `bar`）。'
      : '- **v2 增强能力**：支持 `Tabs`/`TabItem`、`Accordion`/`AccordionItem`、`Progress`、`KeyValue`、`List`、`EvidenceCard`（临床参考证据标注）、`NavButton`（仅站内白名单路径）、`AskAssistantButton`（仅预填助手输入框，绝不自动提交）以及 `Chart` 的 `pie`/`doughnut`、双 Y 轴（`y1`）与参考带；如需再次确认白名单签名，请调用 `load_ui_guidelines({ modules: ["openui"] })`。'

  const guideline = [
    `## 模块：ClinMesh OpenUI Lang 声明式原生小组件规范（${version}）`,
    '- **适用场景**：优先用于临床生命体征/检验趋势图、多页签对比表、循证证据卡、病程/随访时间轴与本地情景推演；复杂自由 HTML/SVG/单文件导出仍使用 `show_widget` 或 `create_artifact`。',
    '- **语法规则**：每行一条 `id = Expression` 语句，入口必须定义 `root = Col([...])`；组件参数严格按位置传参；响应变量使用 `$var = 默认值`，本地控件（`Select` / `Slider` / `Checkbox` / `Tabs`）直接绑定 `$var`，`Button` 仅允许 `@Set($var, expr)` / `@Reset($var)` / `Action([...])`。',
    v2Note,
    '- **允许纯函数**：`@Count`, `@First`, `@Last`, `@Sum`, `@Avg`, `@Min`, `@Max`, `@Sort`, `@Filter`, `@Round`, `@Abs`, `@Floor`, `@Ceil`, `@Each`。',
    '- **临床安全与真实性红线**：严禁使用 `Query`、`Mutation`、`@Run`、`@OpenUrl`、`@ToAssistant`、未注册组件、外部 `http(s)://` URL 或内联 HTML/脚本；严禁编造缺失数值（缺失请填 `null` 或明确标“暂无记录”）；必须完整保留单位、参考区间、时间与 `sources` 出处；情景推演必须附 `Callout(..., "warning")` 标明“情景推演/假设参数，非正式医嘱或预约”。',
    '',
    '### 注册组件签名（按位置传参）',
    ...signatureLines,
    '',
    '### 精简示例',
    '```openui',
    'root = Col([title, controls, chart, notice], "md")',
    '$range = "30d"',
    'title = Title("近期收缩压趋势", "md")',
    'controls = Select($range, [{value: "7d", label: "近 7 天"}, {value: "30d", label: "近 30 天"}], "时间范围")',
    'chart = Chart("收缩压趋势", "line", $range == "7d" ? ["11-26", "11-29", "12-02"] : ["11-05", "11-15", "11-26", "11-29", "12-02"], [{name: "收缩压", values: $range == "7d" ? [142, 138, 134] : [152, 146, 142, 138, 134], colorToken: "chart-1"}], "mmHg", 90, 140)',
    'notice = Callout("数据说明", "以上仅作只读趋势展示，不自动写入病历或医嘱。", "info")',
    '```',
  ].join('\n')
  guidelineCache.set(key, guideline)
  return guideline
}

interface AstWalkCounters {
  astNodeCount: number
  maxDepth: number
  eachCallCount: number
  safeActionCount: number
}

function buildStatementLineMap(source: string): ReadonlyMap<string, number> {
  const map = new Map<string, number>()
  const lines = source.replaceAll('\r\n', '\n').split('\n')
  for (let idx = 0; idx < lines.length; idx += 1) {
    const match = /^\s*(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[idx] ?? '')
    if (match && !map.has(match[1]!)) {
      map.set(match[1]!, idx + 1)
    }
  }
  return map
}

function validateButtonActionAst(
  actionNode: ASTNode,
  statementId: string,
  line: number | undefined,
  signatures: Readonly<Record<string, string>>,
  issues: OpenUiValidationIssue[],
): void {
  if (actionNode.k !== 'Comp' || !CLINMESH_OPENUI_ALLOWED_ACTION_SET.has(actionNode.name)) {
    issues.push({
      code: 'forbidden-action-object',
      message: 'Button 动作仅允许使用 Action([...])、@Set(...) 或 @Reset(...)，禁止传入对象字面量或其它动作。',
      component: 'Button',
      statementId,
      ...(line !== undefined ? { line } : {}),
      argIndex: 2,
      argName: 'action',
      ...(signatures.Button ? { expectedSignature: signatures.Button } : {}),
      suggestion: '将 Button 第 2 个参数改为 @Set($var, value) 或 Action([@Set(...), @Reset(...)])。',
    })
    return
  }
  if (actionNode.name === 'Action') {
    const stepsArg = actionNode.args[0]
    if (!stepsArg || stepsArg.k !== 'Arr') {
      issues.push({
        code: 'forbidden-action-object',
        message: 'Action(...) 仅允许传入由 @Set / @Reset 组成的步骤数组。',
        component: 'Button',
        statementId,
        ...(line !== undefined ? { line } : {}),
        argIndex: 2,
        argName: 'action',
      })
      return
    }
    for (const step of stepsArg.els) {
      if (step.k !== 'Comp' || !CLINMESH_OPENUI_ALLOWED_ACTION_STEP_SET.has(step.name)) {
        issues.push({
          code: 'forbidden-action-object',
          message: 'Action([...]) 中仅允许包含 @Set 或 @Reset 局部只读动作步骤。',
          component: 'Button',
          statementId,
          ...(line !== undefined ? { line } : {}),
          argIndex: 2,
          argName: 'action',
        })
      }
    }
  }
}

function validateNavPathNode(
  pathNode: ASTNode | undefined,
  statementId: string,
  line: number | undefined,
  signatures: Readonly<Record<string, string>>,
  issues: OpenUiValidationIssue[],
): void {
  if (!pathNode) {
    issues.push({
      code: 'invalid-nav-path',
      message: 'NavButton 缺少第 2 个必填参数 path（站内白名单路径）。',
      component: 'NavButton',
      statementId,
      ...(line !== undefined ? { line } : {}),
      argIndex: 2,
      argName: 'path',
      ...(signatures.NavButton ? { expectedSignature: signatures.NavButton } : {}),
      suggestion: '请传入站内白名单路径，如 "/consultation"、"/outpatient"、"/data" 或 "/settings"。',
    })
    return
  }
  if (pathNode.k === 'Str') {
    if (!isSafeOpenUiNavPath(pathNode.v)) {
      issues.push({
        code: 'invalid-nav-path',
        message: `NavButton 路径 "${pathNode.v}" 不在站内安全路径白名单内（禁止外部 URL、/api/*、/fhir/* 或路径穿越）。`,
        component: 'NavButton',
        statementId,
        ...(line !== undefined ? { line } : {}),
        argIndex: 2,
        argName: 'path',
        ...(signatures.NavButton ? { expectedSignature: signatures.NavButton } : {}),
        suggestion: '请改用受控站内空间路径，如 "/consultation"、"/outpatient"、"/inpatient"、"/data" 或 "/settings"。',
      })
    }
    return
  }
  if (pathNode.k === 'Ternary') {
    validateNavPathNode(pathNode.then, statementId, line, signatures, issues)
    validateNavPathNode(pathNode.else, statementId, line, signatures, issues)
    return
  }
  issues.push({
    code: 'invalid-nav-path',
    message: 'NavButton 的 path 参数必须为静态字符串字面量或由静态安全路径组成的三元表达式。',
    component: 'NavButton',
    statementId,
    ...(line !== undefined ? { line } : {}),
    argIndex: 2,
    argName: 'path',
    ...(signatures.NavButton ? { expectedSignature: signatures.NavButton } : {}),
  })
}

function validateAssistantPromptNode(
  promptNode: ASTNode | undefined,
  statementId: string,
  line: number | undefined,
  signatures: Readonly<Record<string, string>>,
  issues: OpenUiValidationIssue[],
): void {
  if (!promptNode) {
    issues.push({
      code: 'invalid-assistant-prompt',
      message: 'AskAssistantButton 缺少第 2 个必填参数 prompt。',
      component: 'AskAssistantButton',
      statementId,
      ...(line !== undefined ? { line } : {}),
      argIndex: 2,
      argName: 'prompt',
      ...(signatures.AskAssistantButton ? { expectedSignature: signatures.AskAssistantButton } : {}),
    })
    return
  }
  if (promptNode.k === 'Str') {
    const text = promptNode.v.trim()
    if (text.length === 0 || text.length > OPENUI_BUDGETS.maxAssistantPromptChars) {
      issues.push({
        code: 'invalid-assistant-prompt',
        message: `AskAssistantButton 的 prompt 长度必须在 1–${OPENUI_BUDGETS.maxAssistantPromptChars} 字符之间（当前 ${text.length}）。`,
        component: 'AskAssistantButton',
        statementId,
        ...(line !== undefined ? { line } : {}),
        argIndex: 2,
        argName: 'prompt',
        ...(signatures.AskAssistantButton ? { expectedSignature: signatures.AskAssistantButton } : {}),
      })
    }
    return
  }
  if (promptNode.k === 'Ternary') {
    validateAssistantPromptNode(promptNode.then, statementId, line, signatures, issues)
    validateAssistantPromptNode(promptNode.else, statementId, line, signatures, issues)
  }
}

function inspectAstNode(
  node: ASTNode,
  statementId: string,
  line: number | undefined,
  allowedComponents: ReadonlySet<string>,
  signatures: Readonly<Record<string, string>>,
  depth: number,
  eachDepth: number,
  counters: AstWalkCounters,
  issues: OpenUiValidationIssue[],
): void {
  counters.astNodeCount += 1
  if (depth > counters.maxDepth) {
    counters.maxDepth = depth
  }
  if (counters.astNodeCount > OPENUI_BUDGETS.maxAstNodes) {
    if (!issues.some(item => item.code === 'ast-node-budget-exceeded')) {
      issues.push({
        code: 'ast-node-budget-exceeded',
        message: `OpenUI AST 节点数量超过上限（${OPENUI_BUDGETS.maxAstNodes}）。`,
        statementId,
        ...(line !== undefined ? { line } : {}),
      })
    }
    return
  }
  if (depth > OPENUI_BUDGETS.maxNestingDepth) {
    if (!issues.some(item => item.code === 'ast-depth-budget-exceeded')) {
      issues.push({
        code: 'ast-depth-budget-exceeded',
        message: `OpenUI 表达式嵌套深度超过上限（${OPENUI_BUDGETS.maxNestingDepth}）。`,
        statementId,
        ...(line !== undefined ? { line } : {}),
      })
    }
    return
  }

  switch (node.k) {
    case 'Str': {
      if (node.v.length > OPENUI_BUDGETS.maxStringLength) {
        issues.push({
          code: 'string-length-exceeded',
          message: `字符串字面量超过上限（${OPENUI_BUDGETS.maxStringLength} 字符）。`,
          statementId,
          ...(line !== undefined ? { line } : {}),
        })
      }
      for (const rule of CLINMESH_OPENUI_FORBIDDEN_STRING_RULES) {
        if (rule.regex.test(node.v)) {
          issues.push({
            code: rule.code,
            message: `OpenUI 程序包含被禁止的${rule.label}。`,
            statementId,
            ...(line !== undefined ? { line } : {}),
          })
        }
      }
      break
    }
    case 'Num': {
      if (!Number.isFinite(node.v)) {
        issues.push({
          code: 'non-finite-number',
          message: 'OpenUI 程序包含非有限数值（NaN/Infinity）。',
          statementId,
          ...(line !== undefined ? { line } : {}),
        })
      }
      break
    }
    case 'Arr': {
      if (node.els.length > OPENUI_BUDGETS.maxArrayItems) {
        issues.push({
          code: 'array-size-exceeded',
          message: `数组长度（${node.els.length}）超过上限（${OPENUI_BUDGETS.maxArrayItems}）。`,
          statementId,
          ...(line !== undefined ? { line } : {}),
        })
      }
      for (const el of node.els) {
        inspectAstNode(el, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      }
      break
    }
    case 'Obj': {
      for (const [key, val] of node.entries) {
        if (
          key === 'type'
          && val.k === 'Str'
          && CLINMESH_OPENUI_FORBIDDEN_LEGACY_ACTION_TYPES.has(val.v.trim().toLowerCase())
        ) {
          issues.push({
            code: 'forbidden-action-object',
            message: `不允许使用受禁动作对象类型 "${val.v}"。`,
            statementId,
            ...(line !== undefined ? { line } : {}),
          })
        }
        inspectAstNode(val, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      }
      break
    }
    case 'RuntimeRef': {
      issues.push({
        code: 'forbidden-runtime-ref',
        message: `不允许在只读 OpenUI 中引用 Query/Mutation "${node.n}"。`,
        statementId,
        ...(line !== undefined ? { line } : {}),
      })
      break
    }
    case 'Comp': {
      const name = node.name
      let nextEachDepth = eachDepth
      if (CLINMESH_OPENUI_FORBIDDEN_CALL_SET.has(name)) {
        issues.push({
          code: 'forbidden-call',
          message: `禁止调用受限组件或动作 "${name}"。`,
          component: name,
          statementId,
          ...(line !== undefined ? { line } : {}),
          suggestion: name === 'OpenUrl'
            ? '禁止打开外部链接；站内跳转请改用 cm-openui-v2 的 NavButton(label, "/data")。'
            : name === 'ToAssistant'
              ? '禁止自动向助手发送消息；请改用 cm-openui-v2 的 AskAssistantButton(label, prompt)（仅预填待医生审阅）。'
              : '请移除该受限调用，改用白名单只读展示组件。',
        })
      } else if (CLINMESH_OPENUI_ALLOWED_FUNCTION_SET.has(name)) {
        if (name === 'Each') {
          if (eachDepth >= 1) {
            issues.push({
              code: 'nested-each-forbidden',
              message: '禁止嵌套调用 @Each，以防止组合级渲染膨胀。',
              component: name,
              statementId,
              ...(line !== undefined ? { line } : {}),
            })
          }
          nextEachDepth = eachDepth + 1
          counters.eachCallCount += 1
          if (counters.eachCallCount > OPENUI_BUDGETS.maxEachCalls) {
            issues.push({
              code: 'each-budget-exceeded',
              message: `@Each 调用次数超过上限（${OPENUI_BUDGETS.maxEachCalls}）。`,
              component: name,
              statementId,
              ...(line !== undefined ? { line } : {}),
            })
          }
        }
      } else if (
        !allowedComponents.has(name)
        && !CLINMESH_OPENUI_ALLOWED_ACTION_SET.has(name)
      ) {
        const hintTarget = COMPONENT_REPLACEMENT_HINTS[name]
        const suggestion = hintTarget && allowedComponents.has(hintTarget)
          ? `请改用已注册组件 "${hintTarget}"（签名：${signatures[hintTarget] ?? hintTarget}）。`
          : '请调用 load_ui_guidelines({ modules: ["openui"] }) 确认白名单组件名与签名。'
        issues.push({
          code: node.fn ? 'disallowed-function' : 'unknown-component',
          message: `未在当前 OpenUI 组件库白名单中注册的调用 "${name}"。`,
          component: name,
          statementId,
          ...(line !== undefined ? { line } : {}),
          suggestion,
        })
      }

      if (name === 'Button' && node.args.length >= 2 && node.args[1] !== undefined) {
        validateButtonActionAst(node.args[1], statementId, line, signatures, issues)
      }
      if (CLINMESH_OPENUI_SAFE_ACTION_COMPONENT_SET.has(name) && allowedComponents.has(name)) {
        counters.safeActionCount += 1
        if (counters.safeActionCount > OPENUI_BUDGETS.maxSafeActionButtons) {
          if (!issues.some(i => i.code === 'safe-action-budget-exceeded')) {
            issues.push({
              code: 'safe-action-budget-exceeded',
              message: `NavButton 与 AskAssistantButton 总数超过上限（${OPENUI_BUDGETS.maxSafeActionButtons}）。`,
              component: name,
              statementId,
              ...(line !== undefined ? { line } : {}),
            })
          }
        }
        if (name === 'NavButton') {
          validateNavPathNode(node.args[1], statementId, line, signatures, issues)
        } else if (name === 'AskAssistantButton') {
          validateAssistantPromptNode(node.args[1], statementId, line, signatures, issues)
        }
      }
      for (const arg of node.args) {
        inspectAstNode(arg, statementId, line, allowedComponents, signatures, depth + 1, nextEachDepth, counters, issues)
      }
      break
    }
    case 'BinOp': {
      inspectAstNode(node.left, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.right, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'UnaryOp': {
      inspectAstNode(node.operand, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Ternary': {
      inspectAstNode(node.cond, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.then, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.else, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Member': {
      if (CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS.has(node.field)) {
        issues.push({
          code: 'forbidden-member-access',
          message: `禁止访问原型链属性 "${node.field}"。`,
          statementId,
          ...(line !== undefined ? { line } : {}),
        })
      }
      inspectAstNode(node.obj, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Index': {
      inspectAstNode(node.obj, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.index, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Assign': {
      inspectAstNode(node.value, statementId, line, allowedComponents, signatures, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Ref': {
      if (CLINMESH_OPENUI_FORBIDDEN_CALL_SET.has(node.n)) {
        issues.push({
          code: 'forbidden-call',
          message: `禁止调用受限组件或动作 "${node.n}"。`,
          component: node.n,
          statementId,
          ...(line !== undefined ? { line } : {}),
        })
      }
      break
    }
    case 'Bool':
    case 'Null':
    case 'Ph':
    case 'StateRef':
      break
  }
}

function inspectElementDataBudgets(
  node: ElementNode,
  statementLineById: ReadonlyMap<string, number>,
  issues: OpenUiValidationIssue[],
  depth = 0,
): void {
  const line = node.statementId ? statementLineById.get(node.statementId) : undefined
  if (depth > OPENUI_BUDGETS.maxNestingDepth) {
    issues.push({
      code: 'element-depth-exceeded',
      message: `组件树深度超过上限（${OPENUI_BUDGETS.maxNestingDepth}）。`,
      component: node.typeName,
      ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
      ...(line !== undefined ? { line } : {}),
    })
    return
  }

  if (node.typeName === 'Chart') {
    const series = node.props.series
    if (Array.isArray(series)) {
      if (series.length > OPENUI_BUDGETS.maxSeriesCount) {
        issues.push({
          code: 'chart-series-exceeded',
          message: `图表序列数量（${series.length}）超过上限（${OPENUI_BUDGETS.maxSeriesCount}）。`,
          component: 'Chart',
          ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
          ...(line !== undefined ? { line } : {}),
        })
      }
      for (const item of series) {
        if (typeof item === 'object' && item !== null && Array.isArray((item as { values?: unknown }).values)) {
          const values = (item as { values: unknown[] }).values
          if (values.length > OPENUI_BUDGETS.maxSeriesPoints) {
            issues.push({
              code: 'chart-points-exceeded',
              message: `图表数据点数量（${values.length}）超过上限（${OPENUI_BUDGETS.maxSeriesPoints}）。`,
              component: 'Chart',
              ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
              ...(line !== undefined ? { line } : {}),
            })
          }
        }
      }
    }
  } else if (node.typeName === 'Table') {
    const columns = node.props.columns
    const rows = node.props.rows
    if (Array.isArray(columns) && columns.length > OPENUI_BUDGETS.maxTableColumns) {
      issues.push({
        code: 'table-columns-exceeded',
        message: `表格列数（${columns.length}）超过上限（${OPENUI_BUDGETS.maxTableColumns}）。`,
        component: 'Table',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
    if (Array.isArray(rows) && rows.length > OPENUI_BUDGETS.maxTableRows) {
      issues.push({
        code: 'table-rows-exceeded',
        message: `表格行数（${rows.length}）超过上限（${OPENUI_BUDGETS.maxTableRows}）。`,
        component: 'Table',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
  } else if (node.typeName === 'Timeline') {
    const items = node.props.items
    if (Array.isArray(items) && items.length > OPENUI_BUDGETS.maxTimelineItems) {
      issues.push({
        code: 'timeline-items-exceeded',
        message: `时间轴事件数量（${items.length}）超过上限（${OPENUI_BUDGETS.maxTimelineItems}）。`,
        component: 'Timeline',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
  } else if (node.typeName === 'Tabs') {
    const items = node.props.items
    if (Array.isArray(items) && items.length > OPENUI_BUDGETS.maxTabItems) {
      issues.push({
        code: 'tabs-items-exceeded',
        message: `Tabs 页签数量（${items.length}）超过上限（${OPENUI_BUDGETS.maxTabItems}）。`,
        component: 'Tabs',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
  } else if (node.typeName === 'Accordion') {
    const items = node.props.items
    if (Array.isArray(items) && items.length > OPENUI_BUDGETS.maxAccordionItems) {
      issues.push({
        code: 'accordion-items-exceeded',
        message: `Accordion 折叠项数量（${items.length}）超过上限（${OPENUI_BUDGETS.maxAccordionItems}）。`,
        component: 'Accordion',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
  } else if (node.typeName === 'KeyValue') {
    const items = node.props.items
    if (Array.isArray(items) && items.length > OPENUI_BUDGETS.maxKeyValueItems) {
      issues.push({
        code: 'keyvalue-items-exceeded',
        message: `KeyValue 条目数量（${items.length}）超过上限（${OPENUI_BUDGETS.maxKeyValueItems}）。`,
        component: 'KeyValue',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
  } else if (node.typeName === 'List') {
    const items = node.props.items
    if (Array.isArray(items) && items.length > OPENUI_BUDGETS.maxListItems) {
      issues.push({
        code: 'list-items-exceeded',
        message: `List 列表项数量（${items.length}）超过上限（${OPENUI_BUDGETS.maxListItems}）。`,
        component: 'List',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
        ...(line !== undefined ? { line } : {}),
      })
    }
  }

  for (const childPropKey of ['children', 'items'] as const) {
    const childList = node.props[childPropKey]
    if (Array.isArray(childList)) {
      for (const child of childList) {
        if (typeof child === 'object' && child !== null && (child as { type?: unknown }).type === 'element') {
          inspectElementDataBudgets(child as ElementNode, statementLineById, issues, depth + 1)
        }
      }
    }
  }
}

function deduplicateIssues(issues: readonly OpenUiValidationIssue[]): OpenUiValidationIssue[] {
  const seen = new Set<string>()
  const out: OpenUiValidationIssue[] = []
  for (const issue of issues) {
    const key = `${issue.code}::${issue.statementId ?? ''}::${issue.component ?? ''}::${issue.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(issue)
  }
  return out
}

export function validateClinMeshOpenUiProgram(
  program: string,
  options: OpenUiValidationOptions = {},
): OpenUiValidationResult {
  const mode = options.mode ?? 'final'
  const libraryVersion = options.libraryVersion ?? OPENUI_LIBRARY_VERSION
  const profile: OpenUiProfile = options.profile ?? 'clinical'
  const contentBytes = utf8ByteLength(program)
  const issues: OpenUiValidationIssue[] = []
  const counters: AstWalkCounters = { astNodeCount: 0, maxDepth: 0, eachCallCount: 0, safeActionCount: 0 }

  if (!isSupportedOpenUiLibraryVersion(libraryVersion)) {
    issues.push({
      code: 'unsupported-library-version',
      message: `不支持的 OpenUI 组件库版本 "${libraryVersion}"（当前支持：${SUPPORTED_OPENUI_LIBRARY_VERSIONS.join(', ')}）。`,
    })
  }

  if (program.trim().length === 0) {
    issues.push({
      code: 'empty-program',
      message: 'OpenUI 程序正文不能为空。',
    })
  }

  if (contentBytes > OPENUI_BUDGETS.maxProgramBytes) {
    issues.push({
      code: 'program-bytes-exceeded',
      message: `OpenUI 程序体积（${contentBytes} 字节）超过 ${OPENUI_BUDGETS.maxProgramBytes} 字节上限。`,
    })
  }

  for (const rule of CLINMESH_OPENUI_FORBIDDEN_RAW_RULES) {
    if (rule.regex.test(program)) {
      issues.push({
        code: rule.code,
        message: `OpenUI 程序包含被禁止的${rule.label}。`,
      })
    }
  }

  if (issues.length > 0 || !isSupportedOpenUiLibraryVersion(libraryVersion)) {
    return {
      ok: false,
      libraryVersion,
      issues: deduplicateIssues(issues),
      metrics: { contentBytes, statementCount: 0, astNodeCount: 0, maxDepth: 0, eachCallCount: 0, safeActionCount: 0 },
      parseResult: null,
    }
  }

  const allowedComponents = getOpenUiAllowedComponentsForVersion(libraryVersion, profile)
  const signatures = getServerOpenUiSignatures(libraryVersion, profile)
  const statementLineById = buildStatementLineMap(program)
  const normalizedSource = mode === 'partial' ? autoClose(program).text : program
  let statementCount = 0
  try {
    const tokens = tokenize(normalizedSource)
    const statements = split(tokens)
    statementCount = statements.length
    if (statementCount > OPENUI_BUDGETS.maxStatements) {
      issues.push({
        code: 'statement-budget-exceeded',
        message: `OpenUI 语句数量（${statementCount}）超过上限（${OPENUI_BUDGETS.maxStatements}）。`,
      })
    } else {
      for (const stmt of statements) {
        const line = statementLineById.get(stmt.id)
        // Defense-in-depth token scan: prevents parser-differential bypasses where trailing tokens
        // after an unparsed PascalCase/builtin token (e.g. `OpenUrl("https://...")`) are dropped.
        for (const tok of stmt.tokens) {
          if (typeof tok.v !== 'string') continue
          if ((tok.t === 17 || tok.t === 35) && CLINMESH_OPENUI_FORBIDDEN_CALL_SET.has(tok.v)) {
            issues.push({
              code: 'forbidden-call',
              message: `禁止调用受限组件或动作 "${tok.v}"。`,
              component: tok.v,
              statementId: stmt.id,
              ...(line !== undefined ? { line } : {}),
            })
          } else if (tok.t === 14) {
            for (const rule of CLINMESH_OPENUI_FORBIDDEN_STRING_RULES) {
              if (rule.regex.test(tok.v)) {
                issues.push({
                  code: rule.code,
                  message: `OpenUI 程序包含被禁止的${rule.label}。`,
                  statementId: stmt.id,
                  ...(line !== undefined ? { line } : {}),
                })
              }
            }
          }
        }
        const ast = parseExpression(stmt.tokens)
        inspectAstNode(ast, stmt.id, line, allowedComponents, signatures, 1, 0, counters, issues)
      }
    }
  } catch (error) {
    issues.push({
      code: mode === 'partial' ? 'partial-parse-incomplete' : 'parse-exception',
      message: error instanceof Error ? error.message : String(error),
    })
  }

  let parseResult: ParseResult | null = null
  try {
    if (mode === 'partial') {
      const sp = createStreamingParser(getServerOpenUiSchema(libraryVersion, profile), 'Col')
      parseResult = sp.set(program, false)
    } else {
      parseResult = getServerOpenUiParser(libraryVersion, profile).parse(program)
    }
  } catch (error) {
    issues.push({
      code: 'parse-exception',
      message: error instanceof Error ? error.message : String(error),
    })
  }

  if (parseResult !== null) {
    if (parseResult.queryStatements.length > 0 || parseResult.mutationStatements.length > 0) {
      issues.push({
        code: 'forbidden-tool-statement',
        message: '只读 OpenUI 禁止声明 Query() 或 Mutation() 服务端调用。',
      })
    }
    if (mode === 'final') {
      if (parseResult.meta.incomplete) {
        issues.push({
          code: 'incomplete-program',
          message: 'OpenUI 程序语法未闭合，存在截断。',
        })
      }
      if (parseResult.root === null) {
        issues.push({
          code: 'no-root',
          message: 'OpenUI 程序缺少有效的 root = Col(...) 根节点。',
        })
      } else if (parseResult.root.typeName !== 'Col') {
        const rootLine = parseResult.root.statementId ? statementLineById.get(parseResult.root.statementId) : undefined
        issues.push({
          code: 'invalid-root-component',
          message: `OpenUI 根节点必须为 Col(...)，当前为 "${parseResult.root.typeName}"。`,
          component: parseResult.root.typeName,
          ...(parseResult.root.statementId !== undefined ? { statementId: parseResult.root.statementId } : {}),
          ...(rootLine !== undefined ? { line: rootLine } : {}),
          ...(signatures.Col ? { expectedSignature: signatures.Col } : {}),
        })
      }
      for (const err of parseResult.meta.errors) {
        if (err.severity === 'warning') continue
        const errLine = err.statementId ? statementLineById.get(err.statementId) : undefined
        const expectedSig = err.component ? signatures[err.component] : undefined
        const argMatch = /\bargument\s+#?(\d+)\b|\barg\s+(\d+)\b/i.exec(err.message)
        const parsedArgIndex = argMatch ? Number.parseInt(argMatch[1] ?? argMatch[2] ?? '', 10) : undefined
        issues.push({
          code: err.code,
          message: err.message,
          ...(err.component !== undefined ? { component: err.component } : {}),
          ...(err.statementId !== undefined ? { statementId: err.statementId } : {}),
          ...(errLine !== undefined ? { line: errLine } : {}),
          ...(parsedArgIndex !== undefined && Number.isFinite(parsedArgIndex) && parsedArgIndex > 0 ? { argIndex: parsedArgIndex } : {}),
          ...(expectedSig !== undefined ? { expectedSignature: expectedSig } : {}),
        })
      }
      if (parseResult.root !== null) {
        inspectElementDataBudgets(parseResult.root, statementLineById, issues)
      }
    }
  }

  const finalIssues = deduplicateIssues(issues)
  return {
    ok: finalIssues.length === 0,
    libraryVersion,
    issues: finalIssues,
    metrics: {
      contentBytes,
      statementCount,
      astNodeCount: counters.astNodeCount,
      maxDepth: counters.maxDepth,
      eachCallCount: counters.eachCallCount,
      safeActionCount: counters.safeActionCount,
    },
    parseResult,
  }
}
