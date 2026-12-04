import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'

export interface AssistantSegmentedOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly title?: string | undefined
  readonly testId?: string | undefined
}

export interface AssistantSegmentedControlProps<T extends string> {
  readonly ariaLabel: string
  readonly value: T
  readonly options: readonly AssistantSegmentedOption<T>[]
  readonly onValueChange: (value: T) => void
  readonly disabled?: boolean | undefined
  readonly testId?: string | undefined
  readonly fullWidth?: boolean | undefined
  readonly dataAttributes?: Readonly<Record<string, string>> | undefined
}

/**
 * Compact pill-track segmented control harmonized with the Assistant popover's
 * 11px typography, 24px row height, and soft muted surfaces.
 */
export function AssistantSegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onValueChange,
  disabled = false,
  testId,
  fullWidth = false,
  dataAttributes,
}: AssistantSegmentedControlProps<T>): React.JSX.Element {
  return (
    <ToggleGroup
      aria-label={ariaLabel}
      className={fullWidth
        ? 'grid w-full items-center gap-0.5 rounded-lg bg-muted/65 p-0.5'
        : 'inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/65 p-0.5'}
      data-testid={testId}
      disabled={disabled}
      onValueChange={(values) => {
        const next = (values as T[])[0]
        if (next) onValueChange(next)
      }}
      size="sm"
      spacing={0.5}
      style={fullWidth ? { gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` } : undefined}
      value={[value]}
      variant="default"
      {...dataAttributes}
    >
      {options.map(option => (
        <ToggleGroupItem
          className="h-6 min-w-0 rounded-md px-2 text-[0.6875rem] leading-none font-medium text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-2xs data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-2xs"
          data-testid={option.testId}
          key={option.value}
          title={option.title}
          value={option.value}
        >
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
