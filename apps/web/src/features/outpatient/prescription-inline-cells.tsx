import { prescriptionDraftItemSchema } from '@clinmesh/contracts/his'
import { medicationRouteSchema, type MedicationRoute } from '@clinmesh/contracts/medication-safety'
import type { ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import {
  formatMedicationFrequency,
  formatMedicationRoute,
  medicationQuantityAllowed,
  medicationRegimenDoseAllowed,
} from '@clinmesh/core/medication-safety'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { NumberInput } from '@clinmesh/ui/components/number-input'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckIcon, RotateCcwIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { medicationPackageSummary } from '../pharmacy/index.ts'
import { InlineCellPillPopover } from './inline-order-grid.tsx'
import type { OutpatientPrescriptionMedication } from './prescription-shorthand.ts'

const COMMON_REFERENCE_FREQUENCIES = ['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'] as const
const REFERENCE_COURSE_PRESETS = [3, 7, 14, 28, 30] as const

export interface InlineInstructionsCommitOptions {
  readonly expectedRev: number
  readonly confirmRetry: boolean
}

export interface InlineInstructionsCommitResult {
  readonly ok: boolean
  readonly conflict?: boolean
}

export function InlinePrescriptionInstructionsCell({
  changesetRev = 0,
  disabled = false,
  locale,
  medicationLabel,
  onCommit,
  value,
}: {
  readonly changesetRev?: number | undefined
  readonly disabled?: boolean | undefined
  readonly locale: WorkspaceLocale
  readonly medicationLabel: string
  readonly onCommit: (
    nextInstructions: string | undefined,
    options: InlineInstructionsCommitOptions,
  ) => Promise<InlineInstructionsCommitResult>
  readonly value: string
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [draft, setDraft] = useState(value)
  const [saveError, setSaveError] = useState<'error' | 'conflict' | null>(null)
  const [saving, setSaving] = useState(false)
  const dirtyBaseRevRef = useRef<number | null>(null)

  useEffect(() => {
    if (dirtyBaseRevRef.current === null) {
      setDraft(value)
      setSaveError(null)
    }
  }, [value])

  const commit = async (next: string, confirmRetry: boolean) => {
    if (!confirmRetry && saveError !== null) return
    const trimmed = next.trim()
    if (!confirmRetry && trimmed === value.trim()) {
      dirtyBaseRevRef.current = null
      setSaveError(null)
      return
    }
    const expectedRev = confirmRetry
      ? changesetRev
      : (dirtyBaseRevRef.current ?? changesetRev)
    setSaving(true)
    setSaveError(null)
    const result = await onCommit(trimmed.length === 0 ? undefined : trimmed, { expectedRev, confirmRetry })
    setSaving(false)
    if (result.ok) {
      dirtyBaseRevRef.current = null
      setSaveError(null)
    } else {
      setSaveError(result.conflict ? 'conflict' : 'error')
    }
  }

  return (
    <div className="mt-0.5 flex min-w-0 flex-col gap-0.5">
      <Input
        aria-invalid={saveError !== null || undefined}
        aria-label={zh ? `${medicationLabel} 给药说明` : `${medicationLabel} instructions`}
        className={cn(
          'h-6 border-transparent bg-transparent px-1.5 text-[11px] text-muted-foreground placeholder:text-muted-foreground/55 dark:placeholder:text-muted-foreground/45 shadow-none transition-colors hover:border-border hover:bg-card focus-visible:border-ring focus-visible:bg-card focus-visible:text-foreground dark:bg-transparent dark:hover:bg-card dark:focus-visible:bg-card',
          saveError !== null && 'border-destructive/60 bg-card text-foreground dark:bg-card',
        )}
        disabled={disabled || saving}
        maxLength={240}
        onBlur={() => { void commit(draft, false) }}
        onChange={(event) => {
          if (dirtyBaseRevRef.current === null) {
            dirtyBaseRevRef.current = changesetRev
          }
          setDraft(event.currentTarget.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void commit(draft, saveError !== null)
          }
        }}
        placeholder={zh ? '+ 填写给药说明…' : '+ Add instructions…'}
        value={draft}
      />
      {saveError !== null ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-destructive" role="alert">
          <span>
            {saveError === 'conflict'
              ? (zh ? '草稿已被其他更新修改，请核对后重试保存' : 'Draft updated elsewhere; review and retry save')
              : (zh ? '给药说明未保存' : 'Instructions not saved')}
          </span>
          <Button
            agentResponsibility
            className="h-5 px-1.5 text-[11px]"
            disabled={disabled || saving}
            onClick={() => { void commit(draft, true) }}
            size="xs"
            type="button"
            variant="outline"
          >
            {saveError === 'conflict'
              ? (zh ? '核对后重试保存' : 'Review & retry save')
              : (zh ? '重试保存' : 'Retry save')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export function InlinePrescriptionDoseCell({
  busy = false,
  disabled = false,
  frequencyCode,
  locale,
  medication,
  medicationLabel,
  onCommit,
  value,
}: {
  readonly busy?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly frequencyCode: string
  readonly locale: WorkspaceLocale
  readonly medication?: OutpatientPrescriptionMedication | undefined
  readonly medicationLabel: string
  readonly onCommit: (nextDose: string) => Promise<boolean>
  readonly value: string
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [customDraft, setCustomDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const allowCustom = medication === undefined || medication.safety !== undefined
  const presetDoses = medication !== undefined
    ? medication.allowedDoseTexts
    : [value].filter(Boolean)

  useEffect(() => {
    setCustomDraft(value)
    setError(null)
  }, [value])

  const validateAndCommit = async (candidate: string, close: () => void) => {
    const trimmed = candidate.trim()
    const valid = medication === undefined
      ? prescriptionDraftItemSchema.shape.doseText.safeParse(trimmed).success
      : medicationRegimenDoseAllowed(medication, trimmed, frequencyCode)
    if (!valid) {
      setError(zh ? '单次剂量超出该药品允许范围' : 'Dose is outside allowed range')
      return
    }
    setError(null)
    if (trimmed === value.trim()) {
      close()
      return
    }
    const ok = await onCommit(trimmed)
    if (ok) close()
    else setError(zh ? '剂量保存失败，请重试' : 'Dose save failed; retry')
  }

  if (disabled) {
    return <span className="font-mono text-xs tabular-nums">{value}</span>
  }

  return (
    <InlineCellPillPopover
      ariaLabel={`${medicationLabel} ${zh ? '单次剂量' : 'Dose'}`}
      contentClassName="w-60 p-2"
      disabled={disabled}
      label={value}
      mono
      onOpenChange={(open) => {
        if (open) {
          setCustomDraft(value)
          setError(null)
        }
      }}
      title={zh ? '单次剂量' : 'Single dose'}
      tone="neutral"
    >
      {close => (
        <div className="flex flex-col gap-2">
          {presetDoses.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {presetDoses.map(dose => (
                <Button
                  key={dose}
                  agentResponsibility
                  className="h-6.5 font-mono text-xs tabular-nums"
                  disabled={busy}
                  onClick={() => { void validateAndCommit(dose, close) }}
                  size="xs"
                  type="button"
                  variant={dose === value ? 'secondary' : 'outline'}
                >
                  {dose}
                  {dose === value ? <CheckIcon aria-hidden="true" className="ml-1 size-3 text-info" /> : null}
                </Button>
              ))}
            </div>
          ) : null}
          {allowCustom ? (
            <div className="flex items-center gap-1.5">
              <Input
                aria-invalid={error !== null || undefined}
                aria-label={zh ? `${medicationLabel} 自定义剂量` : `${medicationLabel} custom dose`}
                className="h-7 flex-1 font-mono text-xs"
                disabled={busy}
                maxLength={120}
                onChange={(event) => {
                  setCustomDraft(event.currentTarget.value)
                  setError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void validateAndCommit(customDraft, close)
                  }
                }}
                placeholder={zh ? '如 47.5 mg' : 'e.g. 47.5 mg'}
                value={customDraft}
              />
              <Button
                agentResponsibility
                disabled={busy}
                onClick={() => { void validateAndCommit(customDraft, close) }}
                size="xs"
                type="button"
                variant="default"
              >
                {zh ? '应用' : 'Apply'}
              </Button>
            </div>
          ) : null}
          {medication?.safety?.doseLimits ? (
            <p className="text-[11px] text-muted-foreground">
              {zh
                ? `单次 ${medication.safety.doseLimits.minimumSingleDose}–${medication.safety.doseLimits.maximumSingleDose} ${medication.safety.doseLimits.unit}，单日 ≤ ${medication.safety.doseLimits.maximumDailyDose} ${medication.safety.doseLimits.unit}`
                : `Single ${medication.safety.doseLimits.minimumSingleDose}–${medication.safety.doseLimits.maximumSingleDose} ${medication.safety.doseLimits.unit}, max daily ${medication.safety.doseLimits.maximumDailyDose} ${medication.safety.doseLimits.unit}`}
            </p>
          ) : null}
          {error ? <p className="text-[11px] text-destructive" role="alert">{error}</p> : null}
        </div>
      )}
    </InlineCellPillPopover>
  )
}

export function InlinePrescriptionFrequencyCell({
  busy = false,
  disabled = false,
  locale,
  medication,
  medicationLabel,
  onCommit,
  value,
}: {
  readonly busy?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly locale: WorkspaceLocale
  readonly medication?: OutpatientPrescriptionMedication | undefined
  readonly medicationLabel: string
  readonly onCommit: (nextFreq: string) => Promise<boolean>
  readonly value: string
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [customDraft, setCustomDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const isReference = medication === undefined
  const allowedCodes: readonly string[] = medication !== undefined
    ? medication.allowedFrequencyCodes
    : COMMON_REFERENCE_FREQUENCIES

  useEffect(() => {
    setCustomDraft(value)
    setError(null)
  }, [value])

  const commit = async (candidate: string, close: () => void) => {
    const trimmed = candidate.trim()
    const valid = medication === undefined
      ? prescriptionDraftItemSchema.shape.frequencyCode.safeParse(trimmed).success
      : medication.allowedFrequencyCodes.includes(trimmed)
    if (!valid) {
      setError(zh ? '频次不在该药品允许范围' : 'Frequency not allowed')
      return
    }
    setError(null)
    if (trimmed === value) {
      close()
      return
    }
    const ok = await onCommit(trimmed)
    if (ok) close()
    else setError(zh ? '频次保存失败，请重试' : 'Frequency save failed; retry')
  }

  const label = formatMedicationFrequency(value, locale)
  if (disabled) {
    return <span className="text-xs">{label}</span>
  }

  return (
    <InlineCellPillPopover
      ariaLabel={`${medicationLabel} ${zh ? '频次' : 'Frequency'}`}
      contentClassName="w-60 p-2"
      disabled={disabled}
      label={label}
      onOpenChange={(open) => {
        if (open) {
          setCustomDraft(value)
          setError(null)
        }
      }}
      title={zh ? '给药频次' : 'Frequency'}
      tone="neutral"
    >
      {close => (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-col gap-0.5">
            {allowedCodes.map(code => (
              <Button
                key={code}
                agentResponsibility
                className="h-auto justify-between px-2 py-1.5 text-left text-xs font-normal"
                disabled={busy}
                onClick={() => { void commit(code, close) }}
                size="xs"
                type="button"
                variant={code === value ? 'secondary' : 'ghost'}
              >
                <span>{formatMedicationFrequency(code, locale)}</span>
                {code === value ? <CheckIcon aria-hidden="true" className="size-3 text-info" /> : null}
              </Button>
            ))}
          </div>
          {isReference ? (
            <div className="flex items-center gap-1.5 border-t pt-2">
              <Input
                aria-invalid={error !== null || undefined}
                aria-label={zh ? `${medicationLabel} 自定义频次` : `${medicationLabel} custom frequency`}
                className="h-7 flex-1 font-mono text-xs"
                disabled={busy}
                maxLength={32}
                onChange={(event) => {
                  setCustomDraft(event.currentTarget.value)
                  setError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void commit(customDraft, close)
                  }
                }}
                placeholder={zh ? '如 BID / Q8H' : 'e.g. BID / Q8H'}
                value={customDraft}
              />
              <Button
                agentResponsibility
                disabled={busy}
                onClick={() => { void commit(customDraft, close) }}
                size="xs"
                type="button"
                variant="default"
              >
                {zh ? '应用' : 'Apply'}
              </Button>
            </div>
          ) : null}
          {error ? <p className="text-[11px] text-destructive" role="alert">{error}</p> : null}
        </div>
      )}
    </InlineCellPillPopover>
  )
}

export function InlinePrescriptionRouteCell({
  allowedRouteCodes,
  busy = false,
  disabled = false,
  locale,
  medicationLabel,
  onCommit,
  value,
}: {
  readonly allowedRouteCodes: readonly MedicationRoute[]
  readonly busy?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly locale: WorkspaceLocale
  readonly medicationLabel: string
  readonly onCommit: (nextRoute: MedicationRoute) => Promise<boolean>
  readonly value: MedicationRoute
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const routes = allowedRouteCodes.length > 0
    ? (allowedRouteCodes.includes(value) ? allowedRouteCodes : [value, ...allowedRouteCodes])
    : [value]
  const label = formatMedicationRoute(value, locale)

  if (disabled) {
    return <span className="text-xs">{label}</span>
  }

  return (
    <InlineCellPillPopover
      ariaLabel={`${medicationLabel} ${zh ? '给药途径' : 'Route'}`}
      contentClassName="w-52 p-1.5"
      disabled={disabled}
      label={label}
      title={zh ? '给药途径' : 'Route'}
      tone="neutral"
    >
      {close => (
        <div className="flex flex-col gap-0.5">
          {routes.map((route) => {
            const parsed = medicationRouteSchema.safeParse(route)
            if (!parsed.success) return null
            return (
              <Button
                key={parsed.data}
                agentResponsibility
                className="h-auto justify-between px-2 py-1.5 text-left text-xs font-normal"
                disabled={busy}
                onClick={() => {
                  close()
                  if (parsed.data !== value) void onCommit(parsed.data)
                }}
                size="xs"
                type="button"
                variant={parsed.data === value ? 'secondary' : 'ghost'}
              >
                <span>{formatMedicationRoute(parsed.data, locale)}</span>
                {parsed.data === value ? <CheckIcon aria-hidden="true" className="size-3 text-info" /> : null}
              </Button>
            )
          })}
        </div>
      )}
    </InlineCellPillPopover>
  )
}

export function InlinePrescriptionCourseCell({
  busy = false,
  disabled = false,
  locale,
  medication,
  medicationLabel,
  onCommit,
  value,
}: {
  readonly busy?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly locale: WorkspaceLocale
  readonly medication?: OutpatientPrescriptionMedication | undefined
  readonly medicationLabel: string
  readonly onCommit: (nextDays: number) => Promise<boolean>
  readonly value: number
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [customDays, setCustomDays] = useState(String(value))
  const [error, setError] = useState<string | null>(null)
  const isReference = medication === undefined
  const showCustomInput = isReference || (medication !== undefined && medication.allowedCourseDays.length > 6)
  const presets: readonly number[] = (() => {
    if (medication === undefined) return REFERENCE_COURSE_PRESETS
    if (medication.allowedCourseDays.length <= 6) return medication.allowedCourseDays
    const allowedSet = new Set(medication.allowedCourseDays)
    const quick: number[] = REFERENCE_COURSE_PRESETS.filter(day => allowedSet.has(day))
    if (allowedSet.has(value) && !quick.includes(value)) {
      return [...quick, value].sort((a, b) => a - b)
    }
    return quick.length > 0 ? quick : medication.allowedCourseDays.slice(0, 6)
  })()
  const minAllowedDay = medication !== undefined && medication.allowedCourseDays.length > 0
    ? Math.min(...medication.allowedCourseDays)
    : 1
  const maxAllowedDay = medication !== undefined && medication.allowedCourseDays.length > 0
    ? Math.max(...medication.allowedCourseDays)
    : 30

  useEffect(() => {
    setCustomDays(String(value))
    setError(null)
  }, [value])

  const commit = async (days: number, close: () => void) => {
    const parsed = prescriptionDraftItemSchema.shape.courseDays.safeParse(days)
    if (!parsed.success || (medication !== undefined && !medication.allowedCourseDays.includes(parsed.data))) {
      setError(zh ? '疗程须为允许范围内的 1–30 天' : 'Course must be an allowed value (1–30 days)')
      return
    }
    setError(null)
    if (parsed.data === value) {
      close()
      return
    }
    const ok = await onCommit(parsed.data)
    if (ok) close()
    else setError(zh ? '疗程保存失败，请重试' : 'Course save failed; retry')
  }

  const label = `${value}${zh ? '天' : 'd'}`
  if (disabled) {
    return <span className="font-mono text-xs tabular-nums">{label}</span>
  }

  return (
    <InlineCellPillPopover
      ariaLabel={`${medicationLabel} ${zh ? '疗程' : 'Course'}`}
      contentClassName="w-56 p-2"
      disabled={disabled}
      label={label}
      mono
      onOpenChange={(open) => {
        if (open) {
          setCustomDays(String(value))
          setError(null)
        }
      }}
      title={zh ? '疗程（天）' : 'Course (days)'}
      tone="neutral"
    >
      {close => (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-1">
            {presets.map(days => (
              <Button
                key={days}
                agentResponsibility
                className="h-6.5 font-mono text-xs tabular-nums"
                disabled={busy}
                onClick={() => { void commit(days, close) }}
                size="xs"
                type="button"
                variant={days === value ? 'secondary' : 'outline'}
              >
                {days}{zh ? '天' : 'd'}
              </Button>
            ))}
          </div>
          {showCustomInput ? (
            <div className="flex items-center gap-1.5 border-t pt-2">
              <Input
                aria-invalid={error !== null || undefined}
                aria-label={zh ? `${medicationLabel} 自定义疗程` : `${medicationLabel} custom course days`}
                className="h-7 flex-1 font-mono text-xs tabular-nums"
                disabled={busy}
                max={maxAllowedDay}
                min={minAllowedDay}
                onChange={(event) => {
                  setCustomDays(event.currentTarget.value)
                  setError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void commit(Number(customDays), close)
                  }
                }}
                step={1}
                type="number"
                value={customDays}
              />
              <Button
                agentResponsibility
                disabled={busy}
                onClick={() => { void commit(Number(customDays), close) }}
                size="xs"
                type="button"
                variant="default"
              >
                {zh ? '应用' : 'Apply'}
              </Button>
            </div>
          ) : null}
          {error ? <p className="text-[11px] text-destructive" role="alert">{error}</p> : null}
        </div>
      )}
    </InlineCellPillPopover>
  )
}

export function InlinePrescriptionQuantityCell({
  autoQuantity,
  courseDays,
  disabled = false,
  frequencyCode,
  isManual,
  locale,
  medication,
  medicationLabel,
  onCommitManual,
  onResetAuto,
  unit,
  value,
}: {
  readonly autoQuantity?: number | undefined
  readonly courseDays: number
  readonly disabled?: boolean | undefined
  readonly frequencyCode: string
  readonly isManual: boolean
  readonly locale: WorkspaceLocale
  readonly medication?: OutpatientPrescriptionMedication | undefined
  readonly medicationLabel: string
  readonly onCommitManual: (nextQuantity: number) => Promise<boolean>
  readonly onResetAuto: (nextAutoQuantity: number) => Promise<boolean>
  readonly unit?: string | undefined
  readonly value: number
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [error, setError] = useState<string | null>(null)
  const discreteAllowed = medication !== undefined && medication.safety === undefined
    ? [...medication.allowedQuantities].sort((a, b) => a - b)
    : undefined
  const effectiveDays = frequencyCode === 'ONCE' ? 1 : courseDays
  const maxAllowed = discreteAllowed !== undefined
    ? (discreteAllowed.at(-1) ?? 1000)
    : medication?.safety !== undefined
      ? Math.min(1000, medication.safety.maximumDailyQuantity * effectiveDays)
      : 1000
  const minAllowed = discreteAllowed !== undefined ? (discreteAllowed[0] ?? 1) : 1

  const resolveSnappedQuantity = (nextValue: number): number | null => {
    const rounded = Math.round(nextValue)
    if (discreteAllowed !== undefined) {
      if (discreteAllowed.includes(rounded)) return rounded
      // Stepper +1 / -1 snaps cleanly to the next/previous allowed quantity.
      if (rounded > value) {
        return discreteAllowed.find(q => q > value) ?? discreteAllowed.at(-1) ?? null
      }
      if (rounded < value) {
        return [...discreteAllowed].reverse().find(q => q < value) ?? discreteAllowed[0] ?? null
      }
      return null
    }
    const parsed = prescriptionDraftItemSchema.shape.quantity.safeParse(rounded)
    if (!parsed.success) return null
    if (medication !== undefined && !medicationQuantityAllowed(medication, parsed.data, courseDays, frequencyCode)) {
      return null
    }
    return parsed.data
  }

  const handleValueChange = (nextVal: number | null) => {
    if (nextVal === null || !Number.isFinite(nextVal)) return
    const resolved = resolveSnappedQuantity(nextVal)
    if (resolved === null) {
      setError(zh ? '数量超出允许范围' : 'Quantity out of range')
      return
    }
    setError(null)
    if (resolved === value) return
    void onCommitManual(resolved).then((ok) => {
      if (!ok) setError(zh ? '数量未保存' : 'Quantity not saved')
    })
  }

  const showReset = !disabled && isManual && autoQuantity !== undefined && autoQuantity !== value

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1">
        <div data-agent-responsibility="">
          <NumberInput
            className="[&_[data-slot=number-input-group]]:h-7"
            decrementLabel={zh ? `减少 ${medicationLabel} 数量` : `Decrease ${medicationLabel} quantity`}
            disabled={disabled}
            incrementLabel={zh ? `增加 ${medicationLabel} 数量` : `Increase ${medicationLabel} quantity`}
            inputAriaLabel={`${medicationLabel} ${zh ? '数量' : 'Quantity'}`}
            invalid={error !== null}
            max={maxAllowed}
            min={minAllowed}
            onValueChange={handleValueChange}
            step={1}
            unit={unit}
            value={value}
          />
        </div>
        {showReset ? (
          <Button
            agentResponsibility
            aria-label={zh ? `恢复 ${medicationLabel} 按疗程自动算量` : `Reset ${medicationLabel} to auto-calculated quantity`}
            className="size-6 shrink-0 text-info hover:text-info"
            onClick={() => {
              setError(null)
              void onResetAuto(autoQuantity)
            }}
            size="icon-xs"
            title={zh ? `已手动改量，点击恢复按疗程自动算量（${autoQuantity}）` : `Manually edited; click to reset to auto (${autoQuantity})`}
            type="button"
            variant="ghost"
          >
            <RotateCcwIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : null}
      </div>
      {error ? <span className="text-[11px] text-destructive" role="alert">{error}</span> : null}
    </div>
  )
}

export function InlineReferencePackageCell({
  busy = false,
  disabled = false,
  locale,
  medicationLabel,
  onSelectVariant,
  product,
  variants,
}: {
  readonly busy?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly locale: WorkspaceLocale
  readonly medicationLabel: string
  readonly onSelectVariant: (variant: ReferenceMedicationCatalogItem) => Promise<boolean>
  readonly product: ReferenceMedicationCatalogItem
  readonly variants: readonly ReferenceMedicationCatalogItem[]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const summary = medicationPackageSummary(product.packageDescription)

  if (disabled || variants.length <= 1) {
    return (
      <span className="text-[11px] text-muted-foreground" title={product.packageDescription}>
        {summary}
      </span>
    )
  }

  return (
    <InlineCellPillPopover
      ariaLabel={`${zh ? '包装' : 'Package'} ${medicationLabel}`}
      contentClassName="w-60 p-1.5"
      disabled={disabled}
      label={<span title={product.packageDescription}>{summary}</span>}
      title={zh ? '选择包装规格' : 'Select package'}
      tone="secondary"
      triggerClassName="h-5 px-1.5 text-[11px]"
    >
      {close => (
        <div className="flex flex-col gap-0.5">
          {variants.map((variant) => {
            const variantSummary = medicationPackageSummary(variant.packageDescription)
            const selected = variant.id === product.id
            return (
              <Button
                key={variant.id}
                agentResponsibility
                className="h-auto justify-between px-2 py-1.5 text-left text-xs font-normal whitespace-normal"
                disabled={busy}
                onClick={() => {
                  close()
                  if (!selected) void onSelectVariant(variant)
                }}
                size="xs"
                title={variant.packageDescription}
                type="button"
                variant={selected ? 'secondary' : 'ghost'}
              >
                <span>{variantSummary}</span>
                {selected ? <CheckIcon aria-hidden="true" className="size-3 text-info" /> : null}
              </Button>
            )
          })}
        </div>
      )}
    </InlineCellPillPopover>
  )
}
