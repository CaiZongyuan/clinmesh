"use client"

import * as React from "react"
import {
  CalendarDay as CalendarDayPrimitive,
  CalendarGrid as CalendarGridPrimitive,
  CalendarHeading as CalendarHeadingPrimitive,
  CalendarNext as CalendarNextPrimitive,
  CalendarPrevious as CalendarPreviousPrimitive,
  CalendarWeekday as CalendarWeekdayPrimitive,
  CalendarWeekdays as CalendarWeekdaysPrimitive,
  CalendarWeeks as CalendarWeeksPrimitive,
  DatePicker as DatePickerPrimitive,
  DatePickerClear as DatePickerClearPrimitive,
  DatePickerContent as DatePickerContentPrimitive,
  DatePickerInput as DatePickerInputPrimitive,
  DatePickerPreset as DatePickerPresetPrimitive,
  DatePickerTrigger as DatePickerTriggerPrimitive,
  type DatePickerValue,
} from "@ui-sdk/react/date-picker"
import { CalendarIcon, ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react"

import { resolvePortalContainer, usePortalContainer } from "#components/portal-context"
import { omitUndefined, type RelaxOptional } from "#lib/ui-props"
import { cn } from "#lib/utils"

interface DatePickerFieldProps
  extends RelaxOptional<
    Omit<React.ComponentProps<typeof DatePickerPrimitive>, "className" | "children" | "mode" | "value" | "defaultValue" | "onValueChange">
  > {
  align?: "start" | "center" | "end" | undefined
  className?: string | undefined
  defaultValue?: string | null | undefined
  inputAriaLabel?: string | undefined
  inputId?: string | undefined
  invalid?: boolean | undefined
  onValueChange?: ((value: string | null) => void) | undefined
  placeholder?: string | undefined
  triggerAriaLabel?: string | undefined
  value?: string | null | undefined
}

function DatePickerField({
  align = "start",
  className,
  container,
  inputAriaLabel = "选择日期",
  inputId,
  invalid,
  onValueChange,
  placeholder = "YYYY-MM-DD",
  triggerAriaLabel = "打开日历",
  ...props
}: DatePickerFieldProps) {
  const portalContainer = usePortalContainer()
  const containerElement = resolvePortalContainer(container ?? portalContainer)

  return (
    <DatePickerPrimitive
      className={cn("inline-flex items-center", className)}
      mode="single"
      weekdayFormat="narrow"
      {...(containerElement !== undefined ? { container: containerElement } : {})}
      {...(onValueChange
        ? {
            onValueChange: (next: DatePickerValue) => {
              onValueChange(typeof next === "string" ? next : null)
            },
          }
        : {})}
      {...omitUndefined(props)}
    >
      <div
        className={cn(
          "inline-flex h-8 w-full items-center overflow-hidden rounded-lg border border-input bg-card transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50",
          invalid && "border-destructive focus-within:border-destructive focus-within:ring-destructive/20",
        )}
      >
        <DatePickerInputPrimitive
          aria-invalid={invalid || undefined}
          aria-label={inputAriaLabel}
          className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground tabular-nums"
          id={inputId}
          placeholder={placeholder}
        />
        <DatePickerTriggerPrimitive
          aria-label={triggerAriaLabel}
          className="inline-flex h-full w-8 shrink-0 cursor-pointer items-center justify-center border-l text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        >
          <CalendarIcon aria-hidden="true" className="size-3.5" />
        </DatePickerTriggerPrimitive>
      </div>
      <DatePickerContentPrimitive
        align={align}
        className="z-50 w-64 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg"
        {...(containerElement !== undefined ? { container: containerElement } : {})}
      >
        <div className="mb-2 flex items-center justify-between">
          <CalendarPreviousPrimitive
            aria-label="上个月"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronLeftIcon aria-hidden="true" className="size-4" />
          </CalendarPreviousPrimitive>
          <CalendarHeadingPrimitive className="text-xs font-semibold text-foreground" />
          <CalendarNextPrimitive
            aria-label="下个月"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronRightIcon aria-hidden="true" className="size-4" />
          </CalendarNextPrimitive>
        </div>
        <CalendarGridPrimitive className="w-full table-fixed border-separate border-spacing-y-0.5 text-center">
          <CalendarWeekdaysPrimitive>
            {index => (
              <CalendarWeekdayPrimitive
                className="h-7 text-center align-middle text-[11px] font-medium text-muted-foreground"
                index={index}
              />
            )}
          </CalendarWeekdaysPrimitive>
          <CalendarWeeksPrimitive>
            {cell => (
              <CalendarDayPrimitive
                className="h-8 cursor-pointer rounded-md text-center align-middle text-xs tabular-nums transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[outside]:text-muted-foreground/40 data-[today]:font-semibold data-[today]:text-info data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-35"
                value={cell.date}
              >
                {Number(cell.date.slice(8, 10))}
              </CalendarDayPrimitive>
            )}
          </CalendarWeeksPrimitive>
        </CalendarGridPrimitive>
      </DatePickerContentPrimitive>
    </DatePickerPrimitive>
  )
}

interface DateRangePickerPreset {
  readonly label: string
  readonly value: [string, string] | null
}

interface DateRangePickerFieldProps
  extends RelaxOptional<
    Omit<React.ComponentProps<typeof DatePickerPrimitive>, "className" | "children" | "mode" | "value" | "defaultValue" | "onValueChange">
  > {
  align?: "start" | "center" | "end" | undefined
  className?: string | undefined
  clearAriaLabel?: string | undefined
  defaultValue?: [string, string] | null | undefined
  endAriaLabel?: string | undefined
  endPlaceholder?: string | undefined
  hint?: string | undefined
  onValueChange?: ((value: [string, string] | null) => void) | undefined
  presets?: readonly DateRangePickerPreset[] | undefined
  startAriaLabel?: string | undefined
  startPlaceholder?: string | undefined
  triggerAriaLabel?: string | undefined
  value?: [string, string] | null | undefined
}

function DateRangePickerField({
  align = "start",
  className,
  clearAriaLabel = "清除日期范围",
  container,
  endAriaLabel = "结束日期",
  endPlaceholder = "结束日期",
  hint,
  onValueChange,
  presets,
  startAriaLabel = "开始日期",
  startPlaceholder = "开始日期",
  triggerAriaLabel = "选择日期范围",
  ...props
}: DateRangePickerFieldProps) {
  const portalContainer = usePortalContainer()
  const containerElement = resolvePortalContainer(container ?? portalContainer)

  return (
    <DatePickerPrimitive
      className={cn("inline-flex items-center", className)}
      mode="range"
      weekdayFormat="narrow"
      {...(containerElement !== undefined ? { container: containerElement } : {})}
      {...(onValueChange
        ? {
            onValueChange: (next: DatePickerValue) => {
              onValueChange(Array.isArray(next) ? next : null)
            },
          }
        : {})}
      {...omitUndefined(props)}
    >
      <div className="inline-flex h-8 items-center overflow-hidden rounded-lg border border-input bg-card transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
        <DatePickerInputPrimitive
          aria-label={startAriaLabel}
          className="h-full w-[5.9rem] bg-transparent px-2 text-center font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground tabular-nums"
          placeholder={startPlaceholder}
        />
        <span aria-hidden="true" className="select-none text-xs text-muted-foreground">–</span>
        <DatePickerInputPrimitive
          aria-label={endAriaLabel}
          className="h-full w-[5.9rem] bg-transparent px-2 text-center font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground tabular-nums"
          end
          placeholder={endPlaceholder}
        />
        <DatePickerClearPrimitive
          aria-label={clearAriaLabel}
          className="inline-flex h-full w-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground data-[empty]:hidden"
        >
          <XIcon aria-hidden="true" className="size-3" />
        </DatePickerClearPrimitive>
        <DatePickerTriggerPrimitive
          aria-label={triggerAriaLabel}
          className="inline-flex h-full w-8 shrink-0 cursor-pointer items-center justify-center border-l text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        >
          <CalendarIcon aria-hidden="true" className="size-3.5" />
        </DatePickerTriggerPrimitive>
      </div>
      <DatePickerContentPrimitive
        align={align}
        className="z-50 w-72 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg"
        {...(containerElement !== undefined ? { container: containerElement } : {})}
      >
        {presets && presets.length > 0 ? (
          <div className="mb-2.5 flex flex-wrap items-center gap-1 border-b border-border pb-2">
            {presets.map(preset => (
              <DatePickerPresetPrimitive
                key={preset.label}
                className="inline-flex h-6 cursor-pointer items-center rounded-md border border-border/80 bg-background px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[selected]:border-primary data-[selected]:bg-primary data-[selected]:text-primary-foreground disabled:pointer-events-none disabled:opacity-40"
                value={preset.value}
              >
                {preset.label}
              </DatePickerPresetPrimitive>
            ))}
          </div>
        ) : null}
        <div className="mb-2 flex items-center justify-between">
          <CalendarPreviousPrimitive
            aria-label="上个月"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronLeftIcon aria-hidden="true" className="size-4" />
          </CalendarPreviousPrimitive>
          <CalendarHeadingPrimitive className="text-xs font-semibold text-foreground" />
          <CalendarNextPrimitive
            aria-label="下个月"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronRightIcon aria-hidden="true" className="size-4" />
          </CalendarNextPrimitive>
        </div>
        <CalendarGridPrimitive className="w-full table-fixed border-separate border-spacing-y-0.5 text-center">
          <CalendarWeekdaysPrimitive>
            {index => (
              <CalendarWeekdayPrimitive
                className="h-7 text-center align-middle text-[11px] font-medium text-muted-foreground"
                index={index}
              />
            )}
          </CalendarWeekdaysPrimitive>
          <CalendarWeeksPrimitive>
            {cell => (
              <CalendarDayPrimitive
                className="h-8 cursor-pointer rounded-md text-center align-middle text-xs tabular-nums transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[outside]:text-muted-foreground/40 data-[today]:font-semibold data-[today]:text-info data-[range-middle]:rounded-none data-[range-middle]:bg-primary/15 data-[range-middle]:text-foreground data-[range-start]:rounded-l-md data-[range-start]:rounded-r-none data-[range-start]:bg-primary data-[range-start]:text-primary-foreground data-[range-end]:rounded-r-md data-[range-end]:rounded-l-none data-[range-end]:bg-primary data-[range-end]:text-primary-foreground data-[range-start]:data-[range-end]:rounded-md data-[preview]:bg-primary/10 data-[disabled]:pointer-events-none data-[disabled]:opacity-35"
                value={cell.date}
              >
                {Number(cell.date.slice(8, 10))}
              </CalendarDayPrimitive>
            )}
          </CalendarWeeksPrimitive>
        </CalendarGridPrimitive>
        {hint ? (
          <p className="mt-2 border-t border-border pt-1.5 text-[11px] text-muted-foreground">{hint}</p>
        ) : null}
      </DatePickerContentPrimitive>
    </DatePickerPrimitive>
  )
}

export {
  DatePickerField,
  DateRangePickerField,
  type DatePickerFieldProps,
  type DateRangePickerFieldProps,
  type DateRangePickerPreset,
}
