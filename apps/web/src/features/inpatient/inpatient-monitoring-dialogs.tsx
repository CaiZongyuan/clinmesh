import {
  INPATIENT_FLUID_INTAKE_CATEGORIES,
  INPATIENT_FLUID_OUTPUT_CATEGORIES,
  type InpatientActivityLevel,
  type InpatientCareEntryKind,
  type InpatientDietStatus,
  type InpatientFluidCategory,
  type InpatientFluidDirection,
  type InpatientGlucoseSlot,
  type InpatientMonitoringBundle,
  type InpatientNursingLevel,
  type InpatientPunctureSiteStatus,
  type InpatientShiftCode,
  type InpatientSkinStatus,
  type VitalConsciousness,
  type VitalOxygenSupport,
} from '@clinmesh/contracts/inpatient-monitoring'
import { calculateInpatientMews, classifyInpatientGlucose } from '@clinmesh/core/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { DatePickerField } from '@clinmesh/ui/components/date-picker'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Field, FieldGroup, FieldLabel, FieldSet } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Switch } from '@clinmesh/ui/components/switch'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { useEffect, useState } from 'react'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { OrderComposerFooter } from '../../shell/order-composer-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import {
  activityLevelLabel,
  careEntryKindLabel,
  consciousnessLabel,
  dietStatusLabel,
  fluidCategoryLabel,
  glucoseFlagClass,
  glucoseFlagLabel,
  glucoseSlotLabel,
  mewsBadgeClass,
  mewsRiskLabel,
  nursingLevelLabel,
  oxygenSupportLabel,
  punctureBleedingLabel,
  punctureLimbLabel,
  puncturePulseLabel,
  shiftLabel,
  skinStatusLabel,
} from './inpatient-monitoring-labels.ts'

type Write = ReturnType<typeof useInpatientWriteIntent>

function parseFiniteNumber(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : undefined
}

function toShanghaiDatetimeLocal(iso: string | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return ''
  const shanghai = new Date(ms + 8 * 3_600_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(shanghai.getUTCDate())}T${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}`
}

function fromShanghaiDatetimeLocal(localVal: string): string | undefined {
  const match = localVal.trim().match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/)
  if (!match) return undefined
  const iso = `${match[1]}T${match[2]}:00+08:00`
  return Number.isNaN(Date.parse(iso)) ? undefined : iso
}

function inferShiftFromDatetimeLocal(localVal: string): InpatientShiftCode | undefined {
  const match = localVal.trim().match(/T(\d{2}):\d{2}$/)
  if (!match) return undefined
  const hour = Number(match[1])
  if (hour >= 8 && hour < 17) return 'day'
  if (hour >= 17 && hour < 23) return 'evening'
  return 'night'
}

function isRecordedAtWithinWindow(iso: string | undefined, referenceIso: string | undefined): boolean {
  if (!iso) return true
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return false
  if (!referenceIso) return true
  const refMs = Date.parse(referenceIso)
  if (Number.isNaN(refMs)) return true
  return ts <= refMs + 60_000 && ts >= refMs - 30 * 24 * 60 * 60 * 1000
}

function shanghaiDateBounds(referenceIso: string | undefined): { maxDate?: string; minDate?: string } {
  if (!referenceIso) return {}
  const refMs = Date.parse(referenceIso)
  if (Number.isNaN(refMs)) return {}
  const toDay = (ms: number) => new Date(ms).toLocaleDateString('sv', { timeZone: 'Asia/Shanghai' })
  return {
    maxDate: toDay(refMs),
    minDate: toDay(refMs - 30 * 24 * 60 * 60 * 1000),
  }
}

function MonitoringDateTimePicker({
  id,
  invalid,
  locale,
  maxDate,
  minDate,
  onChange,
  value,
}: {
  id: string
  invalid: boolean
  locale: WorkspaceLocale
  maxDate?: string | undefined
  minDate?: string | undefined
  onChange: (nextLocal: string) => void
  value: string
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [datePart = '', timePart = '12:00'] = value.split('T')
  return (
    <div className="flex items-center gap-1.5">
      <DatePickerField
        className="min-w-0 flex-1"
        inputAriaLabel={zh ? '记录日期' : 'Recorded date'}
        inputId={id}
        invalid={invalid}
        locale={locale}
        max={maxDate}
        min={minDate}
        timeZone="Asia/Shanghai"
        today={maxDate}
        triggerAriaLabel={zh ? '打开日期日历' : 'Open calendar'}
        value={datePart || null}
        onValueChange={(nextDate) => {
          if (nextDate) onChange(`${nextDate}T${timePart || '12:00'}`)
        }}
      />
      <Input
        aria-invalid={invalid || undefined}
        aria-label={zh ? '记录时刻' : 'Recorded time'}
        className="h-8 w-[6.5rem] shrink-0 font-mono text-xs tabular-nums"
        type="time"
        value={timePart}
        onChange={(e) => {
          const nextTime = e.target.value
          if (datePart && nextTime) onChange(`${datePart}T${nextTime}`)
        }}
      />
    </div>
  )
}

export function RecordVitalSignsDialog({
  bundle,
  defaultRecordedAt,
  locale,
  onOpenChange,
  open,
  write,
}: {
  bundle: InpatientMonitoringBundle
  defaultRecordedAt?: string | undefined
  locale: WorkspaceLocale
  onOpenChange: (open: boolean) => void
  open: boolean
  write: Write
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const latest = bundle.summary.latestVital
  const referenceIso = defaultRecordedAt ?? latest?.recordedAt ?? `${bundle.summary.todayBusinessDay}T12:00:00+08:00`
  const defaultLocal = toShanghaiDatetimeLocal(referenceIso)
  const { maxDate, minDate } = shanghaiDateBounds(defaultRecordedAt)

  const [temp, setTemp] = useState('')
  const [pulse, setPulse] = useState('')
  const [resp, setResp] = useState('')
  const [sbp, setSbp] = useState('')
  const [dbp, setDbp] = useState('')
  const [spo2, setSpo2] = useState('')
  const [consciousness, setConsciousness] = useState<VitalConsciousness>('alert')
  const [oxygenSupport, setOxygenSupport] = useState<VitalOxygenSupport>('room-air')
  const [painNrs, setPainNrs] = useState('')
  const [weight, setWeight] = useState('')
  const [height, setHeight] = useState('')
  const [measuredAtLocal, setMeasuredAtLocal] = useState('')
  const [shiftCode, setShiftCode] = useState<InpatientShiftCode>('day')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!open) return
    setTemp(latest ? String(latest.temperatureC) : '36.6')
    setPulse(latest ? String(latest.pulseBpm) : '72')
    setResp(latest ? String(latest.respirationBpm) : '18')
    setSbp(latest ? String(latest.bloodPressure.systolicMmHg) : '125')
    setDbp(latest ? String(latest.bloodPressure.diastolicMmHg) : '78')
    setSpo2(latest ? String(latest.oxygenSaturationPct) : '98')
    setConsciousness(latest?.consciousness ?? 'alert')
    setOxygenSupport(latest?.oxygenSupport ?? 'room-air')
    setPainNrs(latest?.painNrs !== undefined ? String(latest.painNrs) : '0')
    setWeight(latest?.weightKg !== undefined ? String(latest.weightKg) : '')
    setHeight(latest?.heightCm !== undefined ? String(latest.heightCm) : '')
    setMeasuredAtLocal(defaultLocal)
    setShiftCode(inferShiftFromDatetimeLocal(defaultLocal) ?? latest?.shiftCode ?? 'day')
    setNote('')
  }, [defaultLocal, latest, open])

  const parsedMeasuredIso = measuredAtLocal && measuredAtLocal !== defaultLocal
    ? fromShanghaiDatetimeLocal(measuredAtLocal)
    : undefined
  const timeValid = measuredAtLocal.length === 0
    || (fromShanghaiDatetimeLocal(measuredAtLocal) !== undefined
      && isRecordedAtWithinWindow(fromShanghaiDatetimeLocal(measuredAtLocal), defaultRecordedAt))

  const parsedTemp = parseFiniteNumber(temp)
  const parsedPulse = parseFiniteNumber(pulse)
  const parsedResp = parseFiniteNumber(resp)
  const parsedSbp = parseFiniteNumber(sbp)
  const parsedDbp = parseFiniteNumber(dbp)
  const parsedSpo2 = parseFiniteNumber(spo2)
  const parsedPain = parseFiniteNumber(painNrs)
  const parsedWeight = parseFiniteNumber(weight)
  const parsedHeight = parseFiniteNumber(height)

  const canComputeMews =
    parsedTemp !== undefined
    && parsedPulse !== undefined
    && parsedResp !== undefined
    && parsedSbp !== undefined

  const previewMews = canComputeMews
    ? calculateInpatientMews({
        consciousness,
        pulseBpm: parsedPulse,
        respirationBpm: parsedResp,
        systolicMmHg: parsedSbp,
        temperatureC: parsedTemp,
      })
    : null

  const valid =
    parsedTemp !== undefined && parsedTemp >= 30 && parsedTemp <= 45
    && parsedPulse !== undefined && parsedPulse >= 20 && parsedPulse <= 300
    && parsedResp !== undefined && parsedResp >= 4 && parsedResp <= 80
    && parsedSbp !== undefined && parsedSbp >= 40 && parsedSbp <= 300
    && parsedDbp !== undefined && parsedDbp >= 20 && parsedDbp <= 200
    && parsedSbp > parsedDbp
    && parsedSpo2 !== undefined && parsedSpo2 >= 40 && parsedSpo2 <= 100
    && (parsedPain === undefined || (Number.isInteger(parsedPain) && parsedPain >= 0 && parsedPain <= 10))
    && (parsedWeight === undefined || (parsedWeight >= 1 && parsedWeight <= 400))
    && (parsedHeight === undefined || (parsedHeight >= 30 && parsedHeight <= 260))
    && timeValid

  const submit = () => {
    if (!valid || parsedTemp === undefined || parsedPulse === undefined || parsedResp === undefined || parsedSbp === undefined || parsedDbp === undefined || parsedSpo2 === undefined) return
    const trimmedNote = note.trim()
    write.mutation.mutate(
      {
        input: {
          admissionId: bundle.admissionId,
          bloodPressure: { diastolicMmHg: parsedDbp, systolicMmHg: parsedSbp },
          consciousness,
          encounterVersion: bundle.encounterVersion,
          expectedRevision: bundle.vitalSignsRevision,
          ...(parsedHeight === undefined ? {} : { heightCm: parsedHeight }),
          ...(parsedMeasuredIso === undefined ? {} : { measuredAt: parsedMeasuredIso }),
          ...(trimmedNote.length === 0 ? {} : { note: trimmedNote }),
          oxygenSaturationPct: parsedSpo2,
          oxygenSupport,
          ...(parsedPain === undefined ? {} : { painNrs: parsedPain }),
          pulseBpm: parsedPulse,
          respirationBpm: parsedResp,
          shiftCode,
          temperatureC: parsedTemp,
          ...(parsedWeight === undefined ? {} : { weightKg: parsedWeight }),
        },
        operation: 'inpatient.vital-signs.record',
      },
      { onSuccess: () => onOpenChange(false) },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>{t('录入住院生命体征', 'Record inpatient vital signs')}</DialogTitle>
          <DialogDescription>
            {t('保存后自动计算 MEWS 早期预警分值并写入 FHIR Observation。', 'Automatically calculates MEWS early warning score and creates a FHIR Observation.')}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[70vh] overflow-y-auto px-1 py-2">
          {previewMews ? (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3 py-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">{t('实时 MEWS 预览', 'Live MEWS preview')}</span>
                <Badge variant="outline" className={mewsBadgeClass(previewMews.riskLevel)}>
                  MEWS {previewMews.total} · {mewsRiskLabel(previewMews.riskLevel, locale)}
                </Badge>
              </div>
              <span className="text-muted-foreground">{zh ? previewMews.actionZh : previewMews.actionEn}</span>
            </div>
          ) : null}
          <FieldSet disabled={write.blocked}>
            <FieldGroup className="grid gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="mon-temp">{t('体温 (°C)', 'Temp (°C)')}</FieldLabel>
                <Input id="mon-temp" type="number" step="0.1" value={temp} onChange={e => setTemp(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-pulse">{t('心率/脉搏 (次/分)', 'HR / Pulse (bpm)')}</FieldLabel>
                <Input id="mon-pulse" type="number" value={pulse} onChange={e => setPulse(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-resp">{t('呼吸 (次/分)', 'Resp (/min)')}</FieldLabel>
                <Input id="mon-resp" type="number" value={resp} onChange={e => setResp(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-sbp">{t('收缩压 SBP (mmHg)', 'Systolic BP (mmHg)')}</FieldLabel>
                <Input id="mon-sbp" type="number" value={sbp} onChange={e => setSbp(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-dbp">{t('舒张压 DBP (mmHg)', 'Diastolic BP (mmHg)')}</FieldLabel>
                <Input id="mon-dbp" type="number" value={dbp} onChange={e => setDbp(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-spo2">{t('血氧 SpO2 (%)', 'SpO2 (%)')}</FieldLabel>
                <Input id="mon-spo2" type="number" value={spo2} onChange={e => setSpo2(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-avpu">{t('意识 (AVPU)', 'Consciousness (AVPU)')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-avpu"
                  value={consciousness}
                  onValueChange={v => { if (v) setConsciousness(v) }}
                  items={(['alert', 'voice', 'pain', 'unresponsive'] as const).map(v => ({
                    label: consciousnessLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-o2">{t('氧疗方式', 'Oxygen support')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-o2"
                  value={oxygenSupport}
                  onValueChange={v => { if (v) setOxygenSupport(v) }}
                  items={(['room-air', 'nasal-cannula', 'mask', 'high-flow'] as const).map(v => ({
                    label: oxygenSupportLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-pain">{t('疼痛 NRS (0–10)', 'Pain NRS (0–10)')}</FieldLabel>
                <Input id="mon-pain" type="number" min={0} max={10} value={painNrs} onChange={e => setPainNrs(e.target.value)} />
              </Field>
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="mon-vital-time">
                  {t('测量日期与时间（可补录 30 天内班次）', 'Measured date & time (backdatable 30d)')}
                </FieldLabel>
                <MonitoringDateTimePicker
                  id="mon-vital-time"
                  invalid={!timeValid}
                  locale={locale}
                  maxDate={maxDate}
                  minDate={minDate}
                  value={measuredAtLocal}
                  onChange={(nextVal) => {
                    setMeasuredAtLocal(nextVal)
                    const inferred = inferShiftFromDatetimeLocal(nextVal)
                    if (inferred) setShiftCode(inferred)
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-shift">{t('所属班次', 'Shift')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-shift"
                  value={shiftCode}
                  onValueChange={v => { if (v) setShiftCode(v) }}
                  items={(['day', 'evening', 'night'] as const).map(v => ({
                    label: shiftLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-weight">{t('体重 (kg，选填)', 'Weight (kg, opt)')}</FieldLabel>
                <Input id="mon-weight" type="number" step="0.1" value={weight} onChange={e => setWeight(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-height">{t('身高 (cm，选填)', 'Height (cm, opt)')}</FieldLabel>
                <Input id="mon-height" type="number" step="0.1" value={height} onChange={e => setHeight(e.target.value)} />
              </Field>
              <Field className="sm:col-span-3">
                <FieldLabel htmlFor="mon-vital-note">{t('床旁观察备注（选填）', 'Bedside note (optional)')}</FieldLabel>
                <Input
                  id="mon-vital-note"
                  placeholder={t('如：静息复测、术后 2h 复测等', 'e.g., resting check, 2h post-procedure')}
                  value={note}
                  onChange={e => setNote(e.target.value)}
                />
              </Field>
            </FieldGroup>
          </FieldSet>
        </div>
        <OrderComposerFooter hint={valid ? t('收缩压须高于舒张压，数值按受控审计落库', 'Values are audited and linked to FHIR Observation') : t('请核对必填体征数值与有效范围', 'Please check required numeric ranges')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{t('取消', 'Cancel')}</DialogClose>
          <Button agentResponsibility data-agent-confirm={t('保存生命体征', 'Save vitals')} type="button" disabled={write.blocked || !valid} onClick={submit}>
            {t('保存生命体征', 'Save vitals')}
          </Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}

export function RecordFluidIoDialog({
  bundle,
  defaultRecordedAt,
  locale,
  onOpenChange,
  open,
  write,
}: {
  bundle: InpatientMonitoringBundle
  defaultRecordedAt?: string | undefined
  locale: WorkspaceLocale
  onOpenChange: (open: boolean) => void
  open: boolean
  write: Write
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const referenceIso = defaultRecordedAt ?? bundle.summary.latestVital?.recordedAt ?? `${bundle.summary.todayBusinessDay}T12:00:00+08:00`
  const defaultLocal = toShanghaiDatetimeLocal(referenceIso)
  const { maxDate, minDate } = shanghaiDateBounds(defaultRecordedAt)

  const [direction, setDirection] = useState<InpatientFluidDirection>('intake')
  const [category, setCategory] = useState<InpatientFluidCategory>('oral')
  const [volume, setVolume] = useState('')
  const [recordedAtLocal, setRecordedAtLocal] = useState('')
  const [shiftCode, setShiftCode] = useState<InpatientShiftCode>('day')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!open) return
    setDirection('intake')
    setCategory('oral')
    setVolume('300')
    setRecordedAtLocal(defaultLocal)
    setShiftCode(inferShiftFromDatetimeLocal(defaultLocal) ?? 'day')
    setNote('')
  }, [defaultLocal, open])

  const categories = direction === 'intake' ? INPATIENT_FLUID_INTAKE_CATEGORIES : INPATIENT_FLUID_OUTPUT_CATEGORIES
  const handleDirectionChange = (next: InpatientFluidDirection) => {
    setDirection(next)
    setCategory(next === 'intake' ? 'oral' : 'urine')
  }

  const parsedRecordedIso = recordedAtLocal && recordedAtLocal !== defaultLocal
    ? fromShanghaiDatetimeLocal(recordedAtLocal)
    : undefined
  const timeValid = recordedAtLocal.length === 0
    || (fromShanghaiDatetimeLocal(recordedAtLocal) !== undefined
      && isRecordedAtWithinWindow(fromShanghaiDatetimeLocal(recordedAtLocal), defaultRecordedAt))

  const parsedVolume = parseFiniteNumber(volume)
  const valid = parsedVolume !== undefined && Number.isInteger(parsedVolume) && parsedVolume >= 1 && parsedVolume <= 20_000 && timeValid

  const submit = () => {
    if (!valid || parsedVolume === undefined) return
    const trimmedNote = note.trim()
    write.mutation.mutate(
      {
        input: {
          admissionId: bundle.admissionId,
          category,
          direction,
          encounterVersion: bundle.encounterVersion,
          ...(trimmedNote.length === 0 ? {} : { note: trimmedNote }),
          ...(parsedRecordedIso === undefined ? {} : { recordedAt: parsedRecordedIso }),
          shiftCode,
          volumeMl: parsedVolume,
        },
        operation: 'inpatient.fluid-io.record',
      },
      { onSuccess: () => onOpenChange(false) },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{t('记录 24h 出入量', 'Record fluid intake / output')}</DialogTitle>
          <DialogDescription>
            {t('自动按上海自然日汇总入量、出量、尿量及净平衡。', 'Aggregates daily intake, output, urine, and net balance by Shanghai calendar day.')}
          </DialogDescription>
        </DialogHeader>
        <FieldSet disabled={write.blocked} className="py-2">
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <Field className="sm:col-span-2">
              <FieldLabel>{t('出入方向', 'Direction')}</FieldLabel>
              <ToggleGroup
                variant="outline"
                value={[direction]}
                onValueChange={(vals) => {
                  const first = vals[0]
                  if (first === 'intake' || first === 'output') handleDirectionChange(first)
                }}
              >
                <ToggleGroupItem value="intake">{t('入量 (Intake)', 'Intake')}</ToggleGroupItem>
                <ToggleGroupItem value="output">{t('出量 (Output)', 'Output')}</ToggleGroupItem>
              </ToggleGroup>
            </Field>
            <Field>
              <FieldLabel htmlFor="mon-fluid-cat">{t('分类', 'Category')}</FieldLabel>
              <WorkspaceSelect
                id="mon-fluid-cat"
                value={category}
                onValueChange={v => { if (v) setCategory(v) }}
                items={categories.map(c => ({ label: fluidCategoryLabel(c, locale), value: c }))}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="mon-fluid-vol">{t('容量 (mL)', 'Volume (mL)')}</FieldLabel>
              <Input id="mon-fluid-vol" type="number" min={1} max={20000} value={volume} onChange={e => setVolume(e.target.value)} />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mon-fluid-time">{t('记录日期与时间（可补录）', 'Recorded time (backdatable)')}</FieldLabel>
              <MonitoringDateTimePicker
                id="mon-fluid-time"
                invalid={!timeValid}
                locale={locale}
                maxDate={maxDate}
                minDate={minDate}
                value={recordedAtLocal}
                onChange={(nextVal) => {
                  setRecordedAtLocal(nextVal)
                  const inferred = inferShiftFromDatetimeLocal(nextVal)
                  if (inferred) setShiftCode(inferred)
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="mon-fluid-shift">{t('班次', 'Shift')}</FieldLabel>
              <WorkspaceSelect
                id="mon-fluid-shift"
                value={shiftCode}
                onValueChange={v => { if (v) setShiftCode(v) }}
                items={(['day', 'evening', 'night'] as const).map(v => ({ label: shiftLabel(v, locale), value: v }))}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="mon-fluid-note">{t('备注（选填）', 'Note (optional)')}</FieldLabel>
              <Input
                id="mon-fluid-note"
                placeholder={t('如：造影后水化、色淡黄', 'e.g., post-CAG hydration, clear urine')}
                value={note}
                onChange={e => setNote(e.target.value)}
              />
            </Field>
          </FieldGroup>
        </FieldSet>
        <OrderComposerFooter hint={t('正整数毫升数（1–20000 mL）', 'Positive integer in mL (1–20,000)')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{t('取消', 'Cancel')}</DialogClose>
          <Button agentResponsibility data-agent-confirm={t('保存出入量', 'Save fluid I/O')} type="button" disabled={write.blocked || !valid} onClick={submit}>
            {t('保存出入量', 'Save fluid I/O')}
          </Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}

export function RecordGlucoseDialog({
  bundle,
  defaultRecordedAt,
  locale,
  onOpenChange,
  open,
  write,
}: {
  bundle: InpatientMonitoringBundle
  defaultRecordedAt?: string | undefined
  locale: WorkspaceLocale
  onOpenChange: (open: boolean) => void
  open: boolean
  write: Write
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const referenceIso = defaultRecordedAt ?? bundle.summary.latestVital?.recordedAt ?? `${bundle.summary.todayBusinessDay}T12:00:00+08:00`
  const defaultLocal = toShanghaiDatetimeLocal(referenceIso)
  const { maxDate, minDate } = shanghaiDateBounds(defaultRecordedAt)

  const [slot, setSlot] = useState<InpatientGlucoseSlot>('fasting')
  const [value, setValue] = useState('')
  const [recordedAtLocal, setRecordedAtLocal] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!open) return
    setSlot('fasting')
    setValue('6.5')
    setRecordedAtLocal(defaultLocal)
    setNote('')
  }, [defaultLocal, open])

  const parsedRecordedIso = recordedAtLocal && recordedAtLocal !== defaultLocal
    ? fromShanghaiDatetimeLocal(recordedAtLocal)
    : undefined
  const timeValid = recordedAtLocal.length === 0
    || (fromShanghaiDatetimeLocal(recordedAtLocal) !== undefined
      && isRecordedAtWithinWindow(fromShanghaiDatetimeLocal(recordedAtLocal), defaultRecordedAt))

  const parsedVal = parseFiniteNumber(value)
  const valid = parsedVal !== undefined && parsedVal >= 0.6 && parsedVal <= 40 && timeValid
  const previewFlag = valid && parsedVal !== undefined ? classifyInpatientGlucose(parsedVal, slot) : null

  const submit = () => {
    if (!valid || parsedVal === undefined) return
    const trimmedNote = note.trim()
    write.mutation.mutate(
      {
        input: {
          admissionId: bundle.admissionId,
          encounterVersion: bundle.encounterVersion,
          ...(trimmedNote.length === 0 ? {} : { note: trimmedNote }),
          ...(parsedRecordedIso === undefined ? {} : { recordedAt: parsedRecordedIso }),
          slot,
          valueMmolL: parsedVal,
        },
        operation: 'inpatient.glucose.record',
      },
      { onSuccess: () => onOpenChange(false) },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>{t('记录床旁指尖血糖 (POCT)', 'Record bedside glucose (POCT)')}</DialogTitle>
          <DialogDescription>
            {t('支持 8 时段血糖监测并自动标示低/高血糖预警。', 'Supports 8 time slots with deterministic hypoglycemia and hyperglycemia flags.')}
          </DialogDescription>
        </DialogHeader>
        <FieldSet disabled={write.blocked} className="py-2">
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="mon-glu-slot">{t('监测时段', 'Time slot')}</FieldLabel>
              <WorkspaceSelect
                id="mon-glu-slot"
                value={slot}
                onValueChange={v => { if (v) setSlot(v) }}
                items={([
                  'fasting',
                  'post-breakfast',
                  'pre-lunch',
                  'post-lunch',
                  'pre-dinner',
                  'post-dinner',
                  'bedtime',
                  'random',
                ] as const).map(s => ({ label: glucoseSlotLabel(s, locale), value: s }))}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="mon-glu-val">{t('血糖值 (mmol/L)', 'Value (mmol/L)')}</FieldLabel>
              <Input id="mon-glu-val" type="number" step="0.1" min={0.6} max={40} value={value} onChange={e => setValue(e.target.value)} />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mon-glu-time">{t('测量日期与时间（可补录）', 'Measured time (backdatable)')}</FieldLabel>
              <MonitoringDateTimePicker
                id="mon-glu-time"
                invalid={!timeValid}
                locale={locale}
                maxDate={maxDate}
                minDate={minDate}
                value={recordedAtLocal}
                onChange={setRecordedAtLocal}
              />
            </Field>
            {previewFlag ? (
              <div className="sm:col-span-2 flex items-center justify-between rounded-md border bg-muted/25 px-3 py-1.5 text-xs">
                <span className="text-muted-foreground">{t('阈值判定预览', 'Threshold preview')}</span>
                <Badge variant="outline" className={glucoseFlagClass(previewFlag)}>
                  {glucoseFlagLabel(previewFlag, locale)}
                </Badge>
              </div>
            ) : null}
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mon-glu-note">{t('备注（选填）', 'Note (optional)')}</FieldLabel>
              <Input
                id="mon-glu-note"
                placeholder={t('如：无出汗心悸等低血糖症状', 'e.g., asymptomatic, post-meal check')}
                value={note}
                onChange={e => setNote(e.target.value)}
              />
            </Field>
          </FieldGroup>
        </FieldSet>
        <OrderComposerFooter hint={t('有效范围 0.6–40.0 mmol/L', 'Valid range: 0.6–40.0 mmol/L')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{t('取消', 'Cancel')}</DialogClose>
          <Button agentResponsibility data-agent-confirm={t('保存血糖记录', 'Save glucose')} type="button" disabled={write.blocked || !valid} onClick={submit}>
            {t('保存血糖记录', 'Save glucose')}
          </Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}

export function RecordDailyCareDialog({
  bundle,
  defaultRecordedAt,
  isDoctor,
  locale,
  onOpenChange,
  open,
  write,
}: {
  bundle: InpatientMonitoringBundle
  defaultRecordedAt?: string | undefined
  isDoctor: boolean
  locale: WorkspaceLocale
  onOpenChange: (open: boolean) => void
  open: boolean
  write: Write
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const referenceIso = defaultRecordedAt ?? bundle.summary.latestVital?.recordedAt ?? `${bundle.summary.todayBusinessDay}T12:00:00+08:00`
  const defaultLocal = toShanghaiDatetimeLocal(referenceIso)
  const { maxDate, minDate } = shanghaiDateBounds(defaultRecordedAt)

  const [entryKind, setEntryKind] = useState<InpatientCareEntryKind>(isDoctor ? 'doctor-round' : 'shift-handover')
  const [recordedAtLocal, setRecordedAtLocal] = useState('')
  const [shiftCode, setShiftCode] = useState<InpatientShiftCode>('day')
  const [nursingLevel, setNursingLevel] = useState<InpatientNursingLevel>('level-1')
  const [dietStatus, setDietStatus] = useState<InpatientDietStatus>('low-salt-low-fat')
  const [activityLevel, setActivityLevel] = useState<InpatientActivityLevel>('bed-rest-with-bathroom')
  const [skinStatus, setSkinStatus] = useState<InpatientSkinStatus>('intact')
  const [sleepSummary, setSleepSummary] = useState('')
  const [bowelBladderSummary, setBowelBladderSummary] = useState('')
  const [cathetersText, setCathetersText] = useState('')
  const [includePuncture, setIncludePuncture] = useState(false)
  const [siteLabel, setSiteLabel] = useState('')
  const [dressingIntact, setDressingIntact] = useState(true)
  const [bleedingOrHematoma, setBleedingOrHematoma] = useState<InpatientPunctureSiteStatus['bleedingOrHematoma']>('none')
  const [distalPulse, setDistalPulse] = useState<InpatientPunctureSiteStatus['distalPulse']>('normal')
  const [limbTemperatureColor, setLimbTemperatureColor] = useState<InpatientPunctureSiteStatus['limbTemperatureColor']>('warm-normal')
  const [compressionBandNote, setCompressionBandNote] = useState('')
  const [symptomStatus, setSymptomStatus] = useState('')
  const [sbarSummary, setSbarSummary] = useState('')
  const [escalateToDoctor, setEscalateToDoctor] = useState(false)

  useEffect(() => {
    if (!open) return
    const summary = bundle.summary
    const latestCare = summary.latestCareEntry
    setEntryKind(isDoctor ? 'doctor-round' : 'shift-handover')
    setRecordedAtLocal(defaultLocal)
    setShiftCode(inferShiftFromDatetimeLocal(defaultLocal) ?? 'day')
    setNursingLevel(summary.currentNursingLevel ?? 'level-1')
    setDietStatus(summary.currentDietStatus ?? 'low-salt-low-fat')
    setActivityLevel(summary.currentActivityLevel ?? 'bed-rest-with-bathroom')
    setSkinStatus(summary.currentSkinStatus ?? 'intact')
    setSleepSummary(latestCare?.sleepSummary ?? '')
    setBowelBladderSummary(latestCare?.bowelBladderSummary ?? '')
    setCathetersText((latestCare?.cathetersAndLines ?? []).join('、'))
    if (summary.currentPunctureSite) {
      setIncludePuncture(true)
      setSiteLabel(summary.currentPunctureSite.siteLabel)
      setDressingIntact(summary.currentPunctureSite.dressingIntact)
      setBleedingOrHematoma(summary.currentPunctureSite.bleedingOrHematoma)
      setDistalPulse(summary.currentPunctureSite.distalPulse)
      setLimbTemperatureColor(summary.currentPunctureSite.limbTemperatureColor)
      setCompressionBandNote(summary.currentPunctureSite.compressionBandNote ?? '')
    } else {
      setIncludePuncture(false)
      setSiteLabel('')
      setDressingIntact(true)
      setBleedingOrHematoma('none')
      setDistalPulse('normal')
      setLimbTemperatureColor('warm-normal')
      setCompressionBandNote('')
    }
    setSymptomStatus('')
    setSbarSummary('')
    setEscalateToDoctor(false)
  }, [bundle.summary, defaultLocal, isDoctor, open])

  const parsedRecordedIso = recordedAtLocal && recordedAtLocal !== defaultLocal
    ? fromShanghaiDatetimeLocal(recordedAtLocal)
    : undefined
  const timeValid = recordedAtLocal.length === 0
    || (fromShanghaiDatetimeLocal(recordedAtLocal) !== undefined
      && isRecordedAtWithinWindow(fromShanghaiDatetimeLocal(recordedAtLocal), defaultRecordedAt))

  const trimmedSbar = sbarSummary.trim()
  const punctureValid = !includePuncture || siteLabel.trim().length > 0
  const valid = trimmedSbar.length > 0 && punctureValid && timeValid

  const submit = () => {
    if (!valid) return
    const catheters = cathetersText
      .split(/[、,，\n]+/)
      .map(item => item.trim())
      .filter(Boolean)
      .slice(0, 12)
    const trimmedSleep = sleepSummary.trim()
    const trimmedBowel = bowelBladderSummary.trim()
    const trimmedSymptom = symptomStatus.trim()
    const trimmedBand = compressionBandNote.trim()

    write.mutation.mutate(
      {
        input: {
          activityLevel,
          admissionId: bundle.admissionId,
          ...(trimmedBowel.length === 0 ? {} : { bowelBladderSummary: trimmedBowel }),
          cathetersAndLines: catheters,
          dietStatus,
          encounterVersion: bundle.encounterVersion,
          entryKind,
          escalateToDoctor: isDoctor ? false : escalateToDoctor,
          nursingLevel,
          ...(includePuncture
            ? {
                punctureSite: {
                  bleedingOrHematoma,
                  ...(trimmedBand.length === 0 ? {} : { compressionBandNote: trimmedBand }),
                  distalPulse,
                  dressingIntact,
                  limbTemperatureColor,
                  siteLabel: siteLabel.trim(),
                },
              }
            : {}),
          ...(parsedRecordedIso === undefined ? {} : { recordedAt: parsedRecordedIso }),
          sbarSummary: trimmedSbar,
          shiftCode,
          skinStatus,
          ...(trimmedSleep.length === 0 ? {} : { sleepSummary: trimmedSleep }),
          ...(trimmedSymptom.length === 0 ? {} : { symptomStatus: trimmedSymptom }),
        },
        operation: 'inpatient.daily-care.record',
      },
      { onSuccess: () => onOpenChange(false) },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[680px]">
        <DialogHeader>
          <DialogTitle>
            {isDoctor ? t('记录医生查房与照料观察', 'Record physician round & care note') : t('记录每日护理照料与 SBAR 交班', 'Record daily care & SBAR handover')}
          </DialogTitle>
          <DialogDescription>
            {isDoctor
              ? t('记录查房巡视评估与照料调整，保存后同步消解待关注护理提醒。', 'Records bedside round assessment and clears pending nursing escalation reminders.')
              : t('更新护理级别、饮食、活动、皮肤、穿刺/伤口部位及班次 SBAR 交班摘要。', 'Updates nursing level, diet, activity, skin, puncture site, and SBAR handover summary.')}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[70vh] overflow-y-auto px-1 py-2">
          <FieldSet disabled={write.blocked}>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="mon-care-kind">{t('记录类型', 'Entry type')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-care-kind"
                  value={entryKind}
                  onValueChange={v => { if (v) setEntryKind(v) }}
                  items={(isDoctor
                    ? (['doctor-round', 'daily-care'] as const)
                    : (['shift-handover', 'daily-care', 'escalation'] as const)
                  ).map(k => ({ label: careEntryKindLabel(k, locale), value: k }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-shift">{t('班次', 'Shift')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-care-shift"
                  value={shiftCode}
                  onValueChange={v => { if (v) setShiftCode(v) }}
                  items={(['day', 'evening', 'night'] as const).map(v => ({ label: shiftLabel(v, locale), value: v }))}
                />
              </Field>
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="mon-care-time">{t('记录日期与时间（可补录 30 天内班次）', 'Recorded date & time (backdatable 30d)')}</FieldLabel>
                <MonitoringDateTimePicker
                  id="mon-care-time"
                  invalid={!timeValid}
                  locale={locale}
                  maxDate={maxDate}
                  minDate={minDate}
                  value={recordedAtLocal}
                  onChange={(nextVal) => {
                    setRecordedAtLocal(nextVal)
                    const inferred = inferShiftFromDatetimeLocal(nextVal)
                    if (inferred) setShiftCode(inferred)
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-level">{t('护理级别', 'Nursing level')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-care-level"
                  value={nursingLevel}
                  onValueChange={v => { if (v) setNursingLevel(v) }}
                  items={(['special', 'level-1', 'level-2', 'level-3'] as const).map(v => ({
                    label: nursingLevelLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-diet">{t('饮食情况', 'Diet')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-care-diet"
                  value={dietStatus}
                  onValueChange={v => { if (v) setDietStatus(v) }}
                  items={(['normal', 'low-salt-low-fat', 'diabetic', 'liquid', 'semi-liquid', 'npo'] as const).map(v => ({
                    label: dietStatusLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-activity">{t('活动能力', 'Activity')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-care-activity"
                  value={activityLevel}
                  onValueChange={v => { if (v) setActivityLevel(v) }}
                  items={(['strict-bed-rest', 'bed-rest-with-bathroom', 'assisted-ambulation', 'independent'] as const).map(v => ({
                    label: activityLevelLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-skin">{t('皮肤状态', 'Skin status')}</FieldLabel>
                <WorkspaceSelect
                  id="mon-care-skin"
                  value={skinStatus}
                  onValueChange={v => { if (v) setSkinStatus(v) }}
                  items={(['intact', 'pressure-risk', 'impaired'] as const).map(v => ({
                    label: skinStatusLabel(v, locale),
                    value: v,
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-sleep">{t('睡眠与精神', 'Sleep & mood')}</FieldLabel>
                <Input id="mon-care-sleep" value={sleepSummary} onChange={e => setSleepSummary(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="mon-care-bowel">{t('二便情况', 'Bowel & bladder')}</FieldLabel>
                <Input id="mon-care-bowel" value={bowelBladderSummary} onChange={e => setBowelBladderSummary(e.target.value)} />
              </Field>
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="mon-care-lines">{t('在位管路与监护（顿号或逗号分隔）', 'Lines & monitoring (comma-separated)')}</FieldLabel>
                <Input id="mon-care-lines" value={cathetersText} onChange={e => setCathetersText(e.target.value)} />
              </Field>

              {/* Optional vascular puncture / wound site section */}
              <div className="sm:col-span-2 rounded-lg border bg-muted/20 p-3 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">{t('记录血管穿刺 / 伤口部位观察', 'Include puncture / access site check')}</span>
                  <Switch
                    aria-label={t('启用穿刺部位观察', 'Toggle puncture site check')}
                    checked={includePuncture}
                    onCheckedChange={setIncludePuncture}
                  />
                </div>
                {includePuncture ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="mon-punc-site">{t('穿刺 / 伤口部位', 'Site label')}</FieldLabel>
                      <Input
                        id="mon-punc-site"
                        placeholder={t('如：右桡动脉穿刺处', 'e.g., Right radial access site')}
                        value={siteLabel}
                        onChange={e => setSiteLabel(e.target.value)}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="mon-punc-bleed">{t('渗血 / 血肿', 'Bleeding / hematoma')}</FieldLabel>
                      <WorkspaceSelect
                        id="mon-punc-bleed"
                        value={bleedingOrHematoma}
                        onValueChange={v => { if (v) setBleedingOrHematoma(v) }}
                        items={(['none', 'oozing', 'hematoma'] as const).map(v => ({
                          label: punctureBleedingLabel(v, locale),
                          value: v,
                        }))}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="mon-punc-pulse">{t('远端动脉搏动', 'Distal pulse')}</FieldLabel>
                      <WorkspaceSelect
                        id="mon-punc-pulse"
                        value={distalPulse}
                        onValueChange={v => { if (v) setDistalPulse(v) }}
                        items={(['normal', 'weakened', 'absent'] as const).map(v => ({
                          label: puncturePulseLabel(v, locale),
                          value: v,
                        }))}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="mon-punc-limb">{t('肢端皮温皮色', 'Limb temp & color')}</FieldLabel>
                      <WorkspaceSelect
                        id="mon-punc-limb"
                        value={limbTemperatureColor}
                        onValueChange={v => { if (v) setLimbTemperatureColor(v) }}
                        items={(['warm-normal', 'cool-pale', 'swollen-cyanotic'] as const).map(v => ({
                          label: punctureLimbLabel(v, locale),
                          value: v,
                        }))}
                      />
                    </Field>
                    <div className="flex items-center justify-between gap-2 rounded-md border bg-background px-3 py-2 text-sm">
                      <span>{t('敷料干燥完整', 'Dressing dry & intact')}</span>
                      <Switch
                        aria-label={t('敷料干燥完整', 'Dressing dry and intact')}
                        checked={dressingIntact}
                        onCheckedChange={setDressingIntact}
                      />
                    </div>
                    <Field>
                      <FieldLabel htmlFor="mon-punc-band">{t('压迫止血器 / 减压备注', 'Compression note')}</FieldLabel>
                      <Input
                        id="mon-punc-band"
                        placeholder={t('如：按时放气 2 mL', 'e.g., deflated 2 mL on schedule')}
                        value={compressionBandNote}
                        onChange={e => setCompressionBandNote(e.target.value)}
                      />
                    </Field>
                  </div>
                ) : null}
              </div>

              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="mon-care-symptom">{t('主诉与症状变化（选填）', 'Symptoms & complaints (optional)')}</FieldLabel>
                <Input
                  id="mon-care-symptom"
                  placeholder={t('如：无胸痛气促，穿刺处轻度胀感', 'e.g., no chest pain or dyspnea')}
                  value={symptomStatus}
                  onChange={e => setSymptomStatus(e.target.value)}
                />
              </Field>

              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="mon-care-sbar">{t('查房 / SBAR 交班摘要（必填）', 'Rounding / SBAR handover summary (required)')}</FieldLabel>
                <Textarea
                  id="mon-care-sbar"
                  rows={3}
                  placeholder={t('S 现状 / B 背景 / A 评估 / R 建议...', 'S: Situation / B: Background / A: Assessment / R: Recommendation...')}
                  value={sbarSummary}
                  onChange={e => setSbarSummary(e.target.value)}
                />
              </Field>

              {!isDoctor ? (
                <div className="sm:col-span-2 flex items-center justify-between rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
                  <span>{t('提请管床医生重点关注（在医生端显示待处理提醒）', 'Escalate to attending doctor (shows alert badge on doctor view)')}</span>
                  <Switch
                    aria-label={t('提请管床医生关注', 'Escalate to doctor')}
                    checked={escalateToDoctor}
                    onCheckedChange={setEscalateToDoctor}
                  />
                </div>
              ) : null}
            </FieldGroup>
          </FieldSet>
        </div>
        <OrderComposerFooter hint={valid ? t('提交后立即更新患者头部照料锚点与交班时间线', 'Updates header care strip and handover timeline immediately') : t('请填写查房/交班摘要（开启穿刺观察时须填写部位）', 'Please provide a summary (and site label if puncture check is enabled)')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{t('取消', 'Cancel')}</DialogClose>
          <Button agentResponsibility data-agent-confirm={isDoctor ? t('保存查房记录', 'Save round note') : t('保存照料与交班', 'Save care & handover')} type="button" disabled={write.blocked || !valid} onClick={submit}>
            {isDoctor ? t('保存查房记录', 'Save round note') : t('保存照料与交班', 'Save care & handover')}
          </Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}
