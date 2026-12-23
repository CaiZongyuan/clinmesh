import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export const AdviceSlot = createContext<HTMLElement | null>(null)

export interface AssistantRailControls {
  readonly open: boolean
  readonly mode: 'advice' | 'chat'
  readonly openRail: (mode?: 'advice' | 'chat') => void
  readonly closeRail: () => void
  readonly setAdvicePendingCount?: ((count: number) => void) | undefined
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
