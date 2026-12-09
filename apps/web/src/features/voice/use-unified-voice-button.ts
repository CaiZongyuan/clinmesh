import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import type { UseVoiceCaptureResult } from './use-voice-capture.ts'

/** Press duration threshold separating a short click (toggle continuous) from a long press (hold-to-talk). */
export const VOICE_LONG_PRESS_MS = 280
/** Upward drag distance while holding that cancels the hold-to-talk utterance. */
export const VOICE_SLIDE_CANCEL_PX = 48

export interface UseUnifiedVoiceButtonOptions {
  readonly capture: UseVoiceCaptureResult
  readonly disabled: boolean
  readonly zh: boolean
  /** When true (e.g. collapsed pill), clicking while paused resumes capture directly. */
  readonly allowResumeWhenPaused?: boolean | undefined
}

export interface UnifiedVoiceButtonBinding {
  readonly voiceActive: boolean
  readonly continuousActive: boolean
  readonly holdingActive: boolean
  readonly slideCancelling: boolean
  readonly onBlur: () => void
  readonly onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  readonly onKeyUp: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  readonly onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLButtonElement>) => void
}

interface ActivePointerGesture {
  readonly pointerId: number
  readonly startY: number
  readonly startedAt: number
  enteredHold: boolean
  wasActiveOnDown: boolean
  wasPausedOnDown: boolean
}

/**
 * Shared single-button voice interaction shared across C1 collapsed pill and C2 floating window:
 * - Short click / tap: toggles continuous recording ON/OFF (or resumes if `allowResumeWhenPaused`).
 * - Long press (>= 280ms when idle): starts temporary hold-to-talk recording; release commits & sends,
 *   sliding upward >= 48px cancels without sending.
 */
export function useUnifiedVoiceButton({
  capture,
  disabled,
  zh,
  allowResumeWhenPaused = false,
}: UseUnifiedVoiceButtonOptions): UnifiedVoiceButtonBinding {
  const [slideCancelling, setSlideCancelling] = useState(false)
  const pointerGestureRef = useRef<ActivePointerGesture | null>(null)
  const longPressTimerRef = useRef<number | null>(null)
  const suppressNextClickRef = useRef(false)
  const suppressResetTimerRef = useRef<number | null>(null)
  const keyHoldTimerRef = useRef<number | null>(null)
  const keyHoldingRef = useRef(false)
  const keyStartedAtRef = useRef<number | null>(null)

  const captureRef = useRef(capture)
  captureRef.current = capture
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const allowResumeRef = useRef(allowResumeWhenPaused)
  allowResumeRef.current = allowResumeWhenPaused

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }, [])

  const clearKeyHoldTimer = useCallback(() => {
    if (keyHoldTimerRef.current !== null) {
      window.clearTimeout(keyHoldTimerRef.current)
      keyHoldTimerRef.current = null
    }
  }, [])

  const armClickSuppression = useCallback(() => {
    suppressNextClickRef.current = true
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current)
    }
    suppressResetTimerRef.current = window.setTimeout(() => {
      suppressResetTimerRef.current = null
      suppressNextClickRef.current = false
    }, 0)
  }, [])

  useEffect(() => () => {
    clearLongPressTimer()
    clearKeyHoldTimer()
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current)
      suppressResetTimerRef.current = null
    }
  }, [clearKeyHoldTimer, clearLongPressTimer])

  const voiceActive = capture.isListening
    || capture.status === 'connecting'
    || capture.status === 'holding'
    || capture.status === 'committing'
  const continuousActive = capture.activeMode === 'continuous' && capture.isListening
  const holdingActive = capture.activeMode === 'hold' && (capture.status === 'holding' || capture.status === 'connecting')

  const executeToggleAction = useCallback(() => {
    const current = captureRef.current
    if (disabledRef.current) return
    if (current.isPaused) {
      if (allowResumeRef.current) current.togglePause()
      return
    }
    const isCurrentlyActive = current.isListening
      || current.status === 'connecting'
      || current.status === 'holding'
      || current.status === 'committing'
    if (isCurrentlyActive) {
      current.stop()
    } else {
      void current.startContinuous()
    }
  }, [])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || event.button !== 0) return
    if (capture.isPaused && !allowResumeWhenPaused) return

    clearLongPressTimer()
    setSlideCancelling(false)

    const startedAt = Date.now()
    const gesture: ActivePointerGesture = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startedAt,
      enteredHold: false,
      wasActiveOnDown: voiceActive,
      wasPausedOnDown: capture.isPaused,
    }
    pointerGestureRef.current = gesture

    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Ignore in JSDOM / synthetic pointer events.
    }

    // Only arm hold-to-talk long press when starting from idle.
    if (!voiceActive && !capture.isPaused) {
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null
        const active = pointerGestureRef.current
        if (active === null || active.pointerId !== event.pointerId || disabledRef.current) return
        active.enteredHold = true
        void captureRef.current.beginHold(active.startedAt)
      }, VOICE_LONG_PRESS_MS)
    }
  }, [allowResumeWhenPaused, capture.isPaused, clearLongPressTimer, disabled, voiceActive])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const active = pointerGestureRef.current
    if (active === null || active.pointerId !== event.pointerId || !active.enteredHold) return
    const deltaUp = active.startY - event.clientY
    setSlideCancelling(deltaUp >= VOICE_SLIDE_CANCEL_PX)
  }, [])

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const active = pointerGestureRef.current
    if (active === null || active.pointerId !== event.pointerId) return
    const deltaUp = active.startY - event.clientY
    pointerGestureRef.current = null
    clearLongPressTimer()
    setSlideCancelling(false)

    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore in JSDOM.
    }

    armClickSuppression()

    if (active.enteredHold) {
      if (deltaUp >= VOICE_SLIDE_CANCEL_PX) {
        captureRef.current.cancelHold(zh ? '上滑已取消本次语音发送。' : 'Slid up — voice utterance cancelled.')
      } else {
        captureRef.current.commitHold()
      }
      return
    }

    // Short press (< VOICE_LONG_PRESS_MS): toggle continuous recording (or resume from paused).
    if (disabledRef.current) return
    if (active.wasPausedOnDown) {
      if (allowResumeRef.current) captureRef.current.togglePause()
    } else if (active.wasActiveOnDown) {
      captureRef.current.stop()
    } else {
      void captureRef.current.startContinuous()
    }
  }, [armClickSuppression, clearLongPressTimer, zh])

  const onPointerCancel = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const active = pointerGestureRef.current
    if (active === null || active.pointerId !== event.pointerId) return
    pointerGestureRef.current = null
    clearLongPressTimer()
    setSlideCancelling(false)
    if (active.enteredHold) {
      captureRef.current.cancelHold()
    }
  }, [clearLongPressTimer])

  const onClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false
      if (suppressResetTimerRef.current !== null) {
        window.clearTimeout(suppressResetTimerRef.current)
        suppressResetTimerRef.current = null
      }
      event.preventDefault()
      return
    }
    executeToggleAction()
  }, [executeToggleAction])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || event.repeat) return
    if (event.key !== ' ') return
    if (voiceActive || capture.isPaused) return
    event.preventDefault()
    clearKeyHoldTimer()
    keyHoldingRef.current = false
    const startedAt = Date.now()
    keyStartedAtRef.current = startedAt
    keyHoldTimerRef.current = window.setTimeout(() => {
      keyHoldTimerRef.current = null
      keyHoldingRef.current = true
      void captureRef.current.beginHold(startedAt)
    }, VOICE_LONG_PRESS_MS)
  }, [capture.isPaused, clearKeyHoldTimer, disabled, voiceActive])

  const onKeyUp = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ') return
    if (keyHoldTimerRef.current === null && !keyHoldingRef.current && keyStartedAtRef.current === null) {
      return
    }
    event.preventDefault()
    clearKeyHoldTimer()
    const wasHolding = keyHoldingRef.current
    keyHoldingRef.current = false
    keyStartedAtRef.current = null
    armClickSuppression()
    if (wasHolding) {
      captureRef.current.commitHold()
    } else {
      executeToggleAction()
    }
  }, [armClickSuppression, clearKeyHoldTimer, executeToggleAction])

  const onBlur = useCallback(() => {
    clearKeyHoldTimer()
    const wasHolding = keyHoldingRef.current
    keyHoldingRef.current = false
    keyStartedAtRef.current = null
    if (wasHolding) {
      captureRef.current.cancelHold()
    }
  }, [clearKeyHoldTimer])

  return {
    voiceActive,
    continuousActive,
    holdingActive,
    slideCancelling,
    onBlur,
    onClick,
    onKeyDown,
    onKeyUp,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  }
}
