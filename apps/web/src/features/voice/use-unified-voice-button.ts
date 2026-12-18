import { useCallback, useEffect, useRef, useState, type ButtonHTMLAttributes } from 'react'
import type { UseVoiceCaptureResult } from './use-voice-capture.ts'

const LONG_PRESS_MS = 280
const SLIDE_CANCEL_PX = 48

interface Press {
  id: number | 'space'
  y: number
  timer?: ReturnType<typeof setTimeout>
  holding: boolean
}

export function useUnifiedVoiceButton(capture: UseVoiceCaptureResult, disabled: boolean, zh: boolean) {
  const [slideCancelling, setSlideCancelling] = useState(false)
  const press = useRef<Press | null>(null)
  const suppressClick = useRef(false)
  const latest = useRef(capture)
  latest.current = capture

  function begin(id: Press['id'], y: number) {
    if (press.current || disabled) return
    suppressClick.current = false
    const current: Press = { id, y, holding: false }
    press.current = current
    if (capture.status !== 'idle') return
    const startedAt = Date.now()
    current.timer = setTimeout(() => {
      if (latest.current.status !== 'idle') return
      current.holding = true
      void latest.current.beginHold(startedAt)
    }, LONG_PRESS_MS)
  }

  function toggle() {
    if (disabled || capture.status === 'committing') return
    if (capture.isPaused) capture.togglePause()
    else if (capture.isListening) capture.stop()
    else void capture.startContinuous()
  }

  function release(id: Press['id'], y: number) {
    const current = press.current
    if (current?.id !== id) return
    clearTimeout(current.timer)
    press.current = null
    setSlideCancelling(false)
    suppressClick.current = id !== 'space'
    if (!current.holding) toggle()
    else if (current.y - y >= SLIDE_CANCEL_PX) capture.cancelHold(zh ? '上滑已取消本次语音发送。' : 'Voice cancelled.')
    else capture.commitHold()
  }

  const cancel = useCallback(() => {
    const current = press.current
    if (!current) return
    clearTimeout(current.timer)
    press.current = null
    if (current.holding) latest.current.cancelHold()
    setSlideCancelling(false)
  }, [])

  useEffect(() => {
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      cancel()
    }
  }, [cancel, disabled])

  const handlers: ButtonHTMLAttributes<HTMLButtonElement> = {
    disabled,
    'aria-pressed': capture.isListening,
    onPointerDown(event) {
      if (event.button !== 0 || press.current) return
      event.currentTarget.setPointerCapture?.(event.pointerId)
      begin(event.pointerId, event.clientY)
    },
    onPointerMove(event) {
      const current = press.current
      if (current?.id === event.pointerId && current.holding) setSlideCancelling(current.y - event.clientY >= SLIDE_CANCEL_PX)
    },
    onPointerUp: event => release(event.pointerId, event.clientY),
    onPointerCancel(event) {
      if (press.current?.id === event.pointerId) cancel()
    },
    onBlur() {
      if (press.current?.id === 'space') cancel()
    },
    onClick() {
      if (!suppressClick.current) toggle()
      suppressClick.current = false
    },
    onKeyDown(event) {
      suppressClick.current = false
      if (event.key !== ' ') return
      event.preventDefault()
      if (!event.repeat) begin('space', 0)
    },
    onKeyUp(event) {
      if (event.key !== ' ') return
      event.preventDefault()
      release('space', 0)
    },
  }
  return { handlers, slideCancelling }
}
