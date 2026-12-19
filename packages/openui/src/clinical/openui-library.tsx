import {
  CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_V1,
  OPENUI_LIBRARY_VERSION,
  createClinMeshOpenUiContainerSchemas,
  createClinMeshOpenUiLeafSchemas,
  isSafeOpenUiNavPath,
  type OpenUiCalloutTone,
  type OpenUiChartKind,
  type OpenUiChartOptionsV2,
  type OpenUiGap,
  type OpenUiLibraryVersion,
  type OpenUiTone,
} from '@clinmesh/contracts/openui'
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from '@clinmesh/ui/components/accordion'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Progress } from '@clinmesh/ui/components/progress'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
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
  ArrowUpRightIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  InfoIcon,
  MessageSquarePlusIcon,
} from 'lucide-react'
import { createContext, useContext, useMemo, useState } from 'react'
import { z } from 'zod'
import { OpenUiClinicalChart } from './openui-chart.tsx'
import { isSafeOpenUiActionPlan, isSafeOpenUiAssistantPrompt } from '../validator/openui-guard.ts'

// Ensure strict CSP compatibility when web lazy-loads OpenUI without 'unsafe-eval'.
z.config({ jitless: true })

export interface OpenUiHostActionHandlers {
  readonly onNavigate?: ((path: string) => void) | undefined
  readonly onAskAssistant?: ((prompt: string) => void) | undefined
}

export const OpenUiHostActionContext = createContext<OpenUiHostActionHandlers>({})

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

const JURISDICTION_LABELS: Readonly<Record<string, string>> = {
  'cn-guideline': '中国指南',
  'intl-guideline': '国际指南',
  pubmed: 'PubMed',
  preprint: '预印本',
  'fda-label': '药品说明书',
  'clinical-trial': '临床试验',
  'local-wiki': '工作区 Wiki',
}

const FIREWALL_LABELS: Readonly<Record<string, { label: string; tone: OpenUiTone }>> = {
  'exploratory-research': { label: '探索性科研层 · 不改写临床规则', tone: 'warning' },
  'verified-guideline': { label: '已核验指南参考 · 需结合个体病情', tone: 'info' },
  'reference-only': { label: '仅供教学与辅助参考', tone: 'muted' },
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

interface ParsedElementLike {
  readonly type?: string
  readonly typeName?: string
  readonly props?: Record<string, unknown>
}

function asElementList(raw: unknown, expectedType: string, limit: number): ParsedElementLike[] {
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, limit)
    .filter((entry): entry is ParsedElementLike => (
      typeof entry === 'object'
      && entry !== null
      && (entry as ParsedElementLike).type === 'element'
      && (entry as ParsedElementLike).typeName === expectedType
    ))
}

function buildClinMeshWebOpenUiLibrary(version: OpenUiLibraryVersion): Required<Library> {
  const reactiveHelper = <T extends z.ZodType>(schema: T): T => reactive(schema) as unknown as T
  const leafSchemas = createClinMeshOpenUiLeafSchemas({
    markReactive: reactiveHelper,
    actionSchema: action(),
    version,
  })
  const childNodeSchema = z.any()
  tagSchemaId(childNodeSchema, 'Component')
  const tabItemRefSchema = z.any()
  tagSchemaId(tabItemRefSchema, 'TabItem')
  const accordionItemRefSchema = z.any()
  tagSchemaId(accordionItemRefSchema, 'AccordionItem')
  const containerSchemas = createClinMeshOpenUiContainerSchemas({
    childRef: childNodeSchema,
    tabItemRef: tabItemRefSchema,
    accordionItemRef: accordionItemRefSchema,
    markReactive: reactiveHelper,
  })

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
      const chartOptions = ('options' in props ? (props as { options?: OpenUiChartOptionsV2 }).options : undefined)
      return (
        <OpenUiClinicalChart
          isStreaming={isStreaming}
          kind={props.kind as OpenUiChartKind}
          labels={props.labels}
          options={chartOptions}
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

  const v1Components = [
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
  ]

  if (version === OPENUI_LIBRARY_V1) {
    return createLibrary({
      id: OPENUI_LIBRARY_V1,
      root: 'Col',
      components: v1Components,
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

  // ── cm-openui-v2 Components ───────────────────────────────────────────────

  const TabItemComp = defineComponent({
    name: 'TabItem',
    props: containerSchemas.TabItem,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.TabItem,
    component: ({ props, renderNode }) => (
      <div className="space-y-2.5" data-cm-openui-node="TabItem" data-tab-value={props.value}>
        {renderNode(props.children)}
      </div>
    ),
  })

  const TabsComp = defineComponent({
    name: 'Tabs',
    props: containerSchemas.Tabs,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Tabs,
    component: ({ props, renderNode, statementId }) => {
      const items = asElementList(props.items, 'TabItem', OPENUI_BUDGETS.maxTabItems)
      const tabEntries = items.map((el, idx) => {
        const p = el.props ?? {}
        const value = typeof p.value === 'string' && p.value.length > 0 ? p.value : `tab-${idx}`
        const label = typeof p.label === 'string' && p.label.length > 0 ? p.label : value
        const badge = typeof p.badge === 'string' && p.badge.length > 0 ? p.badge : undefined
        return { value, label, badge, children: p.children }
      })
      const firstValue = tabEntries[0]?.value ?? ''
      const reactiveBound = props.value !== undefined
      const field = useStateField(statementId ?? 'tabs', props.value ?? firstValue)
      const [localTab, setLocalTab] = useState(firstValue)
      const activeValue = reactiveBound
        ? (typeof field.value === 'string' && tabEntries.some(t => t.value === field.value) ? field.value : firstValue)
        : (tabEntries.some(t => t.value === localTab) ? localTab : firstValue)
      const variant = props.variant === 'line' ? 'line' : 'default'

      if (tabEntries.length === 0) return null

      return (
        <Tabs
          className="min-w-0"
          data-cm-openui-node="Tabs"
          onValueChange={(next) => {
            if (typeof next !== 'string') return
            if (reactiveBound) {
              field.setValue(next)
            } else {
              setLocalTab(next)
            }
          }}
          value={activeValue}
        >
          <TabsList className="max-w-full overflow-x-auto" variant={variant}>
            {tabEntries.map(tab => (
              <TabsTrigger className="gap-1.5 text-xs" key={tab.value} value={tab.value}>
                <span>{tab.label}</span>
                {tab.badge ? (
                  <Badge className="h-4 px-1 text-[10px]" variant="secondary">
                    {tab.badge}
                  </Badge>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
          {tabEntries.map(tab => (
            <TabsContent className="space-y-2.5 pt-2" key={tab.value} value={tab.value}>
              {renderNode(tab.children)}
            </TabsContent>
          ))}
        </Tabs>
      )
    },
  })

  const AccordionItemComp = defineComponent({
    name: 'AccordionItem',
    props: containerSchemas.AccordionItem,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.AccordionItem,
    component: ({ props, renderNode }) => (
      <div className="space-y-2" data-cm-openui-node="AccordionItem">
        {renderNode(props.children)}
      </div>
    ),
  })

  const AccordionComp = defineComponent({
    name: 'Accordion',
    props: containerSchemas.Accordion,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Accordion,
    component: ({ props, renderNode }) => {
      const items = asElementList(props.items, 'AccordionItem', OPENUI_BUDGETS.maxAccordionItems)
      const entries = items.map((el, idx) => {
        const p = el.props ?? {}
        const value = typeof p.value === 'string' && p.value.length > 0 ? p.value : `acc-${idx}`
        const title = typeof p.title === 'string' && p.title.length > 0 ? p.title : value
        const subtitle = typeof p.subtitle === 'string' && p.subtitle.length > 0 ? p.subtitle : undefined
        const badge = typeof p.badge === 'string' && p.badge.length > 0 ? p.badge : undefined
        return { value, title, subtitle, badge, children: p.children }
      })
      if (entries.length === 0) return null

      const defaultOpen = Array.isArray(props.defaultOpen)
        ? props.defaultOpen.filter((v): v is string => typeof v === 'string')
        : []

      return (
        <Accordion
          data-cm-openui-node="Accordion"
          defaultValue={defaultOpen}
          multiple={Boolean(props.multiple)}
        >
          {entries.map(item => (
            <AccordionItem key={item.value} value={item.value}>
              <AccordionTrigger className="px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">{item.title}</span>
                  {item.subtitle ? (
                    <span className="text-[11px] font-normal text-muted-foreground">{item.subtitle}</span>
                  ) : null}
                  {item.badge ? (
                    <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
                      {item.badge}
                    </Badge>
                  ) : null}
                </div>
              </AccordionTrigger>
              <AccordionPanel className="space-y-2 px-3 pb-3">
                {renderNode(item.children)}
              </AccordionPanel>
            </AccordionItem>
          ))}
        </Accordion>
      )
    },
  })

  const ProgressComp = defineComponent({
    name: 'Progress',
    props: leafSchemas.Progress,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.Progress,
    component: ({ props }) => {
      const max = typeof props.max === 'number' && Number.isFinite(props.max) && props.max > 0 ? props.max : 100
      const rawVal = typeof props.value === 'number' && Number.isFinite(props.value) ? props.value : 0
      const pct = Math.max(0, Math.min(100, Math.round((rawVal / max) * 100)))
      const display = props.displayValue ?? `${pct}%`
      return (
        <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 px-3 py-2" data-cm-openui-node="Progress">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{props.label}</span>
            <span className={`font-mono font-semibold tabular-nums ${safeTextToneClass(props.tone)}`}>
              {display}
            </span>
          </div>
          <Progress aria-label={props.label} max={max} value={Math.max(0, Math.min(max, rawVal))} />
          {props.helperText ? (
            <p className="text-[11px] text-muted-foreground">{props.helperText}</p>
          ) : null}
        </div>
      )
    },
  })

  const KeyValueComp = defineComponent({
    name: 'KeyValue',
    props: leafSchemas.KeyValue,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.KeyValue,
    component: ({ props }) => {
      const items = Array.isArray(props.items) ? props.items.slice(0, OPENUI_BUDGETS.maxKeyValueItems) : []
      const cols = props.columns === 1 ? 'grid-cols-1' : props.columns === 3 ? 'grid-cols-1 @[24rem]:grid-cols-2 @[38rem]:grid-cols-3' : 'grid-cols-1 @[24rem]:grid-cols-2'
      const padClass = props.compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
      return (
        <dl className={`grid gap-2 ${cols}`} data-cm-openui-node="KeyValue">
          {items.map((item, idx) => (
            <div className={`rounded-md border border-border bg-card/70 ${padClass}`} key={`${item.label}-${idx}`}>
              <dt className="text-[11px] font-medium text-muted-foreground">{item.label}</dt>
              <dd className={`mt-0.5 text-xs font-medium ${item.mono ? 'font-mono tabular-nums' : ''} ${safeTextToneClass(item.tone)}`}>
                {item.value === null || item.value === undefined ? (
                  <span className="text-muted-foreground italic">暂无记录</span>
                ) : typeof item.value === 'boolean' ? (
                  item.value ? '是' : '否'
                ) : (
                  <>
                    <span>{String(item.value)}</span>
                    {item.unit ? <span className="ml-1 font-mono text-[11px] text-muted-foreground">{item.unit}</span> : null}
                  </>
                )}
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
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.List,
    component: ({ props }) => {
      const items = Array.isArray(props.items) ? props.items.slice(0, OPENUI_BUDGETS.maxListItems) : []
      if (items.length === 0) {
        return (
          <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground" data-cm-openui-node="List">
            {props.emptyText ?? '暂无列表条目'}
          </div>
        )
      }
      const Tag = props.ordered ? 'ol' : 'ul'
      return (
        <Tag className="divide-y rounded-lg border border-border bg-card" data-cm-openui-node="List">
          {items.map((item, idx) => {
            const badgeCfg = safeBadgeToneConfig(item.tone)
            return (
              <li className="flex items-start justify-between gap-2 px-3 py-2" key={`${item.title}-${idx}`}>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs font-medium text-foreground">
                    {props.ordered ? `${idx + 1}. ` : ''}{item.title}
                  </div>
                  {item.subtitle ? <p className="text-[11px] text-muted-foreground">{item.subtitle}</p> : null}
                  {item.meta ? <p className="font-mono text-[10px] text-muted-foreground">{item.meta}</p> : null}
                </div>
                {item.badge ? (
                  <Badge className={`shrink-0 text-[10px] ${badgeCfg.className}`} variant={badgeCfg.variant}>
                    {item.badge}
                  </Badge>
                ) : null}
              </li>
            )
          })}
        </Tag>
      )
    },
  })

  const EvidenceCardComp = defineComponent({
    name: 'EvidenceCard',
    props: leafSchemas.EvidenceCard,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.EvidenceCard,
    component: ({ props }) => {
      const jurisdictionText = props.jurisdiction ? (JURISDICTION_LABELS[props.jurisdiction] ?? props.jurisdiction) : null
      const firewallKey = props.firewallTag ?? 'reference-only'
      const firewallInfo = FIREWALL_LABELS[firewallKey] ?? FIREWALL_LABELS['reference-only']!
      const firewallBadge = safeBadgeToneConfig(firewallInfo.tone)
      const pico = props.pico
      return (
        <Card className="min-w-0 border-border bg-card" data-cm-openui-node="EvidenceCard" size="sm">
          <CardHeader className="pb-1.5">
            <div className="flex flex-wrap items-start justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                <CardTitle className="text-xs font-semibold">{props.title}</CardTitle>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {jurisdictionText ? <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">{jurisdictionText}</Badge> : null}
                {props.evidenceLevel ? <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">{props.evidenceLevel}</Badge> : null}
              </div>
            </div>
            <CardDescription className="text-[11px]">
              {props.source}{props.locator ? ` · ${props.locator}` : ''}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs leading-relaxed text-foreground">{props.summary}</p>
            {pico && (pico.population || pico.intervention || pico.comparator || pico.outcome) ? (
              <div className="grid grid-cols-1 gap-1.5 rounded-md border border-border/70 bg-muted/25 p-2 text-[11px] @[24rem]:grid-cols-2">
                {pico.population ? <div><span className="font-semibold text-muted-foreground">P: </span>{pico.population}</div> : null}
                {pico.intervention ? <div><span className="font-semibold text-muted-foreground">I: </span>{pico.intervention}</div> : null}
                {pico.comparator ? <div><span className="font-semibold text-muted-foreground">C: </span>{pico.comparator}</div> : null}
                {pico.outcome ? <div><span className="font-semibold text-muted-foreground">O: </span>{pico.outcome}</div> : null}
              </div>
            ) : null}
            <div className="flex items-center">
              <Badge className={`h-4 px-1.5 text-[10px] ${firewallBadge.className}`} variant={firewallBadge.variant}>
                {firewallInfo.label}
              </Badge>
            </div>
          </CardContent>
        </Card>
      )
    },
  })

  const NavButtonComp = defineComponent({
    name: 'NavButton',
    props: leafSchemas.NavButton,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.NavButton,
    component: ({ props }) => {
      const isStreaming = useIsStreaming()
      const hostActions = useContext(OpenUiHostActionContext)
      const validPath = typeof props.path === 'string' && isSafeOpenUiNavPath(props.path)
      const safeVariant = typeof props.variant === 'string' && ALLOWED_BUTTON_VARIANTS.has(props.variant)
        ? props.variant
        : 'outline'
      return (
        <Button
          data-cm-openui-control="nav-button"
          data-cm-openui-nav-path={validPath ? props.path : ''}
          disabled={isStreaming || !validPath || !hostActions.onNavigate}
          onClick={() => {
            if (!validPath || !hostActions.onNavigate) return
            hostActions.onNavigate(props.path)
          }}
          size="xs"
          type="button"
          variant={safeVariant}
        >
          <span>{props.label}</span>
          <ArrowUpRightIcon aria-hidden="true" className="size-3" />
        </Button>
      )
    },
  })

  const AskAssistantButtonComp = defineComponent({
    name: 'AskAssistantButton',
    props: leafSchemas.AskAssistantButton,
    description: CLINMESH_OPENUI_COMPONENT_DESCRIPTIONS.AskAssistantButton,
    component: ({ props }) => {
      const isStreaming = useIsStreaming()
      const hostActions = useContext(OpenUiHostActionContext)
      const validPrompt = isSafeOpenUiAssistantPrompt(props.prompt)
      const safeVariant = typeof props.variant === 'string' && ALLOWED_BUTTON_VARIANTS.has(props.variant)
        ? props.variant
        : 'secondary'
      return (
        <Button
          data-cm-openui-control="ask-assistant-button"
          disabled={isStreaming || !validPrompt || !hostActions.onAskAssistant}
          onClick={() => {
            if (!validPrompt || !hostActions.onAskAssistant) return
            // Prefill-only: populates composer for clinician review; never auto-submits writes.
            hostActions.onAskAssistant(props.prompt.trim())
          }}
          size="xs"
          type="button"
          variant={safeVariant}
        >
          <MessageSquarePlusIcon aria-hidden="true" className="size-3" />
          <span>{props.label}</span>
        </Button>
      )
    },
  })

  return createLibrary({
    id: version,
    root: 'Col',
    components: [
      ...v1Components,
      TabsComp,
      TabItemComp,
      AccordionComp,
      AccordionItemComp,
      ProgressComp,
      KeyValueComp,
      ListComp,
      EvidenceCardComp,
      NavButtonComp,
      AskAssistantButtonComp,
    ],
    componentGroups: [
      {
        name: 'Layout & Typography',
        components: ['Col', 'Row', 'Grid', 'Card', 'Title', 'Text', 'Caption', 'Badge', 'Divider', 'Callout', 'Metric'],
      },
      { name: 'Clinical Data Display', components: ['Chart', 'Table', 'Timeline', 'Progress', 'KeyValue', 'List', 'EvidenceCard'] },
      { name: 'Structured Containers (v2)', components: ['Tabs', 'TabItem', 'Accordion', 'AccordionItem'] },
      { name: 'Local Read-Only & Safe Navigation Controls', components: ['Select', 'Slider', 'Checkbox', 'Button', 'NavButton', 'AskAssistantButton'] },
    ],
  })
}

const cachedWebLibraries = new Map<OpenUiLibraryVersion, Required<Library>>()

export function getClinMeshWebOpenUiLibrary(
  version: OpenUiLibraryVersion = OPENUI_LIBRARY_VERSION,
): Required<Library> {
  let cached = cachedWebLibraries.get(version)
  if (cached === undefined) {
    cached = buildClinMeshWebOpenUiLibrary(version)
    cachedWebLibraries.set(version, cached)
  }
  return cached
}
