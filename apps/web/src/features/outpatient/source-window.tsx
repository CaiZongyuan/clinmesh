import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@clinmesh/ui/components/button'

/** 核对资料时保留原工作面与助手上下文，关闭时回到触发控件。 */
export function SourceWindow({ title, heading, children, close, back, zh = true, wide = false }: {
  title: string
  heading?: string
  children: ReactNode
  close: () => void
  back?: (() => void) | undefined
  zh?: boolean
  wide?: boolean
}) {
  const panel = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number } | undefined>(undefined)
  useEffect(() => {
    const previous = document.activeElement
    const node = panel.current
    if (!node) return
    const position = (x: number, y: number) => {
      node.style.left = Math.max(0, Math.min(innerWidth - node.offsetWidth, x)) + 'px'
      node.style.top = Math.max(0, Math.min(innerHeight - node.offsetHeight - 72, y)) + 'px'
    }
    const reset = () => {
      const region = document.getElementById('doctor-case-section-record') ?? document.querySelector('[data-changeset-section="record"]')
      const rect = region?.getBoundingClientRect()
      const center = rect?.width ? rect.x + rect.width / 2 : innerWidth / 2
      position(center - node.offsetWidth / 2, innerHeight * .12)
    }
    reset()
    node.focus({ preventScroll: true })
    window.addEventListener('resize', reset)
    return () => {
      window.removeEventListener('resize', reset)
      if (previous instanceof HTMLElement && previous.isConnected && (node.contains(document.activeElement) || document.activeElement === document.body)) {
        previous.focus({ preventScroll: true })
      }
    }
  }, [])
  return createPortal(<div role="dialog" aria-label={title} data-agent-hidden="" tabIndex={-1}
    ref={panel} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); (back ?? close)() }
    }}
    className={`bg-background text-foreground fixed z-50 max-h-[min(75vh,calc(100dvh-5rem))] overflow-y-auto rounded-xl border shadow-xl outline-none ${wide ? 'w-[min(94vw,56rem)]' : 'w-[min(94vw,37rem)]'}`}>
    <div className="bg-background sticky top-0 z-10 flex items-center gap-2 border-b px-4 py-2">
      <h2 className="flex-1 cursor-move touch-none select-none font-semibold"
        onPointerDown={event => {
          if (!panel.current) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { x: event.clientX - panel.current.offsetLeft, y: event.clientY - panel.current.offsetTop }
        }}
        onLostPointerCapture={() => { drag.current = undefined }}
        onPointerMove={event => {
          const node = panel.current
          if (!node || !drag.current) return
          node.style.left = Math.max(0, Math.min(innerWidth - node.offsetWidth, event.clientX - drag.current.x)) + 'px'
          node.style.top = Math.max(0, Math.min(innerHeight - node.offsetHeight - 72, event.clientY - drag.current.y)) + 'px'
        }}>{heading ?? title}</h2>
      {back && <Button variant="outline" size="sm" onClick={back}>{zh ? '返回列表' : 'Back'}</Button>}
      <Button variant="ghost" size="sm" onClick={close}>{zh ? '关闭' : 'Close'}</Button>
    </div>
    {children}
  </div>, document.body)
}

export function SourceLink({ label, title, zh, children }: { label: ReactNode; title: string; zh: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="link" className="h-auto max-w-full justify-start rounded-md bg-info/5 px-1.5 py-0.5 text-left text-xs text-info whitespace-normal hover:bg-info/10" size="xs"
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{label}</Button>
    {open && <SourceWindow title={title} zh={zh} close={() => setOpen(false)}>
      <div className="space-y-3 p-4 text-sm wrap-anywhere">{children}</div>
    </SourceWindow>}
  </>
}
