import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch'
import KeyRoundIcon from 'kubai-icons-react/line/icons/key-round'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import LockIcon from 'kubai-icons-react/line/icons/lock'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import PlayIcon from 'kubai-icons-react/line/icons/play'
import ShieldBanIcon from 'kubai-icons-react/line/icons/shield-x'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import WorkflowIcon from 'kubai-icons-react/line/icons/workflow'
import { Badge } from '@clinmesh/ui/components/badge'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Separator } from '@clinmesh/ui/components/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import {
  toActionPlaygroundUrl,
  toEntityHubUrl,
  toOntologyObjectUrl,
} from '../../../lib/portal-routes.ts'
import type { PortalBuildMeta } from '../../source-link.tsx'
import { PortalLink } from '../../portal/portal-link.tsx'
import type {
  OperationCatalogEntry,
  OperationRoleLabelEntry,
  OperationsProjection,
} from '../../../../scripts/extractors/extract-operations.ts'
import {
  AgentTierBadge,
  CopyTextButton,
  MethodBadge,
  ModeBadge,
  OperationSourceLinks,
  RiskBadge,
  SchemaFieldTree,
} from './operation-badges.tsx'
import { OperationConsole } from './operation-console.tsx'
import { countSchemaFields, shortHttpMethod } from './operation-helpers.ts'

export interface OperationDetailPanelProps {
  readonly op: OperationCatalogEntry
  readonly sources: OperationsProjection['sources']
  readonly roleByCode: ReadonlyMap<string, OperationRoleLabelEntry>
  readonly siblings: readonly OperationCatalogEntry[]
  readonly meta: PortalBuildMeta
  readonly onSelectOp: (op: OperationCatalogEntry) => void
}

export function OperationDetailPanel({
  op,
  sources,
  roleByCode,
  siblings,
  meta,
  onSelectOp,
}: OperationDetailPanelProps): React.JSX.Element {
  const activeAction = op.ontologyAction

  return (
    <ScrollArea className="h-full">
      <div
        role="region"
        aria-label={`Operation 参考详情：${op.id}`}
        className="grid gap-6 p-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]"
      >
        <div className="min-w-0 space-y-5">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{op.domainLabel}</span>
              <span aria-hidden="true">/</span>
              <code className="font-mono text-foreground">{op.resource}</code>
              <span aria-hidden="true">/</span>
              <code className="font-mono text-muted-foreground">{op.handlerOwner}</code>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="break-all font-mono text-xl font-semibold tracking-tight text-foreground">
                  {op.id}
                </h2>
                <Badge variant="outline" className="font-mono text-xs">
                  v{op.version}
                </Badge>
              </div>
              <PortalLink
                to={toEntityHubUrl(`op:${op.id}`)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
              >
                <NetworkIcon className="size-3.5" aria-hidden="true" />
                实体枢纽反链
                <ArrowUpRightIcon className="size-3" aria-hidden="true" />
              </PortalLink>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <MethodBadge method={op.method} />
              <code className="break-all rounded bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                {op.path}
              </code>
              <CopyTextButton
                text={`${op.method} ${op.path}`}
                label="复制路径"
                ariaLabel={`复制端点路径 ${op.method} ${op.path}`}
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <RiskBadge risk={op.risk} />
              <ModeBadge mode={op.mode} />
              <AgentTierBadge op={op} />
              {op.commandOperation !== null ? (
                <Badge variant="outline" className="font-mono text-[11px]">
                  cmd: {op.commandOperation}
                </Badge>
              ) : null}
            </div>

            <p className="text-sm leading-relaxed text-muted-foreground">{op.summary}</p>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" aria-label="执行防护契约">
            <div className="rounded-lg border border-border bg-muted/25 p-3">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <KeyRoundIcon className="size-3.5" aria-hidden="true" />
                幂等语义
              </div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {op.idempotency === 'required' ? '必须携带 Idempotency-Key' : '只读 / 无需幂等键'}
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {op.idempotency === 'required' ? '响应丢失须先查原 Command 回执' : '可安全重复调用'}
              </p>
            </div>

            <div className="rounded-lg border border-border bg-muted/25 p-3">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <GitBranchIcon className="size-3.5" aria-hidden="true" />
                并发版本控制
              </div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {op.expectedVersions ? '强校验预期资源版本' : '无乐观锁版本字段'}
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {op.expectedVersions ? '版本陈旧将拒绝并返回冲突' : '不绑定单条资源版本'}
              </p>
            </div>

            <div className="rounded-lg border border-border bg-muted/25 p-3">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <AlertTriangleIcon className="size-3.5" aria-hidden="true" />
                二阶段预览令牌
              </div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {op.previewToken === 'required' ? '必须先 Preview 冻结 Token' : '直提单步执行'}
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {op.previewToken === 'required' ? '禁止跳过人工审阅直接确认' : '无需 commitToken'}
              </p>
            </div>

            <div className="rounded-lg border border-border bg-muted/25 p-3">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                {op.agentTier === 'confirm'
                  ? <LockIcon className="size-3.5 text-destructive" aria-hidden="true" />
                  : op.agentTier === 'deny'
                    ? <ShieldBanIcon className="size-3.5 text-destructive" aria-hidden="true" />
                    : <ShieldCheckIcon className="size-3.5 text-success" aria-hidden="true" />}
                Agent 准入策略
              </div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {op.agentTier === 'confirm'
                  ? '必须人工 1-click 确认'
                  : op.agentTier === 'deny'
                    ? '硬黑名单禁止调用'
                    : '默认允许自动调用'}
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {op.agentTier === 'deny'
                  ? '硬黑名单边界：内置助手永久禁止调用（不可经模型或代码执行调用）'
                  : op.risk === 'high-risk-write'
                    ? 'hisOperationCatalog 高危临床/财务写统一门禁（模型直调确认，不可经代码执行调用）'
                    : op.mode === 'query' && op.risk === 'read'
                      ? '遵循当前岗位受信上下文（工作区开启可选代码执行后允许只读编排）'
                      : '遵循当前岗位受信上下文（仅允许模型直接调用）'}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-xs font-semibold tracking-wide text-foreground">
              授权岗位（{op.roles.length}）
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {op.roles.map((code) => {
                const spec = roleByCode.get(code)
                return (
                  <div
                    key={code}
                    title={spec?.description ?? code}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs"
                  >
                    <span className="font-medium text-foreground">{spec?.nameZh ?? code}</span>
                    <code className="font-mono text-[10px] text-muted-foreground">{code}</code>
                    {spec?.dataScope !== undefined ? (
                      <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                        {spec.dataScope}
                      </Badge>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </div>

          {activeAction !== null ? (
            <div className="space-y-2.5 rounded-lg border border-info/35 bg-info/5 p-3.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <WorkflowIcon className="size-4 text-info" aria-hidden="true" />
                <span className="font-semibold text-foreground">
                  实现本体动作：{activeAction.alias}
                </span>
                <code className="font-mono text-[11px] text-muted-foreground">{activeAction.id}</code>
                <Badge variant="info">{activeAction.objectName}</Badge>
              </div>
              {activeAction.description !== '' ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {activeAction.description}
                </p>
              ) : null}
              {activeAction.rules.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {activeAction.rules.map(rule => (
                    <Badge key={rule.id} variant="outline" className="bg-card text-[11px]">
                      M3 · {rule.alias}
                    </Badge>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <PortalLink
                  to={toOntologyObjectUrl(activeAction.objectId)}
                  className="inline-flex items-center gap-1 rounded-md border border-info/30 bg-card px-2.5 py-1 text-xs font-medium text-info transition-colors hover:bg-info/10"
                >
                  查看本体对象（{activeAction.objectName}）
                  <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                </PortalLink>
                <PortalLink
                  to={toActionPlaygroundUrl({ operation: op.id })}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                >
                  <PlayIcon className="size-3" aria-hidden="true" />
                  {activeAction.hasPlaygroundFixture ? '在动作演练场运行样例' : '打开动作演练场'}
                </PortalLink>
              </div>
            </div>
          ) : null}

          <Separator />

          <div className="space-y-2.5">
            <Tabs defaultValue="input" className="w-full">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">Zod 契约参数树</h3>
                <TabsList>
                  <TabsTrigger value="input">
                    输入参数 ({op.input.fields.length} / {countSchemaFields(op.input.fields)})
                  </TabsTrigger>
                  <TabsTrigger value="output">
                    输出响应 ({op.output.fields.length})
                  </TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="input" className="mt-2.5">
                <SchemaFieldTree tree={op.input} />
              </TabsContent>
              <TabsContent value="output" className="mt-2.5">
                <SchemaFieldTree tree={op.output} emptyLabel="响应无嵌套对象字段" />
              </TabsContent>
            </Tabs>
          </div>
        </div>

        <div className="min-w-0 space-y-4">
          <OperationConsole op={op} />

          <div className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <LayersIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span>源码、契约与 Skill 锚点</span>
              </div>
              <PortalLink
                to={toEntityHubUrl(`op:${op.id}`)}
                className="inline-flex items-center gap-1 font-mono text-[11px] text-info hover:underline"
              >
                op:{op.id}
                <ArrowUpRightIcon className="size-3" aria-hidden="true" />
              </PortalLink>
            </div>
            <OperationSourceLinks op={op} sources={sources} meta={meta} />
          </div>

          {siblings.length > 1 ? (
            <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-foreground">
                  同资源关联操作（{op.resource}）
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {siblings.length} 项
                </span>
              </div>
              <div className="space-y-1">
                {siblings.map((sib) => {
                  const isCurrent = sib.id === op.id
                  const methodTag = shortHttpMethod(sib.method)
                  return (
                    <button
                      key={sib.id}
                      type="button"
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => onSelectOp(sib)}
                      className={`flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        isCurrent
                          ? 'bg-accent font-semibold text-accent-foreground'
                          : 'hover:bg-muted/80'
                      }`}
                    >
                      <span className={`w-8 shrink-0 font-mono text-[10px] font-bold ${methodTag.tone}`}>
                        {methodTag.text}
                      </span>
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{sib.id}</code>
                      <RiskBadge risk={sib.risk} />
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </ScrollArea>
  )
}
