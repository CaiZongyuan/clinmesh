import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { TOOL_DEFINITIONS, toolCallContent } from '@open-artifact/protocol'
import { z } from 'zod'
import {
  assertSafeOpenArtifactToolArgs,
  OpenArtifactService,
  OpenArtifactServiceError,
  type OpenArtifactOwnerScope,
} from './open-artifact-service.ts'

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

export const OPEN_ARTIFACT_SYSTEM_PROMPT_GUIDANCE = [
  '## 协作画布（已启用）',
  '- 当用户要求使用协作画布制作可交互编辑、批注与多格式导出的 **演示文稿（Slides / PPTX）**、**电子表格（Sheets / XLSX）**、**分标签协同文档（Docs / Word / PDF）**、**实时数据看板（Data）**、**无限白板（Whiteboard）**、**界面画板（Design）**、**设计系统（Design System）**、**动态短片（Motion / MP4）**、**自由应用页（Page）**，或输入 `/canvas <type> ...`（兼容 `/open-artifact <type> ...`）时，优先使用协作画布工具链：',
  '  1. 先调用 `Artifact({ action: "quickstart", intent: "<slides|document|diagram|design|other>" })` 获取当前可用类型与对应 `SKILL.md` 路径。',
  '  2. 若需要查阅类型文件格式规范，用 `oa_read_file({ path })` 读取 `quickstart` 返回的 `SKILL.md` 或 `reference/*.md`。',
  '  3. 调用 `Artifact({ action: "publish", type_url: "open-artifact://type/<type>", title: "<中文标题>" })` 创建画布文档，获得 `url`（`open-artifact://artifact/<id>`）与 `root`。',
  '  4. 按类型规范写入内容：Sheets / Docs 通过 `Artifact({ action: "call", url, name, args })`；Data / Whiteboard / Motion 通过 `ArtifactData`；Slides / Design / Design System / Page 通过 `oa_write_file({ path, content })`（严格限定于 `<root>` 目录内，写入后自动通知编辑器实时刷新）。',
  '  5. 完成后如需展示或响应用户页面批注，使用 `Artifact({ action: "open", url })` 与 `ArtifactComments`。',
  '- **边界红线**：协作画布属于个人/科研交互文档工作区，严禁写入真实患者隐私或密钥，严禁模拟或替代 HIS 临床正式签发/开单流程。若用户只需轻量单页检验图表或短摘要，继续优先使用 `show_widget` / `create_artifact`。',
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
  if (typeof rawResult !== 'object' || rawResult === null) return null
  const rec = rawResult as Record<string, unknown>
  if (rec.error) return null
  const artifactObj = (typeof rec.artifact === 'object' && rec.artifact !== null
    ? rec.artifact
    : rec) as Record<string, unknown>
  const url = typeof artifactObj.url === 'string'
    ? artifactObj.url
    : typeof rec.url === 'string'
      ? rec.url
      : ''
  if (!url.startsWith('open-artifact://artifact/')) return null
  const artifactId = typeof artifactObj.id === 'string' && artifactObj.id.length > 0
    ? artifactObj.id
    : url.slice('open-artifact://artifact/'.length).split(/[/?#]/)[0] || ''
  if (!artifactId) return null
  const viewUrl = typeof artifactObj.view_url === 'string'
    ? artifactObj.view_url
    : typeof rec.view_url === 'string'
      ? rec.view_url
      : null
  const artifactType = extractTypeId(artifactObj.type)
    ?? extractTypeId(rec.type)
    ?? extractTypeId(artifactObj.type_url)
    ?? extractTypeId(rec.type_url)
    ?? extractTypeId(args.type_url)
    ?? extractTypeId(args.type)
    ?? 'artifact'
  const title = typeof artifactObj.title === 'string' && artifactObj.title.trim().length > 0
    ? artifactObj.title.trim()
    : typeof rec.title === 'string' && rec.title.trim().length > 0
      ? rec.title.trim()
      : typeof args.title === 'string' && args.title.trim().length > 0
        ? args.title.trim()
        : artifactId
  return {
    ok: true,
    kind: 'open-artifact',
    action,
    artifactId,
    url,
    viewUrl,
    artifactType,
    title,
  }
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
  openArtifact: OpenArtifactService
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
          const args = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {}
          assertSafeOpenArtifactToolArgs(toolName, args)
          const result = await options.openArtifact.callTool(toolName, args, toOwnerScope(ctx))
          const mcpResult = toolCallContent(result)
          const contentList = Array.isArray(mcpResult.content) ? mcpResult.content : []
          const rendered = contentList
            .map((part: unknown) => (
              typeof part === 'object' && part !== null && 'text' in part && typeof (part as { text?: unknown }).text === 'string'
                ? (part as { text: string }).text
                : ''
            ))
            .filter(Boolean)
            .join('\n\n')
          if (result && typeof result === 'object' && 'error' in result && result.error) {
            return {
              output: [{ type: 'text', text: rendered || JSON.stringify(result) }],
              isError: true,
            }
          }
          const action = typeof args.action === 'string' ? args.action : (toolName === 'Artifact' ? 'publish' : 'call')
          const receipt = toolName === 'Artifact'
            ? extractReceiptFromArtifactResult(action, result, args)
            : null
          const suffix = receipt ? `\n\n<!--CLINMESH_OA_RECEIPT:${JSON.stringify(receipt)}-->` : ''
          return {
            output: [{
              type: 'text',
              text: `${rendered || JSON.stringify(result)}${suffix}`,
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
