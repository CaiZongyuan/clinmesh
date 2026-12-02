import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import CpuIcon from 'kubai-icons-react/line/icons/cpu'
import FlagIcon from 'kubai-icons-react/line/icons/flag'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import PlayIcon from 'kubai-icons-react/line/icons/play'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import type {
  BlueprintActionSummary,
  BlueprintFixtureSummary,
  BlueprintOperationContract,
  BlueprintRuleSummary,
  WorkflowBlueprintBoundaries,
} from '../../../../scripts/extractors/extract-workflow.ts'
import {
  toActionPlaygroundUrl,
  toEntityHubUrl,
  toOntologyObjectUrl,
  toOperationUrl,
} from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'

export function getRiskVariant(
  risk: BlueprintOperationContract['risk'],
): 'info' | 'warning' | 'destructive' {
  if (risk === 'read') return 'info'
  if (risk === 'write') return 'warning'
  return 'destructive'
}

export function getErrorBadgeVariant(code: string): 'destructive' | 'warning' | 'outline' {
  if (
    code.includes('CONFLICT')
    || code.includes('UNSIGNED')
    || code.includes('UNCONFIRMED')
    || code.includes('BLOCKED')
    || code.includes('ALERT')
    || code.includes('RED_LINE')
    || code.includes('EXHAUSTED')
    || code.includes('FORBIDDEN')
    || code.includes('REQUIRED')
    || code.includes('NOT_ALLOWED')
    || code.includes('MIXED_CATALOG')
    || code.includes('INVALID')
  ) {
    return 'destructive'
  }
  if (code.includes('AMBIGUOUS') || code.includes('UNKNOWN') || code.includes('Appointment')) {
    return 'warning'
  }
  return 'outline'
}

/** ExactOptionalPropertyTypes-safe wrapper around SourceLink. */
export function SafeSourceLink({
  meta,
  path,
  anchor,
  label,
}: {
  readonly meta: PortalBuildMeta
  readonly path: string
  readonly anchor?: string | undefined
  readonly label?: string | undefined
}): React.JSX.Element {
  const resolvedLabel = label ?? path.split('/').pop() ?? path
  if (anchor !== undefined && anchor !== '') {
    return <SourceLink anchor={anchor} label={resolvedLabel} meta={meta} path={path} />
  }
  return <SourceLink label={resolvedLabel} meta={meta} path={path} />
}

/**
 * Dual-boundary callout strip:
 * 1) Walk-in scope boundary (explicitly NO Appointment / NO Slot)
 * 2) Clinical terminal: Encounter completed (Stage 7)
 * 3) Simulation terminal: Scenario Run completed (Stage 8)
 */
export function WorkflowBoundaryBar({
  boundaries,
  meta,
  selectedStageId,
  onSelectStage,
}: {
  readonly boundaries: WorkflowBlueprintBoundaries
  readonly meta: PortalBuildMeta
  readonly selectedStageId: string
  readonly onSelectStage: (stageId: string) => void
}): React.JSX.Element {
  const isClinicalActive = selectedStageId === boundaries.clinicalTerminalStageId
  const isSimulationActive = selectedStageId === boundaries.simulationTerminalStageId

  return (
    <div
      aria-label="现场普通门诊范围与双终态边界"
      className="grid gap-2.5 rounded-xl border border-border bg-card p-3 text-xs md:grid-cols-3"
      role="region"
    >
      <div className="flex items-start gap-2.5 rounded-lg bg-muted/45 p-2.5">
        <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 font-semibold text-foreground">
            <span>现场普通门诊边界</span>
            <Badge variant="warning">无预约 / 无 Slot</Badge>
          </div>
          <p className="leading-relaxed text-muted-foreground">
            {boundaries.walkInSummary}
          </p>
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <span>明确不含：</span>
            {boundaries.excludedResources.map(res => (
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground" key={res}>
                {res}
              </code>
            ))}
          </div>
        </div>
      </div>

      <div
        className={`flex items-start gap-2.5 rounded-lg border p-2.5 transition-colors ${
          isClinicalActive
            ? 'border-info bg-info/12 ring-1 ring-info/40'
            : 'border-info/30 bg-info/5'
        }`}
      >
        <CheckCircle2Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-info" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5 font-semibold text-foreground">
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <span>临床终点：Encounter 完成</span>
              <Badge variant="info">第 {boundaries.clinicalTerminalStageIndex} 阶段 · Encounter completed</Badge>
            </span>
          </div>
          <p className="leading-relaxed text-muted-foreground">
            {boundaries.clinicalTerminalDetail}
          </p>
          <div className="pt-0.5">
            <Button
              aria-label="定位至第 7 阶段：完诊门禁（Encounter completed）"
              className="h-6 px-2 text-[11px]"
              onClick={() => { onSelectStage(boundaries.clinicalTerminalStageId) }}
              size="xs"
              type="button"
              variant={isClinicalActive ? 'default' : 'outline'}
            >
              定位第 7 阶段（完诊门禁）
            </Button>
          </div>
        </div>
      </div>

      <div
        className={`flex items-start gap-2.5 rounded-lg border p-2.5 transition-colors ${
          isSimulationActive
            ? 'border-success bg-success/12 ring-1 ring-success/40'
            : 'border-success/30 bg-success/5'
        }`}
      >
        <FlagIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5 font-semibold text-foreground">
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <span>仿真终点：Scenario Run 完成</span>
              <Badge variant="success">第 {boundaries.simulationTerminalStageIndex} 阶段 · Scenario Run completed</Badge>
            </span>
          </div>
          <p className="leading-relaxed text-muted-foreground">
            {boundaries.simulationTerminalDetail}
          </p>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <Button
              aria-label="定位至第 8 阶段：收费发药收敛（Scenario Run completed）"
              className="h-6 px-2 text-[11px]"
              onClick={() => { onSelectStage(boundaries.simulationTerminalStageId) }}
              size="xs"
              type="button"
              variant={isSimulationActive ? 'default' : 'outline'}
            >
              定位第 8 阶段（收敛终态）
            </Button>
            <SafeSourceLink
              anchor="状态机与责任边界总览"
              label="clinical-workflows.md"
              meta={meta}
              path="docs/architecture/clinical-workflows.md"
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export function OperationContractCard({
  action,
  meta,
}: {
  readonly action: BlueprintActionSummary
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const op = action.operation
  if (op === undefined) {
    return <SystemActionCard action={action} meta={meta} />
  }

  const playgroundUrl =
    action.primaryFixtureId !== undefined
      ? toActionPlaygroundUrl({ fixture: action.primaryFixtureId })
      : toActionPlaygroundUrl({ operation: op.id })

  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <ZapIcon aria-hidden="true" className="size-3.5 text-info" />
          <PortalLink
            className="font-mono font-semibold text-foreground hover:text-info hover:underline"
            title={`查看 Operation 参考：${op.id}`}
            to={toOperationUrl(op.id)}
          >
            {op.id}
          </PortalLink>
          <span className="text-[11px] text-muted-foreground">({action.alias})</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={getRiskVariant(op.risk)}>{op.risk}</Badge>
          <Badge variant="outline">{op.mode}</Badge>
          <Badge variant="secondary">v{op.version}</Badge>
        </div>
      </div>

      <div className="grid gap-1.5 rounded-md border border-border/70 bg-card p-2 font-mono text-[11px]">
        <div className="flex items-start gap-2">
          <span className="shrink-0 rounded bg-info/15 px-1.5 py-0.5 font-semibold text-info">
            {op.http.method}
          </span>
          <span className="break-all text-foreground">{op.http.path}</span>
        </div>
        <div className="flex items-start gap-2 text-muted-foreground">
          <TerminalIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
          <span className="break-all text-info">{op.cliCommand}</span>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <Badge variant="outline">
          CAS 预期版本：{op.requirements.expectedVersions ? '必填' : '否'}
        </Badge>
        <Badge variant="outline">
          幂等键：{op.requirements.idempotency}
        </Badge>
        <Badge variant="outline">
          预览令牌：{op.previewToken}
        </Badge>
        <Badge variant="secondary">
          Handler: {op.handlerOwner}
        </Badge>
      </div>

      <p className="leading-relaxed text-muted-foreground">{op.summary}</p>

      <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-info transition-colors hover:border-info"
          to={toOperationUrl(op.id)}
        >
          Operation 参考
          <ArrowUpRightIcon aria-hidden="true" className="size-3" />
        </PortalLink>
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to={playgroundUrl}
        >
          <PlayIcon aria-hidden="true" className="size-3" />
          动作演练场
        </PortalLink>
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to={toOntologyObjectUrl(action.ownerObjectId)}
        >
          对象：{action.ownerObjectName}
        </PortalLink>
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:border-info hover:text-info"
          to={toEntityHubUrl(`op:${op.id}`)}
        >
          <NetworkIcon aria-hidden="true" className="size-3" />
          实体枢纽
        </PortalLink>
      </div>

      {action.sourceRefs.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {action.sourceRefs.map(ref => (
            <SafeSourceLink
              anchor={ref.anchor}
              key={`${ref.path}#${ref.anchor ?? ''}`}
              label={ref.label}
              meta={meta}
              path={ref.path}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function SystemActionCard({
  action,
  meta,
}: {
  readonly action: BlueprintActionSummary
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  return (
    <div className="space-y-2 rounded-lg border border-info/30 bg-info/5 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <CpuIcon aria-hidden="true" className="size-3.5 text-info" />
          <span className="font-semibold text-foreground">{action.alias}</span>
          <code className="font-mono text-[11px] text-muted-foreground">{action.id}</code>
        </div>
        <Badge variant="info">内核自动执行 ({action.behaviorType})</Badge>
      </div>

      <p className="leading-relaxed text-muted-foreground">{action.description}</p>

      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-info transition-colors hover:border-info"
          to={toOntologyObjectUrl(action.ownerObjectId)}
        >
          归属对象：{action.ownerObjectName}
        </PortalLink>
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:border-info hover:text-info"
          to={toEntityHubUrl(`act:${action.id}`)}
        >
          <NetworkIcon aria-hidden="true" className="size-3" />
          实体枢纽
        </PortalLink>
      </div>

      {action.sourceRefs.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {action.sourceRefs.map(ref => (
            <SafeSourceLink
              anchor={ref.anchor}
              key={`${ref.path}#${ref.anchor ?? ''}`}
              label={ref.label}
              meta={meta}
              path={ref.path}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function RuleGuardCard({
  rule,
  meta,
}: {
  readonly rule: BlueprintRuleSummary
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  return (
    <div className="space-y-2 rounded-lg border border-warning/35 bg-warning/5 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-warning" />
          {rule.alias}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant="outline">{rule.id}</Badge>
          <Badge variant="secondary">{rule.ruleType}</Badge>
        </div>
      </div>

      {rule.errorCodes.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {rule.errorCodes.map(code => (
            <Badge key={code} variant="destructive">{code}</Badge>
          ))}
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-md border border-border/70 bg-card px-2.5 py-1.5 font-mono text-[11px] text-foreground">
        {rule.expression}
      </div>

      <p className="leading-relaxed text-muted-foreground">{rule.description}</p>

      {rule.violationMessage !== undefined ? (
        <div className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive">
          阻断提示：{rule.violationMessage}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
        {rule.referencedObjects.map(obj => (
          <PortalLink
            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-info transition-colors hover:border-info"
            key={obj.id}
            to={toOntologyObjectUrl(obj.id)}
          >
            {obj.alias} ({obj.name})
          </PortalLink>
        ))}
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:border-info hover:text-info"
          to={toEntityHubUrl(`rule:${rule.id}`)}
        >
          <NetworkIcon aria-hidden="true" className="size-3" />
          实体枢纽
        </PortalLink>
      </div>

      {rule.sourceRefs.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {rule.sourceRefs.map(ref => (
            <SafeSourceLink
              anchor={ref.anchor}
              key={`${ref.path}#${ref.anchor ?? ''}`}
              label={ref.label}
              meta={meta}
              path={ref.path}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function FixtureCard({
  fixture,
  meta,
}: {
  readonly fixture: BlueprintFixtureSummary
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const isError = fixture.expectedOutcome.httpStatus >= 400
  const isAmbiguous = fixture.expectedOutcome.outcome === 'ambiguous'

  return (
    <div className="space-y-2.5 rounded-lg border border-border bg-card p-3 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="font-semibold leading-snug text-foreground">{fixture.titleZh}</div>
          <div className="flex flex-wrap gap-1">
            <Badge variant={isError ? 'destructive' : isAmbiguous ? 'warning' : 'success'}>
              HTTP {fixture.expectedOutcome.httpStatus} · {fixture.expectedOutcome.errorCode ?? fixture.expectedOutcome.outcome}
            </Badge>
            <Badge variant="outline">{fixture.actorContext.practitionerLabel}</Badge>
            <Badge variant="secondary">{fixture.id}</Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <PortalLink
            className="inline-flex items-center gap-1 rounded-md border border-info/40 bg-info/10 px-2.5 py-1 text-[11px] font-medium text-info transition-colors hover:border-info hover:bg-info/15"
            to={toActionPlaygroundUrl({ fixture: fixture.id })}
          >
            <PlayIcon aria-hidden="true" className="size-3" />
            在 ActionPlayground 中演练
            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
          </PortalLink>
          <PortalLink
            className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to={toOperationUrl(fixture.operationId)}
          >
            {fixture.operationId}
          </PortalLink>
        </div>
      </div>

      <p className="leading-relaxed text-muted-foreground">{fixture.expectedOutcome.summaryZh}</p>

      <div className="grid gap-2 md:grid-cols-2">
        <div className="min-w-0 rounded-md border border-border/70 bg-muted/35 p-2">
          <div className="mb-1 text-[11px] font-semibold text-muted-foreground">请求载荷（Idempotency + CAS）</div>
          <pre className="max-h-36 overflow-auto font-mono text-[10px] leading-relaxed text-foreground">
            {JSON.stringify(
              {
                idempotencyKey: fixture.request.idempotencyKey,
                ...(fixture.request.expectedVersions !== undefined
                  ? { expectedVersions: fixture.request.expectedVersions }
                  : {}),
                input: fixture.request.input,
              },
              null,
              2,
            )}
          </pre>
        </div>
        <div className="min-w-0 rounded-md border border-border/70 bg-muted/35 p-2">
          <div className="mb-1 text-[11px] font-semibold text-muted-foreground">预期回执（sampleResponse）</div>
          <pre className="max-h-36 overflow-auto font-mono text-[10px] leading-relaxed text-foreground">
            {JSON.stringify(fixture.expectedOutcome.sampleResponse, null, 2)}
          </pre>
        </div>
      </div>

      {fixture.expectedOutcome.recoveryGuidanceZh !== undefined ? (
        <div className="rounded-md border border-info/30 bg-info/10 px-2.5 py-1.5 text-foreground">
          <strong className="text-info">恢复指引：</strong>
          {fixture.expectedOutcome.recoveryGuidanceZh}
        </div>
      ) : null}

      {fixture.sourceTestRef !== '' ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-muted-foreground">
          <span className="shrink-0">关联契约测试</span>
          <SafeSourceLink meta={meta} path={fixture.sourceTestRef} />
        </div>
      ) : null}
    </div>
  )
}
