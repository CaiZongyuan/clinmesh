import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import {
  ARTIFACT_MAX_CONTENT_BYTES,
  ARTIFACT_MAX_TITLE_LENGTH,
  WIDGET_RUNTIME_VERSION,
  artifactIdSchema,
  artifactKindSchema,
  artifactSourcesArraySchema,
  artifactVersionIdSchema,
  uiGuidelineModuleSchema,
  utf8ByteLength,
  type ArtifactKind,
  type ArtifactSource,
  type UiGuidelineModule,
} from '@clinmesh/contracts/artifacts'
import {
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
  widgetFormatSchema,
  type GenUiMode,
  type WidgetFormat,
} from '@clinmesh/contracts/openui'
import { z } from 'zod'
import {
  ArtifactServiceError,
  type ArtifactSessionScope,
  type ArtifactToolPort,
} from '../ports.ts'
import {
  buildClinMeshOpenUiGuideline,
  validateClinMeshOpenUiProgram,
} from './openui-validator.ts'

export interface PresentationSessionContext {
  readonly sessionId: string
  readonly kind: 'clinician-assistant' | 'patient-agent'
  readonly presentationEnabled: boolean
  readonly genUiMode?: GenUiMode | undefined
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly accessibleRoleCodes?: readonly string[] | undefined
  readonly actorId: string
  readonly encounterId: string | null
  readonly caseId: string | null
  readonly patientId: string | null
}

export interface PresentationToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly htmlGuidelinesExtension: Extension
  readonly htmlGuidelinesTools: readonly ToolRegistration[]
  readonly systemPromptGuidance: string
  readonly openUiExtension: Extension
  readonly openUiTools: readonly ToolRegistration[]
  readonly openUiSystemPromptGuidance: string
  readonly buildSystemPromptGuidance: (options: {
    genUiMode: GenUiMode
    openArtifactEnabled: boolean
  }) => string
}

export interface VerifiedArtifactReceipt {
  ok: true
  kind: 'artifact'
  action: 'created' | 'updated'
  artifactId: string
  versionId: string
  revision: number
  artifactType: ArtifactKind
  title: string
  contentBytes: number
  sources: ArtifactSource[]
  replayed: boolean
}

export interface VerifiedWidgetReceipt {
  ok: true
  kind: 'widget'
  format: WidgetFormat
  callId: string
  title: string
  contentBytes: number
  runtimeVersion: string
  libraryVersion?: string | undefined
  sources: ArtifactSource[]
}

const CLINICAL_VIZ_PLAYBOOK_COMMON = [
  '# ClinMesh 临床可视化与产物规范（Playbook v1）',
  '- **隔离与只读红线**：小组件与产物运行在无 Cookie、无网络访问的隔离沙箱中，属于临床只读分析投影。**严禁**生成任何模拟正式提交/签署/开方/完诊的按钮或表单提交动作。',
  '- **临床数据真实性**：必须完整保留检验/体征的单位、参考区间、异常标记（H/L）、采集或观察时间；缺失指标明确显示“暂无记录/未检出”，严禁插值伪造。',
  '- **零外部依赖（严禁 CDN）**：沙箱 CSP 禁用全部外部网络请求。仅使用本地注入的语义 CSS 变量、内联 SVG、本地 `window.Chart`（Chart.js）与本地 `@ui-sdk/web` 自定义组件。',
  '- **统一语义色板**：背景 `var(--background)` / `var(--card)`，文字 `var(--foreground)` / `var(--muted-foreground)`，边框 `var(--border)`，主色 `var(--primary)`，状态色 `var(--info)` / `var(--success)` / `var(--warning)` / `var(--destructive)`，图表序列色 `var(--chart-1)` 至 `var(--chart-5)`；数字统一使用 `font-variant-numeric: tabular-nums`。',
  '- **明确来源标注**：在 `sources` 参数中如实填写每项关键临床事实的来源类型、标签、时间或假设说明；交互式推演/情景计算必须在界面显著标明“情景推演/假设参数，仅供辅助分析”。',
].join('\n')

const CLINICAL_VIZ_PLAYBOOK_MODULES: Record<UiGuidelineModule, string> = {
  chart: [
    '## 模块：临床趋势与对比图表（chart）',
    '- 使用全局本地注入的 `window.Chart`（Chart.js 4），容器设置明确高度（如 `height: 240px; position: relative;`）并放一个 `<canvas id="chart-main"></canvas>`。',
    '- 读取宿主主题色：`const cs = getComputedStyle(document.documentElement); const primary = cs.getPropertyValue("--chart-1").trim() || "#0f766e";`。',
    '- 趋势图必须标注 Y 轴单位、参考上下限虚线（可通过辅助 dataset 实现）、异常点高亮（`var(--destructive)`）与 hover tooltip 显示时间+数值+单位。',
    '- 严禁引入 `<script src="https://...">`；将初始化代码直接写在单个内联 `<script>` 内。',
  ].join('\n'),
  timeline: [
    '## 模块：临床病程时间轴（timeline）',
    '- 采用左时间轴竖线 + 语义状态圆点 + 右侧事件卡片布局，按真实时间戳排序。',
    '- 每张卡片包含：时间标签（`tabular-nums`）、类别徽章（问诊/检验/影像/诊断/用药/医嘱）、关键结论与异常标红摘要。',
    '- 多项细节可用 `<details><summary>...</summary>...</details>` 或 `<ui-collapsible>` 折叠，默认呈现高信号摘要。',
  ].join('\n'),
  interactive: [
    '## 模块：交互式情景推演与计算器（interactive）',
    '- 可直接使用本地注册的 `@ui-sdk/web` 控件：`<ui-tabs>` / `<ui-slider>` / `<ui-switch>` / `<ui-select>` / `<ui-segmented-control>` / `<ui-collapsible>`，或原生 `<input type="range">` / `<select>` / `<button type="button">`。',
    '- 顶部或结果区固定展示醒目标签：“情景推演 / 假设参数（非正式临床医嘱）”，并清晰区分“当前真实病历基线”与“假设调整结果”。',
    '- 所有交互仅在沙箱内存中即时重算，不发起网络请求、不触碰 HIS 状态。',
  ].join('\n'),
  document: [
    '## 模块：结构化临床文档与汇报（document）',
    '- 适合病历摘要、会诊报告、出院指导、临床分析纪要：优先使用 `markdown` 类型（可干净复制与阅读）或打印友好 `html`。',
    '- 层次清晰：主标题 → 核心结论/风险提示卡 → 分项结构化表格（保留单位与参考区间）→ 依据来源与局限性说明。',
  ].join('\n'),
  page: [
    '## 模块：多模块综合分析视图（page）',
    '- 采用自适应 CSS Grid（`grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))`），保证窄屏侧栏与宽屏分屏面板都无横向溢出。',
    '- 顶部 2–4 个关键 KPI 卡片（大号 `tabular-nums` + 参考范围/变化趋势），下方放图表或对比表，底部保留数据口径说明。',
  ].join('\n'),
  openui: '',
}

export const OPENUI_SYSTEM_PROMPT_GUIDANCE = [
  `## 智能视图（Intelligence UI · 原生流式组件 · ${OPENUI_LIBRARY_VERSION}）与交互画布分工规则`,
  '- **【主动触发原则】不需要等用户说“可视化”或“画图”！** 只要回答涉及以下结构化临床内容，请直接主动调用 `show_openui_widget({ title, program, sources })` 生成「智能视图」并配合 2–4 行核心结论，不要只输出冗长纯文本或大段 Markdown 表格：',
  '  - 多指标检验／体征汇总与异常对比（≥ 3 项指标，含参考区间与异常标记 → `Metric` + `Table` + `Badge` + `Callout`）',
  '  - 时序趋势与分组统计对比（检验演变、血压/血糖/肌酐趋势、队列分布 → `Chart` 折线/柱状/面积/饼图/散点/雷达）',
  '  - 病程／诊疗／随访时间轴（多时间点事件演变 → `Timeline`）',
  '  - 患者全景摘要卡片、风险评分拆解、鉴别诊断对比、本地参数筛选/推演（`Grid` + `Card` + `Select`/`Slider`/`Checkbox` + `@Set`/`@Reset`）',
  '- 首次调用 `show_openui_widget` 前，先调用 `load_ui_guidelines({ modules: ["openui"] })` 获取精简白名单组件签名。',
  '- **何时改用「交互画布」（`show_widget`）**：仅当需要自定义医学解剖/生理/机制 SVG 示意图、自定义几何决策流程图、依赖自定义 JS 实时公式+动态仪表盘的复杂评分/滴定模拟器，或需要一键离线导出单文件 HTML 时，主动选用 `show_widget`（常规 KPI、标准图表、数据表与时间轴一律优先走 `show_openui_widget`，切勿重复造轮子）。',
  '- **只读安全红线与用语规范**：`show_openui_widget` 严禁声明 `Query`/`Mutation`/`@OpenUrl`/`@ToAssistant` 或外部 URL，严禁伪造缺失检验值，仅通过 `$var` + `@Set`/`@Reset` 做本地只读交互；面向医生的回复正文与选项中严禁出现 `OpenUI`、`OpenUI Lang`、`show_openui_widget` 等底层技术代号，统一称作「智能视图」。',
].join('\n')

export const PRESENTATION_SYSTEM_PROMPT_GUIDANCE = [
  '## 临床可视化与产物交付策略（当前会话已开启）',
  '### 1. 何时保持纯文本（避免过度可视化）',
  '- 1–3 句简短问答、单一数值确认、简单流程咨询或追问澄清 → 直接简洁文字回复，无需强行生成小组件或产物。',
  '### 2. 何时主动生成对话内可视化（无需等待用户说“用可视化”）',
  '- 当回答包含多指标检验/体征对比（≥ 3 项）、时序趋势、队列统计、病程时间轴、风险评分拆解、临床示意图或交互式推演计算时，**应主动配合 2–4 行核心结论直接调用内联视图工具**，让医生一眼看懂关键异常与趋势。',
  '- 首次生成交互画布（`show_widget`）或不确定主题变量写法时，先调用 `load_ui_guidelines({ modules })` 按需加载规范（`chart` / `timeline` / `interactive` / `document` / `page`）。',
  '- `show_widget({ title, html, sources })`：用于自定义医学 SVG 示意图、复杂实时 JS 临床计算器/滴定模拟器、自由排版分析卡，或需要离线单文件 HTML 导出的内联交互画布。',
  '### 3. 何时触发「分析产物」（`create_artifact`）与「重型交付物」（主动提问先确认）',
  '- **轻量独立分析产物（`create_artifact`）—— 适合沉淀/版本化/导出时主动触发**：当用户明确需要一份完整的临床病例总结报告、会诊纪要、出院指导、质控核查清单、多模块综合分析看板或可复用代码/SQL 时，主动调用 `create_artifact({ kind, title, content, language?, sources? })` 落入「产物工作区」（支持线性版本迭代与离线导出），不要把长篇正式报告堆在普通聊天气泡里。迭代已有产物时用 `read_artifact` + `update_artifact`（带最新 `expectedVersionId`）。',
  '- **重型交付物（PPT 演示文稿 / 科会或科研长文档 Word·PDF / 多 Sheet 复杂数据表 Excel / 白板方案 / 短片）—— 任务重且形态未明时【主动先问后做】**：',
  '  - 若用户的任务明显适合重型交付物但**尚未明确指定格式**（如“帮我准备明天科会病例讨论材料”、“把这批队列分析整理成汇报给主任看”、“做一个专病宣教方案”）：先给出精炼提纲（或先展示 1 张轻量核心数据视图），然后**主动向用户提问并提供清晰选项**让用户选择交付形态——例如：① 对话内「智能视图」速览要点、② 可保存版本与导出的独立「分析产物」报告、③ 完整「协作画布」重型交付物（PPT 演示文稿 / 协同文档 / 电子表格，同时确认受众与页数/重点），待用户选定后再投入生成。',
  '  - 若用户**已明确点名具体重型类型**（如“帮我做一份 8 页科会 PPT”、“生成一个随访 Excel 表”）：若协作画布工具已挂载则按协作画布流程直接推进（目标模糊时可先一句话确认大纲）；若协作画布未启用，先明确告知当前未开启协作画布，询问用户是否改用「分析产物」生成可离线导出的 HTML 演示稿/文档，或先前往「设置 → 开发者 → 协作画布」开启。',
  '### 4. 安全与表达规范',
  '- **只读边界**：所有视图与产物均为隔离沙箱只读分析投影，严禁模拟正式签发/开方/完诊按钮，严禁引入外部 CDN，必须如实填写 `sources` 来源标注并保留单位与参考区间，缺失指标如实显示“暂无记录”。',
  '- **自然产品用语（严禁泄露内部代号）**：面向医生的回复正文与提问选项中，严禁暴露内部工具名（如 `show_widget`、`create_artifact`）或底层开源框架名称，统一使用「智能视图」、「交互画布」、「分析产物」、「协作画布」等直观产品表述。',
].join('\n')

function buildPresentationGuidanceForSession(options: {
  genUiMode: GenUiMode
  openArtifactEnabled: boolean
}): string {
  const sections: string[] = [PRESENTATION_SYSTEM_PROMPT_GUIDANCE]
  if (options.genUiMode === 'auto') {
    sections.push(OPENUI_SYSTEM_PROMPT_GUIDANCE)
    sections.push(
      '### 当前路由模式：自动智能调度（推荐）\n- 结构化数据、标准趋势/对比图表、检验表、时间轴与轻量本地筛选 → 主动默认使用 `show_openui_widget`（智能视图）；\n- 自定义 SVG 医学图解、复杂实时公式计算器/模拟器、需单文件 HTML 离线导出的自由交互视图 → 主动使用 `show_widget`（交互画布）。',
    )
  } else if (options.genUiMode === 'openui') {
    sections.push(OPENUI_SYSTEM_PROMPT_GUIDANCE)
    sections.push(
      '### 当前路由模式：优先智能视图\n- 用户已显式偏好原生「智能视图」，所有行内可视化均优先使用 `show_openui_widget`，仅在遇到原生组件无法表达的自定义 SVG 解剖图或复杂 JS 模拟器时才回退 `show_widget`。',
    )
  } else {
    sections.push(
      '### 当前路由模式：交互画布（HTML 沙箱）\n- 当前会话已锁定使用交互画布（`show_widget`）与独立分析产物（`create_artifact`），遇到多指标对比、趋势图、时间轴或交互推演时直接主动调用 `show_widget`（首次前调 `load_ui_guidelines`）。',
    )
  }
  if (!options.openArtifactEnabled) {
    sections.push(
      '- 提示：当前会话未启用「协作画布」重型编辑器（PPTX/Word/XLSX）；当任务适合 PPT/长文档/多表汇总时，仍应主动询问用户是先用「分析产物」生成可离线导出的独立报告/HTML 演示稿，还是前往「设置 → 开发者 → 协作画布」启用后再制作。',
    )
  }
  return sections.join('\n\n')
}

const ARTIFACT_SOURCE_JSON_SCHEMA = {
  type: 'array',
  description: '可选临床数据来源或假设标注列表（最多 24 条）。',
  items: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: ['lab', 'vital', 'imaging', 'exam', 'pathology', 'medication', 'diagnosis', 'document', 'drg', 'guideline', 'assumption', 'other'],
      },
      label: { type: 'string' },
      refId: { type: 'string' },
      observedAt: { type: 'string' },
      note: { type: 'string' },
    },
    required: ['kind', 'label'],
    additionalProperties: false,
  },
} as const

const loadUiGuidelinesInputSchema = z.object({
  modules: z.array(uiGuidelineModuleSchema).min(1).max(6),
}).strict()

const showWidgetInputSchema = z.object({
  title: z.string().trim().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
  html: z.string().refine(v => v.trim().length > 0, '小组件 HTML 内容不能为空。'),
  sources: artifactSourcesArraySchema.optional(),
}).strict()

const showOpenUiWidgetInputSchema = z.object({
  title: z.string().trim().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
  program: z.string().refine(v => v.trim().length > 0, 'OpenUI 程序正文不能为空。'),
  libraryVersion: z.string().trim().min(1).max(64).optional(),
  sources: artifactSourcesArraySchema.optional(),
}).strict()

const createArtifactInputSchema = z.object({
  kind: artifactKindSchema,
  title: z.string().trim().min(1).max(ARTIFACT_MAX_TITLE_LENGTH),
  content: z.string().refine(v => v.trim().length > 0, '产物正文不能为空。'),
  language: z.string().trim().max(32).optional(),
  sources: artifactSourcesArraySchema.optional(),
}).strict()

const readArtifactInputSchema = z.object({
  artifactId: artifactIdSchema,
  versionId: artifactVersionIdSchema.optional(),
}).strict()

const updateArtifactInputSchema = z.object({
  artifactId: artifactIdSchema,
  expectedVersionId: artifactVersionIdSchema,
  title: z.string().trim().min(1).max(ARTIFACT_MAX_TITLE_LENGTH).optional(),
  content: z.string().refine(v => v.trim().length > 0, '产物正文不能为空。'),
  language: z.string().trim().max(32).optional(),
  sources: artifactSourcesArraySchema.optional(),
}).strict()

const verifiedArtifactReceiptSchema = z.object({
  ok: z.literal(true),
  kind: z.literal('artifact'),
  action: z.enum(['created', 'updated']),
  artifactId: artifactIdSchema,
  versionId: artifactVersionIdSchema,
  revision: z.number().int().min(1),
  artifactType: artifactKindSchema,
  title: z.string().min(1),
  contentBytes: z.number().int().min(0).default(0),
  sources: artifactSourcesArraySchema.default([]),
  replayed: z.boolean().default(false),
})

const verifiedWidgetReceiptSchema = z.object({
  ok: z.literal(true),
  kind: z.literal('widget'),
  format: widgetFormatSchema.default('html'),
  callId: z.string().min(1),
  title: z.string().min(1),
  contentBytes: z.number().int().min(0).default(0),
  runtimeVersion: z.string().min(1),
  libraryVersion: z.string().min(1).optional(),
  sources: artifactSourcesArraySchema.default([]),
})

function formatZodValidationError(error: z.ZodError): string {
  return error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')
}

function asErrorResult(message: string) {
  return {
    output: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: message }) }],
    isError: true,
  }
}

export function createPresentationToolsBundle(options: {
  artifacts: ArtifactToolPort
  resolveSessionContext: (conversationId: ConversationId) => Promise<PresentationSessionContext | undefined>
}): PresentationToolsBundle {
  const requirePresentationSession = async (api: ToolExecutionApi): Promise<PresentationSessionContext> => {
    const ctx = await options.resolveSessionContext(api.conversationId)
    if (ctx === undefined || ctx.kind !== 'clinician-assistant') {
      throw new ArtifactServiceError('ARTIFACT_FORBIDDEN', '仅临床助手会话可使用可视化与产物工具。', 403)
    }
    if (!ctx.presentationEnabled) {
      throw new ArtifactServiceError(
        'ARTIFACT_FORBIDDEN',
        '当前会话未开启可视化小组件与产物工作区，请先由用户在会话设置中启用。',
        403,
      )
    }
    return ctx
  }

  const executeLoadUiGuidelines = async (raw: unknown, api: ToolExecutionApi) => {
    try {
      const ctx = await requirePresentationSession(api)
      const parsed = loadUiGuidelinesInputSchema.safeParse(raw ?? {})
      if (!parsed.success) {
        return asErrorResult(`参数校验失败：${formatZodValidationError(parsed.error)}`)
      }
      const uniqueModules: UiGuidelineModule[] = [...new Set(parsed.data.modules)]
      if (uniqueModules.includes('openui') && ctx.genUiMode === 'html') {
        return asErrorResult('当前会话已锁定为交互画布（HTML 沙箱）模式，无法加载智能视图原生组件规范。请使用 chart/timeline/interactive/document/page 规范或切换至自动/智能视图模式。')
      }
      const text = [
        CLINICAL_VIZ_PLAYBOOK_COMMON,
        '',
        ...uniqueModules.map(mod => (
          mod === 'openui' ? buildClinMeshOpenUiGuideline() : CLINICAL_VIZ_PLAYBOOK_MODULES[mod]
        )),
      ].join('\n\n')
      return { output: [{ type: 'text' as const, text }] }
    } catch (error) {
      return asErrorResult(error instanceof Error ? error.message : String(error))
    }
  }

  // Strictly HTML-only 5-module schema mounted when genUiMode === 'html' (zero 'openui' mention/enum overhead)
  const loadUiGuidelinesHtmlTool = defineTool({
    name: 'load_ui_guidelines',
    description: '按需加载 ClinMesh 临床可视化规范（chart / timeline / interactive / document / page）。在生成图表、时间轴或交互推演前调用以获取本地 API 与主题变量。',
    parameters: {
      type: 'object',
      properties: {
        modules: {
          type: 'array',
          description: '需要加载的规范模块列表。',
          items: {
            type: 'string',
            enum: ['chart', 'timeline', 'interactive', 'document', 'page'],
          },
          minItems: 1,
          maxItems: 5,
        },
      },
      required: ['modules'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: executeLoadUiGuidelines,
  })

  // 6-module schema mounted when genUiMode is 'auto' or 'openui'
  const loadUiGuidelinesOpenUiTool = defineTool({
    name: 'load_ui_guidelines',
    description: '按需加载 ClinMesh 临床可视化规范（chart / timeline / interactive / document / page / openui）。首次生成智能视图（传 openui）或交互画布图表/示意图前调用以获取白名单组件签名与主题变量。',
    parameters: {
      type: 'object',
      properties: {
        modules: {
          type: 'array',
          description: '需要加载的规范模块列表（生成智能视图 show_openui_widget 请传 openui）。',
          items: {
            type: 'string',
            enum: ['chart', 'timeline', 'interactive', 'document', 'page', 'openui'],
          },
          minItems: 1,
          maxItems: 6,
        },
      },
      required: ['modules'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: executeLoadUiGuidelines,
  })

  const showWidgetTool = defineTool({
    name: 'show_widget',
    description: '【交互画布 · 定制图形/复杂模拟器专用】在隔离沙箱内渲染自定义 HTML/SVG + 本地 Chart.js/@ui-sdk/web 交互视图（上限 128 KiB）。适用于自定义解剖/生理 SVG 示意图、复杂实时公式计算器/滴定模拟器或需离线导出的自由排版视图；若当前会话同时提供原生智能视图工具，常规标准图表/检验表/时间轴优先用原生智能视图。严禁引入外部 CDN 或生成正式临床提交按钮。',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '简洁清晰的中文小组件标题（1–160 字符）。',
        },
        html: {
          type: 'string',
          description: '自包含 HTML/SVG 片段（可使用本地语义 CSS 变量、window.Chart 与 @ui-sdk/web 控件，禁止外部网络资源，UTF-8 不超过 128 KiB）。',
        },
        sources: ARTIFACT_SOURCE_JSON_SCHEMA,
      },
      required: ['title', 'html'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      try {
        await requirePresentationSession(api)
        const parsed = showWidgetInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult(`小组件参数校验失败：${formatZodValidationError(parsed.error)}`)
        }
        const contentBytes = utf8ByteLength(parsed.data.html)
        if (contentBytes > ARTIFACT_MAX_CONTENT_BYTES) {
          return asErrorResult(`小组件内容体积（${contentBytes} 字节）超过 128 KiB 上限，请精简后重试。`)
        }
        const receipt: VerifiedWidgetReceipt = {
          ok: true,
          kind: 'widget',
          format: 'html',
          callId: api.callId,
          title: parsed.data.title,
          contentBytes,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          sources: parsed.data.sources ?? [],
        }
        return {
          output: [{ type: 'text', text: JSON.stringify(receipt) }],
        }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const showOpenUiWidgetTool = defineTool({
    name: 'show_openui_widget',
    description: `【智能视图 · 结构化临床数据主动首选】在对话流中以原生流式组件（${OPENUI_LIBRARY_VERSION}）渲染 KPI 指标卡、趋势/对比图表、可筛选排序检验表、病程时间轴与本地情景推演（上限 64 KiB）。遇到多指标汇总、趋势分析、队列分布或病程演变时应主动调用，无需等待用户要求可视化；严格只读，仅允许白名单组件与 @Set/@Reset 本地交互。`,
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '简洁清晰的中文智能视图标题（1–160 字符）。',
        },
        program: {
          type: 'string',
          description: `声明式组件源码（必须包含 root = Col(...)，首次使用前调用 load_ui_guidelines({ modules: ["openui"] }) 获取组件签名；禁止外部 URL/脚本/Query/Mutation/OpenUrl，UTF-8 不超过 ${OPENUI_BUDGETS.maxProgramBytes} 字节）。`,
        },
        libraryVersion: {
          type: 'string',
          description: `可选组件库版本号，默认 "${OPENUI_LIBRARY_VERSION}"。`,
        },
        sources: ARTIFACT_SOURCE_JSON_SCHEMA,
      },
      required: ['title', 'program'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      try {
        const ctx = await requirePresentationSession(api)
        if (ctx.genUiMode === 'html') {
          return asErrorResult('当前会话已锁定为交互画布（HTML 沙箱）模式，无法调用 show_openui_widget。')
        }
        const parsed = showOpenUiWidgetInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult(`OpenUI 小组件参数校验失败：${formatZodValidationError(parsed.error)}`)
        }
        const validation = validateClinMeshOpenUiProgram(parsed.data.program, {
          mode: 'final',
          ...(parsed.data.libraryVersion !== undefined ? { libraryVersion: parsed.data.libraryVersion } : {}),
        })
        if (!validation.ok) {
          const detail = validation.issues
            .slice(0, 5)
            .map(item => `[${item.code}] ${item.message}`)
            .join('; ')
          return asErrorResult(`OpenUI 安全或语法校验未通过：${detail}`)
        }
        const receipt: VerifiedWidgetReceipt = {
          ok: true,
          kind: 'widget',
          format: 'openui',
          callId: api.callId,
          title: parsed.data.title,
          contentBytes: validation.metrics.contentBytes,
          runtimeVersion: validation.libraryVersion,
          libraryVersion: validation.libraryVersion,
          sources: parsed.data.sources ?? [],
        }
        return {
          output: [{ type: 'text', text: JSON.stringify(receipt) }],
        }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const createArtifactTool = defineTool({
    name: 'create_artifact',
    description: '【分析产物 · 独立完整文档/报告/可导出成果】创建一个持久化、带线性版本历史且可离线导出的独立临床产物（html / svg / markdown / code，上限 128 KiB）。适合完整病例报告、会诊纪要、出院指导、质控清单、综合分析看板或代码脚本；若属于重型交付物（如 PPT 汇报/长篇科会文档）且用户尚未指定格式，应先主动询问用户选择形态后再创建。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['html', 'svg', 'markdown', 'code'],
          description: '产物渲染类型。',
        },
        title: {
          type: 'string',
          description: '产物标题（1–160 字符）。',
        },
        content: {
          type: 'string',
          description: '完整产物正文（UTF-8 不超过 128 KiB）。',
        },
        language: {
          type: 'string',
          description: '可选语言标记（如 html、svg、markdown、json、ts）。',
        },
        sources: ARTIFACT_SOURCE_JSON_SCHEMA,
      },
      required: ['kind', 'title', 'content'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      try {
        const ctx = await requirePresentationSession(api)
        const parsed = createArtifactInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult(`创建产物参数校验失败：${formatZodValidationError(parsed.error)}`)
        }

        const scope: ArtifactSessionScope = {
          encounterId: ctx.encounterId,
          caseId: ctx.caseId,
          patientId: ctx.patientId,
        }
        const mutation = options.artifacts.createArtifact({
          actor: {
            workspaceId: ctx.workspaceId,
            epoch: ctx.epoch,
            roleCode: ctx.roleCode,
            actorId: ctx.actorId,
          },
          scope,
          originatingSessionId: ctx.sessionId,
          originatingCallId: api.callId,
          kind: parsed.data.kind,
          title: parsed.data.title,
          content: parsed.data.content,
          language: parsed.data.language ?? parsed.data.kind,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          sources: parsed.data.sources ?? [],
          idempotencyScope: `agent-create:${ctx.workspaceId}:${ctx.epoch}`,
          idempotencyKey: `${ctx.sessionId}:${api.callId}`,
        })

        const receipt: VerifiedArtifactReceipt = {
          ok: true,
          kind: 'artifact',
          action: 'created',
          artifactId: mutation.artifact.artifactId,
          versionId: mutation.version.versionId,
          revision: mutation.version.revision,
          artifactType: mutation.artifact.kind,
          title: mutation.artifact.title,
          contentBytes: mutation.version.contentBytes,
          sources: mutation.version.sources,
          replayed: mutation.replayed,
        }
        return { output: [{ type: 'text', text: JSON.stringify(receipt) }] }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const readArtifactTool = defineTool({
    name: 'read_artifact',
    description: '读取当前会话作用域内指定产物的当前（或指定历史）版本元数据与完整正文，便于基于最新版本进行迭代修改。',
    parameters: {
      type: 'object',
      properties: {
        artifactId: {
          type: 'string',
          description: '目标产物 ID（形如 art_...）。',
        },
        versionId: {
          type: 'string',
          description: '可选版本 ID（省略则读取最新版本）。',
        },
      },
      required: ['artifactId'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      try {
        const ctx = await requirePresentationSession(api)
        const parsed = readArtifactInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult(`读取产物参数校验失败：${formatZodValidationError(parsed.error)}`)
        }
        const { artifactId, versionId } = parsed.data

        const actor = {
          workspaceId: ctx.workspaceId,
          epoch: ctx.epoch,
          roleCode: ctx.roleCode,
          accessibleRoleCodes: ctx.accessibleRoleCodes,
          actorId: ctx.actorId,
        }
        const sessionScope: ArtifactSessionScope = {
          encounterId: ctx.encounterId,
          caseId: ctx.caseId,
          patientId: ctx.patientId,
        }

        if (versionId !== undefined) {
          const detail = options.artifacts.getArtifactVersion(actor, artifactId, versionId, sessionScope)
          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                artifactId: detail.artifact.artifactId,
                kind: detail.artifact.kind,
                currentVersionId: detail.artifact.currentVersionId,
                currentRevision: detail.artifact.currentRevision,
                version: detail.version,
              }),
            }],
          }
        }

        const detail = options.artifacts.getArtifactDetail(actor, artifactId, sessionScope)
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              artifactId: detail.artifact.artifactId,
              kind: detail.artifact.kind,
              currentVersionId: detail.artifact.currentVersionId,
              currentRevision: detail.artifact.currentRevision,
              version: detail.latestVersion,
            }),
          }],
        }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const updateArtifactTool = defineTool({
    name: 'update_artifact',
    description: '基于 CAS 版本号（expectedVersionId）为已有产物追加一条新的不可变修订版本（v2, v3...）。若版本冲突需先 read_artifact 获取最新 versionId。',
    parameters: {
      type: 'object',
      properties: {
        artifactId: {
          type: 'string',
          description: '目标产物 ID（art_...）。',
        },
        expectedVersionId: {
          type: 'string',
          description: '期望的当前版本 ID（artv_...），用于并发安全校验。',
        },
        title: {
          type: 'string',
          description: '可选新标题（省略沿用原标题）。',
        },
        content: {
          type: 'string',
          description: '新版本的完整产物正文（UTF-8 不超过 128 KiB）。',
        },
        language: {
          type: 'string',
          description: '可选语言标记。',
        },
        sources: ARTIFACT_SOURCE_JSON_SCHEMA,
      },
      required: ['artifactId', 'expectedVersionId', 'content'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      try {
        const ctx = await requirePresentationSession(api)
        const parsed = updateArtifactInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult(`更新产物参数校验失败：${formatZodValidationError(parsed.error)}`)
        }

        const mutation = options.artifacts.updateArtifact({
          actor: {
            workspaceId: ctx.workspaceId,
            epoch: ctx.epoch,
            roleCode: ctx.roleCode,
            accessibleRoleCodes: ctx.accessibleRoleCodes,
            actorId: ctx.actorId,
          },
          sessionScope: {
            encounterId: ctx.encounterId,
            caseId: ctx.caseId,
            patientId: ctx.patientId,
          },
          sourceSessionId: ctx.sessionId,
          artifactId: parsed.data.artifactId,
          expectedVersionId: parsed.data.expectedVersionId,
          title: parsed.data.title,
          content: parsed.data.content,
          language: parsed.data.language,
          sources: parsed.data.sources,
          idempotencyScope: `agent-update:${ctx.workspaceId}:${ctx.epoch}`,
          idempotencyKey: `${ctx.sessionId}:${api.callId}`,
        })

        const receipt: VerifiedArtifactReceipt = {
          ok: true,
          kind: 'artifact',
          action: 'updated',
          artifactId: mutation.artifact.artifactId,
          versionId: mutation.version.versionId,
          revision: mutation.version.revision,
          artifactType: mutation.artifact.kind,
          title: mutation.artifact.title,
          contentBytes: mutation.version.contentBytes,
          sources: mutation.version.sources,
          replayed: mutation.replayed,
        }
        return { output: [{ type: 'text', text: JSON.stringify(receipt) }] }
      } catch (error) {
        if (error instanceof ArtifactServiceError && error.currentVersionId !== undefined) {
          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                code: error.code,
                error: error.message,
                currentVersionId: error.currentVersionId,
              }),
            }],
            isError: true,
          }
        }
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    showWidgetTool,
    createArtifactTool,
    readArtifactTool,
    updateArtifactTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh-presentation',
    tools,
  })

  const htmlGuidelinesTools: readonly ToolRegistration[] = [loadUiGuidelinesHtmlTool]
  const htmlGuidelinesExtension = defineExtension({
    name: 'clinmesh-presentation-guidelines-html',
    tools: htmlGuidelinesTools,
  })

  const openUiTools: readonly ToolRegistration[] = [
    loadUiGuidelinesOpenUiTool,
    showOpenUiWidgetTool,
  ]
  const openUiExtension = defineExtension({
    name: 'clinmesh-presentation-openui',
    tools: openUiTools,
  })

  return {
    extension,
    tools,
    htmlGuidelinesExtension,
    htmlGuidelinesTools,
    systemPromptGuidance: PRESENTATION_SYSTEM_PROMPT_GUIDANCE,
    openUiExtension,
    openUiTools,
    openUiSystemPromptGuidance: OPENUI_SYSTEM_PROMPT_GUIDANCE,
    buildSystemPromptGuidance: buildPresentationGuidanceForSession,
  }
}

export function foldPresentationToolArgumentsForTrace(
  toolName: string,
  rawArgs: unknown,
): string {
  if (
    toolName !== 'show_widget'
    && toolName !== 'show_openui_widget'
    && toolName !== 'create_artifact'
    && toolName !== 'update_artifact'
  ) {
    return JSON.stringify(rawArgs ?? {}, null, 2)
  }
  if (typeof rawArgs !== 'object' || rawArgs === null) {
    return JSON.stringify(rawArgs ?? {}, null, 2)
  }
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawArgs as Record<string, unknown>)) {
    if ((key === 'html' || key === 'program' || key === 'content') && typeof value === 'string') {
      const bytes = utf8ByteLength(value)
      copy[key] = `[已折叠 ${key.toUpperCase()} 正文 · ${bytes} 字节]`
    } else {
      copy[key] = value
    }
  }
  return JSON.stringify(copy, null, 2)
}

export function parseVerifiedArtifactReceipt(rawOutput: string): VerifiedArtifactReceipt | null {
  try {
    const parsed = verifiedArtifactReceiptSchema.safeParse(JSON.parse(rawOutput))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function parseVerifiedWidgetReceipt(rawOutput: string): VerifiedWidgetReceipt | null {
  try {
    const parsed = verifiedWidgetReceiptSchema.safeParse(JSON.parse(rawOutput))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
