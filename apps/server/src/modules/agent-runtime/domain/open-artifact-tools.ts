import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import {
  ARTIFACT_ACTIONS,
  ARTIFACT_PANELS,
  COMMENTS_ACTIONS,
  DATA_ACTIONS,
  TOOL_DEFINITIONS,
  toolCallContent,
  type ToolCallResult,
  type ToolName,
} from '@open-artifact/protocol'
import { z } from 'zod'
import {
  OpenArtifactServiceError,
  type OpenArtifactOwnerScope,
  type OpenArtifactToolPort,
} from '../ports.ts'

const plainRecordSchema = z.record(z.string(), z.unknown())
const FORBIDDEN_ROOT_SUBDIRS = new Set(['_blobs', '_agent', '.git', 'node_modules'])
const FORBIDDEN_ROOT_FILES = new Set(['.artifact.json'])

function assertNoHostFileArgs(args: Record<string, unknown>, toolLabel: string): void {
  if (args.file_path !== undefined && args.file_path !== null) {
    throw new OpenArtifactServiceError(
      'OPEN_ARTIFACT_FORBIDDEN',
      `禁止在 ${toolLabel} 中传入宿主机文件路径参数 file_path。`,
      403,
    )
  }
  if (args.out_file !== undefined && args.out_file !== null) {
    throw new OpenArtifactServiceError(
      'OPEN_ARTIFACT_FORBIDDEN',
      `禁止在 ${toolLabel} 中传入宿主机输出路径参数 out_file。`,
      403,
    )
  }
}

export function assertSafeOpenArtifactToolArgs(
  toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
  args: Record<string, unknown>,
): void {
  if (toolName === 'Artifact') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'publish'
    if (args.folder !== undefined && args.folder !== null) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '禁止在协作画布工具中指定宿主机目录路径参数 folder。',
        403,
      )
    }
    assertNoHostFileArgs(args, '协作画布工具')
    if (action === 'adopt') {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '禁止调用 Artifact adopt（不允许接管宿主机目录或其他会话的协作画布产物）。',
        403,
      )
    }
    if (action === 'list') {
      const scope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : 'mine'
      if (scope === 'all') {
        throw new OpenArtifactServiceError(
          'OPEN_ARTIFACT_FORBIDDEN',
          '禁止调用 Artifact list(scope="all") 枚举其他账号或全局协作画布产物。',
          403,
        )
      }
    }
    if (action === 'call') {
      const callName = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      const parsedCallArgs = plainRecordSchema.safeParse(args.args)
      if (parsedCallArgs.success) {
        const callArgs = parsedCallArgs.data
        const forbiddenCallKeys = callName === 'upload'
          ? ['file', 'files', 'file_path', 'filePath', 'path', 'out_file', 'outFile']
          : ['file', 'file_path', 'filePath', 'out_file', 'outFile']
        for (const key of forbiddenCallKeys) {
          if (callArgs[key] !== undefined && callArgs[key] !== null) {
            throw new OpenArtifactServiceError(
              'OPEN_ARTIFACT_FORBIDDEN',
              `禁止在 Artifact call(${callName || 'action'}) 中传入宿主机文件路径参数 ${key}。`,
              403,
            )
          }
        }
      }
    }
    if (action === 'publish') {
      const parsedFiles = plainRecordSchema.safeParse(args.files)
      if (parsedFiles.success) {
        for (const fileKey of Object.keys(parsedFiles.data)) {
          const normalized = fileKey.replaceAll('\\', '/').trim()
          const segments = normalized.split('/').filter(Boolean)
          if (
            normalized.length === 0
            || normalized.includes('\0')
            || normalized.startsWith('/')
            || /^[A-Za-z]:/.test(normalized)
            || segments.some(seg => seg === '..')
            || (segments[0] !== undefined && (FORBIDDEN_ROOT_SUBDIRS.has(segments[0]) || FORBIDDEN_ROOT_FILES.has(segments[0])))
          ) {
            throw new OpenArtifactServiceError(
              'OPEN_ARTIFACT_PATH_FORBIDDEN',
              `Artifact publish 包含非法或保留文件路径：${fileKey}`,
              403,
            )
          }
        }
      }
    }
    return
  }

  if (toolName === 'ArtifactData') {
    assertNoHostFileArgs(args, 'ArtifactData')
    if (Array.isArray(args.writes)) {
      for (const item of args.writes) {
        const parsedItem = plainRecordSchema.safeParse(item)
        if (parsedItem.success) {
          const rec = parsedItem.data
          if (
            (rec.file_path !== undefined && rec.file_path !== null)
            || (rec.out_file !== undefined && rec.out_file !== null)
          ) {
            throw new OpenArtifactServiceError(
              'OPEN_ARTIFACT_FORBIDDEN',
              '禁止在 ArtifactData batch writes 中传入宿主机文件路径参数 file_path / out_file。',
              403,
            )
          }
        }
      }
    }
  }
}

export interface OpenArtifactSessionContext {
  readonly sessionId: string
  readonly actorId: string
  readonly workspaceId?: string | undefined
  readonly kind: 'clinician-assistant' | 'patient-agent'
  readonly presentationEnabled: boolean
  readonly isClinicalDrawer: boolean
}

export interface OpenArtifactToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly systemPromptGuidance: string
}

export interface VerifiedOpenArtifactReceipt {
  ok: true
  kind: 'open-artifact'
  action: string
  artifactId: string
  url: string
  viewUrl: string | null
  artifactType: string
  title: string
}

const verifiedOpenArtifactReceiptSchema = z.object({
  ok: z.literal(true),
  kind: z.literal('open-artifact'),
  action: z.string().min(1),
  artifactId: z.string().min(1),
  url: z.string().min(1),
  viewUrl: z.string().nullable().default(null),
  artifactType: z.string().min(1),
  title: z.string().min(1),
})

const oaListFilesInputSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
}).strict()

const oaReadFileInputSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
}).strict()

const oaWriteFileInputSchema = z.object({
  path: z.string().trim().min(1).max(1_000),
  content: z.string(),
}).strict()

const publishFileValueSchema = z.union([
  z.string(),
  z.object({
    content: z.string(),
    encoding: z.enum(['utf8', 'base64']).optional(),
  }).passthrough(),
  z.null(),
])

const artifactToolArgsSchema = z.object({
  action: z.enum(ARTIFACT_ACTIONS).optional(),
  intent: z.string().optional(),
  scope: z.enum(['types', 'mine', 'all']).optional(),
  type: z.string().optional(),
  query: z.string().optional(),
  limit: z.number().int().optional(),
  cursor: z.string().optional(),
  type_url: z.string().optional(),
  title: z.string().optional(),
  folder: z.string().optional(),
  location: z.enum(['home', 'workspace']).optional(),
  url: z.string().optional(),
  files: z.record(z.string(), publishFileValueSchema).optional(),
  if_match: z.record(z.string(), z.union([z.string(), z.null()])).optional(),
  check: z.boolean().optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
  open: z.enum(['after_first_write', 'now', 'never']).optional(),
  related: z.boolean().optional(),
  path: z.string().optional(),
  paths: z.array(z.string()).optional(),
  name: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  panel: z.enum(ARTIFACT_PANELS).optional(),
  cloud: z.string().optional(),
  lan: z.boolean().optional(),
  links: z.object({
    editor: z.boolean().optional(),
    commenter: z.boolean().optional(),
    viewer: z.boolean().optional(),
  }).passthrough().optional(),
  file_path: z.string().optional(),
  asset: z.boolean().optional(),
}).passthrough()

const artifactDataToolArgsSchema = z.object({
  action: z.enum(DATA_ACTIONS),
  url: z.string().trim().min(1),
  collection: z.string().optional(),
  doc_id: z.string().optional(),
  path: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  file_path: z.string().optional(),
  if_match: z.union([z.string(), z.null()]).optional(),
  field: z.string().optional(),
  old: z.string().optional(),
  new: z.string().optional(),
  where: z.array(z.record(z.string(), z.unknown())).optional(),
  order_by: z.record(z.string(), z.unknown()).optional(),
  limit: z.number().int().optional(),
  cursor: z.string().optional(),
  out_file: z.string().optional(),
  writes: z.array(z.record(z.string(), z.unknown())).optional(),
}).passthrough()

const artifactCommentsToolArgsSchema = z.object({
  action: z.enum(COMMENTS_ACTIONS),
  url: z.string().optional(),
  thread_id: z.string().optional(),
  text: z.string().optional(),
  resolve: z.boolean().optional(),
  all: z.boolean().optional(),
  since: z.union([z.string(), z.number()]).optional(),
  acknowledge_duplicate: z.boolean().optional(),
  timeout_ms: z.number().optional(),
}).passthrough()

const NATIVE_TOOL_ARG_SCHEMAS: Record<ToolName, z.ZodType<Record<string, unknown>>> = {
  Artifact: artifactToolArgsSchema,
  ArtifactData: artifactDataToolArgsSchema,
  ArtifactComments: artifactCommentsToolArgsSchema,
}

const openArtifactToolErrorObjectSchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
  fix: z.string().optional(),
}).passthrough()

const openArtifactToolCallResultSchema = z.object({
  error: z.union([openArtifactToolErrorObjectSchema, z.string()]).nullable().optional(),
  messages: z.array(z.string()).nullable().optional(),
}).passthrough()

const mcpContentPartSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
}).passthrough()

const mcpToolCallContentSchema = z.object({
  content: z.array(mcpContentPartSchema),
  isError: z.boolean().optional(),
}).passthrough()

const artifactReceiptFieldsSchema = z.object({
  id: z.string().trim().optional(),
  url: z.string().trim().optional(),
  view_url: z.string().trim().nullable().optional(),
  type: z.string().trim().nullable().optional(),
  type_url: z.string().trim().nullable().optional(),
  title: z.string().trim().nullable().optional(),
}).passthrough()

const artifactToolReceiptEnvelopeSchema = artifactReceiptFieldsSchema.extend({
  error: z.unknown().optional(),
  artifact: artifactReceiptFieldsSchema.nullable().optional(),
}).passthrough()

export const OPEN_ARTIFACT_SYSTEM_PROMPT_GUIDANCE = [
  '## 协作画布（重型可编辑交付物 · 已启用）',
  '- **按任务轻重分流与主动确认**：',
  '  - 当任务适合制作重型可编辑/多格式导出交付物——**演示文稿（Slides / PPTX）**、**电子表格（Sheets / XLSX）**、**分标签协同文档（Docs / Word / PDF）**、**实时数据看板（Data）**、**无限白板（Whiteboard）**、**界面画板（Design）**、**设计系统（Design System）**、**动态短片（Motion / MP4）**、**自由应用页（Page）**——但用户尚未明确选定形态（如“帮我准备科会病例讨论材料”、“整理课题汇报”）时，**先给出精炼提纲并主动向用户提问，让用户在「对话内智能视图速览 / 独立分析产物报告 / 完整协作画布（PPT·文档·表格）」中确认选择与受众重点，再启动生成**。',
  '  - 当用户已明确要求具体重型交付物（如“做一份科会 PPT”、“生成可导出 Excel 表”）或输入 `/canvas <type> ...`（兼容 `/open-artifact <type> ...`）时，直接启动协作画布工具链：',
  '  1. 先调用 `Artifact({ action: "quickstart", intent: "<slides|document|diagram|design|other>" })` 获取当前可用类型与对应 `SKILL.md` 路径。',
  '  2. 若需要查阅类型文件格式规范，用 `oa_read_file({ path })` 读取 `quickstart` 返回的 `SKILL.md` 或 `reference/*.md`。',
  '  3. 调用 `Artifact({ action: "publish", type_url: "open-artifact://type/<type>", title: "<中文标题>" })` 创建画布文档，获得 `url`（`open-artifact://artifact/<id>`）与 `root`。',
  '  4. 按类型规范写入内容：Sheets / Docs 通过 `Artifact({ action: "call", url, name, args })`；Data / Whiteboard / Motion 通过 `ArtifactData`；Slides / Design / Design System / Page 通过 `oa_write_file({ path, content })`（严格限定于 `<root>` 目录内，写入后自动通知编辑器实时刷新）。',
  '  5. 完成后如需展示或响应用户页面批注，使用 `Artifact({ action: "open", url })` 与 `ArtifactComments`。',
  '- **边界红线**：协作画布属于个人/科研交互文档工作区，严禁写入真实患者隐私或密钥，严禁模拟或替代 HIS 临床正式签发/开单流程。若用户只需轻量检验图表、趋势或结构化对比卡片，优先直接用对话内「智能视图」（`show_openui_widget`）或「交互画布」（`show_widget`），无需启动重型协作画布。',
].join('\n')

function asErrorResult(message: string) {
  return {
    output: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: message }) }],
    isError: true,
  }
}

function extractTypeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const match = /^open-artifact:\/\/type\/([^/?#]+)/i.exec(trimmed)
  return match?.[1] ?? trimmed
}

function extractReceiptFromArtifactResult(
  action: string,
  rawResult: unknown,
  args: Record<string, unknown>,
): VerifiedOpenArtifactReceipt | null {
  const parsedEnvelope = artifactToolReceiptEnvelopeSchema.safeParse(rawResult)
  if (!parsedEnvelope.success) return null
  const rec = parsedEnvelope.data
  if (rec.error) return null
  const artifactObj = rec.artifact ?? rec
  const url = artifactObj.url && artifactObj.url.length > 0
    ? artifactObj.url
    : rec.url ?? ''
  if (!url.startsWith('open-artifact://artifact/')) return null
  const artifactId = artifactObj.id && artifactObj.id.length > 0
    ? artifactObj.id
    : url.slice('open-artifact://artifact/'.length).split(/[/?#]/)[0] || ''
  if (!artifactId) return null
  const viewUrl = artifactObj.view_url ?? rec.view_url ?? null
  const artifactType = extractTypeId(artifactObj.type)
    ?? extractTypeId(rec.type)
    ?? extractTypeId(artifactObj.type_url)
    ?? extractTypeId(rec.type_url)
    ?? extractTypeId(args.type_url)
    ?? extractTypeId(args.type)
    ?? 'artifact'
  const title = artifactObj.title && artifactObj.title.length > 0
    ? artifactObj.title
    : rec.title && rec.title.length > 0
      ? rec.title
      : typeof args.title === 'string' && args.title.trim().length > 0
        ? args.title.trim()
        : artifactId
  const verified = verifiedOpenArtifactReceiptSchema.safeParse({
    ok: true,
    kind: 'open-artifact',
    action,
    artifactId,
    url,
    viewUrl,
    artifactType,
    title,
  })
  return verified.success ? verified.data : null
}

export function parseVerifiedOpenArtifactReceipt(rawOutput: string): VerifiedOpenArtifactReceipt | null {
  // Receipt JSON is embedded as the first line or direct JSON text when Artifact publish/open succeeds.
  const marker = '<!--CLINMESH_OA_RECEIPT:'
  const markerIdx = rawOutput.indexOf(marker)
  if (markerIdx >= 0) {
    const endIdx = rawOutput.indexOf('-->', markerIdx + marker.length)
    if (endIdx > markerIdx) {
      try {
        const parsed = verifiedOpenArtifactReceiptSchema.safeParse(
          JSON.parse(rawOutput.slice(markerIdx + marker.length, endIdx)),
        )
        if (parsed.success) return parsed.data
      } catch {
        return null
      }
    }
  }
  try {
    const parsed = verifiedOpenArtifactReceiptSchema.safeParse(JSON.parse(rawOutput))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function createOpenArtifactToolsBundle(options: {
  openArtifact: OpenArtifactToolPort
  resolveSessionContext: (conversationId: ConversationId) => Promise<OpenArtifactSessionContext | undefined>
}): OpenArtifactToolsBundle {
  const toOwnerScope = (ctx: OpenArtifactSessionContext): OpenArtifactOwnerScope => ({
    actorId: ctx.actorId,
    sessionId: ctx.sessionId,
    ...(ctx.workspaceId === undefined ? {} : { workspaceId: ctx.workspaceId }),
  })

  const requireAuthorizedSession = async (api: ToolExecutionApi): Promise<OpenArtifactSessionContext> => {
    const ctx = await options.resolveSessionContext(api.conversationId)
    if (ctx === undefined || ctx.kind !== 'clinician-assistant' || !ctx.actorId || !ctx.sessionId) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FORBIDDEN', '仅临床助手会话可使用协作画布工具。', 403)
    }
    if (!options.openArtifact.isEnabledForSession({
      presentationEnabled: ctx.presentationEnabled,
      isClinicalDrawer: ctx.isClinicalDrawer,
    })) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '当前会话未开启协作画布能力（或当前处于默认关闭的临床抽屉中）。',
        403,
      )
    }
    return ctx
  }

  const nativeProtocolTools: ToolRegistration[] = TOOL_DEFINITIONS.map((def) => {
    const toolName = def.name
    return defineTool({
      name: toolName,
      description: def.description,
      parameters: def.inputSchema as unknown as Record<string, unknown>,
      callers: ['model'],
      replay: toolName === 'ArtifactComments' ? 'safe' : 'unsafe',
      execute: async (raw, api) => {
        try {
          const ctx = await requireAuthorizedSession(api)
          const parsedArgs = NATIVE_TOOL_ARG_SCHEMAS[toolName].safeParse(raw)
          if (!parsedArgs.success) {
            const summary = parsedArgs.error.issues
              .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
              .join('; ')
            return asErrorResult(`工具 ${toolName} 参数校验失败：${summary}`)
          }
          const args = parsedArgs.data
          assertSafeOpenArtifactToolArgs(toolName, args)
          const rawResult: unknown = await options.openArtifact.callTool(toolName, args, toOwnerScope(ctx))
          const parsedResult = openArtifactToolCallResultSchema.safeParse(rawResult)
          if (!parsedResult.success) {
            return asErrorResult(`工具 ${toolName} 返回了不符合协议格式的响应。`)
          }
          const { error: rawError, messages: rawMessages, ...restResult } = parsedResult.data
          const normalizedError: NonNullable<ToolCallResult['error']> | undefined =
            rawError === undefined || rawError === null
              ? undefined
              : typeof rawError === 'string'
                ? { code: 'tool_error', message: rawError }
                : (() => {
                    const { code: errCode, message: errMessage, fix: errFix, ...extraErr } = rawError
                    return {
                      ...extraErr,
                      code: errCode ?? 'tool_error',
                      message: errMessage ?? 'Open Artifact tool failed',
                      ...(errFix !== undefined ? { fix: errFix } : {}),
                    }
                  })()
          const normalizedResult: ToolCallResult = {
            ...restResult,
            ...(normalizedError !== undefined ? { error: normalizedError } : {}),
            ...(rawMessages !== undefined && rawMessages !== null ? { messages: rawMessages } : {}),
          }
          const parsedContent = mcpToolCallContentSchema.safeParse(toolCallContent(normalizedResult))
          if (!parsedContent.success) {
            return asErrorResult(`工具 ${toolName} 响应内容解析失败。`)
          }
          const rendered = parsedContent.data.content
            .map(part => part.text ?? '')
            .filter(Boolean)
            .join('\n\n')
          if (normalizedError !== undefined) {
            return {
              output: [{ type: 'text', text: rendered || JSON.stringify(normalizedResult) }],
              isError: true,
            }
          }
          const action = typeof args.action === 'string' ? args.action : (toolName === 'Artifact' ? 'publish' : 'call')
          const receipt = toolName === 'Artifact'
            ? extractReceiptFromArtifactResult(action, normalizedResult, args)
            : null
          const suffix = receipt ? `\n\n<!--CLINMESH_OA_RECEIPT:${JSON.stringify(receipt)}-->` : ''
          return {
            output: [{
              type: 'text',
              text: `${rendered || JSON.stringify(normalizedResult)}${suffix}`,
            }],
          }
        } catch (error) {
          return asErrorResult(error instanceof Error ? error.message : String(error))
        }
      },
    })
  })

  const oaListFilesTool = defineTool({
    name: 'oa_list_files',
    description: '列出指定 Open Artifact 产物目录（<root>）或 Open Artifact 类型规范目录内的文件列表（严格路径监禁，禁止访问 ClinMesh 宿主文件）。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '由 Artifact publish/list/quickstart 返回的产物 <root> 目录或类型规范目录绝对路径。',
        },
      },
      required: ['path'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      try {
        const ctx = await requireAuthorizedSession(api)
        const parsed = oaListFilesInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult('参数 path 必须为非空字符串。')
        }
        const entries = await options.openArtifact.listArtifactFiles(parsed.data.path, toOwnerScope(ctx))
        return {
          output: [{ type: 'text', text: JSON.stringify({ ok: true, entries }) }],
        }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const oaReadFileTool = defineTool({
    name: 'oa_read_file',
    description: '读取指定 Open Artifact 产物目录内的文件，或读取 Open Artifact 类型指南（SKILL.md / reference/*.md）。严格禁止读取产物目录外的文件。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '目标文件绝对路径（位于产物 <root> 或 Open Artifact 类型规范目录内）。',
        },
      },
      required: ['path'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      try {
        const ctx = await requireAuthorizedSession(api)
        const parsed = oaReadFileInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult('参数 path 必须为非空字符串。')
        }
        const file = await options.openArtifact.readArtifactFile(parsed.data.path, toOwnerScope(ctx))
        return {
          output: [{ type: 'text', text: file.content }],
        }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const oaWriteFileTool = defineTool({
    name: 'oa_write_file',
    description: '在已创建的 Open Artifact 产物 <root> 目录内写入 UTF-8 文本文件（如 Slides 的 project/deck.json、project/deck.css、project/slides/*.html 或 Page 的 index.html），并自动通知编辑器实时刷新。严格禁止越界写入或修改 _blobs/_agent/.artifact.json。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '位于目标产物 <root> 内的绝对文件路径。',
        },
        content: {
          type: 'string',
          description: '完整 UTF-8 文件正文（上限 1 MiB）。',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      try {
        const ctx = await requireAuthorizedSession(api)
        const parsed = oaWriteFileInputSchema.safeParse(raw ?? {})
        if (!parsed.success) {
          return asErrorResult('参数 path 与 content 校验失败。')
        }
        const written = await options.openArtifact.writeArtifactFile(
          parsed.data.path,
          parsed.data.content,
          toOwnerScope(ctx),
        )
        return {
          output: [{ type: 'text', text: JSON.stringify({ ok: true, ...written }) }],
        }
      } catch (error) {
        return asErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    ...nativeProtocolTools,
    oaListFilesTool,
    oaReadFileTool,
    oaWriteFileTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh-open-artifact',
    tools,
  })

  return {
    extension,
    tools,
    systemPromptGuidance: OPEN_ARTIFACT_SYSTEM_PROMPT_GUIDANCE,
  }
}
