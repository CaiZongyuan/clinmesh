import type { AgentContentBlock, AgentSessionDetail } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { ImagingStudyView } from '@clinmesh/contracts/imaging'
import type { MedicalSpatialStudyResearchHandoffResponse } from '@clinmesh/contracts/medical-spatial'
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
  'medical-spatial',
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
  /** 临床检查上下文（门诊/住院报告阅读窗传入，用于绑定病例/岗位/Epoch 切换隔离与只读 3D MPR 开关）。 */
  clinicalContext?: {
    readonly scopeKey: string
  } | undefined
  locale: WorkspaceLocale
  /** 首次有图像成功显示时调用一次，供确认已阅等依赖“已看到影像”的操作使用。 */
  onFrameShown?: () => void
  source: ImagingViewerSource
}

export interface ImagingViewerPluginModule {
  readonly ImagingViewer: ComponentType<ImagingViewerSlotProps>
}

/** 统一生成绑定当前工作区、Epoch、执业岗位及检查上下文的临床阅片隔离键。 */
export function buildClinicalImagingScopeKey(
  actor: {
    readonly workspaceId?: string | undefined
    readonly epoch?: string | undefined
    readonly practitionerRoleId?: string | undefined
  } | undefined,
  ...parts: readonly (string | undefined)[]
): string {
  const actorScope = actor === undefined
    ? 'session'
    : `${actor.workspaceId ?? 'ws'}:${actor.epoch ?? 'ep'}:${actor.practitionerRoleId ?? 'role'}`
  return [actorScope, ...parts.map(part => part ?? 'none')].join(':')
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

export interface MedicalSpatialWorkbenchProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly headerActive?: boolean | undefined
}

export interface MedicalSpatialClinicalViewerProps {
  readonly locale: WorkspaceLocale
  readonly studyId: string
  readonly scopeKey: string
  readonly writeAllowed?: boolean | undefined
  readonly onFrameShown?: () => void
  readonly onFallbackTo2d?: () => void
  readonly onOpenWorkbench?: (() => void) | undefined
  readonly onStatusChange?: (status: 'loading' | 'ready' | 'degraded' | 'failed') => void
}

export interface MedicalSpatialSettingsProps {
  readonly locale: WorkspaceLocale
}

export interface MedicalSpatialClinicalBridgeProbeResult {
  readonly clinicalBridgeAvailable: boolean
  readonly writeAllowed: boolean
}

export interface MedicalSpatialPluginModule {
  readonly MedicalSpatialWorkbench: ComponentType<MedicalSpatialWorkbenchProps>
  readonly MedicalSpatialClinicalViewer: ComponentType<MedicalSpatialClinicalViewerProps>
  readonly MedicalSpatialEngineSettings?: ComponentType<MedicalSpatialSettingsProps> | undefined
  readonly MedicalSpatialViewerPreferencesSettings?: ComponentType<MedicalSpatialSettingsProps> | undefined
  readonly probeClinicalBridgeAvailable: (signal?: AbortSignal) => Promise<boolean>
  readonly probeClinicalBridgeStatus?: (signal?: AbortSignal) => Promise<MedicalSpatialClinicalBridgeProbeResult>
  readonly handoffClinicalStudyToWorkbench?: (
    studyId: string,
    options?: { readonly title?: string | undefined; readonly signal?: AbortSignal | undefined },
  ) => Promise<MedicalSpatialStudyResearchHandoffResponse>
}

export interface WebPluginModuleMap {
  readonly 'imaging-viewer': ImagingViewerPluginModule
  readonly 'collaboration-canvas': CollaborationCanvasPluginModule
  readonly 'remote-distribution': RemoteDistributionPluginModule
  readonly lakehouse: LakehousePluginModule
  readonly 'medical-spatial': MedicalSpatialPluginModule
}
