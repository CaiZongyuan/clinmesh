import { create } from 'zustand'
import type { ProposalReceiptTarget } from './merge-layer.ts'

export interface LocateProposalRequest {
  readonly nonce: number
  readonly target: ProposalReceiptTarget
}

interface ClinicalProposalLocatorState {
  readonly request: LocateProposalRequest | null
  readonly locate: (target: ProposalReceiptTarget) => void
  readonly clear: (nonce: number) => void
}

let locateSequence = 0

/**
 * 纯客户端视图定位通道：用于右栏回执点击「定位」后切换页签、滚动并轻闪中栏对应字段或签批栏。
 * 不存放任何服务端数据状态。
 */
export const useClinicalProposalLocatorStore = create<ClinicalProposalLocatorState>(set => ({
  request: null,
  locate: (target) => {
    locateSequence += 1
    set({ request: { nonce: locateSequence, target } })
  },
  clear: (nonce) => set(state => (state.request?.nonce === nonce ? { request: null } : state)),
}))

export function locateClinicalProposalTarget(target: ProposalReceiptTarget): void {
  useClinicalProposalLocatorStore.getState().locate(target)
}

/**
 * 滚动到目标元素并触发短暂轻闪（不抢占其他输入框焦点）。
 */
export function scrollAndFlashProposalElement(element: HTMLElement | null): boolean {
  if (element === null) return false
  if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  element.removeAttribute('data-proposal-locate-flash')
  void element.offsetWidth
  element.setAttribute('data-proposal-locate-flash', 'true')
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      element.removeAttribute('data-proposal-locate-flash')
    }, 1_600)
  }
  return true
}
