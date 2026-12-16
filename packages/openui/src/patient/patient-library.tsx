import {
  CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
  createClinMeshOpenUiContainerSchemas,
  createClinMeshOpenUiLeafSchemas,
  createClinMeshOpenUiPatientLeafSchemas,
  type OpenUiCalloutTone,
  type OpenUiGap,
  type OpenUiLibraryVersion,
  type OpenUiTone,
} from '@clinmesh/contracts/openui'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Progress } from '@clinmesh/ui/components/progress'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  action,
  createLibrary,
  defineComponent,
  reactive,
  tagSchemaId,
  type Library,
} from '@openuidev/react-lang'
import { AlertTriangleIcon, CheckCircle2Icon, CheckIcon, CircleAlertIcon, InfoIcon } from 'lucide-react'
import { useState } from 'react'
import { z } from 'zod'
import { PatientBodyAtlas } from './body-atlas.tsx'
import { usePrevisitHidePrompt, usePrevisitIntakeAction } from './intake-context.ts'

// Ensure strict CSP compatibility when patient-h5 lazy-loads OpenUI without 'unsafe-eval'.
z.config({ jitless: true })

const GAP_CLASSES: Readonly<Record<OpenUiGap, string>> = {
  xs: 'gap-1.5',
  sm: 'gap-2',
  md: 'gap-3',
  lg: 'gap-4',
}

const TEXT_TONE_CLASSES: Readonly<Record<OpenUiTone, string>> = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  info: 'text-info',
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
}

const BADGE_TONE_MAP: Readonly<Record<OpenUiTone, { variant: 'default' | 'secondary' | 'destructive' | 'outline'; className?: string }>> = {
  default: { variant: 'secondary' },
  muted: { variant: 'outline', className: 'text-muted-foreground' },
  info: { variant: 'outline', className: 'border-info/40 bg-info/10 text-info' },
  success: { variant: 'outline', className: 'border-success/40 bg-success/10 text-success' },
  warning: { variant: 'outline', className: 'border-warning/40 bg-warning/10 text-warning' },
  destructive: { variant: 'destructive' },
}

const CALLOUT_TONE_CLASSES: Readonly<Record<OpenUiCalloutTone, string>> = {
  info: 'border-info/30 bg-info/10 text-foreground',
  success: 'border-success/30 bg-success/10 text-foreground',
  warning: 'border-warning/40 bg-warning/10 text-foreground',
  destructive: 'border-destructive/40 bg-destructive/10 text-destructive',
}

function CalloutToneIcon({ tone }: { tone: OpenUiCalloutTone }): React.JSX.Element {
  switch (tone) {
    case 'success':
      return <CheckCircle2Icon aria-hidden="true" className="size-4 text-success" />
    case 'warning':
      return <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
    case 'destructive':
      return <CircleAlertIcon aria-hidden="true" className="size-4 text-destructive" />
    default:
      return <InfoIcon aria-hidden="true" className="size-4 text-info" />
  }
}

function buildPatientOpenUiLibrary(version: OpenUiLibraryVersion): Library {
  const reactiveHelper = <T extends z.ZodType>(schema: T): T => reactive(schema) as unknown as T
  const leafSchemas = createClinMeshOpenUiLeafSchemas({
    markReactive: reactiveHelper,
    actionSchema: action(),
    version,
  })
  const patientLeafSchemas = createClinMeshOpenUiPatientLeafSchemas()
  const childNodeSchema = z.any()
  tagSchemaId(childNodeSchema, 'Component')
  const containerSchemas = createClinMeshOpenUiContainerSchemas({
    childRef: childNodeSchema,
    markReactive: reactiveHelper,
  })

  const ColComp = defineComponent({
    name: 'Col',
    props: containerSchemas.Col,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Col,
    component: ({ props, renderNode }) => (
      <div className={`flex min-w-0 flex-col ${GAP_CLASSES[props.gap ?? 'md']}`} data-cm-openui-node="Col">
        {renderNode(props.children)}
      </div>
    ),
  })

  const RowComp = defineComponent({
    name: 'Row',
    props: containerSchemas.Row,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Row,
    component: ({ props, renderNode }) => (
      <div
        className={`flex min-w-0 items-center ${props.wrap === false ? 'flex-nowrap' : 'flex-wrap'} ${GAP_CLASSES[props.gap ?? 'sm']}`}
        data-cm-openui-node="Row"
      >
        {renderNode(props.children)}
      </div>
    ),
  })

  const GridComp = defineComponent({
    name: 'Grid',
    props: containerSchemas.Grid,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Grid,
    component: ({ props, renderNode }) => {
      const cols = Math.min(2, Math.max(1, props.columns ?? 2))
      return (
        <div
          className={`grid min-w-0 ${cols === 1 ? 'grid-cols-1' : 'grid-cols-2'} ${GAP_CLASSES[props.gap ?? 'sm']}`}
          data-cm-openui-node="Grid"
        >
          {renderNode(props.children)}
        </div>
      )
    },
  })

  const CardComp = defineComponent({
    name: 'Card',
    props: containerSchemas.Card,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Card,
    component: ({ props, renderNode }) => (
      <Card className="min-w-0 border-border bg-card" data-cm-openui-node="Card" size="sm">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">{props.title}</CardTitle>
          {props.subtitle ? <CardDescription className="text-xs">{props.subtitle}</CardDescription> : null}
        </CardHeader>
        <CardContent className="space-y-2.5">{renderNode(props.children)}</CardContent>
      </Card>
    ),
  })

  const TitleComp = defineComponent({
    name: 'Title',
    props: leafSchemas.Title,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Title,
    component: ({ props }) => (
      <h3 className={props.size === 'lg' ? 'text-base font-semibold text-foreground' : 'text-sm font-semibold text-foreground'}>
        {props.text}
      </h3>
    ),
  })

  const TextComp = defineComponent({
    name: 'Text',
    props: leafSchemas.Text,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Text,
    component: ({ props }) => (
      <p className={`text-sm leading-relaxed whitespace-pre-wrap ${TEXT_TONE_CLASSES[props.tone ?? 'default']}`}>
        {props.text}
      </p>
    ),
  })

  const CaptionComp = defineComponent({
    name: 'Caption',
    props: leafSchemas.Caption,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Caption,
    component: ({ props }) => <p className="text-xs text-muted-foreground">{props.text}</p>,
  })

  const BadgeComp = defineComponent({
    name: 'Badge',
    props: leafSchemas.Badge,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Badge,
    component: ({ props }) => {
      const cfg = BADGE_TONE_MAP[props.tone ?? 'default']
      return <Badge className={cfg.className} variant={cfg.variant}>{props.label}</Badge>
    },
  })

  const DividerComp = defineComponent({
    name: 'Divider',
    props: leafSchemas.Divider,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Divider,
    component: ({ props }) => (
      props.label ? (
        <div className="flex items-center gap-2 py-0.5">
          <Separator className="flex-1" />
          <span className="text-xs text-muted-foreground">{props.label}</span>
          <Separator className="flex-1" />
        </div>
      ) : <Separator />
    ),
  })

  const CalloutComp = defineComponent({
    name: 'Callout',
    props: leafSchemas.Callout,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Callout,
    component: ({ props }) => {
      const tone = props.tone ?? 'info'
      return (
        <Alert className={CALLOUT_TONE_CLASSES[tone]} data-cm-openui-node="Callout">
          <CalloutToneIcon tone={tone} />
          <AlertTitle className="text-xs font-semibold">{props.title}</AlertTitle>
          <AlertDescription className="text-xs leading-relaxed">{props.body}</AlertDescription>
        </Alert>
      )
    },
  })

  const ProgressComp = defineComponent({
    name: 'Progress',
    props: leafSchemas.Progress,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.Progress,
    component: ({ props }) => {
      const max = typeof props.max === 'number' && props.max > 0 ? props.max : 100
      const pct = Math.min(100, Math.max(0, Math.round((props.value / max) * 100)))
      return (
        <div className="space-y-1" data-cm-openui-node="Progress">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">{props.label}</span>
            <span className="text-muted-foreground tabular-nums">{props.displayValue ?? `${pct}%`}</span>
          </div>
          <Progress value={pct} />
          {props.helperText ? <div className="text-[11px] text-muted-foreground">{props.helperText}</div> : null}
        </div>
      )
    },
  })

  const KeyValueComp = defineComponent({
    name: 'KeyValue',
    props: leafSchemas.KeyValue,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.KeyValue,
    component: ({ props }) => {
      const items = props.items.slice(0, OPENUI_BUDGETS.maxKeyValueItems)
      return (
        <dl className="grid grid-cols-1 gap-1.5 rounded-lg border border-border bg-muted/20 p-2.5 text-xs" data-cm-openui-node="KeyValue">
          {items.map((item, idx) => (
            <div className="flex items-baseline justify-between gap-2" key={`${item.label}-${idx}`}>
              <dt className="text-muted-foreground">{item.label}</dt>
              <dd className="font-medium text-foreground">
                {item.value === null || item.value === undefined ? '暂无记录' : `${String(item.value)}${item.unit ? ` ${item.unit}` : ''}`}
              </dd>
            </div>
          ))}
        </dl>
      )
    },
  })

  const ListComp = defineComponent({
    name: 'List',
    props: leafSchemas.List,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.List,
    component: ({ props }) => {
      const items = props.items.slice(0, OPENUI_BUDGETS.maxListItems)
      if (items.length === 0) {
        return <p className="text-xs text-muted-foreground">{props.emptyText ?? '暂无条目'}</p>
      }
      return (
        <ul className="space-y-1.5 text-xs" data-cm-openui-node="List">
          {items.map((item, idx) => (
            <li className="rounded-lg border border-border bg-card px-2.5 py-2" key={`${item.title}-${idx}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">{item.title}</span>
                {item.badge ? <Badge variant="secondary">{item.badge}</Badge> : null}
              </div>
              {item.subtitle ? <p className="mt-0.5 text-muted-foreground">{item.subtitle}</p> : null}
            </li>
          ))}
        </ul>
      )
    },
  })

  const BodyAtlasComp = defineComponent({
    name: 'BodyAtlas',
    props: patientLeafSchemas.BodyAtlas,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.BodyAtlas,
    component: ({ props }) => (
      <PatientBodyAtlas
        allowMultiple={props.allowMultiple}
        mode={props.mode}
        noRadiationLabel={props.noRadiationLabel}
        prompt={props.prompt}
        selectedRegions={props.selectedRegions}
        submitLabel={props.submitLabel}
      />
    ),
  })

  const ChoiceCardsComp = defineComponent({
    name: 'ChoiceCards',
    props: patientLeafSchemas.ChoiceCards,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ChoiceCards,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      const hidePrompt = usePrevisitHidePrompt()
      const [selectedIds, setSelectedIds] = useState<string[]>([])
      const isExclusiveOption = (option: { id: string; label: string }) => (
        ['none', 'unsure', 'unchecked', 'no-other'].includes(option.id)
        || /^(?:以上都没有|都没有|没有其他|无明显伴随|记不清|不清楚|没查过)$/.test(option.label.trim())
      )
      const isExclusiveId = (optionId: string) => {
        const match = props.options.find(item => item.id === optionId)
        return match ? isExclusiveOption(match) : ['none', 'unsure', 'unchecked'].includes(optionId)
      }
      const compactTwoCol = props.options.length >= 4
        && props.options.every(option => !option.description && option.label.length <= 10)
      const toggle = (id: string) => {
        if (!props.multiple) {
          const picked = props.options.find(item => item.id === id)
          if (!picked) return
          setSelectedIds([id])
          onAction?.({ kind: 'choice', optionIds: [picked.id], labels: [picked.label] })
          return
        }
        setSelectedIds(prev => {
          if (prev.includes(id)) return prev.filter(item => item !== id)
          if (isExclusiveId(id)) return [id]
          return [...prev.filter(item => !isExclusiveId(item)), id]
        })
      }
      const submitMulti = () => {
        const picked = props.options.filter(item => selectedIds.includes(item.id))
        if (picked.length === 0) return
        onAction?.({
          kind: 'choice',
          optionIds: picked.map(item => item.id),
          labels: picked.map(item => item.label),
        })
      }
      return (
        <div
          aria-label={props.prompt}
          className="space-y-2.5 rounded-xl border border-border bg-card p-3.5"
          data-cm-openui-node="ChoiceCards"
        >
          {!hidePrompt ? <div className="text-sm font-semibold text-foreground">{props.prompt}</div> : null}
          {props.multiple ? (
            <div className="text-xs text-muted-foreground">可多选，也可在下方直接文字说明</div>
          ) : null}
          <div className={`grid gap-2 ${compactTwoCol ? 'grid-cols-2' : 'grid-cols-1 sm:grid-cols-2'}`}>
            {props.options.map(option => {
              const isSelected = selectedIds.includes(option.id)
              return (
                <button
                  aria-pressed={isSelected}
                  className={`flex min-h-11 flex-col items-start justify-center rounded-lg border px-3 py-2 text-left transition-colors ${
                    isSelected
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border bg-background text-foreground hover:bg-muted/50'
                  }`}
                  key={option.id}
                  onClick={() => toggle(option.id)}
                  type="button"
                >
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    {isSelected ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
                    <span>{option.label}</span>
                  </span>
                  {option.description ? (
                    <span className="mt-0.5 text-xs text-muted-foreground">{option.description}</span>
                  ) : null}
                </button>
              )
            })}
          </div>
          {props.multiple ? (
            <div className="flex justify-end pt-1">
              <Button disabled={selectedIds.length === 0 || !onAction} onClick={submitMulti} size="sm" type="button">
                {props.submitLabel ?? '确认选择'}
              </Button>
            </div>
          ) : null}
        </div>
      )
    },
  })

  const TimelinePillsComp = defineComponent({
    name: 'TimelinePills',
    props: patientLeafSchemas.TimelinePills,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.TimelinePills,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      const hidePrompt = usePrevisitHidePrompt()
      const [activeId, setActiveId] = useState<string>('')
      return (
        <div
          aria-label={props.prompt}
          className="space-y-2.5 rounded-xl border border-border bg-card p-3.5"
          data-cm-openui-node="TimelinePills"
        >
          {!hidePrompt ? <div className="text-sm font-semibold text-foreground">{props.prompt}</div> : null}
          <div className="flex flex-wrap gap-2">
            {props.options.map(option => {
              const isSelected = activeId === option.id
              return (
                <button
                  aria-pressed={isSelected}
                  className={`min-h-11 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    isSelected
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-background text-foreground hover:bg-muted'
                  }`}
                  key={option.id}
                  onClick={() => {
                    setActiveId(option.id)
                    onAction?.({ kind: 'timeline', optionId: option.id, label: option.label })
                  }}
                  type="button"
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        </div>
      )
    },
  })

  const ScaleSliderComp = defineComponent({
    name: 'ScaleSlider',
    props: patientLeafSchemas.ScaleSlider,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ScaleSlider,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      const hidePrompt = usePrevisitHidePrompt()
      const unit = props.unit ?? '分'
      const [selectedValue, setSelectedValue] = useState<number | null>(null)
      const sliderDisplayValue = selectedValue ?? props.min
      const showQuickTicks = Number.isInteger(props.min) && Number.isInteger(props.max) && props.max - props.min <= 10 && props.max > props.min
      const stepValue = (delta: number) => {
        setSelectedValue(prev => {
          const base = prev === null ? Math.round((props.min + props.max) / 2) : prev
          return Math.max(props.min, Math.min(props.max, base + delta))
        })
      }
      return (
        <div
          aria-label={props.prompt}
          className="space-y-2.5 rounded-xl border border-border bg-card p-3.5"
          data-cm-openui-node="ScaleSlider"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {hidePrompt ? '不适程度' : props.prompt}
            </span>
            <Badge className="tabular-nums" variant={selectedValue === null ? 'outline' : 'secondary'}>
              {selectedValue === null ? '未选择' : `${selectedValue}${unit}`}
            </Badge>
          </div>
          <div className="flex items-center gap-2">
            <Button
              aria-label="减少 1 分"
              className="size-9 shrink-0 px-0"
              disabled={selectedValue !== null && selectedValue <= props.min}
              onClick={() => stepValue(-1)}
              size="sm"
              type="button"
              variant="outline"
            >
              －
            </Button>
            <input
              aria-label={props.prompt}
              className="w-full accent-primary"
              max={props.max}
              min={props.min}
              onChange={event => setSelectedValue(Number(event.currentTarget.value))}
              type="range"
              value={sliderDisplayValue}
            />
            <Button
              aria-label="增加 1 分"
              className="size-9 shrink-0 px-0"
              disabled={selectedValue !== null && selectedValue >= props.max}
              onClick={() => stepValue(1)}
              size="sm"
              type="button"
              variant="outline"
            >
              ＋
            </Button>
          </div>
          {showQuickTicks ? (
            <div className="flex flex-wrap gap-1" role="group" aria-label={`${props.prompt}快捷分值`}>
              {Array.from({ length: props.max - props.min + 1 }, (_, index) => props.min + index).map(score => {
                const active = selectedValue === score
                return (
                  <button
                    aria-pressed={active}
                    className={`min-h-8 min-w-8 rounded-md border px-2 text-xs font-medium transition-colors ${
                      active
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-background text-foreground hover:bg-muted'
                    }`}
                    key={score}
                    onClick={() => setSelectedValue(score)}
                    type="button"
                  >
                    {score}
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{props.lowLabel ?? `${props.min}${unit}`}</span>
            <span>{props.highLabel ?? `${props.max}${unit}`}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {selectedValue === null ? '请拖动滑块或点选分值后再确认' : `已选择 ${selectedValue}${unit}`}
            </span>
            <Button
              disabled={selectedValue === null || !onAction}
              onClick={() => {
                if (selectedValue === null) return
                onAction?.({ kind: 'scale', value: selectedValue, unit })
              }}
              size="sm"
              type="button"
            >
              {selectedValue === null
                ? (props.submitLabel ?? '确认分值')
                : (props.submitLabel ?? `确认 ${selectedValue}${unit}`)}
            </Button>
          </div>
        </div>
      )
    },
  })

  const ConfirmCardComp = defineComponent({
    name: 'ConfirmCard',
    props: patientLeafSchemas.ConfirmCard,
    description: CLINMESH_OPENUI_PATIENT_COMPONENT_DESCRIPTIONS.ConfirmCard,
    component: ({ props }) => {
      const onAction = usePrevisitIntakeAction()
      return (
        <Card className="min-w-0 border-primary/30 bg-card" data-cm-openui-node="ConfirmCard" size="sm">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">{props.title}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm leading-relaxed whitespace-pre-wrap text-foreground">{props.summary}</p>
            <div className="flex items-center justify-end gap-2">
              <Button disabled={!onAction} onClick={() => onAction?.({ kind: 'edit' })} size="sm" type="button" variant="outline">
                {props.editLabel ?? '修改补充'}
              </Button>
              <Button disabled={!onAction} onClick={() => onAction?.({ kind: 'confirm' })} size="sm" type="button">
                {props.confirmLabel ?? '确认交给医生'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )
    },
  })

  return createLibrary({
    id: `${version}-patient`,
    root: 'Col',
    components: [
      ColComp,
      RowComp,
      GridComp,
      CardComp,
      TitleComp,
      TextComp,
      CaptionComp,
      BadgeComp,
      DividerComp,
      CalloutComp,
      ProgressComp,
      KeyValueComp,
      ListComp,
      BodyAtlasComp,
      ChoiceCardsComp,
      TimelinePillsComp,
      ScaleSliderComp,
      ConfirmCardComp,
    ],
  })
}

const patientLibraryCache = new Map<OpenUiLibraryVersion, Library>()

export function getPatientOpenUiLibrary(
  version: OpenUiLibraryVersion = OPENUI_LIBRARY_VERSION,
): Library {
  let cached = patientLibraryCache.get(version)
  if (cached === undefined) {
    cached = buildPatientOpenUiLibrary(version)
    patientLibraryCache.set(version, cached)
  }
  return cached
}
