import type { AgentWriteApprovalSettingItem } from '@clinmesh/contracts/agent-actions'
import type { SessionContext } from '@clinmesh/contracts/his'
import type {
  AgentWriteApprovalMode,
  OperationOwnerModule,
} from '@clinmesh/contracts/runtime-assembly'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { runtimeCapabilityQueryKeys } from '../../shell/runtime-capabilities.ts'
import {
  SettingsCard,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  AgentActionPendingApprovalsPanel,
  dataGovernanceQueryKeys,
  getAgentWriteApproval,
  updateAgentWriteApproval,
} from '../data-governance/index.ts'

const OWNER_MODULE_LABELS: Readonly<Record<OperationOwnerModule, { readonly zh: string; readonly en: string }>> = {
  kernel: { zh: '内核与入站可靠性', en: 'Kernel & Inbound Reliability' },
  identity: { zh: '身份与权限', en: 'Identity & Access' },
  'hospital-catalog': { zh: '医院目录与参考数据', en: 'Hospital & Reference Catalog' },
  'data-governance': { zh: '数据治理与装配', en: 'Data Governance & Assembly' },
  'clinical-evidence': { zh: '临床证据', en: 'Clinical Evidence' },
  cds: { zh: '临床决策支持', en: 'Clinical Decision Support' },
  diagnostics: { zh: '检验检查与影像病理', en: 'Diagnostics & Imaging' },
  pharmacy: { zh: '药房与医嘱', en: 'Pharmacy & Orders' },
  billing: { zh: '收费、耗材预计与预留', en: 'Billing, Estimates & Reservations' },
  'drg-cn': { zh: 'DRG 分组与病案复核', en: 'DRG Grouping & Review' },
  'remote-distribution': { zh: '远端分发', en: 'Remote Distribution' },
  previsit: { zh: '预问诊', en: 'Previsit' },
  outpatient: { zh: '门诊诊疗', en: 'Outpatient Clinical' },
  inpatient: { zh: '住院与手术', en: 'Inpatient & Surgery' },
  'longitudinal-care': { zh: '纵向照护', en: 'Longitudinal Care' },
  'clinical-proposal': { zh: '待签批变更', en: 'Clinical Proposal' },
  'case-simulation': { zh: '病例演练与数据准备', en: 'Case Preparation' },
  'agent-runtime': { zh: '智能体运行时', en: 'Agent Runtime' },
  voice: { zh: '实时语音', en: 'Voice' },
  'fhir-interop': { zh: 'FHIR 互操作', en: 'FHIR Interoperability' },
  'collaboration-canvas': { zh: '协作画布', en: 'Collaboration Canvas' },
  'imaging-viewer': { zh: '影像阅片器', en: 'Imaging Viewer' },
  lakehouse: { zh: '临床科研', en: 'Clinical Research' },
  'agent-mirage': { zh: '虚拟视图', en: 'Agent Mirage' },
  'medical-spatial': { zh: '影像空间工作台', en: 'Medical Spatial' },
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly value: AgentWriteApprovalMode
  readonly zh: string
  readonly en: string
}> = [
  { value: 'per-item', zh: '逐条审批', en: 'Per-item' },
  { value: 'batch', zh: '批量确认', en: 'Batch' },
  { value: 'auto', zh: '免审批', en: 'Auto' },
]

function makeIdempotencyKey(): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return `agent-write-approval-${randomPart}`
}

export interface AgentWriteApprovalSettingsPageProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}

export function AgentWriteApprovalSettingsPage({
  locale,
  session,
}: AgentWriteApprovalSettingsPageProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()

  const [draftOverrides, setDraftOverrides] = useState<Record<string, AgentWriteApprovalMode>>({})
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)

  const approvalSettingsQuery = useQuery({
    queryKey: [
      ...dataGovernanceQueryKeys.agentWriteApproval,
      session.actor.workspaceId,
      session.actor.epoch,
    ],
    queryFn: ({ signal }) => getAgentWriteApproval(signal),
    enabled: isAdmin,
    retry: false,
  })

  const items = useMemo(
    () => approvalSettingsQuery.data?.items ?? [],
    [approvalSettingsQuery.data?.items],
  )

  const effectiveModes = useMemo(() => {
    const result: Record<string, AgentWriteApprovalMode> = {}
    for (const item of items) {
      result[item.operationId] = draftOverrides[item.operationId] ?? item.mode
    }
    return result
  }, [draftOverrides, items])

  const changedEntries = useMemo(() => {
    const changed: Record<string, AgentWriteApprovalMode> = {}
    for (const item of items) {
      const next = effectiveModes[item.operationId]
      if (next !== undefined && next !== item.mode) {
        changed[item.operationId] = next
      }
    }
    return changed
  }, [effectiveModes, items])

  const changedCount = Object.keys(changedEntries).length

  const groupedByModule = useMemo(() => {
    const map = new Map<OperationOwnerModule, AgentWriteApprovalSettingItem[]>()
    for (const item of items) {
      const existing = map.get(item.ownerModule)
      if (existing === undefined) {
        map.set(item.ownerModule, [item])
      } else {
        existing.push(item)
      }
    }
    return [...map.entries()].map(([moduleId, moduleItems]) => ({
      moduleId,
      label: OWNER_MODULE_LABELS[moduleId]?.[zh ? 'zh' : 'en'] ?? moduleId,
      items: moduleItems,
    }))
  }, [items, zh])

  const saveMutation = useMutation({
    mutationFn: () => {
      const current = approvalSettingsQuery.data
      if (current === undefined) {
        throw new Error(zh ? '尚未加载审批设置' : 'Approval settings not loaded')
      }
      return updateAgentWriteApproval(
        {
          expectedAssemblyVersion: current.assemblyVersion,
          operations: changedEntries,
        },
        makeIdempotencyKey(),
      )
    },
    onSuccess: async () => {
      setDraftOverrides({})
      setSaveError(null)
      setSaveNotice(
        zh
          ? '第 ② 档审批设置已保存并写入审计日志，新提出的提议将立即按最新模式冻结。'
          : 'Tier-2 approval settings saved and audited. New proposals will use the updated modes immediately.',
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.agentWriteApproval }),
        queryClient.invalidateQueries({ queryKey: runtimeCapabilityQueryKeys.capabilities }),
      ])
    },
    onError: (error) => {
      setSaveNotice(null)
      setSaveError(
        error instanceof Error
          ? error.message
          : (zh ? '保存第 ② 档审批设置失败' : 'Failed to save Tier-2 approval settings'),
      )
    },
  })

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6" data-testid="agent-write-approval-page">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheckIcon aria-hidden="true" className="size-5 text-primary" />
            <h2 className="text-lg font-semibold text-foreground">
              {zh ? '第 ② 档审批设置' : 'Tier-2 Action Approval Settings'}
            </h2>
            <SettingsScopeBadge locale={locale} scope="workspace" />
          </div>
          <p className="text-xs text-muted-foreground">
            {zh
              ? '按操作目录派生的第 ② 档非临床事实写入操作逐项配置审批模式（逐条审批、批量确认或免审批）；高危写入不在此列且始终要求原位人工签批。'
              : 'Configure per-operation approval mode (per-item, batch, or auto) for catalog-derived Tier-2 non-clinical-fact writes. High-risk writes never appear here.'}
          </p>
        </div>
      </div>

      {isAdmin ? (
        <SettingsSection
          description={
            zh
              ? '清单按所属模块自动分组；修改模块、数据包或部署策略时保留已保存的审批设置。'
              : 'Grouped by owning module directly from the operation catalog; preserved across module, pack, and policy updates.'
          }
          title={(
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {zh ? '按模块配置第 ② 档操作模式' : 'Per-Operation Approval Modes by Module'}
                </h3>
                {approvalSettingsQuery.data !== undefined ? (
                  <Badge className="font-mono text-[11px]" variant="outline">
                    {zh ? `共 ${items.length} 项` : `${items.length} ops`}
                  </Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {changedCount > 0 ? (
                  <Button
                    disabled={saveMutation.isPending}
                    onClick={() => {
                      setDraftOverrides({})
                      setSaveError(null)
                      setSaveNotice(null)
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                    {zh ? '重置未保存改动' : 'Reset'}
                  </Button>
                ) : null}
                <Button
                  data-agent-confirm={zh ? '保存第 ② 档审批设置' : 'Save Tier-2 approval settings'}
                  data-testid="save-agent-write-approval-btn"
                  disabled={changedCount === 0 || saveMutation.isPending || approvalSettingsQuery.isPending}
                  onClick={() => saveMutation.mutate()}
                  size="sm"
                  type="button"
                >
                  <SaveIcon aria-hidden="true" className="size-3.5" />
                  {saveMutation.isPending
                    ? (zh ? '保存中…' : 'Saving…')
                    : changedCount > 0
                      ? (zh ? `保存审批设置（${changedCount} 项变更）` : `Save (${changedCount})`)
                      : (zh ? '保存审批设置' : 'Save settings')}
                </Button>
              </div>
            </div>
          )}
        >
          <div className="space-y-4">
            {saveError !== null ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? '保存失败' : 'Save failed'}</AlertTitle>
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            ) : null}
            {saveNotice !== null ? (
              <Alert data-testid="agent-write-approval-saved-alert">
                <CheckCircle2Icon aria-hidden="true" />
                <AlertTitle>{zh ? '审批设置已更新' : 'Approval settings updated'}</AlertTitle>
                <AlertDescription>{saveNotice}</AlertDescription>
              </Alert>
            ) : null}

            {approvalSettingsQuery.isPending ? (
              <SettingsCard>
                <div className="space-y-3 p-4">
                  <Skeleton className="h-5 w-48" />
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              </SettingsCard>
            ) : approvalSettingsQuery.isError ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? '无法读取第 ② 档审批设置' : 'Failed to load approval settings'}</AlertTitle>
                <AlertDescription>
                  {approvalSettingsQuery.error instanceof Error
                    ? approvalSettingsQuery.error.message
                    : (zh ? '请稍后重试。' : 'Please retry.')}
                </AlertDescription>
              </Alert>
            ) : (
              groupedByModule.map(group => (
                <div
                  data-testid={`approval-module-group-${group.moduleId}`}
                  key={group.moduleId}
                >
                  <SettingsCard>
                    <div className="flex items-center justify-between border-b bg-muted/20 px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">{group.label}</span>
                        <Badge className="font-mono text-[11px]" variant="outline">{group.moduleId}</Badge>
                      </div>
                      <Badge variant="secondary">{group.items.length}</Badge>
                    </div>
                    <div className="divide-y">
                      {group.items.map((item) => {
                        const activeMode = effectiveModes[item.operationId] ?? item.mode
                        const isDirty = activeMode !== item.mode
                        return (
                          <div
                            className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                            data-testid={`approval-op-row-${item.operationId}`}
                            key={item.operationId}
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-xs font-semibold text-foreground">
                                  {item.operationId}
                                </span>
                                {isDirty ? (
                                  <Badge variant="secondary">{zh ? '待保存' : 'Unsaved'}</Badge>
                                ) : null}
                              </div>
                              <p className="text-xs text-muted-foreground">{item.summary}</p>
                              <div className="flex flex-wrap gap-1">
                                {item.roles.map(role => (
                                  <Badge className="font-mono text-[10px]" key={role} variant="outline">
                                    {role}
                                  </Badge>
                                ))}
                              </div>
                            </div>

                            <div
                              aria-label={zh ? `${item.operationId} 审批模式` : `Approval mode for ${item.operationId}`}
                              className="flex shrink-0 items-center gap-1 self-end sm:self-center"
                              role="group"
                            >
                              {MODE_OPTIONS.map(option => (
                                <Button
                                  aria-pressed={activeMode === option.value}
                                  data-testid={`approval-mode-${item.operationId}-${option.value}`}
                                  disabled={saveMutation.isPending}
                                  key={option.value}
                                  onClick={() => {
                                    setSaveNotice(null)
                                    setSaveError(null)
                                    setDraftOverrides(current => ({
                                      ...current,
                                      [item.operationId]: option.value,
                                    }))
                                  }}
                                  size="sm"
                                  type="button"
                                  variant={activeMode === option.value ? 'default' : 'outline'}
                                >
                                  {zh ? option.zh : option.en}
                                </Button>
                              ))}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </SettingsCard>
                </div>
              ))
            )}
          </div>
        </SettingsSection>
      ) : (
        <Alert>
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '仅管理员可修改第 ② 档审批设置' : 'Administrator role required to edit approval settings'}</AlertTitle>
          <AlertDescription>
            {zh
              ? '您可在下方查看并处理属于当前岗位与访问范围的待批准第 ② 档操作提议。'
              : 'You can review and approve pending Tier-2 action proposals assigned to your current role below.'}
          </AlertDescription>
        </Alert>
      )}

      <SettingsSection
        description={
          zh
            ? '汇总展示当前执业岗位有权限处理的全部待批准提议；审批模式为「批量确认」的提议支持勾选后一键批量批准，逐条审批的提议仅支持单条确认。'
            : 'Pending proposals eligible for your current role. Batch-mode proposals can be selected and approved together; per-item proposals must be approved individually.'
        }
        title={(
          <h3 className="text-sm font-semibold text-foreground">
            {zh ? '当前岗位待批准提议' : 'Pending Proposals for Current Role'}
          </h3>
        )}
      >
        <AgentActionPendingApprovalsPanel
          locale={locale}
          scope="role-summary"
          session={session}
        />
      </SettingsSection>
    </div>
  )
}
