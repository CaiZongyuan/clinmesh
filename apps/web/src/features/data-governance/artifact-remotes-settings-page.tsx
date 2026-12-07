import {
  artifactRemoteConfigSchema,
  type ArtifactRemoteConfig,
  type ClinMeshAssetManifest,
  type RemoteVisibility,
} from '@clinmesh/contracts/data-foundation'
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
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  CloudDownloadIcon,
  CloudUploadIcon,
  FolderIcon,
  GlobeIcon,
  HardDriveIcon,
  KeyRoundIcon,
  LockIcon,
  PencilIcon,
  PlugZapIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
import {
  SettingsCard,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import {
  dataGovernanceQueryKeys,
  deleteArtifactRemote,
  discoverRemotePacks,
  getCatalogAssets,
  getDataPacks,
  listArtifactRemotes,
  pullPackFromRemote,
  pushPackToRemote,
  testArtifactRemote,
  upsertArtifactRemote,
} from './api.ts'
import type {
  DiscoveredPackRecord,
  PackKind,
  RedactedRemoteView,
  RemoteCredentialInput,
  RemoteTestResult,
} from './schemas.ts'
import { evaluateRemotePushGuard } from './topology.ts'

type RemoteKind = ArtifactRemoteConfig['kind']

interface RemoteFormState {
  readonly mode: 'create' | 'edit'
  readonly id: string
  readonly label: string
  readonly kind: RemoteKind
  readonly visibility: RemoteVisibility
  // local
  readonly rootDir: string
  // s3
  readonly endpoint: string
  readonly bucket: string
  readonly region: string
  readonly prefix: string
  readonly forcePathStyle: boolean
  readonly accessKeyId: string
  readonly secretAccessKey: string
  // huggingface
  readonly repoId: string
  readonly repoType: 'dataset' | 'model' | 'space'
  readonly branch: string
  readonly pathPrefix: string
  readonly token: string
  // https-release
  readonly baseUrl: string
}

interface LocalPushablePack {
  readonly key: string
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly title: string
  readonly manifest?: ClinMeshAssetManifest
  readonly installed: boolean
}

const DEFAULT_FORM_STATE: RemoteFormState = {
  mode: 'create',
  id: '',
  label: '',
  kind: 'local',
  visibility: 'private',
  rootDir: '',
  endpoint: '',
  bucket: '',
  region: 'auto',
  prefix: '',
  forcePathStyle: true,
  accessKeyId: '',
  secretAccessKey: '',
  repoId: '',
  repoType: 'dataset',
  branch: 'main',
  pathPrefix: '',
  token: '',
  baseUrl: '',
}

function remoteToFormState(view: RedactedRemoteView): RemoteFormState {
  const { remote } = view
  return {
    ...DEFAULT_FORM_STATE,
    mode: 'edit',
    id: remote.id,
    label: remote.label,
    kind: remote.kind,
    visibility: remote.visibility,
    ...(remote.kind === 'local' ? { rootDir: remote.rootDir } : {}),
    ...(remote.kind === 's3'
      ? {
          endpoint: remote.endpoint,
          bucket: remote.bucket,
          region: remote.region,
          prefix: remote.prefix ?? '',
          forcePathStyle: remote.forcePathStyle ?? true,
        }
      : {}),
    ...(remote.kind === 'huggingface'
      ? {
          repoId: remote.repoId,
          repoType: remote.repoType,
          branch: remote.branch,
          pathPrefix: remote.pathPrefix ?? '',
        }
      : {}),
    ...(remote.kind === 'https-release' ? { baseUrl: remote.baseUrl } : {}),
  }
}

function remoteKindLabel(kind: RemoteKind, zh: boolean): string {
  switch (kind) {
    case 'local':
      return zh ? 'Local / NAS 本地目录' : 'Local / NAS'
    case 's3':
      return 'S3 / Cloudflare R2 / RustFS'
    case 'huggingface':
      return 'Hugging Face Hub'
    case 'https-release':
      return zh ? 'HTTPS Release（只读）' : 'HTTPS Release (Read-Only)'
  }
}

function remoteTargetSummary(remote: ArtifactRemoteConfig): string {
  switch (remote.kind) {
    case 'local':
      return remote.rootDir
    case 's3':
      return `${remote.endpoint} · bucket: ${remote.bucket}${remote.prefix ? `/${remote.prefix}` : ''} (${remote.region})`
    case 'huggingface':
      return `${remote.repoType}:${remote.repoId}@${remote.branch}${remote.pathPrefix ? `/${remote.pathPrefix}` : ''}`
    case 'https-release':
      return remote.baseUrl
  }
}

function formatError(error: unknown, zh: boolean): { readonly code?: string; readonly message: string; readonly reasons: readonly string[] } {
  if (error instanceof ApiClientError) {
    const rawReasons = error.details?.reasons
    const reasons = Array.isArray(rawReasons)
      ? rawReasons.filter((item): item is string => typeof item === 'string')
      : []
    return { code: error.code, message: error.message, reasons }
  }
  if (error instanceof Error) {
    return { message: error.message, reasons: [] }
  }
  return { message: zh ? '请求失败，请稍后重试。' : 'Request failed. Please try again.', reasons: [] }
}

export interface ArtifactRemotesSettingsPageProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}

export function ArtifactRemotesSettingsPage({
  locale,
  session,
}: ArtifactRemotesSettingsPageProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const isAdmin = session.actor.roleCode === 'administrator'

  const [dialogOpen, setDialogOpen] = useState(false)
  const [form, setForm] = useState<RemoteFormState>(DEFAULT_FORM_STATE)
  const setFormField = <Key extends keyof RemoteFormState>(key: Key, value: RemoteFormState[Key]) => {
    setForm(curr => ({ ...curr, [key]: value }))
  }
  const [formError, setFormError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<RedactedRemoteView | null>(null)
  const [testResults, setTestResults] = useState<Record<string, RemoteTestResult>>({})
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null)
  const [remoteError, setRemoteError] = useState<string | null>(null)

  const [selectedPushPackKey, setSelectedPushPackKey] = useState<string | null>(null)
  const [selectedPushRemoteId, setSelectedPushRemoteId] = useState<string | null>(null)
  const [pushSuccess, setPushSuccess] = useState<string | null>(null)
  const [pushError, setPushError] = useState<{ readonly code?: string; readonly message: string; readonly reasons: readonly string[] } | null>(null)

  const [selectedBrowseRemoteId, setSelectedBrowseRemoteId] = useState<string | null>(null)
  const [discoverTriggeredRemoteId, setDiscoverTriggeredRemoteId] = useState<string | null>(null)
  const [pullNotice, setPullNotice] = useState<string | null>(null)
  const [pullError, setPullError] = useState<string | null>(null)

  const remotesQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.remotes,
    queryFn: ({ signal }) => listArtifactRemotes(signal),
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

  const activeDiscoveryRemoteId = discoverTriggeredRemoteId !== null && discoverTriggeredRemoteId === selectedBrowseRemoteId
    ? discoverTriggeredRemoteId
    : null

  const discoveredPacksQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.remotePacks(activeDiscoveryRemoteId ?? '__none__'),
    queryFn: ({ signal }) => discoverRemotePacks(activeDiscoveryRemoteId!, signal),
    enabled: isAdmin && activeDiscoveryRemoteId !== null,
  })

  const remotes = useMemo(() => remotesQuery.data ?? [], [remotesQuery.data])

  const localPushablePacks = useMemo<LocalPushablePack[]>(() => {
    const map = new Map<string, LocalPushablePack>()
    const assetsByKey = new Map<string, ClinMeshAssetManifest>()
    for (const asset of assetsQuery.data ?? []) {
      assetsByKey.set(`${asset.assetId}@${asset.version}`, asset.manifest)
    }

    for (const item of packsQuery.data?.installed ?? []) {
      const key = `${item.packId}@${item.version}`
      map.set(key, {
        key,
        packId: item.packId,
        version: item.version,
        packKind: item.packKind,
        title: item.manifest.assetManifest.title,
        manifest: item.manifest.assetManifest,
        installed: true,
      })
    }

    for (const decl of packsQuery.data?.workspaceDeclarative ?? []) {
      const key = `${decl.packId}@${decl.version}`
      if (!map.has(key)) {
        const manifest = assetsByKey.get(key)
        map.set(key, {
          key,
          packId: decl.packId,
          version: decl.version,
          packKind: decl.packKind,
          title: manifest?.title ?? decl.packId,
          ...(manifest === undefined ? {} : { manifest }),
          installed: false,
        })
      }
    }

    for (const asset of assetsQuery.data ?? []) {
      const key = `${asset.assetId}@${asset.version}`
      if (!map.has(key)) {
        map.set(key, {
          key,
          packId: asset.assetId,
          version: asset.version,
          packKind: asset.manifest.packKind,
          title: asset.manifest.title,
          manifest: asset.manifest,
          installed: false,
        })
      }
    }

    return [...map.values()]
  }, [assetsQuery.data, packsQuery.data])

  useEffect(() => {
    if (selectedPushPackKey === null && localPushablePacks.length > 0) {
      setSelectedPushPackKey(localPushablePacks[0]!.key)
    }
  }, [localPushablePacks, selectedPushPackKey])

  useEffect(() => {
    if (selectedPushRemoteId === null && remotes.length > 0) {
      const writable = remotes.find(item => item.remote.kind !== 'https-release') ?? remotes[0]
      if (writable) setSelectedPushRemoteId(writable.remote.id)
    }
  }, [remotes, selectedPushRemoteId])

  useEffect(() => {
    if (selectedBrowseRemoteId === null && remotes.length > 0) {
      setSelectedBrowseRemoteId(remotes[0]!.remote.id)
    }
  }, [remotes, selectedBrowseRemoteId])

  const upsertMutation = useMutation({
    mutationFn: upsertArtifactRemote,
    onMutate: () => {
      setRemoteError(null)
    },
    onSuccess: async (saved) => {
      setForm(DEFAULT_FORM_STATE)
      setFormError(null)
      setRemoteError(null)
      setDialogOpen(false)
      setRemoteNotice(
        zh
          ? `已保存远端仓库「${saved.remote.label}」（${saved.remote.id}），凭据已安全脱敏存储于本机。`
          : `Saved artifact remote "${saved.remote.label}" (${saved.remote.id}). Credentials stored safely with redacted previews only.`,
      )
      await queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.remotes })
    },
    onError: (error) => {
      const formatted = formatError(error, zh)
      setFormError(formatted.code ? `${formatted.code}: ${formatted.message}` : formatted.message)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (remoteId: string) => deleteArtifactRemote(remoteId),
    onMutate: () => {
      setRemoteError(null)
      setRemoteNotice(null)
    },
    onSuccess: async (res) => {
      setPendingDelete(null)
      setRemoteError(null)
      if (selectedPushRemoteId === res.remoteId) setSelectedPushRemoteId(null)
      if (selectedBrowseRemoteId === res.remoteId) setSelectedBrowseRemoteId(null)
      if (discoverTriggeredRemoteId === res.remoteId) setDiscoverTriggeredRemoteId(null)
      setRemoteNotice(
        zh ? `已删除远端仓库 ${res.remoteId} 及对应本机凭据。` : `Deleted remote ${res.remoteId} and its local credentials.`,
      )
      await queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.remotes })
    },
    onError: (error) => {
      setPendingDelete(null)
      setRemoteNotice(null)
      setRemoteError(formatError(error, zh).message)
    },
  })

  const testMutation = useMutation({
    mutationFn: (remoteId: string) => testArtifactRemote(remoteId),
    onMutate: () => {
      setRemoteError(null)
    },
    onSuccess: (result) => {
      setRemoteError(null)
      setTestResults(current => ({ ...current, [result.remoteId]: result }))
    },
    onError: (error) => {
      setRemoteError(formatError(error, zh).message)
    },
  })

  const pushMutation = useMutation({
    mutationFn: ({ remoteId, packId, version }: { remoteId: string; packId: string; version: string }) => (
      pushPackToRemote(remoteId, { packId, version })
    ),
    onSuccess: async (res) => {
      setPushError(null)
      setPushSuccess(
        zh
          ? `已成功推送 ${res.packId}@${res.version} 至远端仓库 ${res.remoteId}。`
          : `Pushed ${res.packId}@${res.version} to remote ${res.remoteId}.`,
      )
      await queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.remotePacks(res.remoteId) })
    },
    onError: (error) => {
      setPushSuccess(null)
      setPushError(formatError(error, zh))
    },
  })

  const pullMutation = useMutation({
    mutationFn: (record: DiscoveredPackRecord) => (
      pullPackFromRemote(record.remoteId, {
        packId: record.packId,
        version: record.version,
      })
    ),
    onSuccess: async (installed, record) => {
      setPullError(null)
      setPullNotice(
        zh
          ? `已拉取并通过 SHA-256 校验：${installed.packId}@${installed.version}，已自动登记至本地 Data Catalog。`
          : `Pulled & verified ${installed.packId}@${installed.version} and registered into local Data Catalog.`,
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.packs('all') }),
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.catalogAssets }),
        queryClient.invalidateQueries({ queryKey: dataGovernanceQueryKeys.remotePacks(record.remoteId) }),
      ])
    },
    onError: (error) => {
      setPullNotice(null)
      setPullError(formatError(error, zh).message)
    },
  })

  const handleOpenCreate = () => {
    setForm(DEFAULT_FORM_STATE)
    setFormError(null)
    setDialogOpen(true)
  }

  const handleOpenEdit = (view: RedactedRemoteView) => {
    setForm(remoteToFormState(view))
    setFormError(null)
    setDialogOpen(true)
  }

  const handleCloseDialog = (open: boolean) => {
    if (!open) {
      // Clear any typed secrets immediately when closing the dialog
      setForm(DEFAULT_FORM_STATE)
      setFormError(null)
    }
    setDialogOpen(open)
  }

  const handleSubmitRemote = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setFormError(null)

    const id = form.id.trim()
    const label = form.label.trim()
    let rawRemote: unknown
    let credentials: RemoteCredentialInput | undefined

    if (form.kind === 'local') {
      rawRemote = {
        id,
        label,
        kind: 'local',
        visibility: form.visibility,
        rootDir: form.rootDir.trim(),
      }
    } else if (form.kind === 's3') {
      const prefix = form.prefix.trim()
      rawRemote = {
        id,
        label,
        kind: 's3',
        visibility: form.visibility,
        endpoint: form.endpoint.trim(),
        bucket: form.bucket.trim(),
        region: form.region.trim(),
        ...(prefix.length > 0 ? { prefix } : {}),
        forcePathStyle: form.forcePathStyle,
      }
      const accessKeyId = form.accessKeyId.trim()
      const secretAccessKey = form.secretAccessKey.trim()
      if (accessKeyId.length > 0 || secretAccessKey.length > 0) {
        if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
          setFormError(
            zh
              ? 'S3 / R2 凭据需同时填写 Access Key ID 与 Secret Access Key（或均留空沿用已有凭据）。'
              : 'Provide both Access Key ID and Secret Access Key for S3/R2 (or leave both blank to keep existing credentials).',
          )
          return
        }
        credentials = {
          kind: 's3',
          accessKeyId,
          secretAccessKey,
        }
      }
    } else if (form.kind === 'huggingface') {
      const pathPrefix = form.pathPrefix.trim()
      rawRemote = {
        id,
        label,
        kind: 'huggingface',
        visibility: form.visibility,
        repoId: form.repoId.trim(),
        repoType: form.repoType,
        branch: form.branch.trim() || 'main',
        ...(pathPrefix.length > 0 ? { pathPrefix } : {}),
      }
      const token = form.token.trim()
      if (token.length > 0) {
        credentials = {
          kind: 'huggingface',
          token,
        }
      }
    } else {
      rawRemote = {
        id,
        label,
        kind: 'https-release',
        visibility: form.visibility,
        baseUrl: form.baseUrl.trim(),
      }
    }

    const parsed = artifactRemoteConfigSchema.safeParse(rawRemote)
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? (zh ? '远端仓库配置字段不合法。' : 'Invalid remote configuration.'))
      return
    }

    upsertMutation.mutate({
      remote: parsed.data,
      ...(credentials === undefined ? {} : { credentials }),
    })
  }

  const selectedPushPack = localPushablePacks.find(item => item.key === selectedPushPackKey)
  const selectedPushRemoteView = remotes.find(item => item.remote.id === selectedPushRemoteId)
  const pushGuard = evaluateRemotePushGuard(selectedPushPack?.manifest, selectedPushRemoteView?.remote)

  const handleDiscoverVersions = () => {
    if (!selectedBrowseRemoteId) return
    setPullNotice(null)
    setPullError(null)
    if (discoverTriggeredRemoteId === selectedBrowseRemoteId) {
      void discoveredPacksQuery.refetch()
    } else {
      setDiscoverTriggeredRemoteId(selectedBrowseRemoteId)
    }
  }

  if (!isAdmin) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-testid="artifact-remotes-settings-page">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
          <Alert>
            <LockIcon aria-hidden="true" />
            <AlertTitle>{zh ? '需要管理员权限' : 'Administrator role required'}</AlertTitle>
            <AlertDescription>
              {zh
                ? 'Artifact Remote 仓库配置、凭据管理与数据包推送/拉取仅对“管理员”岗位开放。请切换至管理员岗位后继续。'
                : 'Artifact Remote configuration, credential storage, and pack push/pull require the Administrator role. Switch roles from the user menu to continue.'}
            </AlertDescription>
          </Alert>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-testid="artifact-remotes-settings-page">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-10">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <CloudUploadIcon aria-hidden="true" className="size-4 text-primary" />
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                {zh ? '远端分发仓库（Artifact Remotes）' : 'Artifact Remotes & Distribution'}
              </h2>
              <SettingsScopeBadge locale={locale} scope="workspace" />
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {zh
                ? '管理 Local/NAS、S3/Cloudflare R2/RustFS、Hugging Face Hub 与 HTTPS Release 数据包仓库；所有密钥仅存于本机 .data/ 凭据库且绝不回显明文，并强制执行两区公开仓库安全红线。'
                : 'Manage Local/NAS, S3/Cloudflare R2/RustFS, Hugging Face Hub, and HTTPS Release remotes. Secrets stay redacted locally and Two-Zone visibility guardrails block restricted data from public remotes.'}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              disabled={remotesQuery.isFetching}
              onClick={() => void remotesQuery.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCwIcon
                aria-hidden="true"
                className={remotesQuery.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'}
              />
              <span>{zh ? '刷新' : 'Refresh'}</span>
            </Button>
            <Button
              data-testid="add-remote-btn"
              onClick={handleOpenCreate}
              size="sm"
              type="button"
              variant="default"
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '新增远端仓库' : 'Add Remote'}</span>
            </Button>
          </div>
        </header>

        {/* 3-Step Visual Distribution Lifecycle Strip */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3" data-testid="remotes-lifecycle-strip">
          <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
            <div className="text-xs font-semibold text-foreground">{zh ? '① 连接存储仓库' : '1. Connect Storage'}</div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {zh ? `当前已配置 ${remotes.length} 个仓库，支持本机 NAS、S3/R2、HF Hub 与 HTTPS 镜像。` : `${remotes.length} remote(s) connected across Local, S3/R2, HF Hub, and HTTPS.`}
            </p>
          </div>
          <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
            <div className="text-xs font-semibold text-foreground">{zh ? '② 发现与校验拉取' : '2. Discover & Pull'}</div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {zh ? '按仓库浏览远端版本，SHA-256 完整性校验通过后自动登记入目录。' : 'Browse remote pack versions and pull with SHA-256 verification into Catalog.'}
            </p>
          </div>
          <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
            <div className="text-xs font-semibold text-foreground">{zh ? '③ 红线守卫与推送' : '3. Guarded Push'}</div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {zh ? `本地可推送包 ${localPushablePacks.length} 项；自动拦截受控脱敏资产流入公开仓。` : `${localPushablePacks.length} local pack(s); public push auto-blocked for restricted data.`}
            </p>
          </div>
        </div>

        {remoteNotice ? (
          <Alert data-testid="remote-notice-alert">
            <CheckCircle2Icon aria-hidden="true" className="text-success" />
            <AlertTitle>{zh ? '远端仓库已更新' : 'Remote updated'}</AlertTitle>
            <AlertDescription>{remoteNotice}</AlertDescription>
          </Alert>
        ) : null}

        {remoteError ? (
          <Alert data-testid="remote-action-error-alert" variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '远端仓库操作失败' : 'Remote action failed'}</AlertTitle>
            <AlertDescription>{remoteError}</AlertDescription>
          </Alert>
        ) : null}

        {remotesQuery.isError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '无法加载远端仓库列表' : 'Failed to load remotes'}</AlertTitle>
            <AlertDescription>{formatError(remotesQuery.error, zh).message}</AlertDescription>
          </Alert>
        ) : null}

        {/* Section 1: Configured Remotes */}
        <SettingsSection
          description={
            zh
              ? '已配置的远端仓库列表。敏感访问密钥与 Token 仅展示服务端返回的脱敏状态（如 ****1234），绝不向前端回传明文。'
              : 'Configured artifact remotes. Tokens and access keys display server-redacted status only — plaintext secrets are never echoed.'
          }
          title={(
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? `已配置仓库（${remotes.length}）` : `Configured Remotes (${remotes.length})`}
            </h3>
          )}
        >
          {remotesQuery.isLoading ? (
            <SettingsCard>
              <div className="space-y-3 p-4">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            </SettingsCard>
          ) : remotes.length === 0 ? (
            <SettingsCard>
              <div className="flex flex-col items-center gap-3 px-4 py-7 text-center text-xs text-muted-foreground">
                <HardDriveIcon aria-hidden="true" className="size-6 opacity-60" />
                <p>
                  {zh
                    ? '尚未配置任何远端仓库。可直接选用下方常用模板快速接入，或点击右上角“新增远端仓库”。'
                    : 'No artifact remotes configured yet. Pick a starter preset below or click "Add Remote".'}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1" data-testid="remote-starter-presets">
                  <Button
                    onClick={() => {
                      setForm({
                        ...DEFAULT_FORM_STATE,
                        id: 'hospital-local-nas',
                        label: zh ? '院内 NAS 私有数据包仓' : 'Hospital Local NAS',
                        kind: 'local',
                        visibility: 'private',
                        rootDir: '.data/remotes/hospital-nas',
                      })
                      setFormError(null)
                      setDialogOpen(true)
                    }}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <SparklesIcon aria-hidden="true" className="size-3 text-primary" />
                    <span>{zh ? '预填：院内 NAS 本地仓' : 'Preset: Local NAS'}</span>
                  </Button>
                  <Button
                    onClick={() => {
                      setForm({
                        ...DEFAULT_FORM_STATE,
                        id: 'r2-private-archive',
                        label: zh ? 'S3 / R2 私有归档仓' : 'Private S3 / R2 Archive',
                        kind: 's3',
                        visibility: 'private',
                        endpoint: 'https://<account-id>.r2.cloudflarestorage.com',
                        bucket: 'clinmesh-packs',
                        region: 'auto',
                      })
                      setFormError(null)
                      setDialogOpen(true)
                    }}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <SparklesIcon aria-hidden="true" className="size-3 text-primary" />
                    <span>{zh ? '预填：S3 / R2 私有仓' : 'Preset: S3 / R2'}</span>
                  </Button>
                  <Button
                    onClick={() => {
                      setForm({
                        ...DEFAULT_FORM_STATE,
                        id: 'hf-open-packs',
                        label: zh ? 'Hugging Face 公开参考仓' : 'Hugging Face Open Packs',
                        kind: 'huggingface',
                        visibility: 'public',
                        repoId: 'clinmesh/open-reference-packs',
                        repoType: 'dataset',
                        branch: 'main',
                      })
                      setFormError(null)
                      setDialogOpen(true)
                    }}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <SparklesIcon aria-hidden="true" className="size-3 text-primary" />
                    <span>{zh ? '预填：Hugging Face 数据集' : 'Preset: HF Hub'}</span>
                  </Button>
                </div>
              </div>
            </SettingsCard>
          ) : (
            <SettingsCard>
              {remotes.map(view => {
                const { remote, hasCredentials, redactedCredentials } = view
                const testResult = testResults[remote.id]
                const isTestingThis = testMutation.isPending && testMutation.variables === remote.id

                return (
                  <div
                    className="flex flex-col gap-3 px-4 py-3.5"
                    data-testid={`remote-row-${remote.id}`}
                    key={remote.id}
                  >
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">{remote.label}</span>
                          <Badge className="font-mono text-[11px]" variant="outline">
                            {remote.id}
                          </Badge>
                          <Badge variant="secondary">
                            {remote.kind === 'local' ? <FolderIcon aria-hidden="true" className="size-3" /> : null}
                            {remote.kind === 'https-release' ? <GlobeIcon aria-hidden="true" className="size-3" /> : null}
                            <span>{remoteKindLabel(remote.kind, zh)}</span>
                          </Badge>
                          <Badge variant={remote.visibility === 'private' ? 'success' : 'warning'}>
                            {remote.visibility === 'private'
                              ? <LockIcon aria-hidden="true" className="size-3" />
                              : <GlobeIcon aria-hidden="true" className="size-3" />}
                            <span>
                              {remote.visibility === 'private'
                                ? (zh ? '私有 (private)' : 'Private')
                                : (zh ? '公开 (public)' : 'Public')}
                            </span>
                          </Badge>
                        </div>

                        <p className="truncate font-mono text-xs text-muted-foreground">
                          {remoteTargetSummary(remote)}
                        </p>

                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]" data-testid={`remote-cred-${remote.id}`}>
                          {remote.kind === 'local' || remote.kind === 'https-release' ? (
                            <span className="text-muted-foreground">
                              {zh ? '无需访问凭据' : 'No credentials required'}
                            </span>
                          ) : hasCredentials && redactedCredentials ? (
                            <Badge className="font-mono text-[10px]" variant="outline">
                              <KeyRoundIcon aria-hidden="true" className="size-3 text-success" />
                              {redactedCredentials.kind === 's3'
                                ? (zh
                                    ? `已配置脱敏凭据 · Key ${redactedCredentials.accessKeyPreview} · Secret 已保存`
                                    : `Redacted S3 credentials · Key ${redactedCredentials.accessKeyPreview} · Secret stored`)
                                : (zh
                                    ? `已配置脱敏 Token · ${redactedCredentials.tokenPreview}`
                                    : `Redacted HF Token · ${redactedCredentials.tokenPreview}`)}
                            </Badge>
                          ) : (
                            <Badge variant="warning">
                              <KeyRoundIcon aria-hidden="true" className="size-3" />
                              {zh ? '未配置本机凭据（或使用环境变量）' : 'No stored credentials (or via host env)'}
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          aria-label={zh ? `测试连接 ${remote.id}` : `Test connection ${remote.id}`}
                          data-testid={`test-remote-${remote.id}`}
                          disabled={isTestingThis}
                          onClick={() => testMutation.mutate(remote.id)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <PlugZapIcon aria-hidden="true" className="size-3" />
                          <span>{isTestingThis ? (zh ? '测试中…' : 'Testing…') : (zh ? '测试连接' : 'Test Connection')}</span>
                        </Button>
                        <Button
                          aria-label={zh ? `编辑仓库 ${remote.id}` : `Edit remote ${remote.id}`}
                          data-testid={`edit-remote-${remote.id}`}
                          onClick={() => handleOpenEdit(view)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <PencilIcon aria-hidden="true" className="size-3" />
                          <span>{zh ? '编辑' : 'Edit'}</span>
                        </Button>
                        <Button
                          aria-label={zh ? `删除仓库 ${remote.id}` : `Delete remote ${remote.id}`}
                          data-agent-confirm={zh ? `确认删除远端仓库 ${remote.id}` : `Confirm deleting remote ${remote.id}`}
                          data-testid={`delete-remote-${remote.id}`}
                          disabled={deleteMutation.isPending}
                          onClick={() => setPendingDelete(view)}
                          size="xs"
                          type="button"
                          variant="destructive"
                        >
                          <Trash2Icon aria-hidden="true" className="size-3" />
                          <span>{zh ? '删除' : 'Delete'}</span>
                        </Button>
                      </div>
                    </div>

                    {testResult ? (
                      <div
                        className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs"
                        data-testid={`remote-test-result-${remote.id}`}
                        role="status"
                      >
                        {testResult.ok ? (
                          <>
                            <Badge variant="success">
                              <CheckCircle2Icon aria-hidden="true" className="size-3" />
                              {zh ? '连接正常' : 'Connected'}
                            </Badge>
                            <span className="font-mono text-muted-foreground tabular-nums">
                              {zh
                                ? `发现 ${testResult.packCount ?? 0} 个数据包 · 耗时 ${testResult.latencyMs} ms`
                                : `${testResult.packCount ?? 0} pack(s) reachable · ${testResult.latencyMs} ms`}
                            </span>
                          </>
                        ) : (
                          <>
                            <Badge variant="destructive">
                              <CircleAlertIcon aria-hidden="true" className="size-3" />
                              {zh ? '连接失败' : 'Connection failed'}
                            </Badge>
                            <span className="text-destructive">
                              {testResult.error ?? (zh ? '无法访问远端仓库' : 'Remote unreachable')}
                            </span>
                          </>
                        )}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </SettingsCard>
          )}
        </SettingsSection>

        {/* Section 2: Push (Upload) Workspace */}
        <SettingsSection
          description={
            zh
              ? '将本地已登记或已安装的医院配置包、病例包（Golden Case）或科研数据包推送至远端仓库。系统前后端双重守卫两区合规红线：严禁将受控去标识化或不可再分发资产推送到公开仓库。'
              : 'Push locally registered or installed packs to a configured remote. Client and server both enforce the Two-Zone Visibility Guard against pushing restricted or non-redistributable packs to public remotes.'
          }
          title={(
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? '推送数据包至远端（Push）' : 'Push Pack to Remote'}
            </h3>
          )}
        >
          <SettingsCard>
            <div className="space-y-4 p-4" data-testid="remote-push-panel">
              <div className="grid gap-4 md:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="remote-push-pack-select">
                    {zh ? '选择本地数据包' : 'Local Pack'}
                  </FieldLabel>
                  <WorkspaceSelect
                    disabled={localPushablePacks.length === 0}
                    id="remote-push-pack-select"
                    items={localPushablePacks.map(item => ({
                      value: item.key,
                      label: `${item.packId}@${item.version} (${item.packKind})`,
                    }))}
                    onValueChange={(value) => {
                      setSelectedPushPackKey(value)
                      setPushError(null)
                      setPushSuccess(null)
                    }}
                    placeholder={zh ? '选择要推送的数据包' : 'Select a local pack'}
                    value={selectedPushPackKey}
                    wrapLabels
                  />
                  {selectedPushPack?.manifest ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
                      <Badge className="font-mono text-[10px]" variant="outline">
                        {selectedPushPack.manifest.classification}
                      </Badge>
                      {selectedPushPack.manifest.origin ? (
                        <Badge className="font-mono text-[10px]" variant="secondary">
                          {selectedPushPack.manifest.origin}
                        </Badge>
                      ) : null}
                      <Badge
                        className="font-mono text-[10px]"
                        variant={selectedPushPack.manifest.license.redistribution ? 'success' : 'warning'}
                      >
                        redistribution: {String(selectedPushPack.manifest.license.redistribution)}
                      </Badge>
                    </div>
                  ) : null}
                </Field>

                <Field>
                  <FieldLabel htmlFor="remote-push-target-select">
                    {zh ? '选择目标远端仓库' : 'Target Remote'}
                  </FieldLabel>
                  <WorkspaceSelect
                    disabled={remotes.length === 0}
                    id="remote-push-target-select"
                    items={remotes.map(item => ({
                      value: item.remote.id,
                      label: `${item.remote.label} (${item.remote.id} · ${item.remote.visibility})`,
                    }))}
                    onValueChange={(value) => {
                      setSelectedPushRemoteId(value)
                      setPushError(null)
                      setPushSuccess(null)
                    }}
                    placeholder={zh ? '选择目标仓库' : 'Select target remote'}
                    value={selectedPushRemoteId}
                    wrapLabels
                  />
                </Field>
              </div>

              {/* Live Two-Zone Visibility Guard Warning */}
              {pushGuard.visibilityViolation ? (
                <Alert data-testid="remote-visibility-guard-alert" variant="destructive">
                  <ShieldAlertIcon aria-hidden="true" />
                  <AlertTitle>
                    {zh
                      ? '两区合规红线拦截（REMOTE_VISIBILITY_VIOLATION）'
                      : 'Two-Zone Visibility Guard Blocked (REMOTE_VISIBILITY_VIOLATION)'}
                  </AlertTitle>
                  <AlertDescription className="space-y-1">
                    <p>
                      {zh
                        ? '所选数据包属于受控去标识化（controlled-deidentified / deidentified-real）或禁止再分发资产，严禁推送至公开（public）远端仓库。请改选私有（private）仓库。'
                        : 'This pack is restricted (controlled-deidentified / deidentified-real / redistribution: false) and cannot be pushed to a public remote. Choose a private remote instead.'}
                    </p>
                    <ul className="list-disc pl-4 font-mono text-xs">
                      {pushGuard.reasons.map(reason => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              ) : pushGuard.readOnlyRemote ? (
                <Alert data-testid="remote-readonly-guard-alert">
                  <LockIcon aria-hidden="true" />
                  <AlertTitle>{zh ? 'HTTPS Release 为只读镜像' : 'HTTPS Release is read-only'}</AlertTitle>
                  <AlertDescription>
                    {zh
                      ? 'HTTPS Release 远端仅支持发现与拉取，不支持推送写入。'
                      : 'HTTPS Release remotes only support discovery and pull operations.'}
                  </AlertDescription>
                </Alert>
              ) : null}

              {pushError ? (
                <Alert data-testid="remote-push-error-alert" variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>
                    {pushError.code
                      ? `${zh ? '推送被拒绝' : 'Push rejected'} (${pushError.code})`
                      : (zh ? '推送失败' : 'Push failed')}
                  </AlertTitle>
                  <AlertDescription className="space-y-1">
                    <p>{pushError.message}</p>
                    {pushError.reasons.length > 0 ? (
                      <ul className="list-disc pl-4 font-mono text-xs">
                        {pushError.reasons.map(reason => (
                          <li key={reason}>{reason}</li>
                        ))}
                      </ul>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              {pushSuccess ? (
                <Alert data-testid="remote-push-success-alert">
                  <CheckCircle2Icon aria-hidden="true" className="text-success" />
                  <AlertTitle>{zh ? '推送成功' : 'Push succeeded'}</AlertTitle>
                  <AlertDescription>{pushSuccess}</AlertDescription>
                </Alert>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  data-agent-confirm={zh ? '确认推送数据包至远端仓库' : 'Confirm pushing data pack to artifact remote'}
                  data-testid="push-pack-submit-btn"
                  disabled={
                    selectedPushPack === undefined
                    || selectedPushRemoteView === undefined
                    || !pushGuard.allowed
                    || pushMutation.isPending
                  }
                  onClick={() => {
                    if (!selectedPushPack || !selectedPushRemoteView) return
                    setPushError(null)
                    setPushSuccess(null)
                    pushMutation.mutate({
                      remoteId: selectedPushRemoteView.remote.id,
                      packId: selectedPushPack.packId,
                      version: selectedPushPack.version,
                    })
                  }}
                  size="sm"
                  type="button"
                  variant="default"
                >
                  <CloudUploadIcon aria-hidden="true" className="size-3.5" />
                  <span>
                    {pushMutation.isPending
                      ? (zh ? '正在推送…' : 'Pushing…')
                      : (zh ? '推送至远端' : 'Push to Remote')}
                  </span>
                </Button>
              </div>
            </div>
          </SettingsCard>
        </SettingsSection>

        {/* Section 3: Browse & Pull Workspace */}
        <SettingsSection
          description={
            zh
              ? '按仓库浏览远端已发布的数据包版本，一键拉取并完成 SHA-256 完整性校验后自动登记到本地 Data Catalog。'
              : 'Discover published pack versions on any configured remote and pull + SHA-256 verify directly into the local Data Catalog.'
          }
          title={(
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? '发现远端版本并拉取（Browse & Pull）' : 'Browse & Pull Remote Versions'}
            </h3>
          )}
        >
          <SettingsCard>
            <div className="space-y-4 p-4" data-testid="remote-browse-panel">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
                  <Field>
                    <FieldLabel htmlFor="remote-browse-select">
                      {zh ? '选择要浏览的远端仓库' : 'Remote to Browse'}
                    </FieldLabel>
                    <WorkspaceSelect
                      disabled={remotes.length === 0}
                      id="remote-browse-select"
                      items={remotes.map(item => ({
                        value: item.remote.id,
                        label: `${item.remote.label} (${item.remote.id})`,
                      }))}
                      onValueChange={(value) => {
                        setSelectedBrowseRemoteId(value)
                        setDiscoverTriggeredRemoteId(null)
                        setPullNotice(null)
                        setPullError(null)
                      }}
                      placeholder={zh ? '选择远端仓库' : 'Select a remote'}
                      value={selectedBrowseRemoteId}
                      wrapLabels
                    />
                  </Field>
                </div>
                <Button
                  data-testid="discover-remote-versions-btn"
                  disabled={!selectedBrowseRemoteId || discoveredPacksQuery.isFetching}
                  onClick={handleDiscoverVersions}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <SearchIcon aria-hidden="true" className="size-3.5" />
                  <span>
                    {discoveredPacksQuery.isFetching
                      ? (zh ? '正在发现…' : 'Discovering…')
                      : (zh ? '发现远端版本' : 'Discover Versions')}
                  </span>
                </Button>
              </div>

              {pullError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '拉取失败' : 'Pull failed'}</AlertTitle>
                  <AlertDescription>{pullError}</AlertDescription>
                </Alert>
              ) : null}

              {pullNotice ? (
                <Alert data-testid="remote-pull-success-alert">
                  <ShieldCheckIcon aria-hidden="true" className="text-success" />
                  <AlertTitle>{zh ? '拉取并校验完成' : 'Pulled & verified'}</AlertTitle>
                  <AlertDescription>{pullNotice}</AlertDescription>
                </Alert>
              ) : null}

              {activeDiscoveryRemoteId !== null && discoveredPacksQuery.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '无法读取远端版本清单' : 'Failed to discover remote versions'}</AlertTitle>
                  <AlertDescription>{formatError(discoveredPacksQuery.error, zh).message}</AlertDescription>
                </Alert>
              ) : null}

              {activeDiscoveryRemoteId === null ? (
                <p className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                  {zh
                    ? '选择仓库后点击“发现远端版本”浏览可拉取的数据包。'
                    : 'Choose a remote and click "Discover Versions" to list available packs.'}
                </p>
              ) : discoveredPacksQuery.isLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : (discoveredPacksQuery.data?.length ?? 0) === 0 ? (
                <p className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                  {zh ? '该远端仓库当前暂无可用数据包版本。' : 'No packs found on this remote.'}
                </p>
              ) : (
                <div className="divide-y divide-border rounded-md border" data-testid="discovered-packs-list">
                  {(discoveredPacksQuery.data ?? []).map(item => {
                    const isPullingThis = pullMutation.isPending
                      && pullMutation.variables?.packId === item.packId
                      && pullMutation.variables?.version === item.version
                    return (
                      <div
                        className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                        data-testid={`discovered-pack-${item.packId}-${item.version}`}
                        key={`${item.remoteId}:${item.packId}@${item.version}`}
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold text-foreground">
                              {item.packId}@{item.version}
                            </span>
                            <Badge className="font-mono text-[10px]" variant="secondary">
                              {item.packKind}
                            </Badge>
                            {item.installed ? (
                              <Badge variant="success">{zh ? '本地已安装' : 'Installed locally'}</Badge>
                            ) : (
                              <Badge variant="outline">{zh ? '未安装' : 'Remote only'}</Badge>
                            )}
                          </div>
                          {item.manifestSha256 ? (
                            <p className="truncate font-mono text-[11px] text-muted-foreground">
                              sha256: {item.manifestSha256.slice(0, 16)}…
                            </p>
                          ) : null}
                        </div>

                        <Button
                          aria-label={zh ? `拉取并校验 ${item.packId}@${item.version}` : `Pull and verify ${item.packId}@${item.version}`}
                          data-testid={`pull-pack-${item.packId}-${item.version}`}
                          disabled={pullMutation.isPending}
                          onClick={() => pullMutation.mutate(item)}
                          size="xs"
                          type="button"
                          variant={item.installed ? 'outline' : 'default'}
                        >
                          <CloudDownloadIcon aria-hidden="true" className="size-3" />
                          <span>
                            {isPullingThis
                              ? (zh ? '拉取校验中…' : 'Pulling…')
                              : (zh ? '拉取并校验' : 'Pull & Verify')}
                          </span>
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </SettingsCard>
        </SettingsSection>
      </div>

      {/* Add / Edit Remote Dialog */}
      <Dialog
        onOpenChange={handleCloseDialog}
        open={dialogOpen}
        pending={upsertMutation.isPending}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {form.mode === 'edit'
                ? (zh ? `编辑远端仓库：${form.id}` : `Edit Remote: ${form.id}`)
                : (zh ? '新增远端分发仓库' : 'Add Artifact Remote')}
            </DialogTitle>
            <DialogDescription>
              {zh
                ? '所有访问密钥与 Token 仅以密码形式提交至本机凭据库，绝不回传明文或暴露给智能体。'
                : 'Credentials are submitted as secret fields to local credential storage and are never echoed back or exposed to agents.'}
            </DialogDescription>
          </DialogHeader>

          <form
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            id="artifact-remote-form"
            onSubmit={handleSubmitRemote}
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <FieldGroup className="gap-3.5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="remote-id-input">
                      {zh ? '仓库标识 (ID)' : 'Remote ID'}
                    </FieldLabel>
                    <Input
                      autoCapitalize="none"
                      autoComplete="off"
                      disabled={form.mode === 'edit'}
                      id="remote-id-input"
                      onChange={e => setFormField('id', e.currentTarget.value)}
                      placeholder="e.g. r2-hospital-private"
                      required
                      spellCheck={false}
                      value={form.id}
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="remote-label-input">
                      {zh ? '显示名称' : 'Display Label'}
                    </FieldLabel>
                    <Input
                      autoComplete="off"
                      id="remote-label-input"
                      onChange={e => setFormField('label', e.currentTarget.value)}
                      placeholder={zh ? '如：院内 R2 私有仓' : 'e.g. Hospital Private R2'}
                      required
                      value={form.label}
                    />
                  </Field>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="remote-kind-select">
                      {zh ? '仓库类型' : 'Remote Kind'}
                    </FieldLabel>
                    <WorkspaceSelect
                      disabled={form.mode === 'edit'}
                      id="remote-kind-select"
                      items={[
                        { value: 'local', label: remoteKindLabel('local', zh) },
                        { value: 's3', label: remoteKindLabel('s3', zh) },
                        { value: 'huggingface', label: remoteKindLabel('huggingface', zh) },
                        { value: 'https-release', label: remoteKindLabel('https-release', zh) },
                      ]}
                      onValueChange={(value) => {
                        if (value === 'local' || value === 's3' || value === 'huggingface' || value === 'https-release') {
                          setForm(curr => ({
                            ...curr,
                            kind: value,
                            visibility: value === 'https-release' ? 'public' : 'private',
                          }))
                        }
                      }}
                      value={form.kind}
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="remote-visibility-select">
                      {zh ? '可见性策略' : 'Visibility'}
                    </FieldLabel>
                    <WorkspaceSelect
                      id="remote-visibility-select"
                      items={[
                        { value: 'private', label: zh ? '私有（private · 推荐）' : 'Private (recommended)' },
                        { value: 'public', label: zh ? '公开（public · 仅合成/公开资产）' : 'Public (synthetic/public only)' },
                      ]}
                      onValueChange={(value) => {
                        if (value === 'private' || value === 'public') {
                          setForm(curr => ({ ...curr, visibility: value }))
                        }
                      }}
                      value={form.visibility}
                    />
                  </Field>
                </div>

                {/* Local / NAS fields */}
                {form.kind === 'local' ? (
                  <Field>
                    <FieldLabel htmlFor="remote-local-root-input">
                      {zh ? '本地 / NAS 根目录 (rootDir)' : 'Local / NAS Root Directory (rootDir)'}
                    </FieldLabel>
                    <Input
                      autoComplete="off"
                      id="remote-local-root-input"
                      onChange={e => setFormField('rootDir', e.currentTarget.value)}
                      placeholder={zh ? '如：.data/remotes/local-store 或已授权 NAS 挂载路径' : 'e.g. .data/remotes/local-store or allowlisted NAS path'}
                      required
                      spellCheck={false}
                      value={form.rootDir}
                    />
                    <FieldDescription>
                      {zh
                        ? '默认须位于本机运行时 .data/ 下的专用子目录（禁止指向 Zone 1 data/、.data/ 根目录或 packs/blobs/lake 等受保护目录）；如需挂载外部 NAS 路径，请在环境变量 CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS 中显式授权。'
                        : 'Defaults to a dedicated subdirectory under runtime .data/ (Zone 1 data/, .data/ root, and protected packs/blobs/lake stores are blocked). Allowlist external NAS mount roots via CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS.'}
                    </FieldDescription>
                  </Field>
                ) : null}

                {/* S3 / Cloudflare R2 / RustFS fields */}
                {form.kind === 's3' ? (
                  <>
                    <Field>
                      <FieldLabel htmlFor="remote-s3-endpoint-input">
                        {zh ? 'S3 / R2 / RustFS 端点 (Endpoint URL)' : 'S3 / R2 / RustFS Endpoint URL'}
                      </FieldLabel>
                      <Input
                        autoCapitalize="none"
                        autoComplete="off"
                        id="remote-s3-endpoint-input"
                        onChange={e => setFormField('endpoint', e.currentTarget.value)}
                        placeholder="https://<account-id>.r2.cloudflarestorage.com"
                        required
                        spellCheck={false}
                        type="url"
                        value={form.endpoint}
                      />
                    </Field>

                    <div className="grid gap-3 sm:grid-cols-3">
                      <Field>
                        <FieldLabel htmlFor="remote-s3-bucket-input">
                          {zh ? '存储桶 (Bucket)' : 'Bucket'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          id="remote-s3-bucket-input"
                          onChange={e => setFormField('bucket', e.currentTarget.value)}
                          placeholder="clinmesh-packs"
                          required
                          spellCheck={false}
                          value={form.bucket}
                        />
                      </Field>

                      <Field>
                        <FieldLabel htmlFor="remote-s3-region-input">
                          {zh ? '区域 (Region)' : 'Region'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          id="remote-s3-region-input"
                          onChange={e => setFormField('region', e.currentTarget.value)}
                          placeholder="auto"
                          required
                          spellCheck={false}
                          value={form.region}
                        />
                      </Field>

                      <Field>
                        <FieldLabel htmlFor="remote-s3-prefix-input">
                          {zh ? '路径前缀 (Prefix，选填)' : 'Prefix (Optional)'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          id="remote-s3-prefix-input"
                          onChange={e => setFormField('prefix', e.currentTarget.value)}
                          placeholder="packs/v1"
                          spellCheck={false}
                          value={form.prefix}
                        />
                      </Field>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                      <div className="space-y-0.5">
                        <FieldLabel htmlFor="remote-s3-pathstyle-switch">
                          {zh ? '路径风格寻址 (forcePathStyle)' : 'Force Path Style (forcePathStyle)'}
                        </FieldLabel>
                        <FieldDescription>
                          {zh ? 'Cloudflare R2、RustFS 与 MinIO 推荐开启。' : 'Recommended for Cloudflare R2, RustFS, and MinIO.'}
                        </FieldDescription>
                      </div>
                      <Switch
                        aria-label={zh ? '路径风格寻址' : 'Force Path Style'}
                        checked={form.forcePathStyle}
                        id="remote-s3-pathstyle-switch"
                        onCheckedChange={checked => setFormField('forcePathStyle', checked)}
                      />
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field>
                        <FieldLabel htmlFor="remote-s3-access-key-input">
                          {zh ? 'Access Key ID（私密）' : 'Access Key ID (Secret)'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          data-agent-secret=""
                          id="remote-s3-access-key-input"
                          onChange={e => setFormField('accessKeyId', e.currentTarget.value)}
                          placeholder={form.mode === 'edit'
                            ? (zh ? '留空保留已保存密钥' : 'Leave blank to keep stored key')
                            : (zh ? '输入 Access Key ID' : 'Enter Access Key ID')}
                          spellCheck={false}
                          type="password"
                          value={form.accessKeyId}
                        />
                      </Field>

                      <Field>
                        <FieldLabel htmlFor="remote-s3-secret-key-input">
                          {zh ? 'Secret Access Key（私密）' : 'Secret Access Key (Secret)'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          data-agent-secret=""
                          id="remote-s3-secret-key-input"
                          onChange={e => setFormField('secretAccessKey', e.currentTarget.value)}
                          placeholder={form.mode === 'edit'
                            ? (zh ? '留空保留已保存密钥' : 'Leave blank to keep stored secret')
                            : (zh ? '输入 Secret Access Key' : 'Enter Secret Access Key')}
                          spellCheck={false}
                          type="password"
                          value={form.secretAccessKey}
                        />
                      </Field>
                    </div>
                  </>
                ) : null}

                {/* Hugging Face Hub fields */}
                {form.kind === 'huggingface' ? (
                  <>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field>
                        <FieldLabel htmlFor="remote-hf-repoid-input">
                          {zh ? '仓库名称 (org/dataset)' : 'Repository ID (org/dataset)'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          id="remote-hf-repoid-input"
                          onChange={e => setFormField('repoId', e.currentTarget.value)}
                          placeholder="clinmesh/hospital-packs"
                          required
                          spellCheck={false}
                          value={form.repoId}
                        />
                      </Field>

                      <Field>
                        <FieldLabel htmlFor="remote-hf-repotype-select">
                          {zh ? '仓库类别' : 'Repo Type'}
                        </FieldLabel>
                        <WorkspaceSelect
                          id="remote-hf-repotype-select"
                          items={[
                            { value: 'dataset', label: 'dataset' },
                            { value: 'model', label: 'model' },
                            { value: 'space', label: 'space' },
                          ]}
                          onValueChange={(value) => {
                            if (value === 'dataset' || value === 'model' || value === 'space') {
                              setFormField('repoType', value)
                            }
                          }}
                          value={form.repoType}
                        />
                      </Field>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field>
                        <FieldLabel htmlFor="remote-hf-branch-input">
                          {zh ? '分支 / 修订 (Revision / Branch)' : 'Revision / Branch'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          id="remote-hf-branch-input"
                          onChange={e => setFormField('branch', e.currentTarget.value)}
                          placeholder="main"
                          required
                          spellCheck={false}
                          value={form.branch}
                        />
                      </Field>

                      <Field>
                        <FieldLabel htmlFor="remote-hf-prefix-input">
                          {zh ? '子目录前缀 (pathPrefix，选填)' : 'Path Prefix (Optional)'}
                        </FieldLabel>
                        <Input
                          autoCapitalize="none"
                          autoComplete="off"
                          id="remote-hf-prefix-input"
                          onChange={e => setFormField('pathPrefix', e.currentTarget.value)}
                          placeholder="packs"
                          spellCheck={false}
                          value={form.pathPrefix}
                        />
                      </Field>
                    </div>

                    <Field>
                      <FieldLabel htmlFor="remote-hf-token-input">
                        {zh ? 'Hugging Face Access Token（私密）' : 'Hugging Face Access Token (Secret)'}
                      </FieldLabel>
                      <Input
                        autoCapitalize="none"
                        autoComplete="off"
                        data-agent-secret=""
                        id="remote-hf-token-input"
                        onChange={e => setFormField('token', e.currentTarget.value)}
                        placeholder={form.mode === 'edit'
                          ? (zh ? '留空保留已保存 Token' : 'Leave blank to keep stored token')
                          : 'hf_...'}
                        spellCheck={false}
                        type="password"
                        value={form.token}
                      />
                      <FieldDescription>
                        {zh
                          ? '默认推荐私有仓库（private）；Token 仅存储于服务端 .data/remote-credentials.json，绝不回传浏览器。'
                          : 'Private visibility is recommended by default. Token stays in server .data/remote-credentials.json and is never echoed.'}
                      </FieldDescription>
                    </Field>
                  </>
                ) : null}

                {/* HTTPS Release fields */}
                {form.kind === 'https-release' ? (
                  <Field>
                    <FieldLabel htmlFor="remote-https-baseurl-input">
                      {zh ? 'HTTPS 发布基础地址 (baseUrl · 只读)' : 'HTTPS Release Base URL (Read-Only)'}
                    </FieldLabel>
                    <Input
                      autoCapitalize="none"
                      autoComplete="off"
                      id="remote-https-baseurl-input"
                      onChange={e => setFormField('baseUrl', e.currentTarget.value)}
                      placeholder="https://releases.example.org/clinmesh"
                      required
                      spellCheck={false}
                      type="url"
                      value={form.baseUrl}
                    />
                  </Field>
                ) : null}

                {formError ? <FieldError>{formError}</FieldError> : null}
              </FieldGroup>
            </div>

            <DialogFooter>
              <DialogClose
                render={<Button type="button" variant="outline" />}
              >
                {zh ? '取消' : 'Cancel'}
              </DialogClose>
              <Button
                data-testid="save-remote-submit-btn"
                disabled={upsertMutation.isPending}
                form="artifact-remote-form"
                type="submit"
                variant="default"
              >
                {upsertMutation.isPending
                  ? (zh ? '保存中…' : 'Saving…')
                  : (zh ? '保存仓库配置' : 'Save Remote')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Confirm Delete Remote Dialog */}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        open={pendingDelete !== null}
        pending={deleteMutation.isPending}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {zh ? '确认删除远端仓库' : 'Confirm Delete Remote'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? (zh
                    ? `将移除远端仓库「${pendingDelete.remote.label}」（${pendingDelete.remote.id}）及其本机凭据，不会删除已拉取到本地的数据包文件。`
                    : `Removes remote "${pendingDelete.remote.label}" (${pendingDelete.remote.id}) and its local credentials. Already-pulled local packs remain intact.`)
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{zh ? '取消' : 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction
              data-agent-confirm={zh ? '确认删除远端仓库及本机凭据' : 'Confirm deleting artifact remote and credentials'}
              disabled={deleteMutation.isPending || pendingDelete === null}
              onClick={() => {
                if (pendingDelete !== null) {
                  deleteMutation.mutate(pendingDelete.remote.id)
                }
              }}
              variant="destructive"
            >
              {deleteMutation.isPending
                ? (zh ? '正在删除…' : 'Deleting…')
                : (zh ? '确认删除' : 'Confirm Delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
