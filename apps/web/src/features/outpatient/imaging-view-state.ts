import { useMemo, useState } from 'react'

/** 阅片状态：哪些申请的影像已展开、哪些报告的影像已成功显示过。人工点击与 Agent 导航阅片写入同一份状态。 */
export interface ImagingViewState {
  isOpen(requestId: string): boolean
  isShown(diagnosticReportId: string): boolean
  markShown(diagnosticReportId: string): void
  setOpen(requestId: string, open: boolean): void
}

/** `scope` 变化（切换病例）时阅片状态回到初始，旧病例展开的影像不会带到新病例。 */
export function useImagingViewState(scope: string): ImagingViewState {
  const [state, setState] = useState<{ open: string[]; scope: string; shown: string[] }>({ open: [], scope, shown: [] })
  return useMemo(() => {
    const scoped = (value: typeof state) => value.scope === scope ? value : { open: [], scope, shown: [] }
    const current = scoped(state)
    return {
      isOpen: requestId => current.open.includes(requestId),
      isShown: diagnosticReportId => current.shown.includes(diagnosticReportId),
      markShown: diagnosticReportId => setState((previous) => {
        const value = scoped(previous)
        return value.shown.includes(diagnosticReportId) ? value : { ...value, shown: [...value.shown, diagnosticReportId] }
      }),
      setOpen: (requestId, open) => setState((previous) => {
        const value = scoped(previous)
        const others = value.open.filter(id => id !== requestId)
        return { ...value, open: open ? [...others, requestId] : others }
      }),
    }
  }, [scope, state])
}
