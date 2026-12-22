import { Maximize2Icon, Minimize2Icon, XIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@clinmesh/ui/components/button'

export interface FocusRestoreSnapshot {
  readonly element: HTMLElement
  readonly selectionStart: number | null
  readonly selectionEnd: number | null
  readonly selectionDirection: 'forward' | 'backward' | 'none' | null
  readonly scrollTop: number
}

/** 捕获触发浮窗前的中栏可编辑控件焦点与选区位置，关闭浮窗时无损恢复。 */
export function captureEditableFocusSnapshot(target: Element | null = document.activeElement): FocusRestoreSnapshot | undefined {
  if (!(target instanceof HTMLElement) || !target.isConnected) return undefined
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    let selectionStart: number | null = null
    let selectionEnd: number | null = null
    let selectionDirection: 'forward' | 'backward' | 'none' | null = null
    try {
      selectionStart = target.selectionStart
      selectionEnd = target.selectionEnd
      selectionDirection = target.selectionDirection
    } catch {
      // 某些 input 类型不支持选区读取，忽略并仅恢复元素焦点。
    }
    return { element: target, selectionStart, selectionEnd, selectionDirection, scrollTop: target.scrollTop }
  }
  if (target.isContentEditable) {
    return { element: target, selectionStart: null, selectionEnd: null, selectionDirection: null, scrollTop: target.scrollTop }
  }
  return undefined
}

export function restoreFocusSnapshot(snapshot: FocusRestoreSnapshot | undefined, fallback: Element | null) {
  const target = snapshot?.element.isConnected ? snapshot.element : fallback
  if (!(target instanceof HTMLElement) || !target.isConnected) return
  target.focus({ preventScroll: true })
  if (snapshot && target === snapshot.element) {
    target.scrollTop = snapshot.scrollTop
    if (
      (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement)
      && snapshot.selectionStart !== null
      && snapshot.selectionEnd !== null
    ) {
      try {
        target.setSelectionRange(
          snapshot.selectionStart,
          snapshot.selectionEnd,
          snapshot.selectionDirection ?? undefined,
        )
      } catch {
        // 某些 input 类型不支持 setSelectionRange，保持已恢复焦点。
      }
    }
  }
}

const NESTED_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"], [data-slot="toast-region"], [data-slot$="-content"][data-open], [data-slot$="-popup"][data-open]'

/** 核对资料时保留原工作面与助手上下文，关闭时回到触发控件或先前病历编辑光标位置。 */
export function SourceWindow({ title, heading, meta, children, close, back, zh = true, wide = false, maximizable = false, restoreTarget }: {
  title: string
  heading?: string
  meta?: ReactNode
  children: ReactNode
  close: () => void
  back?: (() => void) | undefined
  zh?: boolean
  wide?: boolean | 'report'
  maximizable?: boolean
  restoreTarget?: FocusRestoreSnapshot | undefined
}) {
  const panel = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number } | undefined>(undefined)
  const restoreTargetRef = useRef(restoreTarget)
  restoreTargetRef.current = restoreTarget
  const closeRef = useRef(close)
  closeRef.current = close
  const closedByOutsideRef = useRef(false)
  const [maximized, setMaximized] = useState(false)
  const [windowPos, setWindowPos] = useState<{ left: number; top: number }>({ left: 16, top: 64 })
  useEffect(() => {
    const previous = document.activeElement
    const node = panel.current
    if (!node) return
    node.focus({ preventScroll: true })
    return () => {
      if (closedByOutsideRef.current) return
      if (node.contains(document.activeElement) || document.activeElement === document.body) {
        restoreFocusSnapshot(restoreTargetRef.current, previous)
      }
    }
  }, [])
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      const node = panel.current
      if (!node) return
      const path = typeof event.composedPath === 'function' ? event.composedPath() : []
      if (path.includes(node) || (event.target instanceof Node && node.contains(event.target))) {
        return
      }
      if (event.target instanceof Element) {
        const overlay = event.target.closest(NESTED_OVERLAY_SELECTOR)
        if (overlay && overlay !== node) {
          if (
            overlay.matches('[data-slot="toast-region"]')
            || Boolean(node.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING)
          ) {
            return
          }
        }
      }
      closedByOutsideRef.current = true
      closeRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [])
  useEffect(() => {
    const node = panel.current
    if (!node) return
    const clampPosition = (x: number, y: number) => ({
      left: Math.max(16, Math.min(Math.max(16, innerWidth - node.offsetWidth - 16), x)),
      top: Math.max(16, Math.min(Math.max(16, innerHeight - node.offsetHeight - 72), y)),
    })
    const reset = () => {
      const region = document.querySelector('[data-changeset-section="record"]')
        ?? document.querySelector('[role="tabpanel"]:not([hidden])')
        ?? document.getElementById('doctor-case-section-record')
      const rect = region?.getBoundingClientRect()
      const center = rect?.width ? rect.x + rect.width / 2 : innerWidth / 2
      setWindowPos(clampPosition(center - node.offsetWidth / 2, innerHeight * .1))
    }
    reset()
    window.addEventListener('resize', reset)
    return () => window.removeEventListener('resize', reset)
  }, [wide])
  return createPortal(<div role="dialog" aria-label={title} data-agent-hidden="" data-maximized={maximized ? 'true' : 'false'} tabIndex={-1}
    ref={panel} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); (back ?? close)() }
    }}
    style={maximized ? { left: '1rem', top: '1rem' } : { left: `${windowPos.left}px`, top: `${windowPos.top}px` }}
    className={`bg-background text-foreground fixed z-50 flex flex-col overflow-hidden rounded-xl border border-border shadow-xl outline-none ${
      maximized
        ? 'h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-h-none'
        : wide === 'report' ? 'h-[min(82vh,37.5rem)] w-[min(94vw,44rem)]'
        : `max-h-[min(82vh,calc(100dvh-4rem))] ${wide ? 'w-[min(94vw,64rem)]' : 'w-[min(94vw,37rem)]'}`
    }`}>
    <div className="bg-background sticky top-0 z-10 flex shrink-0 items-center gap-2 border-b border-border px-4 py-2.5">
      <div className={`flex flex-1 items-baseline gap-2 touch-none select-none ${maximized ? '' : 'cursor-move'}`}
        onPointerDown={event => {
          if (maximized || !panel.current) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { x: event.clientX - panel.current.offsetLeft, y: event.clientY - panel.current.offsetTop }
        }}
        onLostPointerCapture={() => { drag.current = undefined }}
        onPointerMove={event => {
          const node = panel.current
          if (maximized || !node || !drag.current) return
          setWindowPos({
            left: Math.max(16, Math.min(Math.max(16, innerWidth - node.offsetWidth - 16), event.clientX - drag.current.x)),
            top: Math.max(16, Math.min(Math.max(16, innerHeight - node.offsetHeight - 72), event.clientY - drag.current.y)),
          })
        }}>
        <h2 className="font-semibold">{heading ?? title}</h2>
        {meta}
      </div>
      {back && <Button variant="outline" size="sm" onClick={back}>{zh ? '返回列表' : 'Back'}</Button>}
      {maximizable && (
        <Button
          variant="ghost"
          size="sm"
          className="gap-1"
          aria-label={maximized ? (zh ? '还原窗口' : 'Restore window') : (zh ? '放大窗口' : 'Maximize window')}
          onClick={() => setMaximized(current => !current)}
        >
          {maximized
            ? <Minimize2Icon aria-hidden="true" className="size-3.5" />
            : <Maximize2Icon aria-hidden="true" className="size-3.5" />}
          <span>{maximized ? (zh ? '还原' : 'Restore') : (zh ? '放大' : 'Expand')}</span>
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={zh ? '关闭' : 'Close'}
        title={zh ? '关闭' : 'Close'}
        onClick={close}
      >
        <XIcon aria-hidden="true" className="size-4" />
      </Button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
  </div>, document.body)
}

export function SourceLink({ label, title, zh, children }: { label: ReactNode; title: string; zh: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>(undefined)
  return <>
    <Button variant="link" className="h-auto max-w-full justify-start rounded-md bg-info/5 px-1.5 py-0.5 text-left text-xs text-info whitespace-normal hover:bg-info/10" size="xs"
      aria-haspopup="dialog" aria-expanded={open}
      onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
      onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
      onClick={() => setOpen(true)}>{label}</Button>
    {open && <SourceWindow title={title} zh={zh} restoreTarget={restoreTarget} close={() => setOpen(false)}>
      <div className="space-y-3 p-4 text-sm wrap-anywhere">{children}</div>
    </SourceWindow>}
  </>
}
