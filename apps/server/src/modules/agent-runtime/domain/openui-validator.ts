import { utf8ByteLength } from '@clinmesh/contracts/artifacts'
import {
  CLINMESH_OPENUI_ALLOWED_ACTION_SET,
  CLINMESH_OPENUI_ALLOWED_ACTION_STEP_SET,
  CLINMESH_OPENUI_ALLOWED_COMPONENT_SET,
  CLINMESH_OPENUI_ALLOWED_FUNCTION_SET,
  CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS,
  CLINMESH_OPENUI_FORBIDDEN_CALL_SET,
  CLINMESH_OPENUI_FORBIDDEN_LEGACY_ACTION_TYPES,
  CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS,
  CLINMESH_OPENUI_FORBIDDEN_RAW_RULES,
  CLINMESH_OPENUI_FORBIDDEN_STRING_RULES,
  isSupportedOpenUiLibraryVersion,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
  SUPPORTED_OPENUI_LIBRARY_VERSIONS,
  createClinMeshOpenUiContainerSchemas,
  createClinMeshOpenUiLeafSchemas,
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
}

export interface OpenUiValidationMetrics {
  readonly contentBytes: number
  readonly statementCount: number
  readonly astNodeCount: number
  readonly maxDepth: number
  readonly eachCallCount: number
}

export interface OpenUiValidationResult {
  readonly ok: boolean
  readonly libraryVersion: string
  readonly issues: readonly OpenUiValidationIssue[]
  readonly metrics: OpenUiValidationMetrics
  readonly parseResult: ParseResult | null
}

function buildClinMeshServerOpenUiLibrary(): Required<Library<() => null>> {
  const noop = () => null
  const leafSchemas = createClinMeshOpenUiLeafSchemas({
    markReactive: <T extends z.ZodType>(schema: T): T => {
      markReactive(schema)
      return schema
    },
    actionSchema: action(),
  })
  const childNodeSchema = z.any()
  tagSchemaId(childNodeSchema, 'Component')
  const containerSchemas = createClinMeshOpenUiContainerSchemas(childNodeSchema)

  const components = [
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

  return createLibrary({
    id: OPENUI_LIBRARY_VERSION,
    root: 'Col',
    components,
    componentGroups: [
      { name: 'Layout & Typography', components: ['Col', 'Row', 'Grid', 'Card', 'Title', 'Text', 'Caption', 'Badge', 'Divider', 'Callout', 'Metric'] },
      { name: 'Clinical Data Display', components: ['Chart', 'Table', 'Timeline'] },
      { name: 'Local Read-Only Controls', components: ['Select', 'Slider', 'Checkbox', 'Button'] },
    ],
  })
}

let cachedLibrary: Required<Library<() => null>> | undefined
let cachedSchema: ReturnType<Required<Library<() => null>>['toJSONSchema']> | undefined
let cachedParser: ReturnType<typeof createParser> | undefined
let cachedGuideline: string | undefined

export function getClinMeshServerOpenUiLibrary(): Required<Library<() => null>> {
  if (cachedLibrary === undefined) {
    cachedLibrary = buildClinMeshServerOpenUiLibrary()
  }
  return cachedLibrary
}

function getServerOpenUiSchema() {
  if (cachedSchema === undefined) {
    cachedSchema = getClinMeshServerOpenUiLibrary().toJSONSchema()
  }
  return cachedSchema
}

function getServerOpenUiParser() {
  if (cachedParser === undefined) {
    cachedParser = createParser(getServerOpenUiSchema(), 'Col')
  }
  return cachedParser
}

export function buildClinMeshOpenUiGuideline(): string {
  if (cachedGuideline !== undefined) {
    return cachedGuideline
  }
  const spec = getClinMeshServerOpenUiLibrary().toSpec()
  const signatureLines = Object.values(spec.components).map(
    def => `- \`${def.signature}\`${def.description ? ` — ${def.description}` : ''}`,
  )
  cachedGuideline = [
    `## 模块：ClinMesh OpenUI Lang 1.0 声明式原生小组件规范（${OPENUI_LIBRARY_VERSION}）`,
    '- **适用场景**：优先用于临床生命体征/检验趋势图、可筛选对比表、病程/随访时间轴与本地情景推演；复杂自由 HTML/SVG/单文件导出仍使用 `show_widget` 或 `create_artifact`。',
    '- **语法规则**：每行一条 `id = Expression` 语句，入口必须定义 `root = Col([...])`；组件参数严格按位置传参；响应变量使用 `$var = 默认值`，本地控件（`Select` / `Slider` / `Checkbox`）直接绑定 `$var`，按钮仅允许使用 `@Set($var, expr)` / `@Reset($var)` / `Action([...])` 修改局部展示态。',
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
  return cachedGuideline
}

interface AstWalkCounters {
  astNodeCount: number
  maxDepth: number
  eachCallCount: number
}

function validateButtonActionAst(
  actionNode: ASTNode,
  statementId: string,
  issues: OpenUiValidationIssue[],
): void {
  if (actionNode.k !== 'Comp' || !CLINMESH_OPENUI_ALLOWED_ACTION_SET.has(actionNode.name)) {
    issues.push({
      code: 'forbidden-action-object',
      message: 'Button 动作仅允许使用 Action([...])、@Set(...) 或 @Reset(...)，禁止传入对象字面量或其它动作。',
      component: 'Button',
      statementId,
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
        })
      }
    }
  }
}

function inspectAstNode(
  node: ASTNode,
  statementId: string,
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
        })
      }
      for (const rule of CLINMESH_OPENUI_FORBIDDEN_STRING_RULES) {
        if (rule.regex.test(node.v)) {
          issues.push({
            code: rule.code,
            message: `OpenUI 程序包含被禁止的${rule.label}。`,
            statementId,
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
        })
      }
      for (const el of node.els) {
        inspectAstNode(el, statementId, depth + 1, eachDepth, counters, issues)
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
          })
        }
        inspectAstNode(val, statementId, depth + 1, eachDepth, counters, issues)
      }
      break
    }
    case 'RuntimeRef': {
      issues.push({
        code: 'forbidden-runtime-ref',
        message: `不允许在首期只读 OpenUI 中引用 Query/Mutation "${node.n}"。`,
        statementId,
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
        })
      } else if (CLINMESH_OPENUI_ALLOWED_FUNCTION_SET.has(name)) {
        if (name === 'Each') {
          if (eachDepth >= 1) {
            issues.push({
              code: 'nested-each-forbidden',
              message: '禁止嵌套调用 @Each，以防止组合级渲染膨胀。',
              component: name,
              statementId,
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
            })
          }
        }
      } else if (
        !CLINMESH_OPENUI_ALLOWED_COMPONENT_SET.has(name)
        && !CLINMESH_OPENUI_ALLOWED_ACTION_SET.has(name)
      ) {
        issues.push({
          code: node.fn ? 'disallowed-function' : 'unknown-component',
          message: `未在 ClinMesh OpenUI 白名单中注册的调用 "${name}"。`,
          component: name,
          statementId,
        })
      }
      if (name === 'Button' && node.args.length >= 2 && node.args[1] !== undefined) {
        validateButtonActionAst(node.args[1], statementId, issues)
      }
      for (const arg of node.args) {
        inspectAstNode(arg, statementId, depth + 1, nextEachDepth, counters, issues)
      }
      break
    }
    case 'BinOp': {
      inspectAstNode(node.left, statementId, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.right, statementId, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'UnaryOp': {
      inspectAstNode(node.operand, statementId, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Ternary': {
      inspectAstNode(node.cond, statementId, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.then, statementId, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.else, statementId, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Member': {
      if (CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS.has(node.field)) {
        issues.push({
          code: 'forbidden-member-access',
          message: `禁止访问原型链属性 "${node.field}"。`,
          statementId,
        })
      }
      inspectAstNode(node.obj, statementId, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Index': {
      inspectAstNode(node.obj, statementId, depth + 1, eachDepth, counters, issues)
      inspectAstNode(node.index, statementId, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Assign': {
      inspectAstNode(node.value, statementId, depth + 1, eachDepth, counters, issues)
      break
    }
    case 'Bool':
    case 'Null':
    case 'Ref':
    case 'Ph':
    case 'StateRef':
      break
  }
}

function inspectElementDataBudgets(node: ElementNode, issues: OpenUiValidationIssue[], depth = 0): void {
  if (depth > OPENUI_BUDGETS.maxNestingDepth) {
    issues.push({
      code: 'element-depth-exceeded',
      message: `组件树深度超过上限（${OPENUI_BUDGETS.maxNestingDepth}）。`,
      component: node.typeName,
      ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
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
      })
    }
    if (Array.isArray(rows) && rows.length > OPENUI_BUDGETS.maxTableRows) {
      issues.push({
        code: 'table-rows-exceeded',
        message: `表格行数（${rows.length}）超过上限（${OPENUI_BUDGETS.maxTableRows}）。`,
        component: 'Table',
        ...(node.statementId !== undefined ? { statementId: node.statementId } : {}),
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
      })
    }
  }

  const children = node.props.children
  if (Array.isArray(children)) {
    for (const child of children) {
      if (typeof child === 'object' && child !== null && (child as { type?: unknown }).type === 'element') {
        inspectElementDataBudgets(child as ElementNode, issues, depth + 1)
      }
    }
  }
}

export function validateClinMeshOpenUiProgram(
  program: string,
  options: OpenUiValidationOptions = {},
): OpenUiValidationResult {
  const mode = options.mode ?? 'final'
  const libraryVersion = options.libraryVersion ?? OPENUI_LIBRARY_VERSION
  const contentBytes = utf8ByteLength(program)
  const issues: OpenUiValidationIssue[] = []
  const counters: AstWalkCounters = { astNodeCount: 0, maxDepth: 0, eachCallCount: 0 }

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

  if (issues.length > 0) {
    return {
      ok: false,
      libraryVersion,
      issues,
      metrics: { contentBytes, statementCount: 0, astNodeCount: 0, maxDepth: 0, eachCallCount: 0 },
      parseResult: null,
    }
  }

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
        const ast = parseExpression(stmt.tokens)
        inspectAstNode(ast, stmt.id, 1, 0, counters, issues)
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
      const sp = createStreamingParser(getServerOpenUiSchema(), 'Col')
      parseResult = sp.set(program, false)
    } else {
      parseResult = getServerOpenUiParser().parse(program)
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
        message: '首期只读 OpenUI 禁止声明 Query() 或 Mutation() 服务端调用。',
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
        issues.push({
          code: 'invalid-root-component',
          message: `OpenUI 根节点必须为 Col(...)，当前为 "${parseResult.root.typeName}"。`,
          component: parseResult.root.typeName,
          ...(parseResult.root.statementId !== undefined ? { statementId: parseResult.root.statementId } : {}),
        })
      }
      for (const err of parseResult.meta.errors) {
        if (err.severity === 'warning') continue
        issues.push({
          code: err.code,
          message: err.message,
          component: err.component,
          ...(err.statementId !== undefined ? { statementId: err.statementId } : {}),
        })
      }
      if (parseResult.root !== null) {
        inspectElementDataBudgets(parseResult.root, issues)
      }
    }
  }

  return {
    ok: issues.length === 0,
    libraryVersion,
    issues,
    metrics: {
      contentBytes,
      statementCount,
      astNodeCount: counters.astNodeCount,
      maxDepth: counters.maxDepth,
      eachCallCount: counters.eachCallCount,
    },
    parseResult,
  }
}
