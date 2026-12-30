import type { GuidelineVerificationLevel, ReferenceDataLevel } from '@clinmesh/contracts/runtime-assembly'
import { roleCodeSchema, type RoleCode, type SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@clinmesh/ui/components/hover-card'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  BlocksIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CopyIcon,
  DatabaseIcon,
  GitBranchIcon,
  HistoryIcon,
  InfoIcon,
  LockIcon,
  PackageCheckIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiClientError,
  resetScenario,
  runtimeBootedModulesQueryKey,
  sessionQueryKey,
} from '../../shell/api-client.ts'
import { MedicalSpatialEngineSettingsSlot } from '../../shell/plugin-registry.tsx'
import { runtimeCapabilityQueryKeys } from '../../shell/runtime-capabilities.ts'
import { getRuntimeCapabilities } from '../../shell/runtime-capabilities.ts'
import {
  SettingsCard,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { AgentActionPendingApprovalsPanel } from './agent-action-pending-approvals-panel.tsx'
import {
  checkServerHealth,
  dataGovernanceQueryKeys,
  getAssemblyProfile,
  getCatalogAssets,
  getDataPacks,
  getDeploymentPolicy,
  requestAssemblyRestart,
  rollbackDataPack,
  switchDataPack,
  syncCatalog,
  updateAssemblyProfile,
  updateDeploymentPolicy,
  verifyDataPack,
} from './api.ts'
import {
  MODULE_HOVER_GUIDES,
  PACK_KIND_HOVER_GUIDES,
  PACK_STATUS_HOVER_GUIDES,
  type StructuredHoverGuide,
} from './pack-and-module-guides.ts'
import type {
  AssemblyModuleStatus,
  CatalogPackActivationRecord,
  ClinMeshModuleId,
  DeploymentPolicy,
  DeploymentPolicyKey,
  ModuleTier,
  PackKind,
  PackVerificationReport,
} from './schemas.ts'
import {
  evaluateModuleToggleOff,
  evaluateModuleToggleOn,
  isModuleToggleLocked,
  isRequiredDomainModule,
  resolveAssemblyModules,
  validateAssemblySelection,
  type ClientToggleOffValidation,
} from './topology.ts'

const REFERENCE_DATA_LEVEL_LABELS = {
  full: { zh: '全量参考库', en: 'Full reference library' },
  'builtin-seed': { zh: '内置种子', en: 'Built-in seed' },
  fixture: { zh: '内置夹具', en: 'Built-in fixtures' },
} satisfies Record<ReferenceDataLevel, { zh: string; en: string }>

const GUIDELINE_VERIFICATION_LEVEL_LABELS = {
  'full-text': { zh: '完整原文核验', en: 'Full-text verification' },
  'anchor-fingerprint': { zh: '锚点指纹核验', en: 'Anchor fingerprint verification' },
  unavailable: { zh: '未启用', en: 'Unavailable' },
} satisfies Record<GuidelineVerificationLevel, { zh: string; en: string }>

const MODULE_LABELS: Readonly<Record<ClinMeshModuleId, { readonly zh: string; readonly en: string }>> = {
  identity: { zh: '身份与权限内核', en: 'Identity & RBAC Core' },
  'hospital-catalog': { zh: '医院配置与参考目录', en: 'Hospital Catalog & Reference' },
  'data-governance': { zh: '数据治理与装配中心', en: 'Data Governance & Assembly' },
  'clinical-evidence': { zh: '临床证据、专病包与本地摄取', en: 'Clinical Evidence & Disease Packs' },
  cds: { zh: '临床决策支持与质控', en: 'Clinical Decision Support' },
  diagnostics: { zh: '检验检查与影像病理内核', en: 'Diagnostics & Imaging Kernel' },
  pharmacy: { zh: '处方医嘱与药房库存', en: 'Pharmacy & Medications' },
  billing: { zh: '计费、收费与医保结算', en: 'Billing & Insurance Ledger' },
  'drg-cn': { zh: 'CHS-DRG 3.0 分组与支付测算', en: 'CHS-DRG 3.0 Grouping' },
  'remote-distribution': { zh: '远端分发仓库（Local / S3 / HF）', en: 'Remote Distribution (Local / S3 / HF)' },
  previsit: { zh: '预问诊', en: 'Previsit' },
  outpatient: { zh: '门诊全流程工作台', en: 'Outpatient Workflows' },
  inpatient: { zh: '住院与手术工作台', en: 'Inpatient & Surgery Workflows' },
  'longitudinal-care': { zh: '纵向照护', en: 'Longitudinal Care' },
  'clinical-proposal': { zh: '待签批变更与智能体提案', en: 'Clinical Changeset & Proposals' },
  'case-simulation': { zh: '病例仿真与患者代理引擎', en: 'Case Simulation & Personas' },
  'agent-runtime': { zh: '临床助手与持久化智能体', en: 'Clinician Agent Runtime' },
  voice: { zh: '实时语音听写与播报', en: 'Realtime Voice STT/TTS' },
  'fhir-interop': { zh: 'FHIR R5 互操作门面', en: 'FHIR R5 Interoperability' },
  'collaboration-canvas': { zh: '协作画布（演示 / 表格 / 文档 / 白板）', en: 'Collaboration Canvas (Slides / Sheets / Docs)' },
  'imaging-viewer': { zh: '影像与病理阅片器', en: 'Imaging & Pathology Viewer' },
  lakehouse: { zh: '临床科研', en: 'Clinical Research (Lakehouse)' },
  'agent-mirage': { zh: 'Mirage 虚拟文件系统投影（实验）', en: 'Mirage VFS Projection (Experimental)' },
  'medical-spatial': { zh: 'Medical Spatial 三维影像工作台', en: 'Medical Spatial 3D Imaging' },
}

const TIER_META: readonly {
  readonly tier: ModuleTier
  readonly titleZh: string
  readonly titleEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
}[] = [
  {
    tier: 'core',
    titleZh: '核心基础层（Core · 核心必选）',
    titleEn: 'Core Foundation (Core Locked)',
    descriptionZh: '支撑身份认证、医院配置包与数据治理目录的必需内核模块，锁定开启不可停用。',
    descriptionEn: 'Mandatory L1 kernel modules for authentication, hospital pack resolution, and data governance. Locked ON.',
  },
  {
    tier: 'domain',
    titleZh: '业务领域层（Domain · 标准运行域）',
    titleEn: 'Clinical & Domain Modules (Required Domain)',
    descriptionZh: '服务端运行时默认必需加载的临床与业务领域模块（锁定开启）；点击依赖标签可交互检查完整依赖拓扑。',
    descriptionEn: 'Standard clinical and domain modules unconditionally booted by the server runtime (locked ON). Click dependency chips to inspect the full dependency DAG.',
  },
  {
    tier: 'optional',
    titleZh: '可选插件层（Optional · 按需启停）',
    titleEn: 'Optional Plugins (Toggleable)',
    descriptionZh: '按需启停的可选插件（DRG-CN、远端分发、语音、FHIR R5、协作画布、影像阅片器、临床科研、Mirage 与 Medical Spatial 三维影像）；变更写入 .data/runtime-assembly.json 并于重启后生效。',
    descriptionEn: 'On-demand optional plugins (DRG-CN, Remote Distribution, Voice, FHIR R5, Collaboration Canvas, Imaging Viewer, Clinical Research, Mirage, Medical Spatial 3D); persisted in .data/runtime-assembly.json and activated on restart.',
  },
]

const PACK_KIND_META: readonly {
  readonly kind: PackKind
  readonly titleZh: string
  readonly titleEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
}[] = [
  {
    kind: 'hospital-config-pack',
    titleZh: '医院配置包（Hospital Config Pack）',
    titleEn: 'Hospital Configuration Pack',
    descriptionZh: '声明式科室、药品、检查目录、DRG 支付参数与病历模板，支持按 Epoch 冻结版本。',
    descriptionEn: 'Declarative hospital catalog, medications, services, DRG parameters, and record templates frozen per Epoch.',
  },
  {
    kind: 'reference-package',
    titleZh: '参考标准包（Reference Package）',
    titleEn: 'Reference Data Package',
    descriptionZh: 'ICD-10、医保药品、检验项目与国标值集离线参考包。',
    descriptionEn: 'Offline clinical terminology and coding packages (ICD-10, medications, laboratory codes).',
  },
  {
    kind: 'knowledge-package',
    titleZh: '临床知识包（Knowledge Package）',
    titleEn: 'Clinical Knowledge Package',
    descriptionZh: '临床诊疗指南、专病路径与循证参考语料包。',
    descriptionEn: 'Clinical practice guidelines, care pathways, and curated medical knowledge packs.',
  },
  {
    kind: 'case-pack',
    titleZh: '临床病例包（Case Pack / Golden Case）',
    titleEn: 'Clinical Case Pack',
    descriptionZh: '可复现临床病例、患者画像与隔离的 Case Truth / 评测基线包。',
    descriptionEn: 'Reproducible clinical cases, Patient Personas, and isolated Case Truth / evaluation rubrics.',
  },
  {
    kind: 'dataset-package',
    titleZh: '科研数据包（Dataset Package）',
    titleEn: 'Dataset Package',
    descriptionZh: 'Bronze / Silver / Gold 科研队列与分析数据集包。',
    descriptionEn: 'Versioned Bronze / Silver / Gold analytical cohort and benchmark dataset packages.',
  },
  {
    kind: 'environment-bundle',
    titleZh: '环境组合包（Environment Bundle）',
    titleEn: 'Environment Bundle',
    descriptionZh: '将医院配置、参考目录、指南与病例包锁定为单一可复现环境快照。',
    descriptionEn: 'Composite environment snapshot locking hospital config, references, guidelines, and case packs together.',
  },
]

const DEPLOYMENT_POLICY_ITEMS_META: readonly {
  readonly key: DeploymentPolicyKey
  readonly field: keyof Omit<DeploymentPolicy, 'localFileExportAllowedRoles' | 'patientDocuments'>
  readonly titleZh: string
  readonly titleEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
}[] = [
  {
    key: 'external-llm',
    field: 'externalLlm',
    titleZh: '调用院外大模型',
    titleEn: 'External LLM calls',
    descriptionZh: '关闭后仅允许访问服务端已登记的院内推理端点，保留 SSRF 地址白名单校验。',
    descriptionEn: 'When closed, only server-registered on-prem LLM endpoints are allowed; SSRF allowlist remains active.',
  },
  {
    key: 'cloud-and-browser-voice',
    field: 'cloudAndBrowserVoice',
    titleZh: '云语音与浏览器内置语音识别',
    titleEn: 'Cloud & browser voice',
    descriptionZh: '关闭后同时拦截阿里云百炼云语音与浏览器内置 SpeechRecognition / speechSynthesis。',
    descriptionEn: 'When closed, blocks both Alibaba Bailian cloud voice and browser SpeechRecognition / speechSynthesis.',
  },
  {
    key: 'remote-distribution',
    field: 'remoteDistribution',
    titleZh: '远端分发推送与拉取',
    titleEn: 'Remote distribution push/pull',
    descriptionZh: '控制是否允许向远端 Artifact 仓库推送或拉取数据包。',
    descriptionEn: 'Controls pushing or pulling data packs against remote artifact repositories.',
  },
  {
    key: 'local-file-export',
    field: 'localFileExport',
    titleZh: '导出到本机文件',
    titleEn: 'Local file export',
    descriptionZh: '控制会话 Markdown、产物与科研数据导出到本机文件；关闭时可按角色单独授权白名单。',
    descriptionEn: 'Controls exporting sessions, artifacts, and CSVs to local files; supports per-role allowlist when closed.',
  },
  {
    key: 'plugin-write-business-db',
    field: 'pluginWriteBusinessDb',
    titleZh: '插件把数据写出业务库',
    titleEn: 'Plugin write-out of business DB',
    descriptionZh: '控制可选插件向业务数据库外写出数据的策略边界。',
    descriptionEn: 'Controls whether optional plugins may write data outside the operational business database.',
  },
  {
    key: 'byok-model-keys',
    field: 'byokModelKeys',
    titleZh: '自带模型密钥（BYOK）',
    titleEn: 'BYOK model & voice keys',
    descriptionZh: '控制是否允许用户录入服务端加密个人模型/语音密钥或发起 BYOK 模型请求。',
    descriptionEn: 'Controls saving encrypted personal model/voice keys on the server and running BYOK turns.',
  },
  {
    key: 'local-cli-credentials',
    field: 'localCliCredentials',
    titleZh: '读取本机命令行工具凭证',
    titleEn: 'Local CLI credentials',
    descriptionZh: '控制是否允许服务端读取宿主机 ~/.pi、~/.claude、~/.codex 凭证（sandbox 仅开发模式默认开启）。',
    descriptionEn: 'Controls reading host ~/.pi, ~/.claude, ~/.codex credentials (sandbox dev-mode default only).',
  },
  {
    key: 'external-agent-grants',
    field: 'externalAgentGrants',
    titleZh: '签发外部智能体授权',
    titleEn: 'External agent grants',
    descriptionZh: '控制管理员是否可以签发外部智能体访问令牌（Agent Capability Grant）。',
    descriptionEn: 'Controls issuing external agent capability grants.',
  },
]

const EXPORT_OVERRIDE_ROLE_LABELS: Readonly<
  Record<RoleCode, { readonly labelZh: string; readonly labelEn: string }>
> = {
  administrator: { labelZh: '管理员', labelEn: 'Administrator' },
  cashier: { labelZh: '收费员', labelEn: 'Cashier' },
  'outpatient-doctor': { labelZh: '门诊医生', labelEn: 'Outpatient Doctor' },
  'inpatient-doctor': { labelZh: '住院医生', labelEn: 'Inpatient Doctor' },
  'ward-nurse': { labelZh: '病区护士', labelEn: 'Ward Nurse' },
  'medical-records': { labelZh: '病案室', labelEn: 'Medical Records' },
  'medical-insurance': { labelZh: '医保办', labelEn: 'Medical Insurance' },
  pharmacist: { labelZh: '药师', labelEn: 'Pharmacist' },
  registrar: { labelZh: '挂号员', labelEn: 'Registrar' },
  'triage-nurse': { labelZh: '分诊护士', labelEn: 'Triage Nurse' },
  'followup-nurse': { labelZh: '随访护士', labelEn: 'Follow-up Nurse' },
}

const EXPORT_OVERRIDE_ROLES: readonly {
  readonly code: RoleCode
  readonly labelZh: string
  readonly labelEn: string
}[] = roleCodeSchema.options.map(code => ({
  code,
  ...EXPORT_OVERRIDE_ROLE_LABELS[code],
}))

function sameDeploymentPolicy(left: DeploymentPolicy, right: DeploymentPolicy): boolean {
  const leftRoles = [...new Set(left.localFileExportAllowedRoles)].toSorted()
  const rightRoles = [...new Set(right.localFileExportAllowedRoles)].toSorted()
  return left.externalLlm === right.externalLlm
    && left.cloudAndBrowserVoice === right.cloudAndBrowserVoice
    && left.remoteDistribution === right.remoteDistribution
    && left.localFileExport === right.localFileExport
    && left.pluginWriteBusinessDb === right.pluginWriteBusinessDb
    && left.byokModelKeys === right.byokModelKeys
    && left.localCliCredentials === right.localCliCredentials
    && left.externalAgentGrants === right.externalAgentGrants
    && leftRoles.length === rightRoles.length
    && leftRoles.every((role, idx) => role === rightRoles[idx])
}

interface PackVersionEntry {
  readonly key: string
  readonly packKind: PackKind
  readonly packId: string
  readonly version: string
  readonly title?: string
  readonly classification?: string
  readonly installed: boolean
  readonly declarative: boolean
  readonly contentHash?: string
  readonly canSwitch: boolean
  readonly canVerify: boolean
}

type RestartUiState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'restarting'; readonly message: string }
  | { readonly phase: 'restarted'; readonly message: string }
  | { readonly phase: 'manual'; readonly command: string }
  | { readonly phase: 'error'; readonly message: string }

function sortedIds(ids: readonly ClinMeshModuleId[]): ClinMeshModuleId[] {
  return [...new Set(ids)].toSorted()
}

function sameModuleSet(left: readonly ClinMeshModuleId[], right: readonly ClinMeshModuleId[]): boolean {
  const a = sortedIds(left)
  const b = sortedIds(right)
  if (a.length !== b.length) return false
  return a.every((id, index) => id === b[index])
}

function formatErrorMessage(error: unknown, zh: boolean): string {
  if (error instanceof ApiClientError) {
    return `${error.code}: ${error.message}`
  }
  if (error instanceof Error) return error.message
  return zh ? '操作失败，请稍后重试。' : 'Operation failed. Please try again.'
}

function createIdempotencyKey(prefix: string): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  return `${prefix}-${randomPart}`
}

interface GuideHoverCardProps {
  readonly guide: StructuredHoverGuide
  readonly zh: boolean
  readonly children: React.ReactNode
  readonly triggerLabel?: string
  readonly testId?: string
  readonly side?: 'top' | 'bottom' | 'left' | 'right'
  readonly align?: 'start' | 'center' | 'end'
  readonly focusableChild?: boolean
}

function GuideHoverCard({
  guide,
  zh,
  children,
  triggerLabel,
  testId,
  side = 'top',
  align = 'start',
  focusableChild = false,
}: GuideHoverCardProps): React.JSX.Element {
  const title = zh ? guide.titleZh : guide.titleEn
  const summary = zh ? guide.summaryZh : guide.summaryEn
  const exampleLabel = zh ? guide.exampleLabelZh : guide.exampleLabelEn
  const exampleCode = zh ? guide.exampleCodeZh : guide.exampleCodeEn
  const howToUse = zh ? guide.howToUseZh : guide.howToUseEn

  return (
    <HoverCard closeDelay={120} delay={150}>
      <HoverCardTrigger
        className="inline-flex cursor-help items-center font-normal text-inherit no-underline hover:no-underline"
        render={<span className="inline-flex items-center" tabIndex={focusableChild ? undefined : 0} />}
        {...(triggerLabel === undefined ? {} : { 'aria-label': triggerLabel })}
        {...(testId === undefined ? {} : { 'data-testid': testId })}
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        align={align}
        className="w-80 space-y-2 p-3 text-left text-xs"
        side={side}
      >
        <div className="font-semibold leading-snug text-foreground">{title}</div>
        <p className="leading-relaxed text-muted-foreground">{summary}</p>
        {exampleCode ? (
          <div className="rounded-md border border-border/70 bg-muted/50 px-2.5 py-1.5">
            {exampleLabel ? (
              <div className="text-[10px] font-medium text-muted-foreground">{exampleLabel}</div>
            ) : null}
            <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
              {exampleCode}
            </pre>
          </div>
        ) : null}
        <div className="border-t border-border/60 pt-1.5 text-[11px] leading-relaxed text-foreground/90">
          <span className="font-medium text-info">{zh ? '怎么用：' : 'How to use: '}</span>
          <span>{howToUse}</span>
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}

export interface ModulesAndPacksSettingsPageProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly healthPollIntervalMs?: number
  readonly healthPollTimeoutMs?: number
}

export function ModulesAndPacksSettingsPage({
  locale,
  session,
  healthPollIntervalMs = 600,
  healthPollTimeoutMs = 30_000,
}: ModulesAndPacksSettingsPageProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const isAdmin = session.actor.roleCode === 'administrator'
  const workspaceScope = `workspace:${session.actor.workspaceId}`

  const [draftEnabledModules, setDraftEnabledModules] = useState<ClinMeshModuleId[] | null>(null)
  const [draftDeploymentPolicy, setDraftDeploymentPolicy] = useState<DeploymentPolicy | null>(null)
  const [policySaveNotice, setPolicySaveNotice] = useState<string | null>(null)
  const [policySaveError, setPolicySaveError] = useState<string | null>(null)
  const [focusedModuleId, setFocusedModuleId] = useState<ClinMeshModuleId | null>(null)
  const [toggleBlock, setToggleBlock] = useState<ClientToggleOffValidation | null>(null)
  const [autoEnableNote, setAutoEnableNote] = useState<string | null>(null)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [restartState, setRestartState] = useState<RestartUiState>({ phase: 'idle' })
  const [copiedCommand, setCopiedCommand] = useState(false)

  const [verifyReports, setVerifyReports] = useState<Record<string, PackVerificationReport>>({})
  const [packActionNotice, setPackActionNotice] = useState<string | null>(null)
  const [packActionError, setPackActionError] = useState<string | null>(null)
  const [pendingApplyPack, setPendingApplyPack] = useState<PackVersionEntry | null>(null)
  const [pendingRollbackPack, setPendingRollbackPack] = useState<CatalogPackActivationRecord | null>(null)

  const pollCancelledRef = useRef(false)
  useEffect(() => {
    pollCancelledRef.current = false
    return () => {
      pollCancelledRef.current = true
    }
  }, [])

  const assemblyQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.assemblyProfile,
    queryFn: ({ signal }) => getAssemblyProfile(signal),
    enabled: isAdmin,
  })

  const deploymentPolicyQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.deploymentPolicy,
    queryFn: ({ signal }) => getDeploymentPolicy(signal),
    enabled: isAdmin,
    retry: false,
  })

  const capabilitiesQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.capabilities,
    queryFn: ({ signal }) => getRuntimeCapabilities(signal),
    enabled: isAdmin,
    retry: false,
  })

  const packsQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.packs('all'),
    queryFn: ({ signal }) => getDataPacks(undefined, signal),
    enabled: isAdmin,
  })

  const assetsQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.catalogAssets,
    queryFn: ({ signal }) => getCatalogAssets(signal),
    enabled: isAdmin,
  })

  const serverDeploymentPolicy = deploymentPolicyQuery.data?.policy ?? assemblyQuery.data?.deploymentPolicy ?? null
  const serverDeploymentPolicyKey = serverDeploymentPolicy === null ? '' : JSON.stringify(serverDeploymentPolicy)

  useEffect(() => {
    if (serverDeploymentPolicy !== null) {
      setDraftDeploymentPolicy({
        ...serverDeploymentPolicy,
        localFileExportAllowedRoles: [...serverDeploymentPolicy.localFileExportAllowedRoles],
      })
    }
    // Sync deployment policy draft when server state updates
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverDeploymentPolicyKey])

  const effectiveDeploymentPolicy = draftDeploymentPolicy ?? serverDeploymentPolicy
  const isDeploymentPolicyDirty = serverDeploymentPolicy !== null
    && effectiveDeploymentPolicy !== null
    && !sameDeploymentPolicy(serverDeploymentPolicy, effectiveDeploymentPolicy)

  const updateDeploymentPolicyMutation = useMutation({
    mutationFn: (policy: DeploymentPolicy) => updateDeploymentPolicy(
      {
        externalLlm: policy.externalLlm,
        cloudAndBrowserVoice: policy.cloudAndBrowserVoice,
        remoteDistribution: policy.remoteDistribution,
        localFileExport: policy.localFileExport,
        localFileExportAllowedRoles: policy.localFileExportAllowedRoles,
        pluginWriteBusinessDb: policy.pluginWriteBusinessDb,
        byokModelKeys: policy.byokModelKeys,
        localCliCredentials: policy.localCliCredentials,
        externalAgentGrants: policy.externalAgentGrants,
      },
      createIdempotencyKey('deployment-policy'),
    ),
    onMutate: () => {
      setPolicySaveError(null)
      setPolicySaveNotice(null)
    },
    onSuccess: async (result) => {
      setPolicySaveError(null)
      setPolicySaveNotice(
        zh
          ? '8 项部署策略已审计保存至 .data/runtime-assembly.json 并立即生效。'
          : 'Deployment policy saved with audit log to .data/runtime-assembly.json and is active immediately.',
      )
      queryClient.setQueryData(dataGovernanceQueryKeys.deploymentPolicy, result.data)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.assemblyProfile }),
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.capabilities }),
        queryClient.invalidateQueries({ queryKey: runtimeCapabilityQueryKeys.credentials }),
        queryClient.invalidateQueries({ queryKey: ['voice-config'] }),
        queryClient.invalidateQueries({ queryKey: ['llm-provider-status'] }),
        queryClient.invalidateQueries({ queryKey: ['llm-provider-catalog'] }),
        queryClient.invalidateQueries({ queryKey: ['open-artifact-status'] }),
      ])
    },
    onError: (error) => {
      setPolicySaveError(formatErrorMessage(error, zh))
    },
  })
  const desiredModules = assemblyQuery.data?.desiredProfile.enabledModules ?? null
  const desiredModulesKey = desiredModules === null ? '' : sortedIds(desiredModules).join(',')

  useEffect(() => {
    if (desiredModules !== null) {
      setDraftEnabledModules(sortedIds(desiredModules))
    }
    // Sync draft whenever server desired profile changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desiredModulesKey])

  const modules = useMemo<readonly AssemblyModuleStatus[]>(() => {
    if (assemblyQuery.data === undefined) return []
    return resolveAssemblyModules(assemblyQuery.data)
  }, [assemblyQuery.data])

  const effectiveDraft = useMemo<ClinMeshModuleId[]>(() => {
    if (draftEnabledModules !== null) return draftEnabledModules
    if (desiredModules !== null) return sortedIds(desiredModules)
    return []
  }, [desiredModules, draftEnabledModules])

  const effectiveDraftSet = useMemo(() => new Set<ClinMeshModuleId>(effectiveDraft), [effectiveDraft])
  const activeBootSet = useMemo(
    () => new Set<ClinMeshModuleId>(assemblyQuery.data?.activeModules ?? []),
    [assemblyQuery.data?.activeModules],
  )

  const isDirty = useMemo(() => {
    if (desiredModules === null || draftEnabledModules === null) return false
    return !sameModuleSet(desiredModules, draftEnabledModules)
  }, [desiredModules, draftEnabledModules])

  const selectionViolations = useMemo(
    () => validateAssemblySelection(modules, effectiveDraft),
    [modules, effectiveDraft],
  )

  const draftDiffFromActive = useMemo(() => {
    const added = effectiveDraft.filter(id => !activeBootSet.has(id)).toSorted()
    const removed = (assemblyQuery.data?.activeModules ?? [])
      .filter(id => !effectiveDraftSet.has(id))
      .toSorted()
    return { added, removed }
  }, [activeBootSet, assemblyQuery.data?.activeModules, effectiveDraft, effectiveDraftSet])

  const pollHealthUntilReady = async (): Promise<void> => {
    const deadline = Date.now() + healthPollTimeoutMs
    let sawRestartCycle = false

    while (!pollCancelledRef.current && Date.now() < deadline) {
      await new Promise(resolve => window.setTimeout(resolve, healthPollIntervalMs))
      if (pollCancelledRef.current) return
      try {
        const health = await checkServerHealth()
        if (health.status === 'ok') {
          if (sawRestartCycle || healthPollIntervalMs <= 50) {
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.assemblyProfile }),
              queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.capabilities }),
              queryClient.invalidateQueries({ queryKey: runtimeCapabilityQueryKeys.credentials }),
              queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.packs('all') }),
              queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.catalogAssets }),
              queryClient.invalidateQueries({ queryKey: runtimeBootedModulesQueryKey }),
              queryClient.invalidateQueries({ queryKey: ['voice-config'] }),
              queryClient.invalidateQueries({ queryKey: ['llm-provider-status'] }),
              queryClient.invalidateQueries({ queryKey: ['llm-provider-catalog'] }),
              queryClient.invalidateQueries({ queryKey: ['open-artifact-status'] }),
              queryClient.invalidateQueries({ queryKey: sessionQueryKey }),
            ])
            if (!pollCancelledRef.current) {
              setRestartState({
                phase: 'restarted',
                message: zh
                  ? '服务端已完成安全重启并恢复健康状态，最新模块装配已生效。'
                  : 'Server completed safe restart and is healthy. Updated module assembly is now active.',
              })
            }
            return
          }
          // After first healthy check, give the graceful drain a brief grace tick then accept healthy state
          sawRestartCycle = true
        }
      } catch {
        sawRestartCycle = true
      }
    }

    if (!pollCancelledRef.current) {
      setRestartState({
        phase: 'error',
        message: zh
          ? '等待服务重启超时，请检查终端日志或手动刷新页面。'
          : 'Timed out waiting for server health check after restart. Check server logs or reload.',
      })
    }
  }

  const saveProfileMutation = useMutation({
    mutationFn: (enabledModules: readonly ClinMeshModuleId[]) => (
      updateAssemblyProfile({ enabledModules })
    ),
    onMutate: () => {
      setRestartState(current => (current.phase === 'restarting' ? current : { phase: 'idle' }))
    },
    onSuccess: async (result) => {
      setRestartState({ phase: 'idle' })
      setToggleBlock(null)
      setAutoEnableNote(null)
      setSaveNotice(
        result.requiresRestart
          ? (zh
              ? '已写入 .data/runtime-assembly.json（未改动 Git 仓库），重启服务后生效。'
              : 'Saved to .data/runtime-assembly.json (Git untouched). Restart required to apply.')
          : (zh
              ? '模块配置已保存，当前已与运行状态一致。'
              : 'Module assembly saved and matches active runtime.'),
      )
      await queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.assemblyProfile })
    },
    onError: (error) => {
      if (error instanceof ApiClientError && error.code === 'MODULE_TOGGLE_OFF_BLOCKED' && error.details) {
        const targetId = error.details.targetId as ClinMeshModuleId | undefined
        const dependentModules = Array.isArray(error.details.dependentModules)
          ? (error.details.dependentModules as ClinMeshModuleId[])
          : []
        const dependentChains = Array.isArray(error.details.dependentChains)
          ? (error.details.dependentChains as ClinMeshModuleId[][])
          : []
        if (targetId !== undefined) {
          setToggleBlock({
            canDisable: false,
            targetId,
            reason: error.details.reason === 'core-module' ? 'core-module' : 'depended-upon',
            dependentModules,
            dependentChains,
          })
        }
      }
    },
  })

  const restartMutation = useMutation({
    mutationFn: () => requestAssemblyRestart(),
    onSuccess: (result) => {
      if (result.mode === 'supervised' && result.accepted) {
        setRestartState({
          phase: 'restarting',
          message: zh
            ? '正在安全排空连接与数据库句柄并重启服务…'
            : 'Draining connections & database handles and restarting server…',
        })
        void pollHealthUntilReady()
      } else if (result.mode === 'manual') {
        setRestartState({
          phase: 'manual',
          command: result.command,
        })
      }
    },
    onError: (error) => {
      setRestartState({
        phase: 'error',
        message: formatErrorMessage(error, zh),
      })
    },
  })

  const saveAndRestartMutation = useMutation({
    mutationFn: async (enabledModules: readonly ClinMeshModuleId[]) => {
      if (isDirty) {
        await updateAssemblyProfile({ enabledModules })
        await queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.assemblyProfile })
      }
      return requestAssemblyRestart()
    },
    onSuccess: (result) => {
      setToggleBlock(null)
      setAutoEnableNote(null)
      if (result.mode === 'supervised' && result.accepted) {
        setRestartState({
          phase: 'restarting',
          message: zh
            ? '正在安全排空连接与数据库句柄并重启服务…'
            : 'Draining connections & database handles and restarting server…',
        })
        void pollHealthUntilReady()
      } else if (result.mode === 'manual') {
        setRestartState({
          phase: 'manual',
          command: result.command,
        })
      }
    },
    onError: (error) => {
      setRestartState({
        phase: 'error',
        message: formatErrorMessage(error, zh),
      })
    },
  })

  const syncCatalogMutation = useMutation({
    mutationFn: () => syncCatalog(),
    onSuccess: async (res) => {
      setPackActionError(null)
      setPackActionNotice(
        zh
          ? `目录同步完成，已登记 ${res.registeredCount} 项数据资产。`
          : `Catalog sync completed (${res.registeredCount} asset(s) registered).`,
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.packs('all') }),
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.catalogAssets }),
      ])
    },
    onError: (error) => {
      setPackActionError(formatErrorMessage(error, zh))
    },
  })

  const verifyPackMutation = useMutation({
    mutationFn: (entry: PackVersionEntry) => (
      verifyDataPack({ packId: entry.packId, version: entry.version })
    ),
    onSuccess: (report, entry) => {
      setVerifyReports(current => ({ ...current, [entry.key]: report }))
      setPackActionError(null)
    },
    onError: (error) => {
      setPackActionError(formatErrorMessage(error, zh))
    },
  })

  const applyAndNewEpochMutation = useMutation({
    mutationFn: async (entry: PackVersionEntry) => {
      await switchDataPack({
        scope: workspaceScope,
        packKind: entry.packKind,
        packId: entry.packId,
        version: entry.version,
        notes: `Switched from Settings UI (${entry.packId}@${entry.version})`,
      })
      const resetResult = await resetScenario(
        session.actor.scenarioRunId,
        createIdempotencyKey(`pack-switch-${entry.packId}`),
        false,
      )
      return { entry, nextEpoch: resetResult.data.epoch }
    },
    onSuccess: async ({ entry, nextEpoch }) => {
      setPendingApplyPack(null)
      setPackActionError(null)
      setPackActionNotice(
        zh
          ? `已应用 ${entry.packId}@${entry.version} 并热开启新 Epoch（${nextEpoch}），无需重启服务；既有历史 Epoch 版本继续冻结。`
          : `Applied ${entry.packId}@${entry.version} and started fresh Epoch (${nextEpoch}) without server restart; prior Epochs remain frozen.`,
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.packs('all') }),
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.assemblyProfile }),
        queryClient.invalidateQueries({ queryKey: sessionQueryKey }),
      ])
    },
    onError: (error) => {
      setPendingApplyPack(null)
      setPackActionError(formatErrorMessage(error, zh))
    },
  })

  const rollbackPackMutation = useMutation({
    mutationFn: (record: CatalogPackActivationRecord) => rollbackDataPack({
      scope: workspaceScope,
      packKind: record.packKind,
      packId: record.packId,
      notes: `Rolled back from Settings UI (${record.packId}@${record.version})`,
    }),
    onSuccess: async (res) => {
      setPendingRollbackPack(null)
      setPackActionError(null)
      const liveWorld = session.worldMode === 'live' || assemblyQuery.data?.desiredProfile.worldMode === 'live'
      setPackActionNotice(
        liveWorld
          ? (zh
              ? `已将工作区 ${res.activation.packId} 的目标绑定回滚至 ${res.activation.version}（真实世界运行在单一常驻 Epoch 下，变更将于受控维护重启后生效）。`
              : `Rolled back workspace binding for ${res.activation.packId} to ${res.activation.version} (live world runs on a single persistent Epoch; effective after controlled maintenance restart).`)
          : (zh
              ? `已将工作区 ${res.activation.packId} 回滚至 ${res.activation.version}（将于下一 Epoch 生效）。`
              : `Rolled back workspace ${res.activation.packId} to ${res.activation.version} (effective on next Epoch).`),
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.packs('all') }),
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.assemblyProfile }),
      ])
    },
    onError: (error) => {
      setPendingRollbackPack(null)
      setPackActionError(formatErrorMessage(error, zh))
    },
  })

  const handleToggleModule = (mod: AssemblyModuleStatus, nextChecked: boolean) => {
    setSaveNotice(null)
    if (isModuleToggleLocked(mod)) {
      return
    }
    if (
      nextChecked
      && mod.id === 'collaboration-canvas'
      && serverDeploymentPolicy?.pluginWriteBusinessDb === false
    ) {
      return
    }
    if (!nextChecked) {
      const check = evaluateModuleToggleOff(modules, effectiveDraft, mod.id)
      if (!check.canDisable) {
        setToggleBlock(check)
        setAutoEnableNote(null)
        return
      }
      setToggleBlock(null)
      setAutoEnableNote(null)
      setDraftEnabledModules(effectiveDraft.filter(id => id !== mod.id))
      return
    }

    const onCheck = evaluateModuleToggleOn(modules, effectiveDraft, mod.id)
    setToggleBlock(null)
    const nextEnabled = sortedIds([...effectiveDraft, mod.id, ...onCheck.transitiveDependencies])
    setDraftEnabledModules(nextEnabled)
    if (onCheck.transitiveDependencies.length > 0) {
      setAutoEnableNote(
        zh
          ? `启用 ${mod.id} 时已自动勾选所需前置依赖：${onCheck.transitiveDependencies.join('、')}。`
          : `Enabling ${mod.id} also enabled required dependencies: ${onCheck.transitiveDependencies.join(', ')}.`,
      )
    } else {
      setAutoEnableNote(null)
    }
  }

  const handleCopyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command)
      setCopiedCommand(true)
      window.setTimeout(() => setCopiedCommand(false), 1800)
    } catch {
      // Ignore clipboard restrictions
    }
  }

  const activeEpoch = session.actor.epoch
  const currentEpochScope = `epoch:${session.actor.workspaceId}:${activeEpoch}`
  const isLiveWorld = session.worldMode === 'live' || assemblyQuery.data?.desiredProfile.worldMode === 'live'

  const packGroups = useMemo(() => {
    const installed = packsQuery.data?.installed ?? []
    const activeRecords = packsQuery.data?.active ?? []
    const declarative = packsQuery.data?.workspaceDeclarative ?? []
    const assets = assetsQuery.data ?? []

    return PACK_KIND_META.map(meta => {
      const workspaceActive = activeRecords.filter(
        record => record.scope === workspaceScope && record.packKind === meta.kind && record.status === 'active',
      )
      const epochFrozen = activeRecords.filter(
        record => record.scope === currentEpochScope && record.packKind === meta.kind,
      )

      const entryMap = new Map<string, PackVersionEntry>()

      for (const item of installed) {
        if (item.packKind !== meta.kind) continue
        const key = `${item.packKind}:${item.packId}@${item.version}`
        entryMap.set(key, {
          key,
          packKind: item.packKind,
          packId: item.packId,
          version: item.version,
          title: item.manifest.assetManifest.title,
          classification: item.manifest.assetManifest.classification,
          installed: true,
          declarative: false,
          canSwitch: true,
          canVerify: true,
        })
      }

      for (const item of declarative) {
        if (item.packKind !== meta.kind) continue
        const key = `${item.packKind}:${item.packId}@${item.version}`
        const existing = entryMap.get(key)
        entryMap.set(key, {
          key,
          packKind: item.packKind,
          packId: item.packId,
          version: item.version,
          ...(existing?.title === undefined ? {} : { title: existing.title }),
          ...(existing?.classification === undefined ? {} : { classification: existing.classification }),
          installed: existing?.installed ?? false,
          declarative: true,
          contentHash: item.contentHash,
          canSwitch: true,
          canVerify: true,
        })
      }

      for (const asset of assets) {
        if (asset.manifest.packKind !== meta.kind) continue
        const key = `${asset.manifest.packKind}:${asset.assetId}@${asset.version}`
        const existing = entryMap.get(key)
        entryMap.set(key, {
          key,
          packKind: asset.manifest.packKind,
          packId: asset.assetId,
          version: asset.version,
          title: asset.manifest.title,
          classification: asset.manifest.classification,
          installed: existing?.installed ?? false,
          declarative: existing?.declarative ?? (meta.kind === 'hospital-config-pack'),
          ...(existing?.contentHash === undefined ? {} : { contentHash: existing.contentHash }),
          canSwitch: existing?.canSwitch ?? (meta.kind === 'hospital-config-pack'),
          canVerify: existing?.canVerify ?? (meta.kind === 'hospital-config-pack'),
        })
      }

      for (const rec of workspaceActive) {
        const key = `${rec.packKind}:${rec.packId}@${rec.version}`
        if (!entryMap.has(key)) {
          entryMap.set(key, {
            key,
            packKind: rec.packKind,
            packId: rec.packId,
            version: rec.version,
            installed: false,
            declarative: rec.packKind === 'hospital-config-pack',
            canSwitch: rec.packKind === 'hospital-config-pack',
            canVerify: rec.packKind === 'hospital-config-pack',
          })
        }
      }

      return {
        meta,
        workspaceActive,
        epochFrozen,
        entries: [...entryMap.values()],
      }
    })
  }, [assetsQuery.data, currentEpochScope, packsQuery.data, workspaceScope])

  if (!isAdmin) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-testid="modules-packs-settings-page">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
          <Alert>
            <LockIcon aria-hidden="true" />
            <AlertTitle>{zh ? '需要管理员权限' : 'Administrator role required'}</AlertTitle>
            <AlertDescription>
              {zh
                ? '模块装配、安全重启与分层数据包切换仅对“管理员”岗位开放。请通过右上角用户菜单切换至管理员岗位后继续。'
                : 'Runtime module assembly, supervised restart, and layered data pack switching require the Administrator role. Switch roles from the user menu to manage these settings.'}
            </AlertDescription>
          </Alert>
        </div>
      </div>
    )
  }

  const profile = assemblyQuery.data
  const safeMode = profile?.safeMode === true || profile?.lastBootRollback !== undefined
  const safeModeReason = profile?.safeModeReason ?? profile?.lastBootRollback?.reason
  const failedModules = profile?.failedModules && profile.failedModules.length > 0
    ? profile.failedModules
    : (profile?.lastBootRollback ? [profile.lastBootRollback.failedModuleId] : [])
  const lastKnownGoodModules = profile?.lastKnownGoodModules && profile.lastKnownGoodModules.length > 0
    ? profile.lastKnownGoodModules
    : (profile?.lastKnownGood?.enabledModules ?? [])
  const pendingRestart = profile?.pendingRestart === true || profile?.restartRequired === true
  const supervisedRestartAvailable = profile?.supervisedRestartAvailable === true
  const isRestartBusy = restartMutation.isPending
    || saveAndRestartMutation.isPending
    || restartState.phase === 'restarting'

  const focusedModule = focusedModuleId === null
    ? null
    : modules.find(entry => entry.id === focusedModuleId) ?? null

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-testid="modules-packs-settings-page">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-10">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <BlocksIcon aria-hidden="true" className="size-4 text-primary" />
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                {zh ? '模块装配与分层数据包' : 'Modules & Layered Data Packs'}
              </h2>
              <SettingsScopeBadge locale={locale} scope="workspace" />
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {zh
                ? '管理模块化单体的代码模块拓扑（保存至 .data/runtime-assembly.json 并支持一键安全重启），以及按 Epoch 冻结版本的六类声明式数据包。'
                : 'Configure modular-monolith code module topology (saved to .data/runtime-assembly.json with supervised safe restart) and manage all 6 layered data pack classes with per-Epoch version freeze.'}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              agentResponsibility
              disabled={syncCatalogMutation.isPending}
              onClick={() => syncCatalogMutation.mutate()}
              size="sm"
              type="button"
              variant="outline"
            >
              <DatabaseIcon aria-hidden="true" className="size-3.5" />
              <span>{syncCatalogMutation.isPending ? (zh ? '同步目录中…' : 'Syncing…') : (zh ? '同步数据目录' : 'Sync Catalog')}</span>
            </Button>
            <Button
              disabled={assemblyQuery.isFetching || packsQuery.isFetching}
              onClick={() => {
                void assemblyQuery.refetch()
                void deploymentPolicyQuery.refetch()
                void capabilitiesQuery.refetch()
                void packsQuery.refetch()
                void assetsQuery.refetch()
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCwIcon
                aria-hidden="true"
                className={assemblyQuery.isFetching || packsQuery.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'}
              />
              <span>{zh ? '刷新' : 'Refresh'}</span>
            </Button>
          </div>
        </header>

        {/* Safe-Mode Rollback Diagnostics Banner */}
        {safeMode ? (
          <Alert data-testid="safe-mode-diagnostics-banner" variant="destructive">
            <ShieldAlertIcon aria-hidden="true" />
            <AlertTitle>
              {zh ? '安全模式回退诊断（Safe-Mode Rollback）' : 'Safe-Mode Rollback Active'}
            </AlertTitle>
            <AlertDescription className="space-y-2">
              <p>
                {zh
                  ? '上次启动时可选模块初始化失败，宿主已自动回退至最近一次已知健康装配（last-known-good）以保证核心 HIS 持续可用。'
                  : 'An optional module failed during the last server boot. ModuleHost automatically rolled back to the last-known-good assembly profile.'}
              </p>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="font-medium text-foreground">{zh ? '失败模块：' : 'Failed module(s):'}</span>
                {failedModules.map(id => (
                  <Badge className="font-mono" key={id} variant="destructive">
                    {id}
                  </Badge>
                ))}
              </div>
              {safeModeReason ? (
                <p className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 font-mono text-xs">
                  {safeModeReason}
                </p>
              ) : null}
              {lastKnownGoodModules.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {zh ? '当前生效回退基线：' : 'Active fallback profile:'}
                  </span>
                  {lastKnownGoodModules.map(id => (
                    <Badge className="font-mono text-[11px]" key={id} variant="outline">
                      {id}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {/* Saved — Restart Required & Supervised Restart Status Banner */}
        {pendingRestart || restartState.phase !== 'idle' ? (
          <Alert
            className={
              restartState.phase === 'error'
                ? undefined
                : restartState.phase === 'restarted'
                  ? 'border-success/50 bg-success/10'
                  : 'border-warning/60 bg-warning/10'
            }
            data-testid="pending-restart-banner"
            variant={restartState.phase === 'error' ? 'destructive' : 'default'}
          >
            {restartState.phase === 'restarting' ? (
              <Spinner aria-hidden="true" className="size-4" />
            ) : restartState.phase === 'restarted' ? (
              <CheckCircle2Icon aria-hidden="true" className="text-success" />
            ) : restartState.phase === 'error' ? (
              <CircleAlertIcon aria-hidden="true" />
            ) : (
              <AlertTriangleIcon aria-hidden="true" className="text-warning" />
            )}
            <AlertTitle>
              {restartState.phase === 'restarting'
                ? (zh ? '正在安全排空并重启服务…' : 'Draining connections & restarting server…')
                : restartState.phase === 'restarted'
                  ? (zh ? '服务已安全重启并恢复就绪' : 'Server restarted cleanly')
                  : restartState.phase === 'error'
                    ? (zh ? '安全重启未完成' : 'Restart could not complete')
                    : (zh ? '已保存，待重启生效' : 'Saved — Restart Required')}
            </AlertTitle>
            <AlertDescription className="space-y-2.5">
              {restartState.phase === 'restarting' || restartState.phase === 'restarted' || restartState.phase === 'error' ? (
                <p>{restartState.message}</p>
              ) : (
                <p>
                  {zh
                    ? '新的代码模块装配已持久化至 .data/runtime-assembly.json（不修改 Git 仓库）。以下模块变更将在服务安全重启后生效：'
                    : 'Your updated module profile is saved to .data/runtime-assembly.json (Git untouched). These module changes take effect after restarting the server:'}
                </p>
              )}

              {profile && (profile.diff.addedModules.length > 0 || profile.diff.removedModules.length > 0) ? (
                <div className="flex flex-wrap items-center gap-1.5" data-testid="pending-restart-diff">
                  {profile.diff.addedModules.map(id => (
                    <Badge className="font-mono" key={`add-${id}`} variant="success">
                      +{id}
                    </Badge>
                  ))}
                  {profile.diff.removedModules.map(id => (
                    <Badge className="font-mono" key={`rm-${id}`} variant="destructive">
                      -{id}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {restartState.phase === 'manual' ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2 text-xs"
                  data-testid="manual-restart-instructions"
                >
                  <div className="space-y-0.5">
                    <div className="font-medium text-foreground">
                      {zh
                        ? '当前未检测到受管重启监督进程，请在终端手动重启服务端：'
                        : 'No restart supervisor detected; restart the server manually with:'}
                    </div>
                    <code className="block font-mono text-foreground">{restartState.command}</code>
                  </div>
                  <Button
                    onClick={() => void handleCopyCommand(restartState.command)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <CopyIcon aria-hidden="true" className="size-3" />
                    <span>{copiedCommand ? (zh ? '已复制' : 'Copied') : (zh ? '复制命令' : 'Copy command')}</span>
                  </Button>
                </div>
              ) : null}

              {pendingRestart ? (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Button
                    data-agent-confirm={zh ? '确认安全排空并重启服务端' : 'Confirm safe drain and restart server'}
                    data-testid="safe-restart-server-btn"
                    disabled={isRestartBusy}
                    onClick={() => restartMutation.mutate()}
                    size="sm"
                    type="button"
                    variant="default"
                  >
                    {isRestartBusy
                      ? <Spinner aria-hidden="true" className="size-3.5" />
                      : <RotateCcwIcon aria-hidden="true" className="size-3.5" />}
                    <span>
                      {isRestartBusy
                        ? (zh ? '正在安全重启…' : 'Restarting…')
                        : supervisedRestartAvailable
                          ? (zh ? '一键安全重启服务' : 'Safe Restart Server')
                          : (zh ? '触发安全重启 / 获取重启命令' : 'Restart Server')}
                    </span>
                  </Button>
                  <Badge variant={supervisedRestartAvailable ? 'success' : 'secondary'}>
                    {supervisedRestartAvailable
                      ? (zh ? '受管自动重启就绪 (exit 75)' : 'Supervised restart ready (exit 75)')
                      : (zh ? '手动重启模式' : 'Manual restart mode')}
                  </Badge>
                </div>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {assemblyQuery.isError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '无法加载模块装配配置' : 'Failed to load assembly profile'}</AlertTitle>
            <AlertDescription>{formatErrorMessage(assemblyQuery.error, zh)}</AlertDescription>
          </Alert>
        ) : null}

        {saveProfileMutation.isError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '保存模块配置失败' : 'Failed to save module profile'}</AlertTitle>
            <AlertDescription>{formatErrorMessage(saveProfileMutation.error, zh)}</AlertDescription>
          </Alert>
        ) : null}

        {saveNotice ? (
          <Alert>
            <CheckCircle2Icon aria-hidden="true" className="text-success" />
            <AlertTitle>{zh ? '模块装配已保存' : 'Module assembly saved'}</AlertTitle>
            <AlertDescription>{saveNotice}</AlertDescription>
          </Alert>
        ) : null}

        {autoEnableNote ? (
          <Alert>
            <GitBranchIcon aria-hidden="true" className="text-info" />
            <AlertTitle>{zh ? '已自动补齐拓扑依赖' : 'Dependencies auto-enabled'}</AlertTitle>
            <AlertDescription>{autoEnableNote}</AlertDescription>
          </Alert>
        ) : null}

        {/* Dependency Blocking Chain Alert */}
        {toggleBlock !== null ? (
          <Alert data-testid="module-dependency-block-alert" variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>
              {toggleBlock.reason === 'core-module'
                ? (zh
                    ? `无法关闭核心模块 ${toggleBlock.targetId}`
                    : `Core module ${toggleBlock.targetId} cannot be disabled`)
                : (zh
                    ? `无法关闭模块 ${toggleBlock.targetId}：存在已启用的下游依赖`
                    : `Cannot disable ${toggleBlock.targetId}: required by enabled module(s)`)}
            </AlertTitle>
            <AlertDescription className="space-y-1.5">
              <p>
                {zh
                  ? '请先关闭下列依赖链路中的下游模块，再停用此模块：'
                  : 'Disable the downstream dependent module(s) in these dependency chains first:'}
              </p>
              <div className="flex flex-col gap-1" data-testid="module-dependency-block-chains">
                {toggleBlock.dependentChains.map(chain => (
                  <div className="flex flex-wrap items-center gap-1 font-mono text-xs" key={chain.join('->')}>
                    {chain.map((step, index) => (
                      <span className="inline-flex items-center gap-1" key={`${chain.join('-')}-${step}`}>
                        {index > 0 ? <ArrowRightIcon aria-hidden="true" className="size-3 text-muted-foreground" /> : null}
                        <Badge variant={index === 0 ? 'destructive' : 'outline'}>{step}</Badge>
                      </span>
                    ))}
                  </div>
                ))}
              </div>
            </AlertDescription>
          </Alert>
        ) : null}

        {/* Section 1: Code Modules Topology */}
        <SettingsSection
          action={(
            <div className="flex flex-wrap items-center gap-2">
              {isDirty ? (
                <Button
                  disabled={saveProfileMutation.isPending || isRestartBusy}
                  onClick={() => {
                    if (desiredModules !== null) {
                      setDraftEnabledModules(sortedIds(desiredModules))
                    }
                    setToggleBlock(null)
                    setAutoEnableNote(null)
                    setSaveNotice(null)
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '还原修改' : 'Discard'}
                </Button>
              ) : null}
              <Button
                agentResponsibility
                data-testid="save-assembly-profile-btn"
                disabled={!isDirty || selectionViolations.length > 0 || saveProfileMutation.isPending || isRestartBusy}
                onClick={() => {
                  setSaveNotice(null)
                  saveProfileMutation.mutate(effectiveDraft)
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                <SaveIcon aria-hidden="true" className="size-3.5" />
                <span>
                  {saveProfileMutation.isPending
                    ? (zh ? '保存中…' : 'Saving…')
                    : (zh ? '保存配置' : 'Save Profile')}
                </span>
              </Button>
              <Button
                data-agent-confirm={zh ? '确认保存模块配置并安全重启服务端' : 'Confirm saving module assembly and restarting server'}
                data-testid="save-and-restart-btn"
                disabled={(!isDirty && !pendingRestart) || selectionViolations.length > 0 || isRestartBusy || saveProfileMutation.isPending}
                onClick={() => saveAndRestartMutation.mutate(effectiveDraft)}
                size="sm"
                type="button"
                variant="default"
              >
                {isRestartBusy
                  ? <Spinner aria-hidden="true" className="size-3.5" />
                  : <RotateCcwIcon aria-hidden="true" className="size-3.5" />}
                <span>
                  {zh ? '保存并重启服务' : 'Save & Restart Server'}
                </span>
              </Button>
            </div>
          )}
          description={
            zh
              ? '鼠标悬停在任意模块名称上可查看通俗说明、典型示例与启停方式；点击依赖标签可高亮上下游依赖，点击“保存配置”写入 .data/runtime-assembly.json。'
              : 'Hover over any module title for plain explanations, examples, and usage tips. Click dependency chips to highlight upstream/downstream relationships.'
          }
          title={(
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {zh ? '代码模块装配（Code Modules）' : 'Code Modules Assembly'}
              </h3>
              {isDirty ? (
                <Badge variant="warning">
                  {zh
                    ? `未保存变更（+${draftDiffFromActive.added.length} / -${draftDiffFromActive.removed.length}）`
                    : `Unsaved (+${draftDiffFromActive.added.length} / -${draftDiffFromActive.removed.length})`}
                </Badge>
              ) : null}
              {focusedModule ? (
                <Button
                  onClick={() => setFocusedModuleId(null)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? `清除拓扑高亮：${focusedModule.id}` : `Clear focus: ${focusedModule.id}`}
                </Button>
              ) : null}
            </div>
          )}
        >
          {assemblyQuery.isLoading ? (
            <SettingsCard>
              <div className="space-y-3 p-4">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            </SettingsCard>
          ) : (
            <div className="flex flex-col gap-4">
              {TIER_META.map(tierInfo => {
                const tierModules = modules.filter(mod => mod.tier === tierInfo.tier)
                if (tierModules.length === 0) return null
                return (
                  <div className="space-y-1.5" data-testid={`module-tier-${tierInfo.tier}`} key={tierInfo.tier}>
                    <div className="px-0.5">
                      <h4 className="text-xs font-semibold text-foreground">
                        {zh ? tierInfo.titleZh : tierInfo.titleEn}
                      </h4>
                      <p className="text-[11px] text-muted-foreground">
                        {zh ? tierInfo.descriptionZh : tierInfo.descriptionEn}
                      </p>
                    </div>
                    <SettingsCard>
                      {tierModules.map(mod => {
                        const checked = effectiveDraftSet.has(mod.id)
                        const isCore = mod.tier === 'core'
                        const isRequiredDomain = isRequiredDomainModule(mod)
                        const isLocked = isModuleToggleLocked(mod)
                        const isBlockedByWritePolicy = mod.id === 'collaboration-canvas'
                          && !checked
                          && serverDeploymentPolicy?.pluginWriteBusinessDb === false
                        const label = MODULE_LABELS[mod.id]
                        const pendingChange = activeBootSet.has(mod.id) !== checked
                        const isHighlighted = focusedModule !== null && (
                          focusedModule.id === mod.id
                          || focusedModule.dependsOn.includes(mod.id)
                          || focusedModule.requiredBy.includes(mod.id)
                        )
                        const activeDependents = mod.requiredBy.filter(dep => effectiveDraftSet.has(dep))

                        return (
                          <div
                            className={
                              isHighlighted
                                ? 'flex flex-col gap-2.5 bg-accent/50 px-4 py-3 transition-colors sm:flex-row sm:items-start sm:justify-between'
                                : 'flex flex-col gap-2.5 px-4 py-3 transition-colors sm:flex-row sm:items-start sm:justify-between'
                            }
                            data-module-id={mod.id}
                            data-testid={`module-row-${mod.id}`}
                            key={mod.id}
                          >
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <GuideHoverCard
                                  guide={MODULE_HOVER_GUIDES[mod.id]}
                                  side="top"
                                  testId={`module-help-${mod.id}`}
                                  triggerLabel={zh ? `查看模块 ${label.zh} 的说明与示例` : `View guide and examples for ${label.en}`}
                                  zh={zh}
                                >
                                  <span className="inline-flex items-center gap-1 border-b border-dotted border-muted-foreground/45 text-sm font-medium text-foreground">
                                    <span>{zh ? label.zh : label.en}</span>
                                    <InfoIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                                  </span>
                                </GuideHoverCard>
                                <Badge className="font-mono text-[11px]" variant="outline">
                                  {mod.id}
                                </Badge>
                                <Badge className="font-mono text-[10px]" variant="secondary">
                                  L{mod.layer}
                                </Badge>
                                {isCore ? (
                                  <Badge data-testid={`module-lock-badge-${mod.id}`} variant="info">
                                    <LockIcon aria-hidden="true" className="size-3" />
                                    {zh ? '核心必选' : 'Core Locked'}
                                  </Badge>
                                ) : isRequiredDomain ? (
                                  <Badge data-testid={`module-lock-badge-${mod.id}`} variant="secondary">
                                    <LockIcon aria-hidden="true" className="size-3" />
                                    {zh ? '标准运行域' : 'Required Domain'}
                                  </Badge>
                                ) : mod.installed === false ? (
                                  <Badge data-testid={`module-not-installed-badge-${mod.id}`} variant="destructive">
                                    <LockIcon aria-hidden="true" className="size-3" />
                                    {zh ? '未安装' : 'Not installed'}
                                  </Badge>
                                ) : isBlockedByWritePolicy ? (
                                  <Badge data-testid={`module-policy-blocked-badge-${mod.id}`} variant="outline">
                                    <LockIcon aria-hidden="true" className="size-3" />
                                    {zh ? '已被部署策略关闭' : 'Blocked by policy'}
                                  </Badge>
                                ) : !mod.implementedInModuleHost ? (
                                  <Badge data-testid={`module-lock-badge-${mod.id}`} variant="secondary">
                                    <LockIcon aria-hidden="true" className="size-3" />
                                    {zh ? '暂未接入运行时' : 'Not yet wired'}
                                  </Badge>
                                ) : null}
                                {mod.booted ? (
                                  <Badge variant="success">
                                    {zh ? '已加载' : 'Booted'}
                                  </Badge>
                                ) : !mod.implementedInModuleHost ? null : (
                                  <Badge variant="outline">
                                    {zh ? '未加载' : 'Not loaded'}
                                  </Badge>
                                )}
                                {pendingChange ? (
                                  <Badge variant="warning">
                                    {checked
                                      ? (zh ? '待重启启用' : 'Pending enable')
                                      : (zh ? '待重启停用' : 'Pending disable')}
                                  </Badge>
                                ) : null}
                              </div>

                              <p className="text-xs leading-relaxed text-muted-foreground">
                                {mod.summary}
                              </p>
                              {isBlockedByWritePolicy ? (
                                <p className="text-[11px] text-warning" data-testid={`module-policy-blocked-hint-${mod.id}`}>
                                  {zh
                                    ? '开启协作画布前须在部署策略中允许「插件把数据写出业务库」（当前已被部署策略关闭）。'
                                    : 'Enabling collaboration-canvas requires allowing "Plugin write-out of business DB" in Deployment Policy.'}
                                </p>
                              ) : null}

                              {/* Topological Dependency Chips */}
                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5 text-[11px]">
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className="text-muted-foreground">
                                    {zh ? '依赖：' : 'Depends on:'}
                                  </span>
                                  {mod.dependsOn.length === 0 ? (
                                    <span className="text-muted-foreground">{zh ? '无' : 'None'}</span>
                                  ) : (
                                    mod.dependsOn.map(depId => (
                                      <Button
                                        aria-label={zh ? `高亮依赖模块 ${depId}` : `Highlight dependency ${depId}`}
                                        className="h-5 px-1.5 font-mono text-[10px]"
                                        key={depId}
                                        onClick={() => setFocusedModuleId(curr => (curr === depId ? null : depId))}
                                        size="xs"
                                        type="button"
                                        variant={effectiveDraftSet.has(depId) ? 'outline' : 'destructive'}
                                      >
                                        {depId}
                                      </Button>
                                    ))
                                  )}
                                </div>

                                {mod.requiredBy.length > 0 ? (
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span className="text-muted-foreground">
                                      {zh ? '被依赖：' : 'Required by:'}
                                    </span>
                                    {mod.requiredBy.map(depId => (
                                      <Button
                                        aria-label={zh ? `高亮下游模块 ${depId}` : `Highlight dependent ${depId}`}
                                        className="h-5 px-1.5 font-mono text-[10px]"
                                        key={depId}
                                        onClick={() => setFocusedModuleId(curr => (curr === depId ? null : depId))}
                                        size="xs"
                                        type="button"
                                        variant={activeDependents.includes(depId) ? 'secondary' : 'ghost'}
                                      >
                                        {depId}
                                      </Button>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2 sm:pt-0.5">
                              <Switch
                                aria-label={zh ? `启用模块 ${mod.id}` : `Enable module ${mod.id}`}
                                checked={checked}
                                data-testid={`module-switch-${mod.id}`}
                                disabled={isLocked || isBlockedByWritePolicy || saveProfileMutation.isPending || isRestartBusy}
                                onCheckedChange={(next) => handleToggleModule(mod, next)}
                              />
                            </div>
                          </div>
                        )
                      })}
                    </SettingsCard>
                  </div>
                )
              })}
            </div>
          )}
        </SettingsSection>

        {/* Section 2: Deployment Policy (8 Egress & Credential Controls) */}
        <SettingsSection
          action={(
            <div className="flex flex-wrap items-center gap-2">
              {isDeploymentPolicyDirty ? (
                <Button
                  disabled={updateDeploymentPolicyMutation.isPending}
                  onClick={() => {
                    if (serverDeploymentPolicy !== null) {
                      setDraftDeploymentPolicy({
                        ...serverDeploymentPolicy,
                        localFileExportAllowedRoles: [...serverDeploymentPolicy.localFileExportAllowedRoles],
                      })
                    }
                    setPolicySaveNotice(null)
                    setPolicySaveError(null)
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '还原策略' : 'Discard'}
                </Button>
              ) : null}
              <Button
                data-agent-confirm={zh ? '确认修改部署策略并写入审计日志' : 'Confirm updating deployment policy with audit log'}
                data-testid="save-deployment-policy-btn"
                disabled={!isDeploymentPolicyDirty || effectiveDeploymentPolicy === null || updateDeploymentPolicyMutation.isPending}
                onClick={() => {
                  if (effectiveDeploymentPolicy !== null) {
                    updateDeploymentPolicyMutation.mutate(effectiveDeploymentPolicy)
                  }
                }}
                size="sm"
                type="button"
                variant="default"
              >
                <SaveIcon aria-hidden="true" className="size-3.5" />
                <span>
                  {updateDeploymentPolicyMutation.isPending
                    ? (zh ? '保存中…' : 'Saving…')
                    : (zh ? '保存部署策略' : 'Save Policy')}
                </span>
              </Button>
            </div>
          )}
          description={
            zh
              ? '管理 8 项外发与凭据策略边界（仅管理员人类可修改，操作记录完整审计并立即生效）。live 世界默认全部关闭，sandbox 默认允许（本机 CLI 凭证仅开发模式默认开启）。'
              : 'Configure the 8 egress and credential deployment policies (human administrator only, audited, effective immediately).'
          }
          title={(
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {zh ? '部署策略（8 项外发与凭据控制）' : 'Deployment Policy (8 Egress & Credential Controls)'}
              </h3>
              <Badge className="font-mono text-[11px]" variant="outline">
                {deploymentPolicyQuery.data?.worldMode ?? profile?.desiredProfile.worldMode ?? 'sandbox'}
              </Badge>
              {isDeploymentPolicyDirty ? (
                <Badge variant="warning">{zh ? '未保存变更' : 'Unsaved changes'}</Badge>
              ) : null}
            </div>
          )}
        >
          <div className="space-y-3" data-testid="deployment-policy-section">
            {policySaveError ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? '保存部署策略失败' : 'Failed to save deployment policy'}</AlertTitle>
                <AlertDescription>{policySaveError}</AlertDescription>
              </Alert>
            ) : null}
            {policySaveNotice ? (
              <Alert data-testid="deployment-policy-save-notice">
                <CheckCircle2Icon aria-hidden="true" className="text-success" />
                <AlertTitle>{zh ? '部署策略已更新' : 'Deployment policy updated'}</AlertTitle>
                <AlertDescription>{policySaveNotice}</AlertDescription>
              </Alert>
            ) : null}

            {effectiveDeploymentPolicy === null ? (
              <SettingsCard>
                <div className="space-y-3 p-4">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              </SettingsCard>
            ) : (
              <SettingsCard>
                {DEPLOYMENT_POLICY_ITEMS_META.map(item => {
                  const allowed = effectiveDeploymentPolicy[item.field]
                  return (
                    <div
                      className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
                      data-testid={`deployment-policy-row-${item.key}`}
                      key={item.key}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">
                            {zh ? item.titleZh : item.titleEn}
                          </span>
                          <Badge className="font-mono text-[10px]" variant="outline">
                            {item.key}
                          </Badge>
                          <Badge variant={allowed ? 'success' : 'destructive'}>
                            {allowed
                              ? (zh ? '允许' : 'Allowed')
                              : (zh ? '已被部署策略关闭' : 'Closed by policy')}
                          </Badge>
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {zh ? item.descriptionZh : item.descriptionEn}
                        </p>
                        {item.key === 'local-file-export' ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            <span className="text-[11px] text-muted-foreground">
                              {zh ? '按角色例外允许导出：' : 'Per-role allowlist override:'}
                            </span>
                            {EXPORT_OVERRIDE_ROLES.map(role => {
                              const selected = effectiveDeploymentPolicy.localFileExportAllowedRoles.includes(role.code)
                              return (
                                <Button
                                  aria-pressed={selected}
                                  className="h-5 px-2 text-[11px]"
                                  data-testid={`deployment-policy-export-role-${role.code}`}
                                  disabled={updateDeploymentPolicyMutation.isPending}
                                  key={role.code}
                                  onClick={() => {
                                    setPolicySaveNotice(null)
                                    setDraftDeploymentPolicy(current => {
                                      const base = current ?? effectiveDeploymentPolicy
                                      const nextRoles = selected
                                        ? base.localFileExportAllowedRoles.filter(r => r !== role.code)
                                        : [...base.localFileExportAllowedRoles, role.code]
                                      return { ...base, localFileExportAllowedRoles: nextRoles }
                                    })
                                  }}
                                  size="xs"
                                  type="button"
                                  variant={selected ? 'secondary' : 'outline'}
                                >
                                  {zh ? role.labelZh : role.labelEn}
                                </Button>
                              )
                            })}
                          </div>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center sm:pt-0.5">
                        <Switch
                          aria-label={zh ? `部署策略 ${item.titleZh}` : `Deployment policy ${item.titleEn}`}
                          checked={allowed}
                          data-testid={`deployment-policy-switch-${item.key}`}
                          disabled={updateDeploymentPolicyMutation.isPending}
                          onCheckedChange={(checked) => {
                            setPolicySaveNotice(null)
                            setDraftDeploymentPolicy(current => ({
                              ...(current ?? effectiveDeploymentPolicy),
                              [item.field]: checked,
                            }))
                          }}
                        />
                      </div>
                    </div>
                  )
                })}
              </SettingsCard>
            )}
          </div>
        </SettingsSection>

        {/* Optional Medical Spatial 3D Engine & Local AI Model Settings (lazy-loaded only when enabled) */}
        <MedicalSpatialEngineSettingsSlot locale={locale} />

        {/* Section 3: Runtime Capability Matrix (Ports, Plugins, Policy, Launch Signature) */}
        <SettingsSection
          description={
            zh
              ? '只读展示当前运行时对外暴露的能力矩阵（11 项业务端口、可选插件状态、8 项部署策略生效态与启动签名状态），不暴露任何密钥或底层配置细节。'
              : 'Read-only runtime capability matrix (11 ports, optional plugins from catalog, 8 deployment policy states, launch signature status) with zero config details or secrets.'
          }
          title={(
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {zh ? '运行时能力矩阵（Capability Matrix）' : 'Runtime Capability Matrix'}
              </h3>
              <Badge className="font-mono text-[11px]" data-testid="capability-launch-signature-badge" variant="secondary">
                {zh
                  ? `启动签名：${capabilitiesQuery.data?.launchSignature ?? profile?.launchSignature ?? 'disabled'}`
                  : `Launch signature: ${capabilitiesQuery.data?.launchSignature ?? profile?.launchSignature ?? 'disabled'}`}
              </Badge>
            </div>
          )}
        >
          <div className="space-y-4" data-testid="capability-matrix-section">
            <SettingsCard>
              {capabilitiesQuery.data && (
                <div className="flex flex-wrap gap-2 px-4 py-3">
                  <Badge variant="secondary">
                    {zh ? '参考目录：' : 'Reference catalogs: '}
                    {REFERENCE_DATA_LEVEL_LABELS[capabilitiesQuery.data.referenceDataLevel][zh ? 'zh' : 'en']}
                  </Badge>
                  <Badge variant="secondary">
                    {zh ? '指南核验：' : 'Guideline verification: '}
                    {GUIDELINE_VERIFICATION_LEVEL_LABELS[capabilitiesQuery.data.guidelineVerificationLevel][zh ? 'zh' : 'en']}
                  </Badge>
                </div>
              )}
              <div className="space-y-2 px-4 py-3">
                <div className="text-xs font-semibold text-foreground">
                  {zh ? '可选插件装配态（动态来自模块目录 tier: optional）' : 'Optional Plugins (Dynamic from Catalog)'}
                </div>
                <div className="flex flex-wrap gap-2" data-testid="capability-matrix-plugins">
                  {(capabilitiesQuery.data?.plugins ?? profile?.plugins ?? []).map(plugin => (
                    <Badge
                      className="font-mono text-[11px]"
                      data-testid={`capability-plugin-${plugin.moduleId}`}
                      key={plugin.moduleId}
                      variant={plugin.enabled ? 'success' : 'outline'}
                    >
                      {plugin.moduleId} · {plugin.enabled ? (zh ? '已启用' : 'enabled') : (zh ? '未启用' : 'disabled')}
                    </Badge>
                  ))}
                </div>
              </div>
              <div className="space-y-2 px-4 py-3">
                <div className="text-xs font-semibold text-foreground">
                  {zh ? '业务能力端口与同步状态' : 'Capability Ports & Sync Status'}
                </div>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="capability-matrix-ports">
                  {(capabilitiesQuery.data?.items ?? profile?.capabilityMatrix ?? []).map(item => (
                    <div
                      className="flex items-center justify-between gap-2 rounded-md border bg-muted/20 px-2.5 py-1.5 text-xs"
                      data-testid={`capability-port-${item.portKey}`}
                      key={item.portKey}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] font-medium text-foreground">{item.portKey}</div>
                        <div className="truncate text-[11px] text-muted-foreground">{item.sourceLabelZh}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Badge className="text-[10px]" variant={item.readOnly ? 'outline' : 'secondary'}>
                          {item.readOnly ? (zh ? '只读' : 'RO') : item.provider}
                        </Badge>
                        {item.syncStatus !== undefined ? (
                          <Badge className="text-[10px]" variant={item.syncStatus === 'ok' ? 'success' : 'destructive'}>
                            {item.syncStatus === 'ok' ? (zh ? '同步正常' : 'ok') : (zh ? '同步中断' : 'interrupted')}
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </SettingsCard>
          </div>
        </SettingsSection>

        {/* Section 3.5: Non-Patient Pending Action Proposals (Integration & Operations) */}
        <SettingsSection
          description={
            zh
              ? '不属于单个患者的第 ② 档运维与集成操作提议（如入站补拉、死信重试、目录与资料准备）统一在此审阅与批准。'
              : 'Review and approve pending non-patient Tier-2 operational and integration proposals.'
          }
          title={(
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? '管理与集成待批准提议' : 'Admin & Integration Pending Approvals'}
            </h3>
          )}
        >
          <AgentActionPendingApprovalsPanel
            locale={locale}
            scope="non-patient"
            session={session}
          />
        </SettingsSection>

        {/* Section 4: Layered Data Packs */}
        <SettingsSection
          description={
            zh
              ? '六类声明式数据包彼此独立版本化；鼠标悬停在任意数据包分类、状态徽章或操作按钮上，均可查看详细解释、数据示例与使用方式。'
              : 'All 6 layered pack classes are independently versioned. Hover over any pack category, status badge, or action button for examples and usage instructions.'
          }
          title={(
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {zh ? '分层数据包与 Epoch 版本冻结（Data Packs）' : 'Layered Data Packs & Epoch Freeze'}
              </h3>
              <Badge className="font-mono text-[11px]" variant="outline">
                {workspaceScope}
              </Badge>
              <Badge className="font-mono text-[11px]" variant="secondary">
                {currentEpochScope}
              </Badge>
            </div>
          )}
        >
          <Alert data-testid="epoch-immutability-callout">
            <ShieldCheckIcon aria-hidden="true" className="text-info" />
            <AlertTitle>
              {isLiveWorld
                ? (zh ? '真实世界单一常驻 Epoch 与数据包说明' : 'Live World Single Persistent Epoch & Pack Guide')
                : (zh ? 'Epoch 版本冻结与状态说明' : 'Epoch Version Freeze & Status Guide')}
            </AlertTitle>
            <AlertDescription className="space-y-1.5">
              <p>
                {isLiveWorld
                  ? (zh
                      ? `当前处于真实世界（live）单一常驻 Epoch（${activeEpoch}），不支持热切、开启新 Epoch 或重置清空。数据包版本变更与回滚仅更新 ${workspaceScope} 工作区目标绑定，供受控维护窗口重启后生效，不会篡改已有真实业务记录。`
                      : `Live world runs on a single persistent Epoch (${activeEpoch}) and does not support hot Epoch switching or reset. Pack updates and rollbacks only record target bindings at ${workspaceScope} for controlled maintenance restart without mutating historical clinical records.`)
                  : (zh
                      ? `当前运行中 Epoch（${activeEpoch}）已永久冻结其医院配置与参考数据版本，任何切换操作都不会篡改历史 Epoch 数据。点击“应用并开启新 Epoch”会将版本写入 ${workspaceScope} 并立即热重置出新 Epoch。`
                      : `Active Epoch (${activeEpoch}) is permanently frozen and immutable. "Apply & Start New Epoch" binds the selected pack at ${workspaceScope} and starts a fresh Epoch hot without restarting the server.`)}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {isLiveWorld
                  ? (zh
                      ? '状态速览：“工作区活跃”表示当前工作区登记的目标数据包版本，“工作区未绑定”表示按需选配且尚未绑定；“已安装本地包”与“声明式配置”支持 SHA-256 校验，“目录已登记”为系统从仓内锁文件登记的内置元数据（尚非本地 clinmesh.pack.v1 便携包）。悬停在任意标题、状态徽章或按钮上可查看数据示例与详细用法。'
                      : 'Legend: "Workspace" marks the target pack version recorded for this workspace; "Unbound" means no workspace target is pinned yet (optional layers bind on demand). "Installed bundle" and "Declarative" support SHA-256 verification, while "Catalog manifest" entries are built-in metadata records. Hover over any heading, badge, or button for examples and usage.')
                  : (zh
                      ? '状态速览：“工作区活跃”表示下次新 Epoch 的目标版本，“工作区未绑定”表示按需选配且尚未绑定；“已安装本地包”与“声明式配置”支持 SHA-256 校验与热切，“目录已登记”为系统从仓内锁文件登记的内置元数据（尚非本地 clinmesh.pack.v1 便携包）。悬停在任意标题、状态徽章或按钮上可查看数据示例与详细用法。'
                      : 'Legend: "Workspace" marks the target version for the next Epoch; "Unbound" means no workspace target is pinned yet (optional layers bind on demand). "Installed bundle" and "Declarative" support SHA-256 verification and hot switching, while "Catalog manifest" entries are built-in metadata records. Hover over any heading, badge, or button for examples and usage.')}
              </p>
            </AlertDescription>
          </Alert>

          {packActionError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据包操作失败' : 'Data pack operation failed'}</AlertTitle>
              <AlertDescription>{packActionError}</AlertDescription>
            </Alert>
          ) : null}

          {packActionNotice ? (
            <Alert data-testid="pack-action-notice">
              <CheckCircle2Icon aria-hidden="true" className="text-success" />
              <AlertTitle>{zh ? '数据包状态已更新' : 'Data pack updated'}</AlertTitle>
              <AlertDescription>{packActionNotice}</AlertDescription>
            </Alert>
          ) : null}

          {packsQuery.isLoading ? (
            <SettingsCard>
              <div className="space-y-3 p-4">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            </SettingsCard>
          ) : (
            <div className="flex flex-col gap-4" data-testid="layered-data-packs-grid">
              {packGroups.map(({ meta, workspaceActive, epochFrozen, entries }) => (
                <div className="space-y-1.5" data-testid={`pack-group-${meta.kind}`} key={meta.kind}>
                  <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <GuideHoverCard
                          guide={PACK_KIND_HOVER_GUIDES[meta.kind]}
                          side="bottom"
                          testId={`pack-kind-help-${meta.kind}`}
                          triggerLabel={zh ? `查看${meta.titleZh}的通俗讲解与数据示例` : `View explanation and examples for ${meta.titleEn}`}
                          zh={zh}
                        >
                          <h4 className="inline-flex items-center gap-1.5 border-b border-dotted border-muted-foreground/45 text-xs font-semibold text-foreground">
                            <span>{zh ? meta.titleZh : meta.titleEn}</span>
                            <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                              <InfoIcon aria-hidden="true" className="size-3" />
                              <span>{zh ? '示例与用法' : 'Guide'}</span>
                            </span>
                          </h4>
                        </GuideHoverCard>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {zh ? meta.descriptionZh : meta.descriptionEn}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {workspaceActive.length > 0 ? (
                        workspaceActive.map(rec => (
                          <GuideHoverCard
                            align="end"
                            guide={PACK_STATUS_HOVER_GUIDES.workspaceActive}
                            key={`ws-${rec.activationId}`}
                            side="top"
                            triggerLabel={zh ? `查看工作区活跃状态说明` : 'View workspace active status guide'}
                            zh={zh}
                          >
                            <Badge className="font-mono text-[11px]" variant="success">
                              {zh ? '工作区活跃：' : 'Workspace:'} {rec.packId}@{rec.version}
                            </Badge>
                          </GuideHoverCard>
                        ))
                      ) : (
                        <GuideHoverCard
                          align="end"
                          guide={PACK_STATUS_HOVER_GUIDES.workspaceUnbound}
                          side="top"
                          testId={`pack-unbound-help-${meta.kind}`}
                          triggerLabel={zh ? `查看工作区未绑定说明` : 'View unbound workspace status guide'}
                          zh={zh}
                        >
                          <Badge variant="outline">
                            <InfoIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                            <span>{zh ? '工作区未绑定' : 'Unbound'}</span>
                          </Badge>
                        </GuideHoverCard>
                      )}
                      {epochFrozen.map(rec => (
                        <GuideHoverCard
                          align="end"
                          guide={PACK_STATUS_HOVER_GUIDES.epochFrozen}
                          key={`ep-${rec.activationId}`}
                          side="top"
                          triggerLabel={zh ? '查看 Epoch 冻结版本说明' : 'View Epoch frozen status guide'}
                          zh={zh}
                        >
                          <Badge className="font-mono text-[11px]" variant="secondary">
                            <LockIcon aria-hidden="true" className="size-3" />
                            {activeEpoch}: {rec.packId}@{rec.version}
                          </Badge>
                        </GuideHoverCard>
                      ))}
                    </div>
                  </div>

                  <SettingsCard>
                    {entries.length === 0 ? (
                      <div className="px-4 py-3 text-xs text-muted-foreground">
                        {zh
                          ? '当前暂无已安装或已登记的此类数据包，可前往“远端分发仓库”拉取或通过 CLI 导入。'
                          : 'No installed or registered packs in this layer yet. Pull from Artifact Remotes or import via CLI.'}
                      </div>
                    ) : (
                      entries.map(entry => {
                        const activeWorkspaceRec = workspaceActive.find(
                          rec => rec.packId === entry.packId && rec.version === entry.version,
                        )
                        const isActiveInWorkspace = activeWorkspaceRec !== undefined
                        const verifyReport = verifyReports[entry.key]
                        const isVerifyingThis = verifyPackMutation.isPending
                          && verifyPackMutation.variables?.key === entry.key

                        return (
                          <div
                            className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                            data-testid={`pack-entry-${entry.packId}-${entry.version}`}
                            key={entry.key}
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-xs font-semibold text-foreground">
                                  {entry.packId}@{entry.version}
                                </span>
                                {isActiveInWorkspace ? (
                                  <Badge variant="success">{zh ? '当前活跃' : 'Active'}</Badge>
                                ) : null}
                                {entry.installed ? (
                                  <GuideHoverCard
                                    guide={PACK_STATUS_HOVER_GUIDES.sourceInstalled}
                                    side="top"
                                    triggerLabel={zh ? '查看已安装本地包说明' : 'View installed bundle guide'}
                                    zh={zh}
                                  >
                                    <Badge variant="info">
                                      {zh ? '已安装本地包' : 'Installed bundle'}
                                    </Badge>
                                  </GuideHoverCard>
                                ) : entry.declarative ? (
                                  <GuideHoverCard
                                    guide={PACK_STATUS_HOVER_GUIDES.sourceDeclarative}
                                    side="top"
                                    triggerLabel={zh ? '查看声明式配置说明' : 'View declarative pack guide'}
                                    zh={zh}
                                  >
                                    <Badge variant="secondary">
                                      {zh ? '声明式配置' : 'Declarative'}
                                    </Badge>
                                  </GuideHoverCard>
                                ) : (
                                  <GuideHoverCard
                                    guide={PACK_STATUS_HOVER_GUIDES.sourceCatalog}
                                    side="top"
                                    triggerLabel={zh ? '查看目录已登记说明' : 'View catalog manifest guide'}
                                    zh={zh}
                                  >
                                    <Badge variant="outline">
                                      {zh ? '目录已登记' : 'Catalog manifest'}
                                    </Badge>
                                  </GuideHoverCard>
                                )}
                                {entry.classification ? (
                                  <Badge className="font-mono text-[10px]" variant="outline">
                                    {entry.classification}
                                  </Badge>
                                ) : null}
                              </div>

                              {entry.title ? (
                                <p className="text-xs text-muted-foreground">{entry.title}</p>
                              ) : null}

                              {verifyReport ? (
                                <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]" data-testid={`verify-result-${entry.packId}-${entry.version}`}>
                                  {verifyReport.valid ? (
                                    <Badge variant="success">
                                      <PackageCheckIcon aria-hidden="true" className="size-3" />
                                      {zh
                                        ? `SHA-256 校验通过 · ${verifyReport.verifiedPayloadFiles} 文件 / ${verifyReport.verifiedMediaBlobs} 媒体块`
                                        : `SHA-256 verified · ${verifyReport.verifiedPayloadFiles} file(s) / ${verifyReport.verifiedMediaBlobs} media blob(s)`}
                                    </Badge>
                                  ) : (
                                    <Badge variant="destructive">
                                      <CircleAlertIcon aria-hidden="true" className="size-3" />
                                      {zh
                                        ? `校验失败：${verifyReport.errors.join('；')}`
                                        : `Verification failed: ${verifyReport.errors.join('; ')}`}
                                    </Badge>
                                  )}
                                </div>
                              ) : null}
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              <GuideHoverCard
                                align="end"
                                focusableChild
                                guide={entry.canVerify
                                  ? PACK_STATUS_HOVER_GUIDES.verifyActionEnabled
                                  : PACK_STATUS_HOVER_GUIDES.verifyActionDisabled}
                                side="top"
                                testId={`pack-verify-help-${entry.packId}-${entry.version}`}
                                triggerLabel={zh ? `查看校验 ${entry.packId}@${entry.version} 说明` : `View verify guide for ${entry.packId}@${entry.version}`}
                                zh={zh}
                              >
                                <Button
                                  agentResponsibility
                                  aria-label={zh ? `校验 ${entry.packId}@${entry.version}` : `Verify ${entry.packId}@${entry.version}`}
                                  disabled={!entry.canVerify || isVerifyingThis}
                                  onClick={() => verifyPackMutation.mutate(entry)}
                                  size="xs"
                                  type="button"
                                  variant="outline"
                                >
                                  <ShieldCheckIcon aria-hidden="true" className="size-3" />
                                  <span>
                                    {isVerifyingThis
                                      ? (zh ? '校验中…' : 'Verifying…')
                                      : (zh ? '校验 SHA-256' : 'Verify SHA-256')}
                                  </span>
                                </Button>
                              </GuideHoverCard>

                              {activeWorkspaceRec?.previousVersion ? (
                                <GuideHoverCard
                                  align="end"
                                  focusableChild
                                  guide={PACK_STATUS_HOVER_GUIDES.rollbackPack}
                                  side="top"
                                  triggerLabel={zh ? `查看回滚 ${entry.packId} 说明` : `View rollback guide for ${entry.packId}`}
                                  zh={zh}
                                >
                                  <Button
                                    aria-label={zh ? `回滚 ${entry.packId} 至上一版本` : `Rollback ${entry.packId} to previous version`}
                                    data-agent-confirm={zh
                                      ? `确认回滚 ${entry.packId} 至上一版本 ${activeWorkspaceRec.previousVersion}`
                                      : `Confirm rollback of ${entry.packId} to ${activeWorkspaceRec.previousVersion}`}
                                    disabled={rollbackPackMutation.isPending}
                                    onClick={() => setPendingRollbackPack(activeWorkspaceRec)}
                                    size="xs"
                                    type="button"
                                    variant="outline"
                                  >
                                    <HistoryIcon aria-hidden="true" className="size-3" />
                                    <span>{zh ? `回滚至 ${activeWorkspaceRec.previousVersion}` : `Rollback (${activeWorkspaceRec.previousVersion})`}</span>
                                  </Button>
                                </GuideHoverCard>
                              ) : null}

                              {!isLiveWorld ? (
                                <GuideHoverCard
                                  align="end"
                                  focusableChild
                                  guide={entry.canSwitch
                                    ? PACK_STATUS_HOVER_GUIDES.applyAndNewEpochEnabled
                                    : PACK_STATUS_HOVER_GUIDES.applyAndNewEpochDisabled}
                                  side="top"
                                  testId={`pack-apply-help-${entry.packId}-${entry.version}`}
                                  triggerLabel={zh ? `查看应用 ${entry.packId}@${entry.version} 并开启新 Epoch 说明` : `View apply and new Epoch guide for ${entry.packId}@${entry.version}`}
                                  zh={zh}
                                >
                                  <Button
                                    aria-label={zh
                                      ? `应用 ${entry.packId}@${entry.version} 并开启新 Epoch`
                                      : `Apply ${entry.packId}@${entry.version} and start new Epoch`}
                                    data-agent-confirm={zh
                                      ? `确认切换数据包 ${entry.packId}@${entry.version} 并热开启新 Epoch`
                                      : `Confirm switching pack ${entry.packId}@${entry.version} and starting a new Epoch`}
                                    disabled={!entry.canSwitch || applyAndNewEpochMutation.isPending}
                                    onClick={() => setPendingApplyPack(entry)}
                                    size="xs"
                                    type="button"
                                    variant={isActiveInWorkspace ? 'secondary' : 'default'}
                                  >
                                    <PlayIcon aria-hidden="true" className="size-3" />
                                    <span>{zh ? '应用并开启新 Epoch' : 'Apply & New Epoch'}</span>
                                  </Button>
                                </GuideHoverCard>
                              ) : null}
                            </div>
                          </div>
                        )
                      })
                    )}
                  </SettingsCard>
                </div>
              ))}
            </div>
          )}
        </SettingsSection>
      </div>

      {/* Confirm Apply & Start New Epoch Dialog (sandbox only) */}
      {!isLiveWorld ? (
        <AlertDialog
          onOpenChange={(open) => {
            if (!open) setPendingApplyPack(null)
          }}
          open={pendingApplyPack !== null}
          pending={applyAndNewEpochMutation.isPending}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {zh ? '应用数据包并热开启新 Epoch' : 'Apply Pack & Start New Epoch'}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {pendingApplyPack
                  ? (zh
                      ? `将在 ${workspaceScope} 切换至 ${pendingApplyPack.packId}@${pendingApplyPack.version}，并立即触发新 Epoch 热重置（无需重启服务）。当前 Epoch（${activeEpoch}）的数据与版本绑定保持冻结不变。`
                      : `Switches ${workspaceScope} to ${pendingApplyPack.packId}@${pendingApplyPack.version} and immediately hot-resets a new Epoch without restarting the server. Current Epoch (${activeEpoch}) stays frozen.`)
                  : ''}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{zh ? '取消' : 'Cancel'}</AlertDialogCancel>
              <AlertDialogAction
                data-agent-confirm={zh ? '确认切换数据包并开启新 Epoch' : 'Confirm pack switch and new Epoch'}
                disabled={applyAndNewEpochMutation.isPending || pendingApplyPack === null}
                onClick={() => {
                  if (pendingApplyPack !== null) {
                    applyAndNewEpochMutation.mutate(pendingApplyPack)
                  }
                }}
              >
                {applyAndNewEpochMutation.isPending
                  ? (zh ? '正在应用并开启新 Epoch…' : 'Applying & starting Epoch…')
                  : (zh ? '确认应用并开启新 Epoch' : 'Confirm Apply & New Epoch')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}

      {/* Confirm Rollback Dialog */}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) setPendingRollbackPack(null)
        }}
        open={pendingRollbackPack !== null}
        pending={rollbackPackMutation.isPending}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {zh ? '确认回滚数据包版本' : 'Confirm Pack Rollback'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRollbackPack
                ? (isLiveWorld
                    ? (zh
                        ? `将把工作区 ${pendingRollbackPack.packId} 的目标绑定从 ${pendingRollbackPack.version} 回滚至 ${pendingRollbackPack.previousVersion ?? '上一版本'}。真实世界运行在单一常驻 Epoch（${activeEpoch}）下，不会切换或重置当前 Epoch；变更将于受控维护重启后生效。`
                        : `Rolls back workspace target binding for ${pendingRollbackPack.packId} from ${pendingRollbackPack.version} to ${pendingRollbackPack.previousVersion ?? 'previous version'}. Live world runs on a single persistent Epoch (${activeEpoch}) and does not switch or reset Epochs; changes take effect after controlled maintenance restart.`)
                    : (zh
                        ? `将把工作区 ${pendingRollbackPack.packId} 从 ${pendingRollbackPack.version} 回滚至 ${pendingRollbackPack.previousVersion ?? '上一版本'}，并于下一次新 Epoch 生效。`
                        : `Rolls back workspace ${pendingRollbackPack.packId} from ${pendingRollbackPack.version} to ${pendingRollbackPack.previousVersion ?? 'previous version'} for the next Epoch.`))
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{zh ? '取消' : 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction
              data-agent-confirm={zh ? '确认回滚数据包版本' : 'Confirm data pack rollback'}
              disabled={rollbackPackMutation.isPending || pendingRollbackPack === null}
              onClick={() => {
                if (pendingRollbackPack !== null) {
                  rollbackPackMutation.mutate(pendingRollbackPack)
                }
              }}
            >
              {rollbackPackMutation.isPending
                ? (zh ? '正在回滚…' : 'Rolling back…')
                : (zh ? '确认回滚' : 'Confirm Rollback')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
