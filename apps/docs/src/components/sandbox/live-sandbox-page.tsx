import { useEffect, useState, type ComponentType } from 'react'
import type { PortalBuildMeta } from '../source-link.tsx'

/**
 * SSR-safe blank page shell for `/sandbox/`.
 * Dynamically imports `SandboxAppMount` (`@clinmesh/web`) strictly inside the browser so Node SSR
 * never touches `window.fetch`, `EventSource`, or `localStorage`, and `/` stays lightweight.
 */
export function LiveSandboxPage(_props: { readonly meta?: PortalBuildMeta | undefined }): React.JSX.Element {
  const [MountComp, setMountComp] = useState<ComponentType | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void import('./sandbox-app-mount.tsx')
      .then(mod => {
        if (active) setMountComp(() => mod.default)
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadError(error instanceof Error ? error.message : '无法加载 ClinMesh 实时交互沙箱')
        }
      })
    return () => {
      active = false
    }
  }, [])

  if (loadError !== null) {
    return (
      <div className="cm-sandbox-shell cm-sandbox-fallback" role="alert">
        <p className="text-sm font-medium">实时交互沙箱加载失败</p>
        <p className="text-xs opacity-75">{loadError}</p>
      </div>
    )
  }

  if (MountComp === null) {
    return (
      <div aria-busy="true" aria-label="正在启动 ClinMesh 实时工作台" className="cm-sandbox-shell cm-sandbox-fallback">
        <div className="cm-sandbox-spinner" aria-hidden="true" />
        <p className="text-xs opacity-75">正在初始化浏览器内 ClinMesh 临床工作台（零后端 · 全合成数据）…</p>
      </div>
    )
  }

  return <MountComp />
}
