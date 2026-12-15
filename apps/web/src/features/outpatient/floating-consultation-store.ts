import { create } from 'zustand'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import {
  CONSULTATION_PEEK_OPACITY_BOUNDS,
  CONSULTATION_PIP_PREFS_STORAGE_KEY,
  invalidateConsultationPipPreferencesCache,
  readConsultationPipPreferences,
  resetConsultationPipPreferences,
  setConsultationDefaultSnap,
  setConsultationPeekOpacityPct,
  subscribeConsultationPipPreferences,
  type ConsultationPipSnapPreset,
} from '../../shell/consultation-pip-preferences.ts'

export {
  CONSULTATION_PEEK_OPACITY_BOUNDS,
  CONSULTATION_PIP_PREFS_STORAGE_KEY,
  readConsultationPipPreferences,
  resetConsultationPipPreferences,
  setConsultationDefaultSnap,
  setConsultationPeekOpacityPct,
  type ConsultationPipSnapPreset,
}

export type FloatingConsultationSnap = ConsultationPipSnapPreset | 'custom'

export interface FloatingConsultationRect {
  x: number | null
  y: number | null
  w: number
  h: number
}

export interface ViewportSize {
  width: number
  height: number
}

export const FLOATING_CONSULTATION_DEFAULTS = {
  fullWidth: 400,
  fullHeight: 468,
  compactWidth: 356,
  compactHeight: 348,
  minWidth: 336,
  maxWidth: 640,
  minHeight: 348,
  maxHeight: 720,
  marginX: 8,
  minTop: 52,
  bottomMargin: 16,
  narrowBreakpoint: 640,
} as const

export function resolveFloatingConsultationSize(
  rect: Pick<FloatingConsultationRect, 'w' | 'h'>,
  compact: boolean,
  viewport: ViewportSize,
): { w: number; h: number } {
  const maxW = Math.max(240, Math.min(FLOATING_CONSULTATION_DEFAULTS.maxWidth, viewport.width - FLOATING_CONSULTATION_DEFAULTS.marginX * 2))
  const maxH = Math.max(240, Math.min(FLOATING_CONSULTATION_DEFAULTS.maxHeight, viewport.height - FLOATING_CONSULTATION_DEFAULTS.minTop - FLOATING_CONSULTATION_DEFAULTS.bottomMargin))
  if (viewport.width < FLOATING_CONSULTATION_DEFAULTS.narrowBreakpoint) {
    return {
      w: Math.max(240, viewport.width - FLOATING_CONSULTATION_DEFAULTS.marginX * 2),
      h: Math.min(compact ? FLOATING_CONSULTATION_DEFAULTS.compactHeight : 440, maxH),
    }
  }
  const rawW = compact ? FLOATING_CONSULTATION_DEFAULTS.compactWidth : rect.w
  const rawH = compact ? FLOATING_CONSULTATION_DEFAULTS.compactHeight : rect.h
  return {
    w: Math.max(Math.min(FLOATING_CONSULTATION_DEFAULTS.minWidth, maxW), Math.min(maxW, Math.round(rawW))),
    h: Math.max(Math.min(FLOATING_CONSULTATION_DEFAULTS.minHeight, maxH), Math.min(maxH, Math.round(rawH))),
  }
}

export function clampFloatingConsultationRect(
  rect: { x: number; y: number; w: number; h: number },
  viewport: ViewportSize,
): { x: number; y: number; w: number; h: number } {
  const maxW = Math.max(240, Math.min(FLOATING_CONSULTATION_DEFAULTS.maxWidth, viewport.width - FLOATING_CONSULTATION_DEFAULTS.marginX * 2))
  const maxH = Math.max(240, Math.min(FLOATING_CONSULTATION_DEFAULTS.maxHeight, viewport.height - FLOATING_CONSULTATION_DEFAULTS.minTop - FLOATING_CONSULTATION_DEFAULTS.bottomMargin))
  const w = Math.max(Math.min(FLOATING_CONSULTATION_DEFAULTS.minWidth, maxW), Math.min(maxW, Math.round(rect.w)))
  const h = Math.max(Math.min(FLOATING_CONSULTATION_DEFAULTS.minHeight, maxH), Math.min(maxH, Math.round(rect.h)))
  const maxX = Math.max(FLOATING_CONSULTATION_DEFAULTS.marginX, viewport.width - w - FLOATING_CONSULTATION_DEFAULTS.marginX)
  const maxY = Math.max(FLOATING_CONSULTATION_DEFAULTS.minTop, viewport.height - h - FLOATING_CONSULTATION_DEFAULTS.bottomMargin)
  return {
    x: Math.max(FLOATING_CONSULTATION_DEFAULTS.marginX, Math.min(maxX, Math.round(rect.x))),
    y: Math.max(FLOATING_CONSULTATION_DEFAULTS.minTop, Math.min(maxY, Math.round(rect.y))),
    w,
    h,
  }
}

export function computeFloatingConsultationSnapRect(
  snap: Exclude<FloatingConsultationSnap, 'custom'>,
  size: { w: number; h: number },
  viewport: ViewportSize,
): { x: number; y: number; w: number; h: number } {
  const y = viewport.height - size.h - FLOATING_CONSULTATION_DEFAULTS.bottomMargin
  let x: number
  if (viewport.width < FLOATING_CONSULTATION_DEFAULTS.narrowBreakpoint) {
    x = FLOATING_CONSULTATION_DEFAULTS.marginX
  } else if (snap === 'left-bottom') {
    x = 64
  } else if (snap === 'mid-bottom') {
    x = Math.round((viewport.width - size.w) / 2)
  } else {
    x = viewport.width - size.w - 20
  }
  return clampFloatingConsultationRect({ x, y, w: size.w, h: size.h }, viewport)
}

interface FloatingConsultationState {
  expanded: boolean
  compact: boolean
  peek: boolean
  defaultSnap: ConsultationPipSnapPreset
  peekOpacityPct: number
  snap: FloatingConsultationSnap
  rect: FloatingConsultationRect
  draftsByCaseId: Record<string, string>
  setExpanded: (expanded: boolean) => void
  setCompact: (compact: boolean) => void
  toggleCompact: () => void
  togglePeek: () => void
  setDefaultSnap: (defaultSnap: ConsultationPipSnapPreset) => void
  setPeekOpacityPct: (pct: number) => void
  resetPreferences: () => void
  setSnap: (snap: FloatingConsultationSnap, position?: { x: number; y: number }) => void
  setRect: (rect: FloatingConsultationRect, snap?: FloatingConsultationSnap) => void
  setDraft: (caseId: string, draft: string) => void
  reset: () => void
}

function createInitialFloatingConsultationState() {
  const prefs = readConsultationPipPreferences(true)
  return {
    expanded: false,
    compact: false,
    peek: false,
    defaultSnap: prefs.defaultSnap,
    peekOpacityPct: prefs.peekOpacityPct,
    snap: prefs.defaultSnap as FloatingConsultationSnap,
    rect: {
      x: null,
      y: null,
      w: FLOATING_CONSULTATION_DEFAULTS.fullWidth,
      h: FLOATING_CONSULTATION_DEFAULTS.fullHeight,
    },
    draftsByCaseId: {} as Record<string, string>,
  }
}

export const useFloatingConsultationStore = create<FloatingConsultationState>(set => ({
  ...createInitialFloatingConsultationState(),
  setExpanded: expanded => set({ expanded }),
  setCompact: compact => set({ compact }),
  toggleCompact: () => set(state => ({ compact: !state.compact })),
  togglePeek: () => set(state => ({ peek: !state.peek })),
  setDefaultSnap: defaultSnap => {
    setConsultationDefaultSnap(defaultSnap)
  },
  setPeekOpacityPct: pct => {
    setConsultationPeekOpacityPct(pct)
  },
  resetPreferences: () => {
    resetConsultationPipPreferences()
  },
  setSnap: (snap, position) => set(state => ({
    snap,
    rect: position === undefined
      ? state.rect
      : { ...state.rect, x: position.x, y: position.y },
  })),
  setRect: (rect, snap) => set({
    rect,
    ...(snap === undefined ? {} : { snap }),
  }),
  setDraft: (caseId, draft) => set(state => ({
    draftsByCaseId: state.draftsByCaseId[caseId] === draft
      ? state.draftsByCaseId
      : { ...state.draftsByCaseId, [caseId]: draft },
  })),
  reset: () => {
    invalidateConsultationPipPreferencesCache()
    set(createInitialFloatingConsultationState())
  },
}))

subscribeConsultationPipPreferences(() => {
  const next = readConsultationPipPreferences()
  useFloatingConsultationStore.setState(state => {
    const snapChanged = next.defaultSnap !== state.defaultSnap
    return {
      defaultSnap: next.defaultSnap,
      peekOpacityPct: next.peekOpacityPct,
      ...(snapChanged
        ? { snap: next.defaultSnap, rect: { ...state.rect, x: null, y: null } }
        : {}),
    }
  })
})

export function resetFloatingConsultationSession(): void {
  useFloatingConsultationStore.setState({ draftsByCaseId: {}, expanded: false })
}

registerSignOutCleanup(resetFloatingConsultationSession)

export function resetFloatingConsultationView(): void {
  useFloatingConsultationStore.getState().reset()
}
