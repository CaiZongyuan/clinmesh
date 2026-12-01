import { useCallback, useMemo, useState } from 'react'
import { Link, useInRouterContext, useSearchParams } from '@rspress/core/runtime'
import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
  ClinMeshProjectedActionFixture,
  ProjectedAction,
  ProjectedEvent,
  ProjectedRule,
} from '@clinmesh/ontology/projection'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import Code2Icon from 'kubai-icons-react/line/icons/code'
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch'
import InfoIcon from 'kubai-icons-react/line/icons/info'
import PlayIcon from 'kubai-icons-react/line/icons/play'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import UserCheckIcon from 'kubai-icons-react/line/icons/user-check'
import XCircleIcon from 'kubai-icons-react/line/icons/circle-x'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

type ScenarioFilter = 'all' | ClinMeshProjectedActionFixture['scenarioKind']

const SCENARIO_LABELS: Record<ClinMeshProjectedActionFixture['scenarioKind'], string> = {
  'happy-path': '成功执行',
  'gate-rejection': '门禁阻断',
  'authorization-rejection': '权限拒绝',
  'concurrency-conflict': '并发冲突',
  'ambiguous-recovery': '未知恢复',
}

const OUTCOME_LABELS: Record<ClinMeshProjectedActionFixture['expectedOutcome']['outcome'], string> = {
  committed: 'committed（已原子提交）',
  definitely_not_sent: 'definitely_not_sent（确定未提交/已回滚）',
  ambiguous: 'ambiguous（通道结果未知，锁定等待查回执）',
  recovered_from_receipt: 'recovered_from_receipt（凭原回执收敛成功）',
}

function getScenarioBadgeVariant(
  kind: ClinMeshProjectedActionFixture['scenarioKind'],
): 'success' | 'warning' | 'destructive' | 'info' {
  switch (kind) {
    case 'happy-path':
      return 'success'
    case 'gate-rejection':
      return 'warning'
    case 'authorization-rejection':
      return 'destructive'
    case 'concurrency-conflict':
      return 'warning'
    case 'ambiguous-recovery':
      return 'info'
  }
}

function getRiskBadgeVariant(risk: 'read' | 'write' | 'high-risk-write'): 'info' | 'warning' | 'destructive' {
  if (risk === 'read') return 'info'
  if (risk === 'write') return 'warning'
  return 'destructive'
}

function PortalLink({
  to,
  className,
  children,
}: {
  to: string
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return (
      <Link className={className} to={to}>
        {children}
      </Link>
    )
  }
  return (
    <a className={className} href={to}>
      {children}
    </a>
  )
}

function formatInputValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (value === undefined) return '—'
  return JSON.stringify(value)
}

interface BeforeAfterRow {
  readonly resource: string
  readonly before: string
  readonly after: string
  readonly kind: 'created' | 'updated' | 'unchanged'
}

function buildBeforeAfterRows(
  fixture: ClinMeshProjectedActionFixture,
  ownerObject: ClinMeshBusinessObjectProjection | undefined,
): BeforeAfterRow[] {
  const expectedVersions = fixture.request.expectedVersions ?? {}
  if (fixture.expectedOutcome.effects.length > 0) {
    return fixture.expectedOutcome.effects.map(effect => {
      const prevVersion = expectedVersions[effect.resource]
      if (effect.kind === 'created') {
        return {
          resource: effect.resource,
          before: '不存在（尚未创建）',
          after: `已创建 · ${effect.note}`,
          kind: 'created',
        }
      }
      if (effect.kind === 'updated') {
        const beforeText = prevVersion !== undefined
          ? `原版本 v${prevVersion}（${fixture.preconditions[0] ?? '调用前状态'}）`
          : (fixture.preconditions[0] ?? '调用前状态（等待状态推进）')
        return {
          resource: effect.resource,
          before: beforeText,
          after: `已更新 · ${effect.note}`,
          kind: 'updated',
        }
      }
      return {
        resource: effect.resource,
        before: fixture.preconditions[0] ?? '调用前状态',
        after: effect.note,
        kind: 'unchanged',
      }
    })
  }

  const versionEntries = Object.entries(expectedVersions)
  if (versionEntries.length > 0) {
    return versionEntries.map(([resource, version]) => ({
      resource,
      before: `保持原版本 v${version}（${fixture.preconditions[0] ?? '前置状态未满足'}）`,
      after: `保持不变 · 无持久化写入（${fixture.expectedOutcome.errorCode ?? fixture.expectedOutcome.status} / ${fixture.expectedOutcome.outcome}）`,
      kind: 'unchanged',
    }))
  }

  return [
    {
      resource: ownerObject?.displayName ?? fixture.ownerObjectId,
      before: fixture.preconditions[0] ?? '调用前业务状态',
      after: `保持不变 · 原子回滚无副作用（${fixture.expectedOutcome.errorCode ?? fixture.expectedOutcome.status}）`,
      kind: 'unchanged',
    },
  ]
}

function findInitialFixture(
  fixtures: readonly ClinMeshProjectedActionFixture[],
  fixtureParam: string | null,
  operationParam: string | null,
): ClinMeshProjectedActionFixture | undefined {
  if (fixtureParam !== null && fixtureParam.trim() !== '') {
    const needle = fixtureParam.trim().toLowerCase()
    const byId = fixtures.find(f => f.id.toLowerCase() === needle)
    if (byId !== undefined) return byId
  }
  if (operationParam !== null && operationParam.trim() !== '') {
    const needle = operationParam.trim().toLowerCase()
    const byOp = fixtures.find(f => f.operationId.toLowerCase() === needle)
    if (byOp !== undefined) return byOp
  }
  return fixtures[0]
}

function ActionPlaygroundView({
  projection,
  meta,
  searchParams,
  setFixtureParam,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
  searchParams: URLSearchParams
  setFixtureParam: (fixtureId: string) => void
}): React.JSX.Element {
  const fixtures = projection.actionPlayground.fixtures
  const fixtureParam = searchParams.get('fixture')
  const operationParam = searchParams.get('operation')

  const matchedByUrl = useMemo(
    () => findInitialFixture(fixtures, fixtureParam, operationParam),
    [fixtureParam, fixtures, operationParam],
  )

  const [scenarioFilter, setScenarioFilter] = useState<ScenarioFilter>('all')
  const [localSelectedId, setLocalSelectedId] = useState<string>(matchedByUrl?.id ?? fixtures[0]?.id ?? '')
  const [hasExecuted, setHasExecuted] = useState(false)
  const [inputViewMode, setInputViewMode] = useState<'structured' | 'json'>('structured')

  const hasUrlFilter = (fixtureParam !== null && fixtureParam.trim() !== '')
    || (operationParam !== null && operationParam.trim() !== '')
  const selectedId = hasUrlFilter && matchedByUrl !== undefined ? matchedByUrl.id : localSelectedId

  const handleSelectFixture = useCallback(
    (fixtureId: string) => {
      setLocalSelectedId(fixtureId)
      setHasExecuted(false)
      setFixtureParam(fixtureId)
    },
    [setFixtureParam],
  )

  const handleReset = useCallback(() => {
    setHasExecuted(false)
    setInputViewMode('structured')
  }, [])

  const scenarioCounts = useMemo(() => {
    const counts: Record<ScenarioFilter, number> = {
      all: fixtures.length,
      'happy-path': 0,
      'gate-rejection': 0,
      'authorization-rejection': 0,
      'concurrency-conflict': 0,
      'ambiguous-recovery': 0,
    }
    for (const fix of fixtures) {
      counts[fix.scenarioKind] += 1
    }
    return counts
  }, [fixtures])

  const filteredFixtures = useMemo(() => {
    if (scenarioFilter === 'all') return fixtures
    return fixtures.filter(f => f.scenarioKind === scenarioFilter)
  }, [fixtures, scenarioFilter])

  const selected: ClinMeshProjectedActionFixture | undefined = useMemo(() => {
    const direct = fixtures.find(f => f.id === selectedId)
    if (direct !== undefined) return direct
    return filteredFixtures[0] ?? fixtures[0]
  }, [filteredFixtures, fixtures, selectedId])

  const objectById = useMemo(
    () => new Map<string, ClinMeshBusinessObjectProjection>(projection.businessObjects.map(o => [o.id, o])),
    [projection.businessObjects],
  )
  const actionById = useMemo(
    () => new Map<string, ProjectedAction>(projection.models.M2.actions.map(a => [a.id, a])),
    [projection.models.M2.actions],
  )
  const ruleById = useMemo(
    () => new Map<string, ProjectedRule>(projection.models.M3.rules.map(r => [r.id, r])),
    [projection.models.M3.rules],
  )
  const eventById = useMemo(
    () => new Map<string, ProjectedEvent>(projection.models.ME.events.map(e => [e.id, e])),
    [projection.models.ME.events],
  )

  const unmatchedOperationNotice = useMemo(() => {
    if (operationParam === null || operationParam.trim() === '') return undefined
    const needle = operationParam.trim().toLowerCase()
    const hasExactFixture = fixtures.some(f => f.operationId.toLowerCase() === needle)
    if (hasExactFixture) return undefined
    return operationParam.trim()
  }, [fixtures, operationParam])

  const ownerObject = selected !== undefined ? objectById.get(selected.ownerObjectId) : undefined
  const linkedAction = selected !== undefined ? actionById.get(selected.behaviorId) : undefined
  const linkedEvents = useMemo(() => {
    if (linkedAction === undefined) return []
    return linkedAction.producedEventIds
      .map(id => eventById.get(id))
      .filter((ev): ev is ProjectedEvent => ev !== undefined)
  }, [eventById, linkedAction])

  const beforeAfterRows = useMemo(
    () => (selected === undefined ? [] : buildBeforeAfterRows(selected, ownerObject)),
    [ownerObject, selected],
  )

  const didCommitOrRecover = selected !== undefined
    && (selected.expectedOutcome.outcome === 'committed'
      || selected.expectedOutcome.outcome === 'recovered_from_receipt')

  const filterOrder: readonly { readonly value: ScenarioFilter; readonly label: string }[] = [
    { value: 'all', label: '全部' },
    { value: 'happy-path', label: '成功执行' },
    { value: 'gate-rejection', label: '门禁阻断' },
    { value: 'authorization-rejection', label: '权限拒绝' },
    { value: 'concurrency-conflict', label: '并发冲突' },
    { value: 'ambiguous-recovery', label: '未知恢复' },
  ]

  return (
    <div className="clinmesh-portal-stage space-y-6">
      {/* Explicit static simulation boundary alert */}
      <Alert className="border-info/50 bg-info/10">
        <InfoIcon aria-hidden="true" className="size-4 text-info" />
        <AlertTitle>合同验证样例 · 静态确定性演示（不连接后端、不执行真实写入）</AlertTitle>
        <AlertDescription>
          以下 {fixtures.length} 条演练用例全部源自 <code>docs/ontology/outpatient/action-fixtures.yaml</code>，其输入载荷与 Operation 元数据在构建期经真实 <code>@clinmesh/contracts</code> Operation Catalog Zod Schema 与服务端回归测试校验，绝不伪造后端状态机。
        </AlertDescription>
      </Alert>

      {unmatchedOperationNotice === undefined ? null : (
        <Alert className="border-warning/50 bg-warning/10">
          <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
          <AlertTitle>未找到 <code>{unmatchedOperationNotice}</code> 的独立演练夹具</AlertTitle>
          <AlertDescription>
            当前已为你展示默认合同演练夹具；完整操作契约可前往
            {' '}
            <PortalLink className="font-medium text-info underline" to="/ontology/">
              ObjectExplorer
            </PortalLink>
            {' '}
            或
            {' '}
            <SourceLink label="packages/contracts/src/his-operations.ts" meta={meta} path="packages/contracts/src/his-operations.ts" />
            {' '}
            查阅。
          </AlertDescription>
        </Alert>
      )}

      {/* Scenario filter & fixture selector */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-sm">选择演练场景与用例（支持 ?fixture= 与 ?operation= 深链）</CardTitle>
            <div aria-label="场景类别筛选" className="flex flex-wrap items-center gap-1.5" role="group">
              {filterOrder.map(item => (
                <Button
                  key={item.value}
                  onClick={() => { setScenarioFilter(item.value) }}
                  size="sm"
                  type="button"
                  variant={scenarioFilter === item.value ? 'default' : 'outline'}
                >
                  {item.label}（{scenarioCounts[item.value]}）
                </Button>
              ))}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {filteredFixtures.map(fix => {
              const isSelected = selected?.id === fix.id
              return (
                <button
                  aria-pressed={isSelected}
                  className={`rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                    isSelected
                      ? 'border-info bg-accent/60'
                      : 'border-border bg-card hover:border-info/60 hover:bg-muted/40'
                  }`}
                  key={fix.id}
                  onClick={() => { handleSelectFixture(fix.id) }}
                  type="button"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <Badge variant={getScenarioBadgeVariant(fix.scenarioKind)}>
                      {SCENARIO_LABELS[fix.scenarioKind]}
                    </Badge>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      HTTP {fix.expectedOutcome.httpStatus}
                      {fix.expectedOutcome.errorCode !== undefined ? ` · ${fix.expectedOutcome.errorCode}` : ''}
                    </span>
                  </div>
                  <div className="mt-1.5 text-sm font-semibold text-foreground">{fix.titleZh}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                    <span>{fix.operationId}</span>
                    <span>·</span>
                    <span>role: {fix.actorContext.roleCode}</span>
                  </div>
                </button>
              )
            })}
          </div>
        </CardContent>
      </Card>

      {/* Active fixture workbench */}
      {selected === undefined ? null : (
        <section aria-label={`演练用例：${selected.titleZh}`} className="space-y-5">
          {/* Header & Run / Reset controls */}
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={getScenarioBadgeVariant(selected.scenarioKind)}>
                      {SCENARIO_LABELS[selected.scenarioKind]}
                    </Badge>
                    <Badge variant="outline">{selected.id}</Badge>
                    <Badge variant="secondary">{selected.behaviorName}</Badge>
                  </div>
                  <CardTitle className="text-base">{selected.titleZh}</CardTitle>
                  <CardDescription className="text-xs leading-relaxed text-foreground/85">
                    {selected.descriptionZh}
                  </CardDescription>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    onClick={() => { setHasExecuted(true) }}
                    size="sm"
                    type="button"
                  >
                    <PlayIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    运行推演
                  </Button>
                  <Button
                    onClick={handleReset}
                    size="sm"
                    type="button"
                    variant="secondary"
                  >
                    <RotateCcwIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    重置
                  </Button>
                </div>
              </div>
            </CardHeader>

            <CardContent className="space-y-4">
              {/* Real hisOperationCatalog metadata */}
              {selected.operation === undefined ? null : (
                <div className="rounded-lg border border-border bg-muted/30 p-3.5 text-xs">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      权威 Operation Catalog 元数据（自动合并自 packages/contracts/src/his-operations.ts）
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={getRiskBadgeVariant(selected.operation.risk)}>
                        risk: {selected.operation.risk}
                      </Badge>
                      <Badge variant="outline">mode: {selected.operation.mode}</Badge>
                      <Badge variant="secondary">handler: {selected.operation.handlerOwner}</Badge>
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <div>
                        <span className="text-muted-foreground">Operation ID：</span>
                        <code className="font-mono font-medium text-foreground">{selected.operation.id}</code>
                      </div>
                      <div>
                        <span className="text-muted-foreground">HTTP：</span>
                        <code className="font-mono text-foreground">
                          {selected.operation.http.method} {selected.operation.http.path}
                        </code>
                      </div>
                      <div>
                        <span className="text-muted-foreground">CLI 命令：</span>
                        <code className="font-mono text-info">{selected.operation.cliCommand}</code>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-muted-foreground">允许岗位：</span>
                        {selected.operation.roles.map(role => (
                          <Badge key={role} variant="secondary">{role}</Badge>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">
                          幂等键: {selected.operation.requirements.idempotency}
                        </Badge>
                        <Badge variant="outline">
                          预期版本 CAS: {selected.operation.requirements.expectedVersions ? '必需' : '可选'}
                        </Badge>
                      </div>
                      <div>
                        <span className="text-muted-foreground">Skill 归属：</span>
                        <code className="font-mono text-foreground">{selected.operation.skill}</code>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Actor context & preconditions */}
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="rounded-lg border border-border bg-card p-3.5 text-xs">
                  <div className="mb-2 flex items-center gap-1.5 font-semibold text-foreground">
                    <UserCheckIcon aria-hidden="true" className="size-3.5 text-info" />
                    调用岗位与隔离上下文（Actor Context）
                  </div>
                  <dl className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">调用岗位（roleCode）</dt>
                      <dd><Badge variant="info">{selected.actorContext.roleCode}</Badge></dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">合成执业人员</dt>
                      <dd className="font-medium text-foreground">{selected.actorContext.practitionerLabel}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">Workspace / Epoch 隔离</dt>
                      <dd className="font-mono text-foreground">
                        {selected.actorContext.workspaceId} / {selected.actorContext.epoch}
                      </dd>
                    </div>
                    {selected.actorContext.responsibilityMatch === undefined ? null : (
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-muted-foreground">是否主接诊责任医生</dt>
                        <dd>
                          <Badge variant={selected.actorContext.responsibilityMatch ? 'success' : 'destructive'}>
                            {selected.actorContext.responsibilityMatch ? '是（主接诊医生匹配）' : '否（非责任医生越权）'}
                          </Badge>
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>

                <div className="rounded-lg border border-border bg-card p-3.5 text-xs">
                  <div className="mb-2 flex items-center gap-1.5 font-semibold text-foreground">
                    <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-info" />
                    前置条件清单（Preconditions）
                  </div>
                  {selected.preconditions.length === 0 ? (
                    <p className="text-muted-foreground">无额外前置条件。</p>
                  ) : (
                    <ul className="space-y-1.5 text-foreground/90">
                      {selected.preconditions.map(item => (
                        <li className="flex items-start gap-2" key={item}>
                          <span aria-hidden="true" className="mt-1 size-1.5 shrink-0 rounded-full bg-info" />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              {/* Request payload (read-only structured / JSON toggle) */}
              <div className="rounded-lg border border-border bg-card p-3.5 text-xs">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <Code2Icon aria-hidden="true" className="size-3.5 text-info" />
                    输入参数与保护头（只读静态合同载荷）
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      onClick={() => { setInputViewMode('structured') }}
                      size="sm"
                      type="button"
                      variant={inputViewMode === 'structured' ? 'default' : 'outline'}
                    >
                      结构化预览
                    </Button>
                    <Button
                      onClick={() => { setInputViewMode('json') }}
                      size="sm"
                      type="button"
                      variant={inputViewMode === 'json' ? 'default' : 'outline'}
                    >
                      JSON 预览
                    </Button>
                  </div>
                </div>

                {inputViewMode === 'json' ? (
                  <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">
                    {JSON.stringify(selected.request, null, 2)}
                  </pre>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2 rounded bg-muted/40 px-2.5 py-1.5">
                      <span className="text-muted-foreground">Idempotency-Key：</span>
                      <code className="font-mono text-foreground">{selected.request.idempotencyKey}</code>
                      {selected.request.expectedVersions === undefined ? null : (
                        <>
                          <span className="text-muted-foreground">· Expected-Versions：</span>
                          {Object.entries(selected.request.expectedVersions).map(([res, ver]) => (
                            <Badge key={res} variant="outline">{res} @ v{ver}</Badge>
                          ))}
                        </>
                      )}
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-border text-muted-foreground">
                            <th className="py-1.5 pr-3 font-medium">参数名</th>
                            <th className="py-1.5 font-medium">静态示例值</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.entries(selected.request.input).map(([key, val]) => (
                            <tr className="border-b border-border/50" key={key}>
                              <td className="py-1.5 pr-3 font-mono font-medium text-foreground">{key}</td>
                              <td className="py-1.5 font-mono text-muted-foreground">{formatInputValue(val)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>

              {/* Cross-model links */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  {ownerObject === undefined ? null : (
                    <PortalLink
                      className="inline-flex items-center gap-1 font-medium text-info hover:underline"
                      to={`/ontology/?object=${encodeURIComponent(ownerObject.name)}`}
                    >
                      查看所属对象：{ownerObject.displayName}
                      <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                    </PortalLink>
                  )}
                  <PortalLink
                    className="inline-flex items-center gap-1 font-medium text-info hover:underline"
                    to="/workflows/"
                  >
                    <GitBranchIcon aria-hidden="true" className="size-3.5" />
                    查看现场普通门诊工作流
                  </PortalLink>
                </div>
                <SourceLink
                  label={`合同测试: ${selected.sourceTestRef}`}
                  meta={meta}
                  path={selected.sourceTestRef}
                />
              </div>
            </CardContent>
          </Card>

          {/* Execution outcome panel */}
          {!hasExecuted ? (
            <Card className="border-dashed">
              <CardContent className="flex flex-wrap items-center justify-between gap-3 py-5 text-xs text-muted-foreground">
                <span>
                  就绪态：点击上方 <strong>「运行推演」</strong> 揭示静态合同结果（HTTP 状态码、错误码、Before / After 状态对照表、产出的 Effects / ME 业务事件、命中 M3 规则与恢复指引）。
                </span>
                <Button onClick={() => { setHasExecuted(true) }} size="sm" type="button" variant="outline">
                  <PlayIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  立即推演
                </Button>
              </CardContent>
            </Card>
          ) : (
            <Card aria-live="polite">
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {didCommitOrRecover ? (
                      <CheckCircle2Icon aria-hidden="true" className="size-4 text-success" />
                    ) : selected.expectedOutcome.outcome === 'ambiguous' ? (
                      <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
                    ) : (
                      <XCircleIcon aria-hidden="true" className="size-4 text-destructive" />
                    )}
                    <CardTitle className="text-base">
                      推演结果：{didCommitOrRecover ? '允许并完成提交 / 恢复' : selected.expectedOutcome.outcome === 'ambiguous' ? '未决未知结果（已阻断重收）' : '服务端校验拒绝 / 阻断'}
                    </CardTitle>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={didCommitOrRecover ? 'success' : selected.expectedOutcome.outcome === 'ambiguous' ? 'warning' : 'destructive'}>
                      HTTP {selected.expectedOutcome.httpStatus}
                    </Badge>
                    {selected.expectedOutcome.errorCode === undefined ? null : (
                      <Badge variant="destructive">{selected.expectedOutcome.errorCode}</Badge>
                    )}
                    {selected.expectedOutcome.reason === undefined ? null : (
                      <Badge variant="outline">{selected.expectedOutcome.reason}</Badge>
                    )}
                    <Badge variant="secondary">{OUTCOME_LABELS[selected.expectedOutcome.outcome]}</Badge>
                    <Badge variant="outline">
                      retryable: {selected.expectedOutcome.retryable ? 'true' : 'false'}
                    </Badge>
                  </div>
                </div>
                <CardDescription className="text-sm text-foreground/90">
                  {selected.expectedOutcome.summaryZh}
                </CardDescription>
              </CardHeader>

              <CardContent className="space-y-5 text-xs">
                {/* Recovery guidance callout */}
                {selected.expectedOutcome.recoveryGuidanceZh === undefined ? null : (
                  <Alert className="border-warning/50 bg-warning/10">
                    <ShieldAlertIcon aria-hidden="true" className="size-4 text-warning" />
                    <AlertTitle>受控恢复指引（Recovery Guidance）</AlertTitle>
                    <AlertDescription>{selected.expectedOutcome.recoveryGuidanceZh}</AlertDescription>
                  </Alert>
                )}

                {/* Before / After state diff table */}
                <div className="space-y-2">
                  <div className="font-semibold text-foreground">Before / After 状态变化对照表</div>
                  <div className="overflow-x-auto rounded-md border border-border">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-border bg-muted/50 text-muted-foreground">
                          <th className="px-3 py-2 font-medium">资源 / 业务对象</th>
                          <th className="px-3 py-2 font-medium">Before（推演前）</th>
                          <th className="px-3 py-2 font-medium">After（推演后）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {beforeAfterRows.map(row => (
                          <tr className="border-b border-border/60 align-top" key={`${row.resource}:${row.after}`}>
                            <td className="px-3 py-2 font-mono font-medium text-foreground">{row.resource}</td>
                            <td className="px-3 py-2 text-muted-foreground">{row.before}</td>
                            <td
                              className={`px-3 py-2 font-medium ${
                                row.kind === 'unchanged' ? 'text-muted-foreground' : 'text-success'
                              }`}
                            >
                              {row.after}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Effects & ME Business Events + Related M3 Rules */}
                <div className="grid gap-4 lg:grid-cols-2">
                  <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
                    <div className="font-semibold text-foreground">Effects 与业务事件（ME Domain Events）</div>
                    {selected.expectedOutcome.effects.length === 0 ? (
                      <p className="text-muted-foreground">持久化 Effects：无（0 条写入副作用，完整保留既有草稿与基线状态）。</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {selected.expectedOutcome.effects.map(effect => (
                          <li className="flex flex-wrap items-center gap-1.5" key={`${effect.resource}:${effect.note}`}>
                            <Badge variant={effect.kind === 'created' ? 'success' : 'info'}>{effect.kind}</Badge>
                            <code className="font-mono text-foreground">{effect.resource}</code>
                            <span className="text-muted-foreground">— {effect.note}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="border-t border-border pt-2">
                      <div className="mb-1 font-medium text-foreground">业务事件（ME）：</div>
                      {linkedEvents.length === 0 ? (
                        <p className="text-muted-foreground">该动作未声明独立 ME 领域事件。</p>
                      ) : didCommitOrRecover ? (
                        <div className="space-y-1.5">
                          {linkedEvents.map(ev => (
                            <div className="rounded border border-border bg-card p-2" key={ev.id}>
                              <div className="flex flex-wrap items-center justify-between gap-1">
                                <span className="font-mono font-semibold text-foreground">{ev.name}</span>
                                <Badge variant="success">已产出 · {ev.orderingSemantic}</Badge>
                              </div>
                              <div className="mt-0.5 text-muted-foreground">{ev.label}</div>
                              {ev.outboxKind === undefined ? null : (
                                <div className="mt-0.5 font-mono text-[11px] text-info">
                                  outbox: {ev.outboxKind}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-muted-foreground">
                          本次请求未提交（outcome = <code>{selected.expectedOutcome.outcome}</code>），未产出
                          {' '}
                          {linkedEvents.map(ev => ev.name).join(' / ')}
                          {' '}
                          等业务事件。
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
                    <div className="font-semibold text-foreground">命中的业务规则（M3 Business Rules）</div>
                    {selected.relatedRules.length === 0 ? (
                      <p className="text-muted-foreground">该样例未额外标注特定门禁规则。</p>
                    ) : (
                      <div className="space-y-2">
                        {selected.relatedRules.map(relRule => {
                          const fullRule = ruleById.get(relRule.id)
                          return (
                            <div className="rounded border border-border bg-card p-2.5" key={relRule.id}>
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="font-semibold text-foreground">{relRule.name}</span>
                                <Badge variant="outline">{relRule.id}</Badge>
                              </div>
                              {fullRule !== undefined && fullRule.errorCodes.length > 0 ? (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {fullRule.errorCodes.map(code => (
                                    <Badge key={code} variant="destructive">{code}</Badge>
                                  ))}
                                </div>
                              ) : null}
                              {fullRule === undefined ? null : (
                                <div className="mt-1 rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                                  {fullRule.expression}
                                </div>
                              )}
                              {relRule.violationMessage === undefined ? null : (
                                <p className="mt-1 text-muted-foreground">{relRule.violationMessage}</p>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* Deterministic sample response */}
                <div className="space-y-1.5">
                  <div className="font-semibold text-foreground">确定性示例响应（Sample Response）</div>
                  <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">
                    {JSON.stringify(selected.expectedOutcome.sampleResponse, null, 2)}
                  </pre>
                </div>
              </CardContent>
            </Card>
          )}
        </section>
      )}
    </div>
  )
}

function ActionPlaygroundWithRouter({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams()
  const setFixtureParam = useCallback(
    (fixtureId: string) => {
      setSearchParams(
        prev => {
          const next = new URLSearchParams(prev)
          next.set('fixture', fixtureId)
          next.delete('operation')
          return next
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )
  return (
    <ActionPlaygroundView
      meta={meta}
      projection={projection}
      searchParams={searchParams}
      setFixtureParam={setFixtureParam}
    />
  )
}

function ActionPlaygroundStandalone({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [searchParams, setSearchParams] = useState<URLSearchParams>(() =>
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams(),
  )
  const setFixtureParam = useCallback((fixtureId: string) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.set('fixture', fixtureId)
      next.delete('operation')
      return next
    })
  }, [])
  return (
    <ActionPlaygroundView
      meta={meta}
      projection={projection}
      searchParams={searchParams}
      setFixtureParam={setFixtureParam}
    />
  )
}

export function ActionPlayground({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return <ActionPlaygroundWithRouter meta={meta} projection={projection} />
  }
  return <ActionPlaygroundStandalone meta={meta} projection={projection} />
}
