import ActivityIcon from 'kubai-icons-react/line/icons/activity'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { PORTAL_ROUTES } from '../lib/portal-routes.ts'
import { PortalLink } from './portal/portal-link.tsx'
import { PortalShell } from './portal/portal-shell.tsx'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

export interface AgentSurfaceStats {
  readonly totalOperations: number
  readonly byRisk: { readonly read: number; readonly write: number; readonly highRiskWrite: number }
  readonly byMode: { readonly query: number; readonly draft: number; readonly preview: number; readonly propose: number; readonly command: number }
  readonly skills: readonly { readonly skill: string; readonly count: number }[]
}

export function AgentSurfaceOverview({
  stats,
  meta,
}: {
  stats: AgentSurfaceStats
  meta: PortalBuildMeta
}): React.JSX.Element {
  return (
    <PortalShell
      meta={meta}
      sourceLabel="his-operations.ts"
      sourcePath="packages/contracts/src/his-operations.ts"
      viewId="agent-overview"
    >
      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <PortalLink
            className="group rounded-xl border border-info/35 bg-info/5 p-4 transition-colors hover:border-info hover:bg-info/10"
            to={PORTAL_ROUTES.operations}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-foreground">
                <TerminalIcon aria-hidden="true" className="size-4 text-info" />
                <span>HIS Operation 分面树目录（{stats.totalOperations} 项）</span>
              </div>
              <ArrowRightIcon aria-hidden="true" className="size-4 text-info transition-transform group-hover:translate-x-0.5" />
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              按业务域 → 资源前缀 → Operation 浏览全部契约：Zod 输入输出字段树、权限岗位、幂等/乐观锁与 CLI 调用参考。
            </p>
          </PortalLink>

          <PortalLink
            className="group rounded-xl border border-brand/35 bg-brand/5 p-4 transition-colors hover:border-brand hover:bg-brand/10"
            to={PORTAL_ROUTES.traces}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-foreground">
                <ActivityIcon aria-hidden="true" className="size-4 text-brand" />
                <span>Agent 评测轨迹瀑布分析（Waterfall）</span>
              </div>
              <ArrowRightIcon aria-hidden="true" className="size-4 text-brand transition-transform group-hover:translate-x-0.5" />
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              逐轮剖析 TTFT、工具调用、QuickJS 嵌套编排、真值断言与安全红线脱敏审计。
            </p>
          </PortalLink>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base">Clinician Assistant（院内嵌入式协作）</CardTitle>
                <Badge>pi-durable + @ui-sdk/react</Badge>
              </div>
              <CardDescription>与当前登录人类在同一浏览器工作台观察与草稿协作</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-xs leading-relaxed text-muted-foreground">
              <p>后端只读面提供结构化 Clinical Read View（硬隔离 Case Truth）；临床建议经 <code>clinical-changeset.propose</code> 写入提案草稿层，前端通过 <code>@ui-sdk/react</code> 辅助读屏与导航，严禁绕过界面或医生直接触发正式临床写提交。</p>
              <p>页面责任控件统一标记 <code>data-agent-responsibility</code>（兼容已有 <code>data-agent-confirm</code>，提交与破坏性按钮自动携带）；临床采纳与签批仅由登录医生本人在中栏点击，任何确认策略均不可代点。</p>
              <div className="pt-1">
                <PortalLink className="font-medium text-info underline" to="/agent/integration">阅读完整接入与能力边界合同 →</PortalLink>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base">clinmesh CLI（受限任务 Agent 操作面）</CardTitle>
                <Badge variant="secondary">Capability Grant</Badge>
              </div>
              <CardDescription>从权威 Operation Catalog 自动派生命令树，单岗位短期授权</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-xs leading-relaxed text-muted-foreground">
              <p>所有写操作要求幂等键与 expected version；禁止任意 URL、SQL、通用 FHIR Bundle 或任意 method/path/body 写工具。网络超时或结果未知时，必须携带原幂等键查询 receipt 恢复。</p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <PortalLink className="font-medium text-info underline" to="/agent/capabilities">阅读操作与恢复指南 →</PortalLink>
                <SourceLink label="his-operations.ts" meta={meta} path="packages/contracts/src/his-operations.ts" />
              </div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">权威 Operation Catalog 实时分布（构建期派生，零手抄）</CardTitle>
            <CardDescription>统计直接提取自 <code>packages/contracts/src/his-operations.ts</code> 的 {stats.totalOperations} 项规范操作。</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <dt className="text-xs text-muted-foreground">总 Operation 数</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums">{stats.totalOperations}</dd>
              </div>
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <dt className="text-xs text-muted-foreground">read（只读观察）</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums text-info">{stats.byRisk.read}</dd>
              </div>
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <dt className="text-xs text-muted-foreground">write（草稿/可逆写）</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums text-warning">{stats.byRisk.write}</dd>
              </div>
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <dt className="text-xs text-muted-foreground">high-risk-write（高风险）</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums text-destructive">{stats.byRisk.highRiskWrite}</dd>
              </div>
            </dl>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              {stats.skills.map(item => (
                <PortalLink
                  className="rounded-md border border-border px-3 py-2 text-xs transition-colors hover:border-info hover:bg-muted/40"
                  key={item.skill}
                  to={PORTAL_ROUTES.operations}
                >
                  <div className="truncate font-mono text-muted-foreground">{item.skill}</div>
                  <div className="mt-0.5 font-semibold tabular-nums text-foreground">{item.count} 项操作</div>
                </PortalLink>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>
    </PortalShell>
  )
}
