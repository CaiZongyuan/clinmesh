"use client"

import * as React from "react"
import {
  Tooltip as TooltipPrimitive,
  TooltipArrow as TooltipArrowPrimitive,
  TooltipContent as TooltipContentPrimitive,
  TooltipTrigger as TooltipTriggerPrimitive,
} from "@ui-sdk/react/tooltip"

import {
  resolvePortalContainer,
  usePortalContainer,
} from "#components/portal-context"
import { omitUndefined, type RelaxOptional } from "#lib/ui-props"
import { cn } from "#lib/utils"

const TooltipDelayContext = React.createContext<number | undefined>(undefined)

function TooltipProvider({
  delay = 0,
  children,
}: {
  delay?: number | undefined
  closeDelay?: number | undefined
  children?: React.ReactNode | undefined
}) {
  return (
    <TooltipDelayContext.Provider value={delay}>
      {children}
    </TooltipDelayContext.Provider>
  )
}

function Tooltip({
  delay,
  container,
  ...props
}: RelaxOptional<React.ComponentProps<typeof TooltipPrimitive>>) {
  const providerDelay = React.useContext(TooltipDelayContext)
  const portalContainer = usePortalContainer()
  const containerElement = resolvePortalContainer(container ?? portalContainer)
  const resolvedDelay = delay ?? providerDelay
  return (
    <TooltipPrimitive
      {...(resolvedDelay !== undefined ? { delay: resolvedDelay } : {})}
      {...(containerElement !== undefined
        ? { container: containerElement }
        : {})}
      {...omitUndefined(props)}
    />
  )
}

function TooltipTrigger({
  ...props
}: RelaxOptional<
  Omit<React.ComponentProps<typeof TooltipTriggerPrimitive>, "children">
> & {
  children?: React.ReactNode | undefined
}) {
  return <TooltipTriggerPrimitive {...omitUndefined(props)} />
}

function TooltipContent({
  className,
  variant = "default",
  side = "top",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  container,
  children,
  ...props
}: RelaxOptional<
  Omit<
    React.ComponentProps<typeof TooltipContentPrimitive>,
    "className" | "children"
  >
> & {
  className?: string | undefined
  variant?: "default" | "card" | undefined
  children?: React.ReactNode | undefined
}) {
  const portalContainer = usePortalContainer()
  const containerElement = resolvePortalContainer(container ?? portalContainer)
  const isCard = variant === "card"
  return (
    <TooltipContentPrimitive
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...(containerElement !== undefined
        ? { container: containerElement }
        : {})}
      className={cn(
        isCard
          ? "isolate z-50 block w-72 max-w-[calc(100vw-2rem)] origin-(--transform-origin) rounded-lg border border-border bg-popover p-3 text-left text-xs text-popover-foreground shadow-lg ring-1 ring-border/50 data-closed:pointer-events-none"
          : "isolate z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-md border-0 bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-closed:pointer-events-none",
        className
      )}
      {...omitUndefined(props)}
    >
      {children}
      <TooltipArrowPrimitive
        className={cn(
          "z-50 size-2.5 rotate-45",
          isCard
            ? "bg-popover data-[side=bottom]:-top-1.5 data-[side=bottom]:border-t data-[side=bottom]:border-l data-[side=bottom]:border-border data-[side=top]:-bottom-1.5 data-[side=top]:border-r data-[side=top]:border-b data-[side=top]:border-border data-[side=left]:-right-1.5 data-[side=left]:border-t data-[side=left]:border-r data-[side=left]:border-border data-[side=right]:-left-1.5 data-[side=right]:border-b data-[side=right]:border-l data-[side=right]:border-border"
            : "translate-y-[calc(-50%-2px)] rounded-[2px] bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5"
        )}
      />
    </TooltipContentPrimitive>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
