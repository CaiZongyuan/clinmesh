import {
  CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
  createClinMeshOpenUiContainerSchemas,
  createClinMeshOpenUiLeafSchemas,
  type OpenUiCalloutTone,
  type OpenUiGap,
  type OpenUiTone,
} from '@clinmesh/contracts/openui'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Separator } from '@clinmesh/ui/components/separator'
import { Slider } from '@clinmesh/ui/components/slider'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import {
  action,
  createLibrary,
  defineComponent,
  reactive,
  tagSchemaId,
  useIsStreaming,
  useStateField,
  useTriggerAction,
  type Library,
} from '@openuidev/react-lang'
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  InfoIcon,
} from 'lucide-react'
import { useMemo } from 'react'
import { z } from 'zod'
import { OpenUiClinicalChart } from './openui-chart.tsx'
import { isSafeOpenUiActionPlan } from './openui-guard.ts'

const GAP_CLASS: Readonly<Record<OpenUiGap, string>> = {
  xs: 'gap-1.5',
  sm: 'gap-2.5',
  md: 'gap-3.5',
  lg: 'gap-4',
}

const TEXT_TONE_CLASS: Readonly<Record<OpenUiTone, string>> = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  info: 'text-info',
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
}

const BADGE_TONE_CONFIG: Readonly<Record<OpenUiTone, { variant: 'default' | 'secondary' | 'outline' | 'destructive'; className: string }>> = {
  default: { variant: 'secondary', className: '' },
  muted: { variant: 'outline', className: 'text-muted-foreground' },
  info: { variant: 'outline', className: 'border-info/40 bg-info/10 text-info' },
  success: { variant: 'outline', className: 'border-success/40 bg-success/10 text-success' },
  warning: { variant: 'outline', className: 'border-warning/40 bg-warning/10 text-warning' },
  destructive: { variant: 'destructive', className: '' },
}

const CALLOUT_STYLE: Readonly<Record<OpenUiCalloutTone, { alertVariant: 'default' | 'destructive'; className: string }>> = {
  info: { alertVariant: 'default', className: 'border-info/35 bg-info/10 text-foreground' },
  success: { alertVariant: 'default', className: 'border-success/35 bg-success/10 text-foreground' },
  warning: { alertVariant: 'default', className: 'border-warning/40 bg-warning/10 text-foreground' },
  destructive: { alertVariant: 'destructive', className: 'border-destructive/40 bg-destructive/10' },
}

const TIMELINE_DOT_CLASS: Readonly<Record<OpenUiTone, string>> = {
  default: 'border-primary bg-primary',
  muted: 'border-muted-foreground/50 bg-muted',
  info: 'border-info bg-info',
  success: 'border-success bg-success',
  warning: 'border-warning bg-warning',
  destructive: 'border-destructive bg-destructive',
}

const ABNORMAL_FLAG_HIGH_RE = /^(?:偏高|升高|高于上限|异常偏高|危急|危急高|高|↑|H|HH|High|Critical|Abnormal)$/i
const ABNORMAL_FLAG_LOW_RE = /^(?:偏低|降低|低于下限|异常偏低|低|↓|L|LL|Low)$/i
const ABNORMAL_FLAG_NORMAL_RE = /^(?:正常|未见异常|阴性|Normal|Ref|Within range)$/i

const ALLOWED_BUTTON_VARIANTS = new Set(['default', 'secondary', 'outline', 'ghost'])

function safeGapClass(gap: OpenUiGap | undefined): string {
  return (gap !== undefined && gap in GAP_CLASS ? GAP_CLASS[gap] : GAP_CLASS.md)
}

function safeTextToneClass(tone: OpenUiTone | undefined): string {
  return (tone !== undefined && tone in TEXT_TONE_CLASS ? TEXT_TONE_CLASS[tone] : TEXT_TONE_CLASS.default)
}

function safeBadgeToneConfig(tone: OpenUiTone | undefined) {
  return (tone !== undefined && tone in BADGE_TONE_CONFIG ? BADGE_TONE_CONFIG[tone] : BADGE_TONE_CONFIG.default)
}

function safeCalloutTone(tone: OpenUiCalloutTone | undefined): OpenUiCalloutTone {
  return (tone !== undefined && tone in CALLOUT_STYLE ? tone : 'info')
}

function safeTimelineDotClass(tone: OpenUiTone | undefined): string {
  return (tone !== undefined && tone in TIMELINE_DOT_CLASS ? TIMELINE_DOT_CLASS[tone] : TIMELINE_DOT_CLASS.info)
}

function renderCalloutIcon(tone: OpenUiCalloutTone): React.JSX.Element {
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

function renderTableCellValue(
  raw: unknown,
  numeric?: boolean,
): React.JSX.Element {
  if (raw === null || raw === undefined) {
    return <span className="text-muted-foreground italic">暂无记录</span>
  }
  if (typeof raw === 'boolean') {
    return <span>{raw ? '是' : '否'}</span>
  }
  if (typeof raw === 'number') {
    return (
      <span className="font-mono tabular-nums">
        {Number.isFinite(raw) ? raw : '暂无记录'}
      </span>
    )
  }
  if (typeof raw !== 'string') {
    return <span className="text-muted-foreground italic">暂无记录</span>
  }
  const text = raw.trim()
  if (text.length === 0) {
    return <span className="text-muted-foreground italic">暂无记录</span>
  }
  if (ABNORMAL_FLAG_HIGH_RE.test(text)) {
    return (
      <Badge className="h-5 px-1.5 text-[11px]" variant="destructive">
        {text}
      </Badge>
    )
  }
  if (ABNORMAL_FLAG_LOW_RE.test(text)) {
    return (
      <Badge className="h-5 border-warning/40 bg-warning/15 px-1.5 text-[11px] text-warning" variant="outline">
        {text}
      </Badge>
    )
  }
  if (ABNORMAL_FLAG_NORMAL_RE.test(text)) {
    return (
      <Badge className="h-5 border-success/35 bg-success/10 px-1.5 text-[11px] text-success" variant="outline">
        {text}
      </Badge>
    )
  }
  return <span className={numeric ? 'font-mono tabular-nums' : undefined}>{text}</span>
}

function buildClinMeshWebOpenUiLibrary(): Required<Library> {
  const leafSchemas = createClinMeshOpenUiLeafSchemas({
    markReactive: <T extends z.ZodType>(schema: T): T => reactive(schema) as unknown as T,
    actionSchema: action(),
  })
  const childNodeSchema = z.any()
  tagSchemaId(childNodeSchema, 'Component')
  const containerSchemas = createClinMeshOpenUiContainerSchemas(childNodeSchema)

  const Col = defineComponent({
    name: 'Col',
    props: containerSchemas.Col,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Col,
    component: ({ props, renderNode }) => {
      const gap = safeGapClass(props.gap)
      return (
        <div className={`@container flex min-w-0 flex-col ${gap}`} data-cm-openui-node="Col">
          {renderNode(props.children)}
        </div>
      )
    },
  })

  const Row = defineComponent({
    name: 'Row',
    props: containerSchemas.Row,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Row,
    component: ({ props, renderNode }) => {
      const gap = safeGapClass(props.gap ?? 'sm')
      const wrapClass = props.wrap === false ? 'flex-nowrap overflow-x-auto' : 'flex-wrap'
      return (
        <div className={`flex min-w-0 items-center ${wrapClass} ${gap}`} data-cm-openui-node="Row">
          {renderNode(props.children)}
        </div>
      )
    },
  })

  const Grid = defineComponent({
    name: 'Grid',
    props: containerSchemas.Grid,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Grid,
    component: ({ props, renderNode }) => {
      const cols = typeof props.columns === 'number' && Number.isFinite(props.columns) ? props.columns : 2
      const gap = safeGapClass(props.gap ?? 'sm')
      const colClass = cols <= 1
        ? 'grid-cols-1'
        : cols === 2
          ? 'grid-cols-1 @[24rem]:grid-cols-2'
          : cols === 3
            ? 'grid-cols-1 @[24rem]:grid-cols-2 @[38rem]:grid-cols-3'
            : 'grid-cols-1 @[24rem]:grid-cols-2 @[44rem]:grid-cols-4'
      return (
        <div className={`grid min-w-0 ${colClass} ${gap}`} data-cm-openui-node="Grid">
          {renderNode(props.children)}
        </div>
      )
    },
  })

  const CardComp = defineComponent({
    name: 'Card',
    props: containerSchemas.Card,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Card,
    component: ({ props, renderNode }) => (
      <Card className="min-w-0" data-cm-openui-node="Card" size="sm">
        <CardHeader className="pb-1">
          <CardTitle className="text-sm font-semibold">{props.title}</CardTitle>
          {props.subtitle ? (
            <CardDescription className="text-xs">{props.subtitle}</CardDescription>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-2.5">{renderNode(props.children)}</CardContent>
      </Card>
    ),
  })

  const Title = defineComponent({
    name: 'Title',
    props: leafSchemas.Title,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Title,
    component: ({ props }) => {
      const sizeClass = props.size === 'lg'
        ? 'text-base font-semibold'
        : props.size === 'sm'
          ? 'text-xs font-semibold'
          : 'text-sm font-semibold'
      return (
        <h3 className={`min-w-0 text-foreground ${sizeClass}`} data-cm-openui-node="Title">
          {props.text}
        </h3>
      )
    },
  })

  const Text = defineComponent({
    name: 'Text',
    props: leafSchemas.Text,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Text,
    component: ({ props }) => (
      <p
        className={`min-w-0 text-xs leading-relaxed break-words ${safeTextToneClass(props.tone)}`}
        data-cm-openui-node="Text"
      >
        {typeof props.text === 'string' ? props.text : String(props.text ?? '')}
      </p>
    ),
  })

  const Caption = defineComponent({
    name: 'Caption',
    props: leafSchemas.Caption,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Caption,
    component: ({ props }) => (
      <p className="min-w-0 text-[11px] leading-snug text-muted-foreground" data-cm-openui-node="Caption">
        {typeof props.text === 'string' ? props.text : String(props.text ?? '')}
      </p>
    ),
  })

  const BadgeComp = defineComponent({
    name: 'Badge',
    props: leafSchemas.Badge,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Badge,
    component: ({ props }) => {
      const cfg = safeBadgeToneConfig(props.tone)
      return (
        <Badge className={`text-[11px] ${cfg.className}`} data-cm-openui-node="Badge" variant={cfg.variant}>
          {typeof props.label === 'string' ? props.label : String(props.label ?? '')}
        </Badge>
      )
    },
  })

  const Divider = defineComponent({
    name: 'Divider',
    props: leafSchemas.Divider,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Divider,
    component: ({ props }) => {
      if (!props.label) {
        return <Separator className="my-0.5" data-cm-openui-node="Divider" />
      }
      return (
        <div className="flex items-center gap-2 py-0.5" data-cm-openui-node="Divider">
          <Separator className="flex-1" />
          <span className="shrink-0 text-[11px] text-muted-foreground">{props.label}</span>
          <Separator className="flex-1" />
        </div>
      )
    },
  })

  const Callout = defineComponent({
    name: 'Callout',
    props: leafSchemas.Callout,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Callout,
    component: ({ props }) => {
      const tone = safeCalloutTone(props.tone)
      const style = CALLOUT_STYLE[tone]
      return (
        <Alert className={`text-xs ${style.className}`} data-cm-openui-node="Callout" variant={style.alertVariant}>
          {renderCalloutIcon(tone)}
          <AlertTitle className="text-xs font-semibold">{typeof props.title === 'string' ? props.title : ''}</AlertTitle>
          <AlertDescription className="text-xs leading-relaxed text-foreground/85">
            {typeof props.body === 'string' ? props.body : ''}
          </AlertDescription>
        </Alert>
      )
    },
  })

  const Metric = defineComponent({
    name: 'Metric',
    props: leafSchemas.Metric,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Metric,
    component: ({ props }) => {
      const valueStr = typeof props.value === 'number'
        ? (Number.isFinite(props.value) ? String(props.value) : '暂无记录')
        : typeof props.value === 'string'
          ? props.value
          : '暂无记录'
      const badgeCfg = safeBadgeToneConfig(props.tone)
      return (
        <div
          className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-muted/25 px-3 py-2"
          data-cm-openui-node="Metric"
        >
          <span className="truncate text-[11px] font-medium text-muted-foreground">
            {typeof props.label === 'string' ? props.label : ''}
          </span>
          <div className="flex flex-wrap items-baseline gap-1.5">
            <span className={`font-mono text-base font-semibold tabular-nums ${safeTextToneClass(props.tone)}`}>
              {valueStr}
            </span>
            {props.unit ? (
              <span className="font-mono text-[11px] text-muted-foreground">{props.unit}</span>
            ) : null}
          </div>
          {props.delta ? (
            <div>
              <Badge className={`h-4 px-1.5 text-[10px] ${badgeCfg.className}`} variant={badgeCfg.variant}>
                {props.delta}
              </Badge>
            </div>
          ) : null}
        </div>
      )
    },
  })

  const Chart = defineComponent({
    name: 'Chart',
    props: leafSchemas.Chart,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Chart,
    component: ({ props }) => {
      const isStreaming = useIsStreaming()
      return (
        <OpenUiClinicalChart
          isStreaming={isStreaming}
          kind={props.kind}
          labels={props.labels}
          referenceHigh={props.referenceHigh}
          referenceLow={props.referenceLow}
          series={props.series}
          title={props.title}
          unit={props.unit}
        />
      )
    },
  })

  const TableComp = defineComponent({
    name: 'Table',
    props: leafSchemas.Table,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Table,
    component: ({ props }) => {
      const columns = Array.isArray(props.columns)
        ? props.columns
            .slice(0, OPENUI_BUDGETS.maxTableColumns)
            .filter(
              (col): col is { key: string; label: string; align?: 'left' | 'right' | 'center'; numeric?: boolean } =>
                typeof col === 'object' && col !== null && typeof col.key === 'string',
            )
        : []
      const rows = Array.isArray(props.rows)
        ? props.rows
            .slice(0, OPENUI_BUDGETS.maxTableRows)
            .filter(row => typeof row === 'object' && row !== null && !Array.isArray(row))
        : []

      return (
        <div className="overflow-hidden rounded-lg border border-border bg-card" data-cm-openui-node="Table">
          <Table className="text-xs">
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                {columns.map(col => (
                  <TableHead
                    className={
                      col.align === 'right' || col.numeric
                        ? 'h-8 px-2.5 text-right text-[11px] font-semibold'
                        : col.align === 'center'
                          ? 'h-8 px-2.5 text-center text-[11px] font-semibold'
                          : 'h-8 px-2.5 text-left text-[11px] font-semibold'
                    }
                    key={col.key}
                  >
                    {col.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell
                    className="py-5 text-center text-xs text-muted-foreground"
                    colSpan={Math.max(1, columns.length)}
                  >
                    {props.emptyText ?? '暂无符合条件的临床记录'}
                  </TableCell>
                </TableRow>
              ) : rows.map((row, rowIdx) => (
                <TableRow data-cm-openui-row={rowIdx} key={`row-${rowIdx}`}>
                  {columns.map(col => (
                    <TableCell
                      className={
                        col.align === 'right' || col.numeric
                          ? 'px-2.5 py-1.5 text-right whitespace-nowrap'
                          : col.align === 'center'
                            ? 'px-2.5 py-1.5 text-center whitespace-nowrap'
                            : 'px-2.5 py-1.5 text-left'
                      }
                      key={`${rowIdx}-${col.key}`}
                    >
                      {renderTableCellValue(row[col.key], col.numeric)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )
    },
  })

  const Timeline = defineComponent({
    name: 'Timeline',
    props: leafSchemas.Timeline,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Timeline,
    component: ({ props }) => {
      const items = Array.isArray(props.items)
        ? props.items
            .slice(0, OPENUI_BUDGETS.maxTimelineItems)
            .filter(item => typeof item === 'object' && item !== null)
        : []
      if (items.length === 0) {
        return (
          <div
            className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground"
            data-cm-openui-node="Timeline"
          >
            {props.emptyText ?? '暂无时间轴记录'}
          </div>
        )
      }
      return (
        <ol className="relative space-y-2.5 border-l border-border pl-4" data-cm-openui-node="Timeline">
          {items.map((item, idx) => {
            const badgeCfg = safeBadgeToneConfig(item.tone)
            return (
              <li className="relative" data-cm-openui-timeline-item={idx} key={`${item.time ?? ''}-${item.title ?? ''}-${idx}`}>
                <span
                  aria-hidden="true"
                  className={`absolute top-1.5 -left-[21px] size-2.5 rounded-full border-2 ${safeTimelineDotClass(item.tone)}`}
                />
                <div className="rounded-lg border border-border/80 bg-muted/20 px-2.5 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-mono text-[11px] font-medium text-muted-foreground tabular-nums">
                      {item.time}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {item.category ? (
                        <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
                          {item.category}
                        </Badge>
                      ) : null}
                      {item.badge ? (
                        <Badge className={`h-4 px-1.5 text-[10px] ${badgeCfg.className}`} variant={badgeCfg.variant}>
                          {item.badge}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-0.5 text-xs font-medium text-foreground">{item.title}</div>
                  {item.detail ? (
                    <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                      {item.detail}
                    </p>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ol>
      )
    },
  })

  const SelectComp = defineComponent({
    name: 'Select',
    props: leafSchemas.Select,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Select,
    component: ({ props, statementId }) => {
      const isStreaming = useIsStreaming()
      const field = useStateField(statementId ?? 'select', props.value)
      const options = useMemo(
        () => (Array.isArray(props.options)
          ? props.options.filter(
              (opt): opt is { value: string; label: string } =>
                typeof opt === 'object'
                && opt !== null
                && typeof opt.value === 'string'
                && typeof opt.label === 'string',
            )
          : []),
        [props.options],
      )
      const selectItems = useMemo(
        () => options.map(opt => ({ value: opt.value, label: opt.label })),
        [options],
      )
      const currentValue = typeof field.value === 'string'
        ? field.value
        : (options[0]?.value ?? '')

      return (
        <div className="inline-flex min-w-0 items-center gap-2" data-cm-openui-control="select">
          {props.label ? (
            <span className="shrink-0 text-xs font-medium text-muted-foreground">{props.label}</span>
          ) : null}
          <Select
            disabled={isStreaming}
            items={selectItems}
            onValueChange={(next) => {
              if (typeof next === 'string') {
                field.setValue(next)
              }
            }}
            value={currentValue}
          >
            <SelectTrigger
              aria-label={props.label ?? '选择筛选条件'}
              className="h-7 min-w-28 text-xs"
              data-cm-openui-select-trigger={props.label ?? statementId ?? 'select'}
              size="sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map(opt => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )
    },
  })

  const SliderComp = defineComponent({
    name: 'Slider',
    props: leafSchemas.Slider,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Slider,
    component: ({ props, statementId }) => {
      const isStreaming = useIsStreaming()
      const field = useStateField(statementId ?? 'slider', props.value)
      const min = Number.isFinite(props.min) ? props.min : 0
      const max = Number.isFinite(props.max) && props.max > min ? props.max : min + 10
      const step = typeof props.step === 'number' && Number.isFinite(props.step) && props.step > 0 ? props.step : 1
      const rawValue = typeof field.value === 'number' && Number.isFinite(field.value) ? field.value : min
      const clampedValue = Math.min(max, Math.max(min, rawValue))

      return (
        <div className="flex min-w-0 flex-1 flex-col gap-1.5" data-cm-openui-control="slider">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-muted-foreground">{props.label ?? '参数调节'}</span>
            <span className="font-mono font-semibold text-foreground tabular-nums">
              {clampedValue}{props.unit ? ` ${props.unit}` : ''}
            </span>
          </div>
          <Slider
            disabled={isStreaming}
            max={max}
            min={min}
            onValueChange={(next) => {
              const numeric = Array.isArray(next) ? next[0] : next
              if (typeof numeric === 'number' && Number.isFinite(numeric)) {
                field.setValue(Math.min(max, Math.max(min, numeric)))
              }
            }}
            step={step}
            thumbLabel={props.label ?? '参数滑块'}
            value={clampedValue}
          />
        </div>
      )
    },
  })

  const CheckboxComp = defineComponent({
    name: 'Checkbox',
    props: leafSchemas.Checkbox,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Checkbox,
    component: ({ props, statementId }) => {
      const isStreaming = useIsStreaming()
      const field = useStateField(statementId ?? 'checkbox', props.checked)
      const checked = Boolean(field.value)
      return (
        <label
          className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground select-none"
          data-cm-openui-control="checkbox"
        >
          <Checkbox
            aria-label={props.label}
            checked={checked}
            disabled={isStreaming}
            onCheckedChange={next => field.setValue(Boolean(next))}
          />
          <span>{props.label}</span>
        </label>
      )
    },
  })

  const ButtonComp = defineComponent({
    name: 'Button',
    props: leafSchemas.Button,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Button,
    component: ({ props }) => {
      const isStreaming = useIsStreaming()
      const triggerAction = useTriggerAction()
      const safeAction = isSafeOpenUiActionPlan(props.action) ? props.action : null
      const safeVariant = typeof props.variant === 'string' && ALLOWED_BUTTON_VARIANTS.has(props.variant)
        ? props.variant
        : 'outline'
      return (
        <Button
          data-cm-openui-control="button"
          disabled={isStreaming || safeAction === null}
          onClick={() => {
            if (safeAction === null) return
            void triggerAction(props.label, undefined, safeAction)
          }}
          size="xs"
          type="button"
          variant={safeVariant}
        >
          {props.label}
        </Button>
      )
    },
  })

  return createLibrary({
    id: OPENUI_LIBRARY_VERSION,
    root: 'Col',
    components: [
      Col,
      Row,
      Grid,
      CardComp,
      Title,
      Text,
      Caption,
      BadgeComp,
      Divider,
      Callout,
      Metric,
      Chart,
      TableComp,
      Timeline,
      SelectComp,
      SliderComp,
      CheckboxComp,
      ButtonComp,
    ],
    componentGroups: [
      {
        name: 'Layout & Typography',
        components: ['Col', 'Row', 'Grid', 'Card', 'Title', 'Text', 'Caption', 'Badge', 'Divider', 'Callout', 'Metric'],
      },
      { name: 'Clinical Data Display', components: ['Chart', 'Table', 'Timeline'] },
      { name: 'Local Read-Only Controls', components: ['Select', 'Slider', 'Checkbox', 'Button'] },
    ],
  })
}

let cachedWebLibrary: Required<Library> | undefined

export function getClinMeshWebOpenUiLibrary(): Required<Library> {
  if (cachedWebLibrary === undefined) {
    cachedWebLibrary = buildClinMeshWebOpenUiLibrary()
  }
  return cachedWebLibrary
}
