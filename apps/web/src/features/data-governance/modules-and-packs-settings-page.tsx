import type { SessionContext } from '@clinmesh/contracts/his'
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
  getCurrentScenario,
  resetScenario,
  sessionQueryKey,
} from '../../shell/api-client.ts'
import {
  SettingsCard,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  checkServerHealth,
  dataGovernanceQueryKeys,
  getAssemblyProfile,
  getCatalogAssets,
  getDataPacks,
  requestAssemblyRestart,
  rollbackDataPack,
  switchDataPack,
  syncCatalog,
  updateAssemblyProfile,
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
  ModuleTier,
  PackKind,
  PackVerificationReport,
} from './schemas.ts'
import {
  evaluateModuleToggleOff,
  evaluateModuleToggleOn,
  isModuleToggleLocked,
  resolveAssemblyModules,
  validateAssemblySelection,
  type ClientToggleOffValidation,
} from './topology.ts'

const MODULE_LABELS: Readonly<Record<ClinMeshModuleId, { readonly zh: string; readonly en: string }>> = {
  identity: { zh: '身份与权限内核', en: 'Identity & RBAC Core' },
  'hospital-catalog': { zh: '医院配置与参考目录', en: 'Hospital Catalog & Reference' },
  'data-governance': { zh: '数据治理与装配中心', en: 'Data Governance & Assembly' },
  cds: { zh: '临床决策支持与质控', en: 'Clinical Decision Support' },
  diagnostics: { zh: '检验检查与影像病理内核', en: 'Diagnostics & Imaging Kernel' },
  pharmacy: { zh: '处方医嘱与药房库存', en: 'Pharmacy & Medications' },
  billing: { zh: '计费、收费与医保结算', en: 'Billing & Insurance Ledger' },
  'drg-cn': { zh: 'CHS-DRG 3.0 分组与支付测算', en: 'CHS-DRG 3.0 Grouping' },
  outpatient: { zh: '门诊全流程工作台', en: 'Outpatient Workflows' },
  inpatient: { zh: '住院与手术工作台', en: 'Inpatient & Surgery Workflows' },
  'case-simulation': { zh: '病例仿真与患者代理引擎', en: 'Case Simulation & Personas' },
  analytics: { zh: '统一 DuckDB 语义分析网关', en: 'Shared DuckDB Analytics Gateway' },
  'clinical-data': { zh: '跨世代病历快照与轨迹投影', en: 'Patient Record & Trajectory Projector' },
  retrieval: { zh: '统一医学检索引擎与前沿雷达', en: 'Unified Medical Retrieval & Radar' },
  automation: { zh: '持久化定时简报与提醒引擎', en: 'Durable Briefings & Automation' },
  'agent-runtime': { zh: '临床助手与持久化智能体', en: 'Clinician Agent Runtime' },
  voice: { zh: '实时语音听写与播报', en: 'Realtime Voice STT/TTS' },
  'fhir-interop': { zh: 'FHIR R5 互操作门面', en: 'FHIR R5 Interoperability' },
  lakehouse: { zh: 'DuckLake 科研湖仓分析', en: 'DuckLake Analytical Lakehouse' },
  'agent-mirage': { zh: 'Mirage 虚拟文件系统投影', en: 'Mirage VFS Projection' },
  applications: { zh: '智能体原生临床应用平台', en: 'Agent-Native Clinical Applications' },
  compute: { zh: '统一计算作业运行时', en: 'Unified Compute Job Runtime' },
  research: { zh: '科研文献与指南情报台', en: 'Research & Guideline Intelligence' },
}

const TIER_META: readonly {
  readonly tier: ModuleTier
  readonly titleZh: string
  readonly titleEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
}[] = [
  {
    tier: 'optional',
    titleZh: '可选扩展模块（Optional · 按需启停）',
    titleEn: 'Optional Extensions (Toggleable)',
    descriptionZh: '按科室或部署场景自由启停的扩展能力（DRG 测算、实时语音、FHIR 互操作、湖仓分析等）；保存后经安全重启生效。',
    descriptionEn: 'On-demand extension modules (DRG-CN, Voice, FHIR R5, Lakehouse, Mirage); persisted locally and activated on restart.',
  },
  {
    tier: 'core',
    titleZh: '核心基础内核（Core · 系统锁定）',
    titleEn: 'Core Foundation (Core Locked)',
    descriptionZh: '支撑身份认证、医院配置包与数据治理目录的必需内核模块，锁定开启不可停用。',
    descriptionEn: 'Mandatory L1 kernel modules for authentication, hospital pack resolution, and data governance. Locked ON.',
  },
  {
    tier: 'domain',
    titleZh: '标准临床与业务域（Domain · 默认加载）',
    titleEn: 'Clinical & Domain Modules (Required Domain)',
    descriptionZh: '门诊、住院、检验检查、药房、计费与临床助手等标准运行域（锁定开启）；点击依赖标签可交互检查拓扑链路。',
    descriptionEn: 'Standard clinical and domain modules booted by the runtime (locked ON). Click dependency chips to highlight the DAG.',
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
    descriptionZh: '将医院配置、参考目录、指南、病例包与应用包锁定为单一可复现环境快照。',
    descriptionEn: 'Composite environment snapshot locking hospital config, references, guidelines, case packs, and app packages together.',
  },
  {
    kind: 'app-package',
    titleZh: '临床应用包（App Package）',
    titleEn: 'Clinical App Package',
    descriptionZh: '便携临床应用定义包（零患者行数据与零 Case Truth，支持 SHA-256 校验与 Fail-Closed 导入）。',
    descriptionEn: 'Portable Clinical Application bundles (zero patient rows or Case Truth, SHA-256 verified fail-closed import).',
  },
]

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

  const scenarioQuery = useQuery({
    queryKey: ['current-scenario', session.actor.workspaceId, session.actor.epoch],
    queryFn: ({ signal }) => getCurrentScenario(signal),
    enabled: isAdmin,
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
              queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.packs('all') }),
              queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.catalogAssets }),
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
      const scenarioRunId = scenarioQuery.data?.scenarioRunId ?? session.actor.scenarioRunId
      const resetResult = await resetScenario(
        scenarioRunId,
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
        queryClient.invalidateQueries({ queryKey: ['current-scenario'] }),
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
      setPackActionNotice(
        zh
          ? `已将工作区 ${res.activation.packId} 回滚至 ${res.activation.version}（将于下一 Epoch 生效）。`
          : `Rolled back workspace ${res.activation.packId} to ${res.activation.version} (effective on next Epoch).`,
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

  const activeEpoch = scenarioQuery.data?.epoch ?? session.actor.epoch
  const currentEpochScope = `epoch:${session.actor.workspaceId}:${activeEpoch}`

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
                ? '按需启停系统可选扩展模块（支持一键安全重启生效），并统一管理按 Epoch 冻结版本的七类声明式数据包。'
                : 'Toggle optional platform extension modules with supervised safe restart, and manage all 7 layered data pack classes with per-Epoch version freeze.'}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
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

        {/* At-a-glance Governance Overview Strip */}
        {modules.length > 0 ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="modules-summary-strip">
            <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{zh ? '可选扩展已启用' : 'Optional Enabled'}</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                {modules.filter(m => m.tier === 'optional' && effectiveDraftSet.has(m.id)).length}
                <span className="text-xs font-normal text-muted-foreground">
                  {' / '}{modules.filter(m => m.tier === 'optional').length}
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{zh ? '核心与标准域锁定' : 'Locked Baseline'}</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                {modules.filter(m => m.tier !== 'optional').length}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{zh ? '七类数据包已登记' : 'Registered Packs'}</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                {packGroups.reduce((sum, g) => sum + g.entries.length, 0)}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">{zh ? '当前运行态' : 'Runtime Status'}</div>
              <div className="mt-1">
                <Badge variant={safeMode ? 'destructive' : pendingRestart ? 'warning' : 'success'}>
                  {safeMode
                    ? (zh ? '安全回退中' : 'Safe Mode')
                    : pendingRestart
                      ? (zh ? '有待重启变更' : 'Restart Pending')
                      : (zh ? '健康运行中' : 'Healthy')}
                </Badge>
              </div>
            </div>
          </div>
        ) : null}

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
                        const isRequiredDomain = mod.tier === 'domain'
                        const isLocked = isModuleToggleLocked(mod)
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
                                disabled={isLocked || saveProfileMutation.isPending || isRestartBusy}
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

        {/* Section 2: Layered Data Packs */}
        <SettingsSection
          description={
            zh
              ? '七类声明式数据包彼此独立版本化；鼠标悬停在任意数据包分类、状态徽章或操作按钮上，均可查看详细解释、数据示例与使用方式。'
              : 'All 7 layered pack classes are independently versioned. Hover over any pack category, status badge, or action button for examples and usage instructions.'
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
            <AlertTitle>{zh ? 'Epoch 版本冻结与状态说明' : 'Epoch Version Freeze & Status Guide'}</AlertTitle>
            <AlertDescription className="space-y-1.5">
              <p>
                {zh
                  ? `当前运行中 Epoch（${activeEpoch}）已永久冻结其医院配置与参考数据版本，任何切换操作都不会篡改历史 Epoch 数据。点击“应用并开启新 Epoch”会将版本写入 ${workspaceScope} 并立即热重置出新 Epoch。`
                  : `Active Epoch (${activeEpoch}) is permanently frozen and immutable. "Apply & Start New Epoch" binds the selected pack at ${workspaceScope} and starts a fresh Epoch hot without restarting the server.`}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {zh
                  ? '状态速览：“工作区活跃”表示下次新 Epoch 的目标版本，“工作区未绑定”表示按需选配且尚未绑定；“已安装本地包”与“声明式配置”支持 SHA-256 校验与热切，“目录已登记”为系统从仓内锁文件登记的内置元数据（尚非本地 clinmesh.pack.v1 便携包）。悬停在任意标题、状态徽章或按钮上可查看数据示例与详细用法。'
                  : 'Legend: "Workspace" marks the target version for the next Epoch; "Unbound" means no workspace target is pinned yet (optional layers bind on demand). "Installed bundle" and "Declarative" support SHA-256 verification and hot switching, while "Catalog manifest" entries are built-in metadata records. Hover over any heading, badge, or button for examples and usage.'}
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

      {/* Confirm Apply & Start New Epoch Dialog */}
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
                ? (zh
                    ? `将把工作区 ${pendingRollbackPack.packId} 从 ${pendingRollbackPack.version} 回滚至 ${pendingRollbackPack.previousVersion ?? '上一版本'}，并于下一次新 Epoch 生效。`
                    : `Rolls back workspace ${pendingRollbackPack.packId} from ${pendingRollbackPack.version} to ${pendingRollbackPack.previousVersion ?? 'previous version'} for the next Epoch.`)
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
