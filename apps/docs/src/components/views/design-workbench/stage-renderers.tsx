import type { DoctorCaseDetail, EncounterCompletionPreview } from '@clinmesh/contracts/his'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { HoldButton } from '@clinmesh/ui/components/hold-button'
import { Meter } from '@clinmesh/ui/components/meter'
import { Slider } from '@clinmesh/ui/components/slider'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { Switch } from '@clinmesh/ui/components/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import {
  Timeline,
  TimelineConnector,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
  type createTimelineController,
} from '@clinmesh/ui/components/timeline'
import {
  visibleWaterfallRows,
  Waterfall,
  WaterfallAxis,
  WaterfallBar,
  WaterfallCell,
  WaterfallColumnHeader,
  WaterfallHeaderRow,
  WaterfallIndicator,
  WaterfallRow,
  WaterfallRowHeader,
} from '@clinmesh/ui/components/waterfall'
import { EncounterCompletionChecklist } from '@clinmesh/web/outpatient-completion-checklist'
import {
  OutpatientOrderGateGuidance,
  type OutpatientOrderPrerequisiteGate,
} from '@clinmesh/web/outpatient-order-gate'
import { PatientBanner, PatientVitals } from '@clinmesh/web/outpatient-patient-summary'
import type { WorkspaceMessages } from '@clinmesh/web/workspace-i18n'
import CheckIcon from 'kubai-icons-react/line/icons/check'
import CircleAlertIcon from 'kubai-icons-react/line/icons/circle-alert'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import Trash2Icon from 'kubai-icons-react/line/icons/trash'
import type { UiComponentInventoryItem } from '../../../../scripts/extractors/extract-design-system.ts'
import { PORTAL_ROUTES } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  CLINICAL_SUITE_SLUG,
  SYNTHETIC_TIMELINE_EVENTS,
  SYNTHETIC_WATERFALL_SPANS,
} from './fixtures.ts'
import type { UpdateWorkbenchProp } from './props-controls.tsx'
import type { WorkbenchPropsState } from './workbench-state.ts'

export type WorkbenchTimelineController = ReturnType<typeof createTimelineController>

export interface WorkbenchStagePreviewProps {
  readonly selectedSlug: string
  readonly selectedEntry: UiComponentInventoryItem | null
  readonly propsState: WorkbenchPropsState
  readonly updateProp: UpdateWorkbenchProp
  readonly pushLog: (message: string) => void
  readonly meta: PortalBuildMeta
  readonly messages: WorkspaceMessages
  readonly bannerDetail: DoctorCaseDetail
  readonly resolvedGate: OutpatientOrderPrerequisiteGate
  readonly completionFixture: EncounterCompletionPreview
  readonly timelineController: WorkbenchTimelineController
  readonly alertDialogOpen: boolean
  readonly onAlertDialogOpenChange: (open: boolean) => void
}

export function WorkbenchStagePreview({
  selectedSlug,
  selectedEntry,
  propsState,
  updateProp,
  pushLog,
  meta,
  messages,
  bannerDetail,
  resolvedGate,
  completionFixture,
  timelineController,
  alertDialogOpen,
  onAlertDialogOpenChange,
}: WorkbenchStagePreviewProps): React.JSX.Element {
  if (selectedSlug === CLINICAL_SUITE_SLUG || selectedEntry === null) {
    return (
      <div className="w-full space-y-4 text-left">
        <Card>
          <CardHeader className="pb-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-sm">1. PatientBanner（门诊患者状态与体征横幅）</CardTitle>
                <CardDescription className="text-xs">展示患者身份、分诊分级、过敏警示、主诉与生命体征。</CardDescription>
              </div>
              <SourceLink label="patient-summary.tsx" meta={meta} path="apps/web/src/features/outpatient/patient-summary.tsx" />
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5">
            <PatientBanner
              detail={bannerDetail}
              messages={messages}
              statusText={
                propsState.gatePreset === 'ready'
                  ? '接诊中 · 已签署首版病历并确认主诊断'
                  : '接诊中 · 待完成病历签署与主诊断确认'
              }
            />
            {propsState.showVitals ? (
              <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
                <PatientVitals detail={bannerDetail} messages={messages} />
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-sm">2. OutpatientOrderGateGuidance（开单前置门禁）</CardTitle>
                <CardDescription className="text-xs">
                  运行真实 <code>resolveOutpatientOrderPrerequisiteGate</code> 纯函数，校验病历签署与主诊断确认前置条件。
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <PortalLink className="text-xs font-medium text-info underline" to={PORTAL_ROUTES.workflows}>
                  查看对应门诊流程
                </PortalLink>
                <SourceLink label="outpatient-order-gate.tsx" meta={meta} path="apps/web/src/features/outpatient/outpatient-order-gate.tsx" />
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <div className="rounded-md border border-border bg-muted/40 p-3">
              {resolvedGate.blocked ? (
                <OutpatientOrderGateGuidance gate={resolvedGate} locale="zh-CN" />
              ) : (
                <p className="text-xs font-medium text-success">
                  门禁已通过：首版病历已签署且存在有效主诊断，允许正式签发医技申请与处方。
                </p>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-sm">3. EncounterCompletionChecklist（七项完诊门禁检查单）</CardTitle>
                <CardDescription className="text-xs">
                  未完项展开并附一键跳转补齐，已完成项折叠归拢清点。
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <PortalLink className="text-xs font-medium text-info underline" to={PORTAL_ROUTES.ontology}>
                  查看 Encounter 生命周期
                </PortalLink>
                <SourceLink label="completion-checklist.tsx" meta={meta} path="apps/web/src/features/outpatient/completion-checklist.tsx" />
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <EncounterCompletionChecklist
              completion={completionFixture}
              locale="zh-CN"
              messages={messages}
              onNavigate={target => {
                pushLog(`EncounterCompletionChecklist 回调 → 前往补齐「${target}」`)
              }}
            />
          </CardContent>
        </Card>
      </div>
    )
  }

  switch (selectedEntry.slug) {
    case 'button':
      return (
        <div className="flex flex-col items-center gap-4">
          <Button
            data-agent-confirm={propsState.btnAgentConfirm ? propsState.btnLabel : undefined}
            disabled={propsState.btnDisabled || propsState.btnLoading}
            onClick={() => {
              pushLog(`Button onClick (variant=${propsState.btnVariant}, size=${propsState.btnSize})`)
            }}
            size={propsState.btnSize}
            type="button"
            variant={propsState.btnVariant}
          >
            {propsState.btnLoading ? (
              <>
                <Spinner aria-hidden="true" data-icon="inline-start" />
                <span>正在提交…</span>
              </>
            ) : (
              <>
                {propsState.btnWithIcon ? <CheckIcon aria-hidden="true" data-icon="inline-start" /> : null}
                <span>{propsState.btnLabel}</span>
              </>
            )}
          </Button>
          {propsState.btnAgentConfirm ? (
            <span className="inline-flex items-center gap-1 rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 font-mono text-[11px] text-destructive">
              <ShieldAlertIcon aria-hidden="true" className="size-3" />
              data-agent-confirm=&quot;{propsState.btnLabel}&quot;
            </span>
          ) : null}
        </div>
      )

    case 'badge':
      return (
        <div className="flex flex-col items-center gap-3">
          <Badge variant={propsState.badgeVariant}>{propsState.badgeText}</Badge>
          <div className="flex flex-wrap justify-center gap-1.5 opacity-80">
            <Badge variant="success">已通过</Badge>
            <Badge variant="warning">待复核</Badge>
            <Badge variant="info">Agent</Badge>
            <Badge variant="destructive">过敏</Badge>
            <Badge variant="secondary">候诊</Badge>
            <Badge variant="outline">v3</Badge>
          </div>
        </div>
      )

    case 'alert':
      return (
        <div className="w-full max-w-md text-left">
          <Alert variant={propsState.alertVariant}>
            {propsState.alertIcon ? <CircleAlertIcon aria-hidden="true" /> : null}
            <AlertTitle>{propsState.alertTitle}</AlertTitle>
            <AlertDescription>{propsState.alertDesc}</AlertDescription>
            {propsState.alertAction ? (
              <AlertAction>
                <Button
                  onClick={() => { pushLog('AlertAction 点击「查看详情」') }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  查看详情
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </div>
      )

    case 'tabs':
      return (
        <div className="w-full max-w-md rounded-lg border border-border bg-card p-4 text-left">
          <Tabs
            defaultValue="record"
            onValueChange={v => { pushLog(`Tabs onValueChange('${String(v)}')`) }}
            orientation={propsState.tabsOrientation}
          >
            <TabsList variant={propsState.tabsVariant}>
              <TabsTrigger value="record">病历记录</TabsTrigger>
              <TabsTrigger value="diagnosis">诊断</TabsTrigger>
              <TabsTrigger value="rx">处方</TabsTrigger>
            </TabsList>
            <TabsContent className="rounded-md bg-muted/30 p-3 text-xs text-muted-foreground" value="record">
              12 字段结构化门诊病历，必填项统一标红色 *，按 caseId 会话隔离草稿。
            </TabsContent>
            <TabsContent className="rounded-md bg-muted/30 p-3 text-xs text-muted-foreground" value="diagnosis">
              主次诊断组（最多 8 项），首项默认为主诊断，移除主诊断时自动晋升次项。
            </TabsContent>
            <TabsContent className="rounded-md bg-muted/30 p-3 text-xs text-muted-foreground" value="rx">
              「本院药房」与「国家参考目录」双页签选药，跨源候选需分开开具。
            </TabsContent>
          </Tabs>
        </div>
      )

    case 'switch':
      return (
        <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-left text-sm">
          <Switch
            aria-label={propsState.swLabel}
            checked={propsState.swChecked}
            disabled={propsState.swDisabled}
            onCheckedChange={v => {
              updateProp('swChecked', v)
              pushLog(`Switch onCheckedChange(${String(v)})`)
            }}
          />
          <div className="space-y-0.5">
            <div className="font-medium text-foreground">{propsState.swLabel}</div>
            <div className="text-xs text-muted-foreground">当前状态：{propsState.swChecked ? '开启 (checked)' : '关闭'}</div>
          </div>
        </label>
      )

    case 'slider':
      return (
        <div className="w-full max-w-sm space-y-3 rounded-lg border border-border bg-card p-4 text-left">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">正文语义字号试算</span>
            <span className="font-mono font-semibold text-info tabular-nums">{propsState.slValue}px</span>
          </div>
          <Slider
            disabled={propsState.slDisabled}
            max={20}
            min={12}
            onValueChange={v => {
              const next = Array.isArray(v) ? (v[0] ?? 14) : v
              updateProp('slValue', next)
              pushLog(`Slider onValueChange(${next})`)
            }}
            step={propsState.slStep}
            thumbLabel="字号滑块"
            value={propsState.slValue}
          />
          <p className="text-muted-foreground" style={{ fontSize: `${propsState.slValue}px` }}>
            患者阵发性胸闷 2 小时，BP 146/88 mmHg。
          </p>
        </div>
      )

    case 'timeline':
      return (
        <div className="w-full max-w-lg rounded-lg border border-border bg-card p-4 text-left">
          <Timeline aria-label="就诊时间轴预览" controller={timelineController} orientation={propsState.tlOrientation}>
            {SYNTHETIC_TIMELINE_EVENTS.map(ev => (
              <TimelineItem
                data-selected={ev.id === propsState.tlSelected || undefined}
                key={ev.id}
                onClick={() => {
                  updateProp('tlSelected', ev.id)
                  pushLog(`Timeline 选择节点「${ev.title}」`)
                }}
                status={ev.status}
                value={ev.id}
              >
                <TimelineMarker />
                <TimelineConnector />
                <TimelineTitle>{ev.title}</TimelineTitle>
                <TimelineTime dateTime={ev.dateTime}>{ev.date}</TimelineTime>
              </TimelineItem>
            ))}
          </Timeline>
        </div>
      )

    case 'waterfall': {
      const wfExpanded = propsState.wfExpandContext ? ['context'] : []
      const wfRows = visibleWaterfallRows(SYNTHETIC_WATERFALL_SPANS, wfExpanded)
      return (
        <div className="w-full max-w-xl text-left">
          <Waterfall
            aria-label="Agent 耗时瀑布图"
            expanded={wfExpanded}
            items={SYNTHETIC_WATERFALL_SPANS}
            onExpandedChange={next => {
              updateProp('wfExpandContext', next.includes('context'))
              pushLog(`Waterfall expanded=${JSON.stringify(next)}`)
            }}
            onValueChange={v => {
              if (v !== null && v !== undefined) {
                updateProp('wfSelected', v)
                pushLog(`Waterfall 选中 Span: ${v}`)
              }
            }}
            value={propsState.wfSelected}
          >
            <WaterfallHeaderRow>
              <WaterfallColumnHeader>阶段 / 工具</WaterfallColumnHeader>
              <WaterfallColumnHeader>耗时</WaterfallColumnHeader>
              <WaterfallAxis />
            </WaterfallHeaderRow>
            {wfRows.map(row => (
              <WaterfallRow key={row.item.value} value={row.item.value}>
                <WaterfallRowHeader style={{ paddingLeft: `${Math.max(0, row.level - 1) * 12}px` }}>
                  {row.item.children?.length ? <WaterfallIndicator /> : <span className="inline-block w-4 shrink-0" />}
                  <span className="truncate font-mono text-[11px]">{row.item.label}</span>
                </WaterfallRowHeader>
                <WaterfallCell>{row.item.duration}ms</WaterfallCell>
                <WaterfallBar />
              </WaterfallRow>
            ))}
          </Waterfall>
        </div>
      )
    }

    case 'hold-button':
      return (
        <div className="flex flex-col items-center gap-2">
          <HoldButton
            disabled={propsState.hbDisabled}
            durationMs={propsState.hbDuration}
            holdingLabel="按住中，松手取消…"
            icon={<RotateCcwIcon aria-hidden="true" className="size-3.5" />}
            label={propsState.hbLabel}
            onConfirmed={() => { pushLog(`HoldButton onConfirmed (蓄力 ${propsState.hbDuration}ms 完成)`) }}
            size={propsState.hbSize}
            variant={propsState.hbVariant}
          />
          <span className="text-[11px] text-muted-foreground">按住鼠标或长按 Space / Enter 触发</span>
        </div>
      )

    case 'meter':
      return (
        <div className="w-full max-w-sm rounded-lg border border-border bg-card p-4 text-left">
          <Meter
            label={propsState.meterLabel}
            max={100}
            min={0}
            tone={propsState.meterTone}
            unitText="%"
            value={propsState.meterValue}
          />
        </div>
      )

    case 'alert-dialog':
      return (
        <AlertDialog onOpenChange={onAlertDialogOpenChange} open={alertDialogOpen} pending={propsState.adPending}>
          <AlertDialogTrigger render={<Button type="button" variant="destructive" />}>
            <Trash2Icon aria-hidden="true" data-icon="inline-start" />
            打开高危确认弹窗（pending={String(propsState.adPending)}）
          </AlertDialogTrigger>
          <AlertDialogContent size={propsState.adSize}>
            <AlertDialogHeader>
              <AlertDialogMedia><Trash2Icon aria-hidden="true" className="text-destructive" /></AlertDialogMedia>
              <AlertDialogTitle>确认撤回未调剂处方？</AlertDialogTitle>
              <AlertDialogDescription>
                {propsState.adPending
                  ? 'pending=true：已拦截 Esc、点击遮罩与取消键，并标注 aria-busy。'
                  : '撤回后处方状态将不可逆变更为 cancelled。'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>返回修改</AlertDialogCancel>
              <AlertDialogAction
                data-agent-confirm="确认撤回未调剂处方"
                onClick={() => {
                  updateProp('adPending', false)
                  onAlertDialogOpenChange(false)
                  pushLog('AlertDialogAction 触发确认（已自动释放 pending 锁）')
                }}
                variant="destructive"
              >
                {propsState.adPending ? '写入中（点击强制结束）' : '确认撤回'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )

    case 'patient-banner':
      return (
        <div className="w-full space-y-2.5 text-left">
          <PatientBanner
            detail={bannerDetail}
            messages={messages}
            statusText={
              propsState.gatePreset === 'ready'
                ? '接诊中 · 已签署首版病历并确认主诊断'
                : '接诊中 · 待完成病历签署与主诊断确认'
            }
          />
          {propsState.showVitals ? (
            <div className="rounded-md border border-border bg-card px-3 py-2">
              <PatientVitals detail={bannerDetail} messages={messages} />
            </div>
          ) : null}
        </div>
      )

    case 'outpatient-order-gate':
      return (
        <div className="w-full space-y-3 rounded-lg border border-border bg-card p-4 text-left">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">OutpatientOrderGateGuidance（开单前置门禁）</span>
            <PortalLink className="text-xs font-medium text-info underline" to={PORTAL_ROUTES.workflows}>
              查看对应门诊流程
            </PortalLink>
          </div>
          {resolvedGate.blocked ? (
            <OutpatientOrderGateGuidance gate={resolvedGate} locale="zh-CN" />
          ) : (
            <p className="text-xs font-medium text-success">
              门禁已通过：首版病历已签署且存在有效主诊断，允许正式签发医技申请与处方。
            </p>
          )}
        </div>
      )

    case 'encounter-completion-checklist':
      return (
        <div className="w-full space-y-2.5 rounded-lg border border-border bg-card p-4 text-left">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">EncounterCompletionChecklist（七项完诊门禁检查单）</span>
            <PortalLink className="text-xs font-medium text-info underline" to={PORTAL_ROUTES.ontology}>
              查看 Encounter 生命周期
            </PortalLink>
          </div>
          <EncounterCompletionChecklist
            completion={completionFixture}
            locale="zh-CN"
            messages={messages}
            onNavigate={target => {
              pushLog(`EncounterCompletionChecklist 回调 → 前往补齐「${target}」`)
            }}
          />
        </div>
      )

    default:
      return (
        <div className="w-full max-w-lg space-y-3 rounded-lg border border-border bg-card p-5 text-left">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{selectedEntry.importPath}</Badge>
            {selectedEntry.uiSdkPrimitive !== undefined ? (
              <Badge variant="info">{selectedEntry.uiSdkPrimitive}</Badge>
            ) : null}
            {selectedEntry.hasPendingGuard ? <Badge variant="warning">pending 关闭保护</Badge> : null}
            {selectedEntry.hasAgentContract ? <Badge variant="destructive">含 Agent 契约属性</Badge> : null}
          </div>
          <h3 className="text-base font-semibold text-foreground">{selectedEntry.displayName}</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">{selectedEntry.summary}</p>
          <div className="space-y-1.5 pt-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              导出符号（{selectedEntry.exports.length}） · 源码 {selectedEntry.lineCount} 行
            </div>
            <div className="flex flex-wrap gap-1">
              {selectedEntry.exports.map(sym => (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground" key={sym}>
                  {sym}
                </span>
              ))}
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            本视图展示构建期实时扫描的组件契约与导入方式；可点击左侧带蓝色圆点的核心组件或「门诊临床组合」进入实时 Props 调参舞台。
          </p>
        </div>
      )
  }
}
