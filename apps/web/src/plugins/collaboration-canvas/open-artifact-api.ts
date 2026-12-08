import { agentSessionDetailSchema } from '@clinmesh/contracts/agent-sessions'
import {
  openArtifactDeleteResponseSchema,
  openArtifactListResponseSchema,
  openArtifactOpenResponseSchema,
  openArtifactSseEventSchema,
  openArtifactStatusResponseSchema,
  openArtifactSummarySchema,
  type OpenArtifactSseEvent,
  type UpdateOpenArtifactConfigRequest,
  type UpdateOpenArtifactMetadataRequest,
} from '@clinmesh/contracts/open-artifact'
import { z } from 'zod'
import { apiGet, apiMutation } from '../../shell/api-client.ts'

const openArtifactMetadataResponseSchema = z.object({
  artifact: openArtifactSummarySchema,
}).strict()

export interface BuiltinOpenArtifactTypeMeta {
  readonly id: string
  readonly zhLabel: string
  readonly enLabel: string
  readonly zhDescription: string
  readonly enDescription: string
  readonly exportLabel: string
  readonly commandText: string
  readonly zhPrompt: string
  readonly enPrompt: string
}

export const OPEN_ARTIFACT_TYPE_CATALOG: readonly BuiltinOpenArtifactTypeMeta[] = [
  {
    id: 'slides',
    zhLabel: '演示文稿',
    enLabel: 'Slides',
    zhDescription: '16:9 多页临床查房、病例汇报或教学幻灯片，支持页面批注与 PPTX / PDF 导出。',
    enDescription: '16:9 clinical rounds & teaching decks with inline comments and PPTX / PDF export.',
    exportLabel: 'PPTX / PDF',
    commandText: '/canvas slides ',
    zhPrompt: '请使用协作画布制作一份 16:9 演示文稿：',
    enPrompt: 'Create an interactive 16:9 slide deck in Canvas about: ',
  },
  {
    id: 'sheets',
    zhLabel: '电子表格',
    enLabel: 'Sheets',
    zhDescription: '多 Sheet 公式计算、条件格式与汇总统计表，支持实时协作编辑与 XLSX 导出。',
    enDescription: 'Multi-sheet spreadsheets with formulas, formatting, and XLSX export.',
    exportLabel: 'XLSX / CSV',
    commandText: '/canvas sheets ',
    zhPrompt: '请使用协作画布创建一份含公式汇总的电子表格：',
    enPrompt: 'Build an interactive spreadsheet with formulas in Canvas for: ',
  },
  {
    id: 'docs',
    zhLabel: '协同文档',
    enLabel: 'Docs',
    zhDescription: '多标签富文本与大纲长文档，支持页边评论批注与 Word / PDF 导出。',
    enDescription: 'Multi-tab rich documents with margin comments and Word / PDF export.',
    exportLabel: 'DOCX / PDF',
    commandText: '/canvas docs ',
    zhPrompt: '请使用协作画布编写一份结构化协同长文档：',
    enPrompt: 'Draft a structured multi-tab document in Canvas for: ',
  },
  {
    id: 'data',
    zhLabel: '数据看板',
    enLabel: 'Data',
    zhDescription: '基于真实数据集与多图联动的临床指标 / 队列统计分析看板。',
    enDescription: 'Interactive data dashboards with linked charts and metrics.',
    exportLabel: 'PNG / PDF',
    commandText: '/canvas data ',
    zhPrompt: '请使用协作画布搭建一份临床指标数据看板：',
    enPrompt: 'Create an interactive data dashboard in Canvas for: ',
  },
  {
    id: 'whiteboard',
    zhLabel: '无限白板',
    enLabel: 'Whiteboard',
    zhDescription: '无限画布诊疗路径流程图、鉴别诊断思维导图与多学科讨论便利贴。',
    enDescription: 'Infinite canvas for clinical pathways, mind maps, and flowcharts.',
    exportLabel: 'PNG / SVG',
    commandText: '/canvas whiteboard ',
    zhPrompt: '请使用协作画布绘制一块临床路径与鉴别诊断白板：',
    enPrompt: 'Draw a clinical pathway whiteboard in Canvas for: ',
  },
  {
    id: 'design',
    zhLabel: '界面画板',
    enLabel: 'Design',
    zhDescription: '高保真多画板 UI 原型与临床工作台界面草图设计。',
    enDescription: 'Multi-artboard high-fidelity UI and workflow mockups.',
    exportLabel: 'PNG / HTML',
    commandText: '/canvas design ',
    zhPrompt: '请使用协作画布设计一组高保真界面画板：',
    enPrompt: 'Design a set of UI artboards in Canvas for: ',
  },
  {
    id: 'design-system',
    zhLabel: '设计系统',
    enLabel: 'Design System',
    zhDescription: '色彩令牌、排版比例与交互组件规范手册。',
    enDescription: 'Design tokens, typography scales, and component specifications.',
    exportLabel: 'Tokens / HTML',
    commandText: '/canvas design-system ',
    zhPrompt: '请使用协作画布整理一套设计令牌与组件规范：',
    enPrompt: 'Build a design system specification in Canvas for: ',
  },
  {
    id: 'motion',
    zhLabel: '动态短片',
    enLabel: 'Motion',
    zhDescription: '多镜头时间轴演示短片与科教动效脚本，支持 MP4 渲染导出。',
    enDescription: 'Multi-scene timeline motion videos with MP4 rendering.',
    exportLabel: 'MP4 / WebM',
    commandText: '/canvas motion ',
    zhPrompt: '请使用协作画布制作一段临床科普 / 演示动态短片：',
    enPrompt: 'Create an animated explainer video in Canvas for: ',
  },
  {
    id: 'page',
    zhLabel: '自由应用页',
    enLabel: 'Page',
    zhDescription: '独立交互式 Web 页面或临床计算器微型应用。',
    enDescription: 'Standalone interactive web pages and clinical mini-apps.',
    exportLabel: 'HTML',
    commandText: '/canvas page ',
    zhPrompt: '请使用协作画布构建一个交互式应用页面：',
    enPrompt: 'Build a standalone interactive web page in Canvas for: ',
  },
]

export function findOpenArtifactTypeMeta(typeId: string): BuiltinOpenArtifactTypeMeta | undefined {
  return OPEN_ARTIFACT_TYPE_CATALOG.find(item => item.id === typeId)
}

export function formatOpenArtifactTypeLabel(typeId: string, zh: boolean): string {
  const found = findOpenArtifactTypeMeta(typeId)
  if (!found) return typeId
  return zh ? found.zhLabel : found.enLabel
}

export function isTrustedEmbedUrl(url: string, embedOrigins: readonly string[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (embedOrigins.length === 0) return false
  const targetOrigin = parsed.origin.toLowerCase()
  for (const pattern of embedOrigins) {
    const lower = pattern.toLowerCase()
    if (lower === targetOrigin) return true
    if (lower.includes('*')) {
      const regexBody = lower
        .split('*')
        .map(seg => seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[a-z0-9-]+')
      if (new RegExp(`^${regexBody}$`, 'i').test(targetOrigin)) return true
    }
  }
  return false
}

export function getOpenArtifactStatus(signal?: AbortSignal) {
  return apiGet('/api/open-artifact/status', openArtifactStatusResponseSchema, signal)
}

export function updateOpenArtifactConfig(input: UpdateOpenArtifactConfigRequest) {
  return apiMutation(
    '/api/open-artifact/config',
    openArtifactStatusResponseSchema,
    input,
    { method: 'PATCH' },
  )
}

export function resetOpenArtifactConfig() {
  return apiMutation(
    '/api/open-artifact/config/reset',
    openArtifactStatusResponseSchema,
    {},
  )
}

export function startOpenArtifactDaemon() {
  return apiMutation(
    '/api/open-artifact/daemon/start',
    openArtifactStatusResponseSchema,
    {},
  )
}

export function stopOpenArtifactDaemon() {
  return apiMutation(
    '/api/open-artifact/daemon/stop',
    openArtifactStatusResponseSchema,
    {},
  )
}

export function restartOpenArtifactDaemon() {
  return apiMutation(
    '/api/open-artifact/daemon/restart',
    openArtifactStatusResponseSchema,
    {},
  )
}

export function listOpenArtifacts(signal?: AbortSignal) {
  return apiGet('/api/open-artifact/artifacts', openArtifactListResponseSchema, signal)
}

export function openOpenArtifact(artifactId: string) {
  return apiMutation(
    `/api/open-artifact/artifacts/${encodeURIComponent(artifactId)}/open`,
    openArtifactOpenResponseSchema,
    {},
  )
}

export function updateOpenArtifactMetadata(
  artifactId: string,
  patch: UpdateOpenArtifactMetadataRequest,
) {
  return apiMutation(
    `/api/open-artifact/artifacts/${encodeURIComponent(artifactId)}`,
    openArtifactMetadataResponseSchema,
    patch,
    { method: 'PATCH' },
  )
}

export function deleteOpenArtifact(artifactId: string) {
  return apiMutation(
    `/api/open-artifact/artifacts/${encodeURIComponent(artifactId)}`,
    openArtifactDeleteResponseSchema,
    {},
    { method: 'DELETE' },
  )
}

export function dismissOpenArtifactWake(sessionId: string, wakeId: string) {
  return apiMutation(
    `/api/open-artifact/sessions/${encodeURIComponent(sessionId)}/wakes/${encodeURIComponent(wakeId)}/dismiss`,
    agentSessionDetailSchema,
    {},
  )
}

export function openArtifactThumbnailUrl(artifactId: string, stamp?: string | null): string {
  const qs = stamp ? `?v=${encodeURIComponent(stamp)}` : ''
  return `/api/open-artifact/artifacts/${encodeURIComponent(artifactId)}/thumbnail${qs}`
}

export function subscribeOpenArtifactEvents(callbacks: {
  onEvent: (event: OpenArtifactSseEvent) => void
  onError?: () => void
}): () => void {
  if (typeof EventSource === 'undefined') {
    return () => undefined
  }
  const source = new EventSource('/api/open-artifact/events', { withCredentials: true })
  const handle = (event: MessageEvent<string>) => {
    try {
      const parsed = openArtifactSseEventSchema.safeParse(JSON.parse(event.data))
      if (parsed.success) {
        callbacks.onEvent(parsed.data)
      }
    } catch {
      // Ignore malformed frames
    }
  }
  source.addEventListener('host-open', handle as EventListener)
  source.addEventListener('artifact-changed', handle as EventListener)
  source.addEventListener('state', handle as EventListener)
  source.onerror = () => {
    callbacks.onError?.()
  }
  return () => {
    source.removeEventListener('host-open', handle as EventListener)
    source.removeEventListener('artifact-changed', handle as EventListener)
    source.removeEventListener('state', handle as EventListener)
    source.close()
  }
}
