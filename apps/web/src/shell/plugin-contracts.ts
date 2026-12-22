import type { AgentContentBlock, AgentSessionDetail } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { ImagingStudyView } from '@clinmesh/contracts/imaging'
import type {
  OpenArtifactOpenResponse,
  OpenArtifactSseEvent,
  OpenArtifactStatusResponse,
} from '@clinmesh/contracts/open-artifact'
import type { ComponentType } from 'react'
import type { WorkspaceLocale } from './workspace-i18n.ts'

export const WEB_PLUGIN_IDS = [
  'collaboration-canvas',
  'remote-distribution',
  'imaging-viewer',
  'lakehouse',
] as const

export type WebPluginId = (typeof WEB_PLUGIN_IDS)[number]

/**
 * Fail-closed empty default plugin set before runtime `bootedModules` resolves,
 * ensuring disabled plugins (including `imaging-viewer`) never load on first paint.
 */
export const DEFAULT_WEB_ENABLED_PLUGINS: readonly WebPluginId[] = [] as const

/** 阅片器的像素来源：一次检查的读取描述，加上读取一个像素块的函数。 */
export interface ImagingViewerSource {
  /** `path` 是相对检查的像素块路径（如 `series/0/frames/3/blocks/0`），由序列 `kind` 对应的引擎生成。 */
  loadBlock(path: string, signal: AbortSignal): Promise<Uint8Array>
  study: ImagingStudyView
}

export interface ImagingViewerSlotProps {
  initialSpatial?: boolean
  locale: WorkspaceLocale
  /** 首次有图像成功显示时调用一次，供确认已阅等依赖“已看到影像”的操作使用。 */
  onFrameShown?: () => void
  source: ImagingViewerSource
}

export interface ImagingViewerPluginModule {
  readonly ImagingWorkspace: ComponentType<{ locale: WorkspaceLocale; sandbox: boolean; studyId?: string | undefined }>
  readonly ImagingViewer: ComponentType<ImagingViewerSlotProps>
}

export type OpenArtifactContentBlock = Extract<AgentContentBlock, { type: 'open-artifact' }>

export interface OpenArtifactCardTarget {
  artifactId: string
  url: string
  viewUrl: string | null
  title: string
  artifactType: string
}

export interface OpenArtifactCardProps {
  block: OpenArtifactContentBlock
  zh: boolean
  active?: boolean
  presentationEnabled?: boolean
  onOpen?: (target: OpenArtifactCardTarget) => void
  onOpenInFullChat?: (target: OpenArtifactCardTarget) => void
}

export interface OpenArtifactFrameProps {
  artifactId: string
  url: string
  viewUrl: string
  title: string
  artifactType: string
  embedOrigins: readonly string[]
  zh: boolean
  onClose: () => void
  onRefreshUrl?: () => void
  onNewSession?: (prompt: string) => void
  onOpenSession?: (sessionId: string) => void
  onCommentSent?: (text: string) => void
}

export interface OpenArtifactSettingsPageProps {
  locale: WorkspaceLocale
}

export interface PersonalAgentCanvasTabProps {
  locale: WorkspaceLocale
  onNavigate: (path: string) => void
}

export interface CollaborationCanvasPluginModule {
  readonly OpenArtifactCard: ComponentType<OpenArtifactCardProps>
  readonly OpenArtifactFrame: ComponentType<OpenArtifactFrameProps>
  readonly OpenArtifactSettingsPage: ComponentType<OpenArtifactSettingsPageProps>
  readonly PersonalAgentCanvasTab: ComponentType<PersonalAgentCanvasTabProps>
  readonly getOpenArtifactStatus: (signal?: AbortSignal) => Promise<OpenArtifactStatusResponse>
  readonly openOpenArtifact: (artifactId: string) => Promise<OpenArtifactOpenResponse>
  readonly dismissOpenArtifactWake: (sessionId: string, wakeId: string) => Promise<AgentSessionDetail>
  readonly subscribeOpenArtifactEvents: (options: {
    onEvent: (event: OpenArtifactSseEvent) => void
    onError?: () => void
  }) => () => void
}

export interface ArtifactRemotesSettingsPageProps {
  locale: WorkspaceLocale
  session: SessionContext
}

export interface RemoteDistributionPluginModule {
  readonly ArtifactRemotesSettingsPage: ComponentType<ArtifactRemotesSettingsPageProps>
}

export interface ClinicalResearchSpaceProps {
  locale: WorkspaceLocale
  session: SessionContext
  onNavigate: (path: string) => void
}

export interface LakehousePluginModule {
  readonly ClinicalResearchSpace: ComponentType<ClinicalResearchSpaceProps>
}

export interface WebPluginModuleMap {
  readonly 'imaging-viewer': ImagingViewerPluginModule
  readonly 'collaboration-canvas': CollaborationCanvasPluginModule
  readonly 'remote-distribution': RemoteDistributionPluginModule
  readonly lakehouse: LakehousePluginModule
}
