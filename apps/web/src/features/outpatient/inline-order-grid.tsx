import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { resolvePortalContainer, usePortalContainer } from '@clinmesh/ui/components/portal-context'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon, ChevronUpIcon, PlusIcon } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { createPortal } from 'react-dom'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type InlinePillTone = 'neutral' | 'info' | 'success' | 'warning' | 'secondary' | 'destructive'

const PILL_TONE_CLASSES: Record<InlinePillTone, string> = {
  neutral: 'border-transparent bg-transparent text-foreground hover:border-info/35 hover:bg-info/10 hover:text-info group-hover/row:border-border group-hover/row:bg-card',
  info: 'border-transparent bg-info/10 text-info hover:border-info/35 hover:bg-info/15',
  success: 'border-transparent bg-success/10 text-success hover:border-success/35 hover:bg-success/15',
  warning: 'border-transparent bg-warning/10 text-warning hover:border-warning/35 hover:bg-warning/15',
  secondary: 'border-transparent bg-secondary text-muted-foreground hover:border-border hover:text-foreground',
  destructive: 'border-destructive/35 bg-destructive/10 text-destructive hover:bg-destructive/15',
}

export function InlineOrderGridFrame({
  className,
  feedbackStrip,
  footer,
  header,
  quickStrip,
  children,
}: {
  className?: string | undefined
  feedbackStrip?: ReactNode
  header?: ReactNode
  quickStrip?: ReactNode
  footer?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  return (
    <div className={cn('flex min-w-0 flex-col rounded-lg border bg-card', className)}>
      {header ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-lg border-b bg-muted/35 px-3 py-2">
          {header}
        </div>
      ) : null}
      <div className="min-w-0 overflow-x-auto">{children}</div>
      {quickStrip}
      {feedbackStrip}
      {footer ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-lg border-t bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          {footer}
        </div>
      ) : null}
    </div>
  )
}

export function InlineOrderEstimatedTotal({
  amount,
  className,
  label,
}: {
  readonly amount: string
  readonly className?: string | undefined
  readonly label: string
}): React.JSX.Element {
  return (
    <span
      className={cn('inline-flex shrink-0 items-baseline gap-1.5 text-foreground', className)}
      data-order-estimated-total=""
    >
      <span className="text-xs font-semibold text-foreground">{label}</span>
      {' '}
      <span className="font-mono text-base leading-none font-bold tracking-tight text-foreground tabular-nums">
        {amount}
      </span>
    </span>
  )
}

export interface InlineQuickChipItem {
  readonly id: string
  readonly label: string
  readonly ariaLabel?: string | undefined
  readonly disabled?: boolean | undefined
  readonly leading?: ReactNode
  readonly title?: string | undefined
}

export function InlineOrderGridQuickStrip({
  agentResponsibility = false,
  className,
  disabled = false,
  items,
  label,
  leading,
  locale = 'zh-CN',
  onPick,
  trailing,
}: {
  agentResponsibility?: boolean | undefined
  className?: string | undefined
  disabled?: boolean | undefined
  items: readonly InlineQuickChipItem[]
  label: string
  leading?: ReactNode
  locale?: WorkspaceLocale | undefined
  onPick: (id: string) => void
  trailing?: ReactNode
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const rowRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState<{
    readonly firstHiddenIndex: number | null
    readonly hiddenCount: number
    readonly wraps: boolean
  }>({ firstHiddenIndex: null, hiddenCount: 0, wraps: false })

  const itemsSignature = items.map(item => item.id).join('\0')
  const hasContent = items.length > 0 || Boolean(leading) || Boolean(trailing)

  const measureOverflow = useCallback(() => {
    const container = rowRef.current
    if (container === null) return
    const firstChild = container.firstElementChild as HTMLElement | null
    if (firstChild === null) {
      setOverflow(prev => (prev.wraps ? { firstHiddenIndex: null, hiddenCount: 0, wraps: false } : prev))
      return
    }
    const baseTop = firstChild.offsetTop
    const chipEls = container.querySelectorAll<HTMLElement>('[data-quick-chip-index]')
    let firstHiddenIndex: number | null = null
    let hiddenCount = 0
    for (const el of chipEls) {
      if (el.offsetTop > baseTop + 6) {
        const idx = Number(el.dataset.quickChipIndex)
        if (firstHiddenIndex === null) firstHiddenIndex = idx
        hiddenCount += 1
      }
    }
    const wraps = hiddenCount > 0 || container.scrollHeight > 36
    setOverflow(prev => (
      prev.firstHiddenIndex === firstHiddenIndex
      && prev.hiddenCount === hiddenCount
      && prev.wraps === wraps
        ? prev
        : { firstHiddenIndex, hiddenCount, wraps }
    ))
  }, [])

  useLayoutEffect(() => {
    if (!hasContent) return
    measureOverflow()
  }, [hasContent, itemsSignature, leading, measureOverflow, trailing])

  useEffect(() => {
    const container = rowRef.current
    if (!hasContent || container === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureOverflow())
    observer.observe(container)
    return () => observer.disconnect()
  }, [hasContent, measureOverflow])

  if (!hasContent) return null

  const collapsed = overflow.wraps && !expanded
  const toggleLabel = expanded
    ? (zh ? '收起' : 'Less')
    : overflow.hiddenCount > 0
      ? (zh ? `展开 +${overflow.hiddenCount}` : `+${overflow.hiddenCount}`)
      : (zh ? '展开' : 'More')

  return (
    <div
      className={cn(
        'flex items-start gap-1.5 border-t border-dashed bg-muted/25 px-3 py-2 last:rounded-b-lg',
        className,
      )}
      data-inline-quick-strip=""
      data-quick-strip-expanded={overflow.wraps ? (expanded ? 'true' : 'false') : undefined}
    >
      <div
        ref={rowRef}
        className={cn(
          '-my-0.5 flex min-w-0 flex-1 flex-wrap items-center gap-1.5 py-0.5',
          collapsed && 'max-h-7 overflow-hidden',
        )}
      >
        {leading}
        {leading && items.length > 0 ? (
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border/80" />
        ) : null}
        {items.length > 0 ? (
          <>
            <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
            {items.map((item, idx) => {
              const isHidden = collapsed && overflow.firstHiddenIndex !== null && idx >= overflow.firstHiddenIndex
              return (
                <Button
                  key={item.id}
                  agentResponsibility={agentResponsibility}
                  aria-hidden={isHidden || undefined}
                  aria-label={item.ariaLabel ?? item.label}
                  className={cn('h-6 rounded-full px-2.5 text-xs font-normal', isHidden && 'invisible')}
                  data-quick-chip-index={idx}
                  disabled={disabled || item.disabled}
                  onClick={() => onPick(item.id)}
                  size="xs"
                  tabIndex={isHidden ? -1 : undefined}
                  title={item.title}
                  type="button"
                  variant="outline"
                >
                  {item.leading}
                  <PlusIcon aria-hidden="true" className="size-3" />
                  <span className="min-w-0 max-w-44 truncate">{item.label}</span>
                </Button>
              )
            })}
          </>
        ) : null}
        {trailing}
      </div>
      {overflow.wraps ? (
        <Button
          aria-expanded={expanded}
          aria-label={expanded
            ? (zh ? '收起快捷补选' : 'Collapse quick add')
            : overflow.hiddenCount > 0
              ? (zh ? `展开其余 ${overflow.hiddenCount} 项快捷补选` : `Expand ${overflow.hiddenCount} more quick-add items`)
              : (zh ? '展开快捷补选' : 'Expand quick add')}
          className="h-6 shrink-0 gap-0.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
          onClick={() => setExpanded(prev => !prev)}
          size="xs"
          type="button"
          variant="ghost"
        >
          <span>{toggleLabel}</span>
          {expanded
            ? <ChevronUpIcon aria-hidden="true" className="size-3" />
            : <ChevronDownIcon aria-hidden="true" className="size-3" />}
        </Button>
      ) : null}
    </div>
  )
}

export function InlineCellPillPopover({
  align = 'start',
  ariaLabel,
  children,
  contentClassName,
  disabled = false,
  label,
  mono = false,
  onOpenChange,
  open: controlledOpen,
  title,
  tone = 'neutral',
  triggerClassName,
  triggerDataAttrs,
  triggerRef,
}: {
  align?: 'start' | 'center' | 'end' | undefined
  ariaLabel: string
  children: ReactNode | ((close: () => void) => ReactNode)
  contentClassName?: string | undefined
  disabled?: boolean | undefined
  label: ReactNode
  mono?: boolean | undefined
  onOpenChange?: ((open: boolean) => void) | undefined
  open?: boolean | undefined
  title?: string | undefined
  tone?: InlinePillTone | undefined
  triggerClassName?: string | undefined
  triggerDataAttrs?: Record<string, string | undefined> | undefined
  triggerRef?: Ref<HTMLButtonElement> | undefined
}): React.JSX.Element {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = useCallback((next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [controlledOpen, onOpenChange])

  const close = useCallback(() => setOpen(false), [setOpen])

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            ref={triggerRef}
            aria-label={ariaLabel}
            className={cn(
              'h-6.5 max-w-full justify-start gap-1 rounded-md border px-2 text-xs font-medium shadow-none transition-colors',
              mono && 'font-mono tabular-nums',
              PILL_TONE_CLASSES[tone],
              triggerClassName,
            )}
            disabled={disabled}
            size="xs"
            type="button"
            variant="ghost"
            {...triggerDataAttrs}
          />
        }
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-65" />
      </PopoverTrigger>
      <PopoverContent align={align} className={cn('w-auto min-w-56 max-w-80 p-2.5 text-xs', contentClassName)}>
        {title ? <PopoverTitle className="mb-2 text-xs font-semibold">{title}</PopoverTitle> : null}
        {typeof children === 'function' ? children(close) : children}
      </PopoverContent>
    </Popover>
  )
}

export interface InlineCatalogOption<Item> {
  readonly id: string
  readonly label: string
  readonly secondary?: string | undefined
  readonly code?: string | undefined
  readonly badge?: { readonly text: string; readonly variant?: 'outline' | 'secondary' | 'warning' | 'destructive' | 'success' | 'info' } | undefined
  readonly leading?: ReactNode
  readonly trailing?: ReactNode
  readonly disabled?: boolean | undefined
  readonly disabledReason?: string | undefined
  readonly item: Item
}

export interface InlineCatalogTopAction {
  readonly key: string
  readonly ariaLabel: string
  readonly content: ReactNode
  readonly onSelect: () => boolean | void | Promise<boolean | void>
}

interface FloatingRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly maxHeight: number
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

export function InlineCatalogAddRow<Item>({
  agentResponsibility = false,
  catalogType,
  className,
  disabled = false,
  emptyText,
  enableSlashShortcut = true,
  errorMessage,
  footerHint,
  headerHint,
  inputAriaLabel,
  inputId,
  items,
  loading = false,
  onOpenChange,
  onRetry,
  onSelect,
  onValueChange,
  placeholder,
  retryLabel = '重试',
  topAction,
  value,
}: {
  agentResponsibility?: boolean | undefined
  catalogType: 'diagnosis' | 'laboratory' | 'medication' | 'investigation'
  className?: string | undefined
  disabled?: boolean | undefined
  emptyText: string
  enableSlashShortcut?: boolean | undefined
  errorMessage?: string | null | undefined
  footerHint?: ReactNode
  headerHint?: string | undefined
  inputAriaLabel: string
  inputId?: string | undefined
  items: readonly InlineCatalogOption<Item>[]
  loading?: boolean | undefined
  onOpenChange?: ((open: boolean) => void) | undefined
  onRetry?: (() => void) | undefined
  onSelect: (item: Item) => boolean | void | Promise<boolean | void>
  onValueChange: (value: string) => void
  placeholder: string
  retryLabel?: string | undefined
  topAction?: InlineCatalogTopAction | undefined
  value: string
}): React.JSX.Element {
  const listboxId = useId()
  const portalContainer = usePortalContainer()
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const suppressFocusOpenRef = useRef(false)

  const [open, setOpenState] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [floatingRect, setFloatingRect] = useState<FloatingRect | null>(null)

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next)
    onOpenChange?.(next)
  }, [onOpenChange])

  // Build unified navigable entries: optional topAction (index 0) + catalog options.
  const navigableEntries = useMemo(() => {
    const entries: Array<
      | { readonly kind: 'top'; readonly key: string; readonly disabled: false }
      | { readonly kind: 'item'; readonly key: string; readonly disabled: boolean; readonly option: InlineCatalogOption<Item> }
    > = []
    if (topAction !== undefined) {
      entries.push({ kind: 'top', key: topAction.key, disabled: false })
    }
    for (const option of items) {
      entries.push({ kind: 'item', key: option.id, disabled: option.disabled === true, option })
    }
    return entries
  }, [items, topAction])

  const firstEnabledIndex = useMemo(
    () => navigableEntries.findIndex(entry => !entry.disabled),
    [navigableEntries],
  )

  useEffect(() => {
    if (!open) return
    setHighlightedIndex((current) => {
      const candidate = navigableEntries[current]
      if (candidate !== undefined && !candidate.disabled) return current
      return firstEnabledIndex
    })
  }, [firstEnabledIndex, navigableEntries, open])

  const measurePosition = useCallback(() => {
    const anchor = inputRef.current
    if (anchor === null) return
    const rect = anchor.getBoundingClientRect()
    const vw = window.innerWidth || 1024
    const vh = window.innerHeight || 768
    const width = Math.min(Math.max(rect.width, 320), vw - 24)
    const left = Math.max(12, Math.min(rect.left, vw - width - 12))
    const spaceBelow = vh - rect.bottom - 16
    const spaceAbove = rect.top - 16
    const preferredMax = 280
    if (spaceBelow >= 170 || spaceBelow >= spaceAbove) {
      setFloatingRect({
        left,
        top: rect.bottom + 4,
        width,
        maxHeight: Math.max(140, Math.min(preferredMax, spaceBelow)),
      })
    } else {
      const maxHeight = Math.max(140, Math.min(preferredMax, spaceAbove))
      const actualHeight = Math.min(maxHeight, menuRef.current?.offsetHeight || maxHeight)
      setFloatingRect({
        left,
        top: Math.max(12, rect.top - actualHeight - 4),
        width,
        maxHeight,
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    measurePosition()
  }, [measurePosition, navigableEntries.length, open])

  useEffect(() => {
    if (!open) return
    const reposition = () => measurePosition()
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [measurePosition, open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (inputRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onEscapeKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onEscapeKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onEscapeKeyDown)
    }
  }, [open, setOpen])

  useEffect(() => {
    if (!enableSlashShortcut || disabled) return
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      if (isEditableEventTarget(event.target)) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return
      const el = inputRef.current
      if (el === null || el.offsetParent === null) return
      event.preventDefault()
      el.focus()
      setOpen(true)
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [disabled, enableSlashShortcut, setOpen])

  const commitEntry = useCallback(async (index: number) => {
    const entry = navigableEntries[index]
    if (entry === undefined || entry.disabled || disabled) return
    suppressFocusOpenRef.current = true
    setOpen(false)
    const accepted = entry.kind === 'top'
      ? await topAction?.onSelect()
      : await onSelect(entry.option.item)
    if (accepted !== false) {
      onValueChange('')
    }
    requestAnimationFrame(() => {
      suppressFocusOpenRef.current = false
    })
  }, [disabled, navigableEntries, onSelect, onValueChange, setOpen, topAction])

  const moveHighlight = useCallback((delta: 1 | -1) => {
    if (navigableEntries.length === 0) return
    setHighlightedIndex((current) => {
      let next = current
      for (let step = 0; step < navigableEntries.length; step += 1) {
        next = (next + delta + navigableEntries.length) % navigableEntries.length
        if (!navigableEntries[next]?.disabled) return next
      }
      return -1
    })
  }, [navigableEntries])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault()
        setOpen(false)
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setHighlightedIndex(firstEnabledIndex)
      } else {
        moveHighlight(1)
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setHighlightedIndex(firstEnabledIndex)
      } else {
        moveHighlight(-1)
      }
      return
    }
    if (event.key === 'Enter' && open) {
      event.preventDefault()
      const targetIndex = highlightedIndex >= 0 && !navigableEntries[highlightedIndex]?.disabled
        ? highlightedIndex
        : firstEnabledIndex
      if (targetIndex >= 0) {
        void commitEntry(targetIndex)
      }
    }
  }

  const portalTarget = typeof document === 'undefined'
    ? null
    : (resolvePortalContainer(portalContainer) ?? document.body)

  const activeDescendantId = open && highlightedIndex >= 0 && navigableEntries[highlightedIndex] !== undefined
    ? `${listboxId}-opt-${highlightedIndex}`
    : undefined

  return (
    <div className={cn('relative flex min-w-0 items-center gap-2', className)} data-agent-catalog={catalogType}>
      <PlusIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
      <Input
        ref={inputRef}
        aria-activedescendant={activeDescendantId}
        aria-autocomplete="list"
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-label={inputAriaLabel}
        autoComplete="off"
        className="h-7.5 border-dashed border-info/40 bg-card text-xs text-foreground placeholder:text-muted-foreground/55 dark:placeholder:text-muted-foreground/45 focus-visible:border-solid focus-visible:border-ring"
        disabled={disabled}
        id={inputId}
        onChange={(event) => {
          onValueChange(event.currentTarget.value)
          if (!open) setOpen(true)
        }}
        onClick={() => {
          if (!disabled && !open) setOpen(true)
        }}
        onFocus={() => {
          if (!disabled && !suppressFocusOpenRef.current) {
            setOpen(true)
          }
        }}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        role="combobox"
        value={value}
      />
      {loading ? <Spinner aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" /> : null}
      {open && !disabled && portalTarget !== null
        ? createPortal(
            <div
              ref={menuRef}
              aria-label={inputAriaLabel}
              className="fixed z-50 flex flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
              data-inline-catalog-menu={catalogType}
              id={listboxId}
              role="listbox"
              style={floatingRect === null
                ? { left: 12, top: 12, width: 380, maxHeight: 260 }
                : { left: floatingRect.left, top: floatingRect.top, width: floatingRect.width, maxHeight: floatingRect.maxHeight }}
            >
              {headerHint ? (
                <div className="flex shrink-0 items-center justify-between border-b bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                  <span>{headerHint}</span>
                  <span className="font-mono">↑↓ · Enter · Esc</span>
                </div>
              ) : null}

              <div className="min-h-0 flex-1 overflow-y-auto p-1">
                {errorMessage ? (
                  <div className="mb-1 flex items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-warning" role="alert">
                    <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
                    {onRetry ? (
                      <Button
                        onClick={onRetry}
                        onMouseDown={event => event.preventDefault()}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {retryLabel}
                      </Button>
                    ) : null}
                  </div>
                ) : null}

                {topAction !== undefined ? (
                  <Button
                    agentResponsibility={agentResponsibility}
                    aria-label={topAction.ariaLabel}
                    aria-selected={highlightedIndex === 0}
                    className={cn(
                      'mb-1 h-auto w-full justify-between whitespace-normal border border-info/35 bg-info/10 px-2.5 py-2 text-left text-xs font-normal text-foreground hover:bg-info/15',
                      highlightedIndex === 0 && 'ring-1 ring-info',
                    )}
                    id={`${listboxId}-opt-0`}
                    onClick={() => { void commitEntry(0) }}
                    onMouseDown={event => event.preventDefault()}
                    onMouseEnter={() => setHighlightedIndex(0)}
                    role="option"
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {topAction.content}
                  </Button>
                ) : null}

                {items.length === 0 && !loading && topAction === undefined ? (
                  <p className="px-3 py-5 text-center text-xs text-muted-foreground">{emptyText}</p>
                ) : (
                  items.map((option, itemIdx) => {
                    const entryIndex = topAction === undefined ? itemIdx : itemIdx + 1
                    const isHighlighted = entryIndex === highlightedIndex && !option.disabled
                    return (
                      <Button
                        key={option.id}
                        agentResponsibility={agentResponsibility}
                        aria-disabled={option.disabled || undefined}
                        aria-label={`${option.label}${option.code ? ` ${option.code}` : ''}`}
                        aria-selected={isHighlighted}
                        className={cn(
                          'h-auto w-full justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-normal whitespace-normal',
                          isHighlighted && 'bg-accent text-accent-foreground',
                          option.disabled && 'opacity-50',
                        )}
                        disabled={option.disabled}
                        id={`${listboxId}-opt-${entryIndex}`}
                        onClick={() => { void commitEntry(entryIndex) }}
                        onMouseDown={event => event.preventDefault()}
                        onMouseEnter={() => { if (!option.disabled) setHighlightedIndex(entryIndex) }}
                        role="option"
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          {option.leading}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{option.label}</span>
                            {option.secondary || option.disabledReason ? (
                              <span className="block truncate text-[11px] text-muted-foreground">
                                {[option.secondary, option.disabledReason].filter(Boolean).join(' · ')}
                              </span>
                            ) : null}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {option.code ? <span className="font-mono text-[11px] text-muted-foreground">{option.code}</span> : null}
                          {option.trailing}
                          {option.badge ? (
                            <Badge variant={option.badge.variant ?? 'outline'}>{option.badge.text}</Badge>
                          ) : null}
                        </span>
                      </Button>
                    )
                  })
                )}
              </div>

              {footerHint ? (
                <div className="shrink-0 border-t bg-muted/35 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  {footerHint}
                </div>
              ) : null}
            </div>,
            portalTarget,
          )
        : null}
    </div>
  )
}
