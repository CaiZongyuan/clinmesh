import type { ClinMeshBusinessObjectProjection } from '@clinmesh/ontology/projection'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import InfoIcon from 'kubai-icons-react/line/icons/info'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import { toEntityHubUrl, toOperationUrl } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import type { DerivedStateMachine, OntologyLookup } from './model-helpers.ts'

export interface CrudCoordinationMatrixProps {
  readonly obj: ClinMeshBusinessObjectProjection
  readonly machine: DerivedStateMachine
  readonly lookup: OntologyLookup
  readonly meta: PortalBuildMeta
  readonly onSelectObject: (idOrName: string) => void
}

export function CrudCoordinationMatrix({
  obj,
  machine,
  lookup,
  meta,
  onSelectObject,
}: CrudCoordinationMatrixProps): React.JSX.Element {
  const queryActions = obj.actions.filter(a => a.behaviorType === 'QUERY')
  const incomingAssocs = obj.associations.filter(a => a.direction === 'INCOMING')

  const matrixRows = [
    {
      phase: '创建（Create）',
      badgeVariant: 'success' as const,
      summary:
        obj.automations.length > 0
          ? `由上游事件驱动联动自动物化：${obj.automations.map(a => a.name).join('；')}`
          : obj.name === 'Patient'
            ? '由合成患者档案/挂号入口初始化主索引（FHIR Patient），门诊诊疗期只读引用。'
            : '由上游业务事件原子创建，不对外暴露无约束直建写接口。',
      refs: obj.automations.map(a => ({
        key: a.id,
        label: `${a.id} (${a.triggerEventRef})`,
        href: undefined as string | undefined,
      })),
    },
    {
      phase: '读取（Read）',
      badgeVariant: 'info' as const,
      summary:
        queryActions.length > 0
          ? `提供 ${queryActions.length} 个 M2 查询动作与 ${obj.queries.length} 个 M7 队列视图。`
          : `通过只读 FHIR R5 API（GET /fhir/R5/${obj.fhirResourceType ?? obj.name}）及 ${obj.queries.length} 个 M7 视图检索。`,
      refs: [
        ...queryActions.map(a => ({
          key: a.id,
          label: `${a.alias} (${a.operation?.id ?? a.id})`,
          href: a.operation !== undefined ? toOperationUrl(a.operation.id) : undefined,
        })),
        ...obj.queries.map(q => ({
          key: q.id,
          label: `${q.name} (${q.id})`,
          href: undefined as string | undefined,
        })),
      ],
    },
    {
      phase: '更新（Update）',
      badgeVariant: 'warning' as const,
      summary:
        incomingAssocs.length > 0
          ? `由关联聚合的命令副作用协同推进状态（入向关联：${incomingAssocs.map(a => a.sourceObject.name).join('、')}）。`
          : '状态变更经由受控领域服务与事件联动统一落库，禁止绕过状态机直接改表。',
      refs: obj.storageMappings.flatMap(m =>
        m.tableMappings.map(t => ({
          key: `${m.id}:${t.tableName}`,
          label: `表 ${t.tableName} (${t.tableRole})`,
          href: undefined as string | undefined,
        })),
      ),
    },
    {
      phase: '归档 / 终结（Archive）',
      badgeVariant: 'secondary' as const,
      summary: `声明终态：${obj.lifecycle[obj.lifecycle.length - 1] ?? 'archived'}。受聚合不变量约束，历史记录留痕不可物理删改。`,
      refs: obj.invariants.map(inv => ({
        key: inv.name,
        label: `${inv.name} (${inv.enforcedAt})`,
        href: undefined as string | undefined,
      })),
    },
  ]

  return (
    <div aria-label={`${obj.name} 生命周期与协同动作矩阵`} className="space-y-4" role="region">
      {/* Declared M1 lifecycle enum strip */}
      <Card size="sm">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">
            声明生命周期枚举（M1 lifecycle · 共 {machine.nodes.length} 态）
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-2">
          {machine.nodes.map((node, idx) => (
            <span className="inline-flex items-center gap-2" key={node.id}>
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs">
                <span className="font-mono font-semibold text-foreground">{node.label}</span>
                <span className="text-muted-foreground">{node.zhHint}</span>
              </span>
              {idx < machine.nodes.length - 1 ? (
                <ArrowRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
              ) : null}
            </span>
          ))}
        </CardContent>
      </Card>

      {/* Create -> Read -> Update -> Archive Coordination Matrix */}
      <Card size="sm">
        <CardHeader className="border-b border-border/60">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <InfoIcon aria-hidden="true" className="size-4 text-info" />
              <span>创建 → 读取 → 更新 → 归档 动作与协同矩阵</span>
            </CardTitle>
            <Badge variant="outline">无本聚合显式状态写命令 · 矩阵视图</Badge>
          </div>
          <CardDescription className="text-xs">
            该对象在当前门诊本体切片中不直接暴露修改自身状态的 M2 Command，以下是它在整个门诊闭环中的生命周期职责与协作入口：
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Table className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead className="h-8 w-40 text-xs">生命周期阶段</TableHead>
                <TableHead className="h-8 text-xs">职责与驱动机制</TableHead>
                <TableHead className="h-8 text-xs">真实绑定实体（M2 / M4 / M7 / MM）</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {matrixRows.map(row => (
                <TableRow key={row.phase}>
                  <TableCell className="align-top">
                    <Badge variant={row.badgeVariant}>{row.phase}</Badge>
                  </TableCell>
                  <TableCell className="align-top leading-relaxed whitespace-normal text-foreground/90">
                    {row.summary}
                  </TableCell>
                  <TableCell className="align-top whitespace-normal">
                    <div className="flex flex-wrap gap-1">
                      {row.refs.length === 0 ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        row.refs.map(ref =>
                          ref.href !== undefined ? (
                            <PortalLink
                              className="inline-flex items-center gap-0.5 rounded bg-info/10 px-1.5 py-0.5 font-mono text-[10px] text-info hover:underline"
                              key={ref.key}
                              to={ref.href}
                            >
                              {ref.label}
                              <ArrowUpRightIcon aria-hidden="true" className="size-2.5" />
                            </PortalLink>
                          ) : (
                            <code
                              className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                              key={ref.key}
                            >
                              {ref.label}
                            </code>
                          ),
                        )
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          {/* Cross-object links that act upon this object + Source & Entity Hub links */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 p-3 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">查看驱动该对象的关联聚合：</span>
              {obj.associations.map(assoc => {
                const target =
                  assoc.direction === 'OUTGOING' ? assoc.targetObject : assoc.sourceObject
                const full = lookup.objectById.get(target.id)
                return (
                  <Button
                    aria-label={`切换到关联对象 ${target.name}（${target.alias}）`}
                    key={assoc.id}
                    onClick={() => { onSelectObject(target.id) }}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <span>
                      {target.alias} ({target.name})
                    </span>
                    {full !== undefined ? (
                      <span className="text-[10px] text-muted-foreground">
                        · {full.actions.length}动作
                      </span>
                    ) : null}
                  </Button>
                )
              })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <PortalLink
                className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                to={toEntityHubUrl(`obj:${obj.id}`)}
              >
                <NetworkIcon aria-hidden="true" className="size-3" />
                实体枢纽反链
              </PortalLink>
              {obj.sourceRefs.map(ref => (
                <SourceLink
                  {...(ref.anchor !== undefined ? { anchor: ref.anchor } : {})}
                  {...(ref.label !== undefined ? { label: ref.label } : {})}
                  key={`${ref.path}:${ref.symbol ?? ref.anchor ?? ''}`}
                  meta={meta}
                  path={ref.path}
                />
              ))}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
