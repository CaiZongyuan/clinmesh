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
  `## OpenUI Lang 1.0 声明式原生小组件（已开启优先模式 · ${OPENUI_LIBRARY_VERSION}）`,
  '- 当需要生成常规交互式趋势图、可筛选/排序检验对比表、病程/随访时间轴或本地情景推演滑块时，优先使用 `show_openui_widget({ title, program, sources })`（原生流式渲染、主题一致、零 iframe）；首次使用前先调用 `load_ui_guidelines({ modules: ["openui"] })` 获取精简组件签名。',
  '- 当需要自由编写复杂 HTML/SVG/自定义脚本、或需要保存版本与离线单文件 HTML 导出时，继续使用 `show_widget` 或 `create_artifact`。',
  '- OpenUI 小组件严禁声明 `Query`/`Mutation`/`@OpenUrl`/`@ToAssistant` 或外部 URL，严禁伪造缺失检验值，仅通过 `$var` + `@Set`/`@Reset` 做本地只读交互。',
].join('\n')

export const PRESENTATION_SYSTEM_PROMPT_GUIDANCE = [
  '## 可视化小组件与独立产物工作区（当前会话已开启）',
  '- 当医生需要查看检验趋势图、病程时间轴、多维指标对比、情景推演（如 DRG 权重/分组假设试算）或希望产出可保存、可迭代、可离线导出的报告/看板时，请合理选用以下工具：',
  '  1. `load_ui_guidelines({ modules })`：首次生成可视化或不确定写法时按需加载对应模块规范（`chart` / `timeline` / `interactive` / `document` / `page`）。',
  '  2. `show_widget({ title, html, sources })`：在对话流中直接内联渲染轻量交互图表或卡片（单次即看即用，无需落库；医生也可一键保存为产物）。',
  '  3. `create_artifact({ kind, title, content, language?, sources? })`：生成需要沉淀到「产物工作区」、保留版本历史或离线导出的完整报告/看板/文档/代码。',
  '  4. `read_artifact({ artifactId, versionId? })` 与 `update_artifact({ artifactId, expectedVersionId, title?, content, sources? })`：当消息附带【当前聚焦产物】或医生要求修改已有产物时，先读（若上下文尚无全文）再以最新 `expectedVersionId` 增量更新，保留完整线性修订历史。',
  '- **边界红线**：小组件与产物仅为隔离沙箱内的只读临床分析投影，禁止模拟正式签发/开方/完诊按钮，禁止引用外部 CDN，必须如实标注临床数据来源（`sources`）并保留单位与参考范围。普通短问答无需强行生成小组件。',
].join('\n')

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
      if (uniqueModules.includes('openui') && ctx.genUiMode !== 'openui') {
        return asErrorResult('当前会话未开启 OpenUI 声明式渲染模式，无法加载 openui 规范。请使用 HTML 小组件规范或先切换至 OpenUI 模式。')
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

  // 6-module schema mounted ONLY when genUiMode === 'openui'
  const loadUiGuidelinesOpenUiTool = defineTool({
    name: 'load_ui_guidelines',
    description: '按需加载 ClinMesh 临床可视化规范（chart / timeline / interactive / document / page / openui）。在生成 OpenUI 原生组件或 HTML 沙箱图表前调用以获取组件签名与主题变量。',
    parameters: {
      type: 'object',
      properties: {
        modules: {
          type: 'array',
          description: '需要加载的规范模块列表（生成 OpenUI 视图请传 openui）。',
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
    description: '在对话流中直接渲染一个隔离沙箱内的交互式临床小组件（HTML/SVG + 可选本地 Chart.js / @ui-sdk/web 脚本，上限 128 KiB）。严禁引入外部 CDN 或生成正式临床提交按钮。',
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
    description: `在对话流中以 OpenUI Lang 1.0（${OPENUI_LIBRARY_VERSION}）声明式原生组件渲染交互式临床小组件（趋势图、可筛选对比表、随访时间轴与本地情景推演，上限 64 KiB）。严格只读，仅允许注册组件与 @Set/@Reset 本地交互。`,
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '简洁清晰的中文小组件标题（1–160 字符）。',
        },
        program: {
          type: 'string',
          description: `OpenUI Lang 1.0 声明式程序源码（必须包含 root = Col(...)，禁止外部 URL/脚本/Query/Mutation/OpenUrl，UTF-8 不超过 ${OPENUI_BUDGETS.maxProgramBytes} 字节）。`,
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
        if (ctx.genUiMode !== 'openui') {
          return asErrorResult('当前会话未开启 OpenUI 声明式渲染模式，无法调用 show_openui_widget。')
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
    description: '创建一个持久化、带线性版本历史且可离线导出的独立临床产物（html / svg / markdown / code，上限 128 KiB），并在对话流中展示产物卡片。',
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
