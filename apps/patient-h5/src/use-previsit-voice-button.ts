import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'

/** Minimum hold duration required before committing a hold-to-talk utterance. */
export const PREVISIT_VOICE_HOLD_MIN_MS = 600
/** Upward drag distance while holding that cancels the hold-to-talk utterance. */
export const PREVISIT_VOICE_SLIDE_CANCEL_PX = 48

export type VoiceButtonCancelCause = 'slide' | 'short' | 'pointercancel' | 'lostcapture' | 'blur'

export interface UsePrevisitVoiceButtonOptions {
  readonly active: boolean
  readonly disabled: boolean
  readonly onBeginHold: (startedAtMs: number) => void
  readonly onCommitHold: () => void
  readonly onCancelHold: (reason?: string, cause?: VoiceButtonCancelCause) => void
}

export interface PrevisitVoiceButtonBinding {
  readonly slideCancelling: boolean
  readonly onBlur: () => void
  readonly onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  readonly onKeyUp: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLButtonElement>) => void
}

interface ActiveHoldGesture {
  readonly pointerId: number
  readonly startY: number
  readonly startedAt: number
}

/**
 * Manages the dedicated hold-to-talk pill button ("按住 说话") in voice input mode:
 * starts capture immediately on pointerDown / Space keyDown, supports sliding upward to cancel,
 * ignores accidental short taps (<600ms), and commits on release.
 */
export function usePrevisitVoiceButton({
  active,
  disabled,
  onBeginHold,
  onCommitHold,
  onCancelHold,
}: UsePrevisitVoiceButtonOptions): PrevisitVoiceButtonBinding {
  const [slideCancelling, setSlideCancelling] = useState(false)
  const pointerGestureRef = useRef<ActiveHoldGesture | null>(null)
  const keyHoldingRef = useRef(false)
  const keyStartedAtRef = useRef<number | null>(null)

  const onBeginHoldRef = useRef(onBeginHold)
  onBeginHoldRef.current = onBeginHold
  const onCommitHoldRef = useRef(onCommitHold)
  onCommitHoldRef.current = onCommitHold
  const onCancelHoldRef = useRef(onCancelHold)
  onCancelHoldRef.current = onCancelHold

  useEffect(() => {
    if (!disabled) return
    pointerGestureRef.current = null
    keyHoldingRef.current = false
    keyStartedAtRef.current = null
    setSlideCancelling(false)
  }, [disabled])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || active || event.button !== 0) return
    event.preventDefault()

    const startedAt = Date.now()
    pointerGestureRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startedAt,
    }
    setSlideCancelling(false)

    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Ignore in JSDOM / synthetic pointer events.
    }

    onBeginHoldRef.current(startedAt)
  }, [active, disabled])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = pointerGestureRef.current
    if (current === null || current.pointerId !== event.pointerId) return
    const deltaUp = current.startY - event.clientY
    setSlideCancelling(deltaUp >= PREVISIT_VOICE_SLIDE_CANCEL_PX)
  }, [])

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = pointerGestureRef.current
    if (current === null || current.pointerId !== event.pointerId) return
    const deltaUp = current.startY - event.clientY
    pointerGestureRef.current = null
    setSlideCancelling(false)

    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore in JSDOM.
    }

    if (deltaUp >= PREVISIT_VOICE_SLIDE_CANCEL_PX) {
      onCancelHoldRef.current('上滑已取消本次语音输入。', 'slide')
    } else if (Date.now() - current.startedAt < PREVISIT_VOICE_HOLD_MIN_MS) {
      onCancelHoldRef.current('说话时间过短，已忽略（请按住至少 0.6 秒）。', 'short')
    } else {
      onCommitHoldRef.current()
    }
  }, [])

  const onPointerCancel = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = pointerGestureRef.current
    if (current === null || current.pointerId !== event.pointerId) return
    pointerGestureRef.current = null
    setSlideCancelling(false)
    onCancelHoldRef.current(undefined, 'pointercancel')
  }, [])

  const onLostPointerCapture = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = pointerGestureRef.current
    if (current === null || current.pointerId !== event.pointerId) return
    const deltaUp = current.startY - event.clientY
    pointerGestureRef.current = null
    setSlideCancelling(false)
    if (deltaUp >= PREVISIT_VOICE_SLIDE_CANCEL_PX) {
      onCancelHoldRef.current('上滑已取消本次语音输入。', 'slide')
    } else if (Date.now() - current.startedAt >= PREVISIT_VOICE_HOLD_MIN_MS) {
      onCommitHoldRef.current()
    } else {
      onCancelHoldRef.current(undefined, 'lostcapture')
    }
  }, [])

  const onContextMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
  }, [])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || active || event.repeat) return
    if (event.key !== ' ') return
    event.preventDefault()
    const startedAt = Date.now()
    keyHoldingRef.current = true
    keyStartedAtRef.current = startedAt
    onBeginHoldRef.current(startedAt)
  }, [active, disabled])

  const onKeyUp = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ') return
    if (!keyHoldingRef.current && keyStartedAtRef.current === null) return
    event.preventDefault()
    const startedAt = keyStartedAtRef.current
    keyHoldingRef.current = false
    keyStartedAtRef.current = null
    if (startedAt !== null && Date.now() - startedAt < PREVISIT_VOICE_HOLD_MIN_MS) {
      onCancelHoldRef.current('说话时间过短，已忽略（请按住至少 0.6 秒）。', 'short')
    } else {
      onCommitHoldRef.current()
    }
  }, [])

  const onBlur = useCallback(() => {
    if (!keyHoldingRef.current) return
    keyHoldingRef.current = false
    keyStartedAtRef.current = null
    onCancelHoldRef.current(undefined, 'blur')
  }, [])

  return {
    slideCancelling,
    onBlur,
    onContextMenu,
    onKeyDown,
    onKeyUp,
    onLostPointerCapture,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  }
}
