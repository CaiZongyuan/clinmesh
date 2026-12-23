import * as React from "react"
import {
  Tabs as TabsPrimitive,
  TabsIndicator as TabsIndicatorPrimitive,
  TabsList as TabsListPrimitive,
  TabsPanel as TabsPanelPrimitive,
  TabsTab as TabsTabPrimitive,
} from "@ui-sdk/react/tabs"
import { cva, type VariantProps } from "class-variance-authority"

import { omitUndefined, type RelaxOptional } from "#lib/ui-props"
import { cn } from "#lib/utils"

function Tabs<T extends string = string>({
  className,
  orientation = "horizontal",
  activation = "manual",
  ...props
}: RelaxOptional<
  Omit<
    React.ComponentProps<typeof TabsPrimitive<T>>,
    "className" | "children"
  >
> & {
  className?: string | undefined
  children?: React.ReactNode | undefined
}) {
  return (
    <TabsPrimitive
      orientation={orientation}
      activation={activation}
      className={cn(
        "group/tabs flex gap-2 data-horizontal:flex-col",
        className
      )}
      {...omitUndefined(props as Record<string, unknown>)}
    />
  )
}

const tabsListVariants = cva(
  "group/tabs-list relative inline-flex w-fit items-center justify-center rounded-lg p-[3px] text-muted-foreground group-data-horizontal/tabs:h-8 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none",
  {
    variants: {
      variant: {
        default: "bg-muted",
        line: "gap-1 bg-transparent",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function TabsList({
  className,
  variant = "default",
  children,
  ...props
}: RelaxOptional<
  Omit<React.ComponentProps<typeof TabsListPrimitive>, "className" | "children">
> &
  RelaxOptional<VariantProps<typeof tabsListVariants>> & {
    className?: string | undefined
    children?: React.ReactNode | undefined
  }) {
  return (
    <TabsListPrimitive
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...omitUndefined(props)}
    >
      <TabsIndicator variant={variant} />
      {children}
    </TabsListPrimitive>
  )
}

const tabsIndicatorVariants = cva(
  "pointer-events-none absolute left-(--active-tab-left) transition-[left,top,width,height] duration-200 ease-out motion-reduce:transition-none",
  {
    variants: {
      variant: {
        default:
          "top-(--active-tab-top) h-(--active-tab-height) w-(--active-tab-width) rounded-md border border-border bg-card shadow-xs dark:border-input dark:bg-input/30",
        line: "top-[calc(var(--active-tab-top)+var(--active-tab-height)+3px)] h-0.5 w-(--active-tab-width) bg-primary group-data-vertical/tabs:hidden",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

const TabsIndicator = React.memo(function TabsIndicator({
  variant,
}: RelaxOptional<VariantProps<typeof tabsIndicatorVariants>>) {
  return (
    <TabsIndicatorPrimitive className={tabsIndicatorVariants({ variant })} />
  )
})

function TabsTrigger({
  className,
  ...props
}: RelaxOptional<
  Omit<React.ComponentProps<typeof TabsTabPrimitive>, "className" | "children">
> & {
  className?: string | undefined
  children?: React.ReactNode | undefined
}) {
  return (
    <TabsTabPrimitive
      className={cn(
        "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 aria-disabled:pointer-events-none aria-disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-selected:bg-transparent dark:group-data-[variant=line]/tabs-list:data-selected:border-transparent dark:group-data-[variant=line]/tabs-list:data-selected:bg-transparent",
        "data-selected:text-primary dark:data-selected:text-primary group-data-[variant=default]/tabs-list:not-data-selected:hover:bg-foreground/5",
        "after:absolute after:bg-primary after:opacity-0 after:transition-opacity group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:-right-1 group-data-vertical/tabs:after:w-0.5 group-data-vertical/tabs:group-data-[variant=line]/tabs-list:data-selected:after:opacity-100",
        className
      )}
      {...omitUndefined(props)}
    />
  )
}

const OPEN_MODAL_DIALOG_SELECTOR = '[aria-modal="true"][data-open]'
const OPEN_BACKDROP_SELECTOR = '[data-slot$="-backdrop"][data-open]'

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") {
    ref(value)
  } else if (ref && "current" in ref) {
    ;(ref as React.MutableRefObject<T | null>).current = value
  }
}

function hasExternalOpenModal(el: HTMLElement): boolean {
  const doc = el.ownerDocument
  const modals = doc.querySelectorAll<HTMLElement>(OPEN_MODAL_DIALOG_SELECTOR)
  if (modals.length > 0) {
    for (const modal of modals) {
      if (!modal.contains(el)) return true
    }
    return false
  }
  return doc.querySelector(OPEN_BACKDROP_SELECTOR) !== null
}

function TabsContent({
  className,
  ref,
  inert,
  ...props
}: RelaxOptional<
  Omit<
    React.ComponentProps<typeof TabsPanelPrimitive>,
    "className" | "children"
  >
> & {
  className?: string | undefined
  children?: React.ReactNode | undefined
}) {
  const [panelEl, setPanelEl] = React.useState<HTMLDivElement | null>(null)
  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      setPanelEl(node)
      assignRef(ref, node)
    },
    [ref]
  )

  React.useEffect(() => {
    if (!panelEl) return

    // Guard against an @ui-sdk/core tabs + presence bug: when a keepMounted panel exits while
    // made `inert` by a modal that closes in the same tick, synchronous `animateOut` captures
    // `wasInert = true` and leaves its cleanup in `stop`. Returning to that tab later invokes the
    // stale cleanup and re-applies `inert=""` onto the active panel.
    const clearStaleInert = () => {
      if (inert) return
      if (!panelEl.hasAttribute("data-selected") || panelEl.hasAttribute("hidden")) {
        return
      }
      if (!panelEl.inert && !panelEl.hasAttribute("inert")) return
      if (hasExternalOpenModal(panelEl)) return
      panelEl.inert = false
      panelEl.removeAttribute("inert")
    }

    clearStaleInert()

    const Observer = panelEl.ownerDocument?.defaultView?.MutationObserver
    if (!Observer) return
    const observer = new Observer(clearStaleInert)
    observer.observe(panelEl, { attributeFilter: ["data-selected", "hidden"] })
    return () => observer.disconnect()
  }, [panelEl, inert])

  return (
    <TabsPanelPrimitive
      ref={mergedRef}
      className={cn("flex-1 text-sm outline-none", className)}
      {...(inert !== undefined ? { inert } : {})}
      {...omitUndefined(props)}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants }
