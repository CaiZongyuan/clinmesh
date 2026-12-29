import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { CircleAlertIcon } from 'lucide-react'
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useMemo,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from 'react'
import {
  DEFAULT_WEB_ENABLED_PLUGINS,
  WEB_PLUGIN_IDS,
  type ArtifactRemotesSettingsPageProps,
  type ClinicalResearchSpaceProps,
  type ImagingViewerSlotProps,
  type MedicalSpatialClinicalViewerProps,
  type MedicalSpatialSettingsProps,
  type MedicalSpatialWorkbenchProps,
  type OpenArtifactCardProps,
  type OpenArtifactFrameProps,
  type OpenArtifactSettingsPageProps,
  type PersonalAgentCanvasTabProps,
  type WebPluginId,
  type WebPluginModuleMap,
} from './plugin-contracts.ts'
import type { WorkspaceLocale } from './workspace-i18n.ts'

export {
  DEFAULT_WEB_ENABLED_PLUGINS,
  WEB_PLUGIN_IDS,
  type ArtifactRemotesSettingsPageProps,
  type ClinicalResearchSpaceProps,
  type ImagingViewerSlotProps,
  type ImagingViewerSource,
  type MedicalSpatialClinicalViewerProps,
  type MedicalSpatialSettingsProps,
  type MedicalSpatialWorkbenchProps,
  type OpenArtifactCardProps,
  type OpenArtifactCardTarget,
  type OpenArtifactContentBlock,
  type OpenArtifactFrameProps,
  type OpenArtifactSettingsPageProps,
  type PersonalAgentCanvasTabProps,
  type WebPluginId,
  type WebPluginModuleMap,
} from './plugin-contracts.ts'

type RawPluginLoader = () => Promise<Record<string, unknown>>

function discoverWebPluginLoaders(): Readonly<Record<string, RawPluginLoader>> {
  try {
    return import.meta.glob<Record<string, unknown>>('../plugins/*/plugin.tsx')
  } catch {
    return {}
  }
}

const DISCOVERED_PLUGIN_LOADERS: Readonly<Record<string, RawPluginLoader>> =
  discoverWebPluginLoaders()

function pluginGlobKey(id: WebPluginId): string {
  return `../plugins/${id}/plugin.tsx`
}

export function isWebPluginInstalled(
  id: WebPluginId,
  loaders: Readonly<Record<string, RawPluginLoader>> = DISCOVERED_PLUGIN_LOADERS,
): boolean {
  return loaders[pluginGlobKey(id)] !== undefined
}

export function listInstalledWebPlugins(
  loaders: Readonly<Record<string, RawPluginLoader>> = DISCOVERED_PLUGIN_LOADERS,
): WebPluginId[] {
  return WEB_PLUGIN_IDS.filter(id => isWebPluginInstalled(id, loaders))
}

const loadedPluginCache = new Map<string, Promise<unknown>>()

export async function loadWebPlugin<K extends WebPluginId>(
  id: K,
  overrideLoader?: () => Promise<WebPluginModuleMap[K]>,
): Promise<WebPluginModuleMap[K] | null> {
  if (overrideLoader !== undefined) {
    return await overrideLoader()
  }
  const key = pluginGlobKey(id)
  const loader = DISCOVERED_PLUGIN_LOADERS[key]
  if (loader === undefined) {
    return null
  }
  let cached = loadedPluginCache.get(key)
  if (cached === undefined) {
    cached = loader().then(mod => (mod.default ?? mod) as WebPluginModuleMap[K])
    loadedPluginCache.set(key, cached)
  }
  return (await cached) as WebPluginModuleMap[K]
}

export interface PluginRegistryContextValue {
  readonly enabledModules: ReadonlySet<string>
  readonly isEnabled: (id: WebPluginId) => boolean
  readonly isInstalled: (id: WebPluginId) => boolean
  readonly loadPlugin: <K extends WebPluginId>(id: K) => Promise<WebPluginModuleMap[K] | null>
}

const defaultEnabledSet = new Set<string>(DEFAULT_WEB_ENABLED_PLUGINS)

const defaultRegistryValue: PluginRegistryContextValue = {
  enabledModules: defaultEnabledSet,
  isEnabled: id => defaultEnabledSet.has(id) && isWebPluginInstalled(id),
  isInstalled: id => isWebPluginInstalled(id),
  loadPlugin: id => loadWebPlugin(id),
}

const PluginRegistryContext = createContext<PluginRegistryContextValue>(defaultRegistryValue)

export function PluginRegistryProvider({
  enabledModules,
  pluginLoaders,
  children,
}: {
  enabledModules?: readonly string[] | undefined
  pluginLoaders?: Partial<{ [K in WebPluginId]: () => Promise<WebPluginModuleMap[K]> }> | undefined
  children: ReactNode
}): React.JSX.Element {
  const value = useMemo<PluginRegistryContextValue>(() => {
    const enabledSet = new Set<string>(enabledModules ?? DEFAULT_WEB_ENABLED_PLUGINS)
    const isInstalled = (id: WebPluginId): boolean => (
      pluginLoaders?.[id] !== undefined || isWebPluginInstalled(id)
    )
    return {
      enabledModules: enabledSet,
      isEnabled: id => enabledSet.has(id) && isInstalled(id),
      isInstalled,
      loadPlugin: <K extends WebPluginId>(id: K) => {
        if (!enabledSet.has(id)) return Promise.resolve(null)
        return loadWebPlugin(id, pluginLoaders?.[id])
      },
    }
  }, [enabledModules, pluginLoaders])

  return (
    <PluginRegistryContext.Provider value={value}>
      {children}
    </PluginRegistryContext.Provider>
  )
}

export function usePluginRegistry(): PluginRegistryContextValue {
  return useContext(PluginRegistryContext)
}

export function useIsPluginEnabled(id: WebPluginId): boolean {
  return usePluginRegistry().isEnabled(id)
}

function createPluginLazyComponent<K extends WebPluginId, P extends object>(
  pluginId: K,
  pick: (mod: WebPluginModuleMap[K]) => ComponentType<P>,
  unavailableFallback?: ComponentType<P>,
): LazyExoticComponent<ComponentType<P>> {
  const fallback: ComponentType<P> = unavailableFallback ?? (() => null)
  return lazy<ComponentType<P>>(async () => {
    const mod = await loadWebPlugin(pluginId)
    if (mod === null) {
      return { default: fallback }
    }
    return { default: pick(mod) }
  })
}

const LazyImagingViewer = createPluginLazyComponent('imaging-viewer', mod => mod.ImagingViewer)
const LazyClinicalResearchSpace = createPluginLazyComponent('lakehouse', mod => mod.ClinicalResearchSpace)
const LazyArtifactRemotesSettings = createPluginLazyComponent('remote-distribution', mod => mod.ArtifactRemotesSettingsPage)
const LazyCollaborationCanvasSettings = createPluginLazyComponent('collaboration-canvas', mod => mod.OpenArtifactSettingsPage)
const LazyCollaborationCanvasCard = createPluginLazyComponent('collaboration-canvas', mod => mod.OpenArtifactCard)
const LazyCollaborationCanvasFrame = createPluginLazyComponent('collaboration-canvas', mod => mod.OpenArtifactFrame)
const LazyCollaborationCanvasPersonalTab = createPluginLazyComponent('collaboration-canvas', mod => mod.PersonalAgentCanvasTab)
const LazyMedicalSpatialWorkbench = createPluginLazyComponent('medical-spatial', mod => mod.MedicalSpatialWorkbench)
const LazyMedicalSpatialClinicalViewer = createPluginLazyComponent('medical-spatial', mod => mod.MedicalSpatialClinicalViewer)
const LazyMedicalSpatialEngineSettings = createPluginLazyComponent('medical-spatial', mod => mod.MedicalSpatialEngineSettings ?? (() => null))
const LazyMedicalSpatialViewerPreferencesSettings = createPluginLazyComponent('medical-spatial', mod => mod.MedicalSpatialViewerPreferencesSettings ?? (() => null))

function PluginDisabledNotice({
  locale,
  pluginNameZh,
  pluginNameEn,
  installed,
}: {
  locale: WorkspaceLocale
  pluginNameZh: string
  pluginNameEn: string
  installed: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-3 p-6" data-testid="plugin-disabled-notice">
      <Alert>
        <CircleAlertIcon aria-hidden="true" />
        <AlertTitle>
          {installed
            ? (zh ? `${pluginNameZh}插件未启用` : `${pluginNameEn} plugin is disabled`)
            : (zh ? `${pluginNameZh}插件未安装` : `${pluginNameEn} plugin is not installed`)}
        </AlertTitle>
        <AlertDescription>
          {installed
            ? (zh
                ? '请在「设置 → 模块与数据包」中启用该可选插件并重启服务后使用。'
                : 'Enable this optional plugin in Settings → Modules & Data Packs and restart the server.')
            : (zh
                ? '当前构建未包含该可选插件目录（PLUGIN_NOT_INSTALLED）。'
                : 'This optional plugin directory is not installed in the current build (PLUGIN_NOT_INSTALLED).')}
        </AlertDescription>
      </Alert>
    </div>
  )
}

export function ImagingViewerSlot(props: ImagingViewerSlotProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('imaging-viewer')) return null
  return (
    <Suspense
      fallback={(
        <p className="text-sm text-muted-foreground" role="status">
          {props.locale === 'zh-CN' ? '正在加载阅片器插件…' : 'Loading imaging viewer plugin…'}
        </p>
      )}
    >
      <LazyImagingViewer {...props} />
    </Suspense>
  )
}

export function ClinicalResearchSpaceSlot(props: ClinicalResearchSpaceProps): React.JSX.Element {
  const registry = usePluginRegistry()
  if (registry.isEnabled('lakehouse')) {
    return (
      <Suspense fallback={<div className="p-6"><Skeleton className="h-32 w-full" /></div>}>
        <LazyClinicalResearchSpace {...props} />
      </Suspense>
    )
  }
  if (registry.isEnabled('medical-spatial')) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3">
        <MedicalSpatialWorkbenchSlot locale={props.locale} session={props.session} />
      </div>
    )
  }
  return (
    <PluginDisabledNotice
      installed={registry.isInstalled('lakehouse') || registry.isInstalled('medical-spatial')}
      locale={props.locale}
      pluginNameEn="Clinical Research (Lakehouse)"
      pluginNameZh="临床科研（湖仓）"
    />
  )
}

export function MedicalSpatialWorkbenchSlot(props: MedicalSpatialWorkbenchProps): React.JSX.Element {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('medical-spatial')) {
    return (
      <PluginDisabledNotice
        installed={registry.isInstalled('medical-spatial')}
        locale={props.locale}
        pluginNameEn="Medical Spatial 3D Imaging"
        pluginNameZh="Medical Spatial 三维影像工作台"
      />
    )
  }
  return (
    <Suspense fallback={<div className="p-6"><Skeleton className="h-64 w-full" /></div>}>
      <LazyMedicalSpatialWorkbench {...props} />
    </Suspense>
  )
}

export function MedicalSpatialClinicalViewerSlot(props: MedicalSpatialClinicalViewerProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('medical-spatial')) return null
  return (
    <Suspense
      fallback={(
        <p className="p-4 text-sm text-muted-foreground" role="status">
          {props.locale === 'zh-CN' ? '正在加载三维 MPR 阅片插件…' : 'Loading 3D MPR viewer plugin…'}
        </p>
      )}
    >
      <LazyMedicalSpatialClinicalViewer {...props} />
    </Suspense>
  )
}

export function MedicalSpatialEngineSettingsSlot(props: MedicalSpatialSettingsProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('medical-spatial')) return null
  return (
    <Suspense fallback={<Skeleton className="h-24 w-full" />}>
      <LazyMedicalSpatialEngineSettings {...props} />
    </Suspense>
  )
}

export function MedicalSpatialViewerPreferencesSettingsSlot(props: MedicalSpatialSettingsProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('medical-spatial')) return null
  return (
    <Suspense fallback={<Skeleton className="h-24 w-full" />}>
      <LazyMedicalSpatialViewerPreferencesSettings {...props} />
    </Suspense>
  )
}

export function ArtifactRemotesSettingsSlot(props: ArtifactRemotesSettingsPageProps): React.JSX.Element {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('remote-distribution')) {
    return (
      <PluginDisabledNotice
        installed={registry.isInstalled('remote-distribution')}
        locale={props.locale}
        pluginNameEn="Remote Distribution"
        pluginNameZh="远端分发"
      />
    )
  }
  return (
    <Suspense fallback={<div className="p-6"><Skeleton className="h-32 w-full" /></div>}>
      <LazyArtifactRemotesSettings {...props} />
    </Suspense>
  )
}

export function CollaborationCanvasSettingsSlot(props: OpenArtifactSettingsPageProps): React.JSX.Element {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('collaboration-canvas')) {
    return (
      <PluginDisabledNotice
        installed={registry.isInstalled('collaboration-canvas')}
        locale={props.locale}
        pluginNameEn="Collaboration Canvas"
        pluginNameZh="协作画布"
      />
    )
  }
  return (
    <Suspense fallback={<div className="p-6"><Skeleton className="h-32 w-full" /></div>}>
      <LazyCollaborationCanvasSettings {...props} />
    </Suspense>
  )
}

export function CollaborationCanvasCardSlot(props: OpenArtifactCardProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('collaboration-canvas')) return null
  return (
    <Suspense fallback={null}>
      <LazyCollaborationCanvasCard {...props} />
    </Suspense>
  )
}

export function CollaborationCanvasFrameSlot(props: OpenArtifactFrameProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('collaboration-canvas')) return null
  return (
    <Suspense fallback={<div className="p-4"><Skeleton className="h-48 w-full" /></div>}>
      <LazyCollaborationCanvasFrame {...props} />
    </Suspense>
  )
}

export function CollaborationCanvasPersonalTabSlot(props: PersonalAgentCanvasTabProps): React.JSX.Element | null {
  const registry = usePluginRegistry()
  if (!registry.isEnabled('collaboration-canvas')) return null
  return (
    <Suspense fallback={<div className="p-4"><Skeleton className="h-32 w-full" /></div>}>
      <LazyCollaborationCanvasPersonalTab {...props} />
    </Suspense>
  )
}
