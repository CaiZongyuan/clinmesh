import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export const AdviceSlot = createContext<HTMLElement | null>(null)
export const SpecialtyDockSlot = createContext<HTMLElement | null>(null)

export interface AssistantRailControls {
  readonly open: boolean
  readonly mode: 'advice' | 'chat'
  readonly openRail: (mode?: 'advice' | 'chat') => void
  readonly closeRail: () => void
  readonly setAdvicePendingCount?: ((count: number) => void) | undefined
  readonly setAdviceUpdating?: ((updating: boolean) => void) | undefined
  readonly assistantRunning?: boolean | undefined
  readonly assistantActivityLabel?: string | null | undefined
}

export const AssistantRailContext = createContext<AssistantRailControls | null>(null)

export function useAssistantRailControls(): AssistantRailControls | null {
  return useContext(AssistantRailContext)
}

/** 保留当前病历的权限、就诊和草稿上下文，侧栏只负责布局。 */
export function AdvicePortal({ children }: { children: ReactNode }) {
  const outlet = useContext(AdviceSlot)
  return outlet ? createPortal(children, outlet) : null
}

/** 跨「诊疗建议 / 助手对话」双页签共享的专病伴随条挂载位；独立单测无壳层时可回退原位渲染。 */
export function SpecialtyDockPortal({ children, fallback = false }: { children: ReactNode; fallback?: boolean | undefined }) {
  const outlet = useContext(SpecialtyDockSlot)
  if (outlet) return createPortal(children, outlet)
  return fallback ? <>{children}</> : null
}
