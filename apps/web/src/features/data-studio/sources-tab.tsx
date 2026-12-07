import type {
  DataSourceConfig,
  DataSourceKind,
  DataSourceSyncResult,
  UpsertDataSourceRequest,
} from '@clinmesh/contracts/data-sources'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  CloudDownloadIcon,
  KeyRoundIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  dataStudioQueryKeys,
  deleteDataSource,
  listDataSources,
  syncDataSource,
  upsertDataSource,
} from './api.ts'

const SOURCE_KINDS: readonly DataSourceKind[] = [
  'local',
  'http',
  's3',
  'huggingface',
  'physionet-local',
]

interface StarterSourcePreset {
  readonly id: string
  readonly kind: DataSourceKind
  readonly labelZh: string
  readonly labelEn: string
  readonly descZh: string
  readonly descEn: string
  readonly titleZh: string
  readonly titleEn: string
  readonly rootDir?: string | undefined
  readonly baseUrl?: string | undefined
  readonly defaultRelativePath?: string | undefined
  readonly physioSlug?: string | undefined
  readonly physioVersion?: string | undefined
}

const STARTER_SOURCE_PRESETS: readonly StarterSourcePreset[] = [
  {
    id: 'cdc-nhanes-public',
    kind: 'http',
    labelZh: 'CDC NHANES 糖尿病与肾病',
    labelEn: 'CDC NHANES Diabetes & CKD',
    descZh: '公开脱敏抽样调查队列',
    descEn: 'Public de-identified survey',
    titleZh: 'CDC NHANES 2021-2023 公开队列源',
    titleEn: 'CDC NHANES 2021-2023 Public Source',
    baseUrl: 'https://wwwn.cdc.gov/Nchs/Data/Nhanes/Public/2021/DataFiles',
    defaultRelativePath: 'DEMO_L.xpt',
  },
  {
    id: 'uci-heart-cleveland',
    kind: 'http',
    labelZh: 'UCI Cleveland 心脏病队列',
    labelEn: 'UCI Cleveland Heart Cohort',
    descZh: '经典心血管公开教学/科研集',
    descEn: 'Classic cardiovascular benchmark',
    titleZh: 'UCI Cleveland 心脏病公开数据',
    titleEn: 'UCI Cleveland Heart Dataset',
    baseUrl: 'https://archive.ics.uci.edu/ml/machine-learning-databases/heart-disease',
    defaultRelativePath: 'processed.cleveland.data',
  },
  {
    id: 'mimic-iv-demo-local',
    kind: 'physionet-local',
    labelZh: 'MIMIC-IV Demo 2.2 本机包',
    labelEn: 'MIMIC-IV Demo 2.2 Local',
    descZh: 'PhysioNet 授权本地目录',
    descEn: 'Local PhysioNet directory',
    titleZh: 'MIMIC-IV Demo 2.2 本机脱敏目录',
    titleEn: 'MIMIC-IV Demo 2.2 Local Directory',
    rootDir: '.data/imports/mimic-iv-demo-2.2',
    physioSlug: 'mimic-iv-demo',
    physioVersion: '2.2',
  },
  {
    id: 'hospital-research-nas',
    kind: 'local',
    labelZh: '院内科研共享目录 (NAS)',
    labelEn: 'Hospital Research NAS',
    descZh: '本地 Parquet / CSV 脱敏目录',
    descEn: 'Local Parquet / CSV folder',
    titleZh: '院内临床科研脱敏数据共享库',
    titleEn: 'Hospital De-identified Research NAS',
    rootDir: '.data/imports/hospital-cohorts',
    defaultRelativePath: 'cohorts/diabetes_ckd.parquet',
  },
]

function isDataSourceKind(value: string): value is DataSourceKind {
  return SOURCE_KINDS.some(k => k === value)
}

function sourceLocationSummary(source: DataSourceConfig): string {
  switch (source.kind) {
    case 'local':
      return source.rootDir
    case 'http':
      return source.baseUrl
    case 's3':
      return source.endpoint ? `${source.endpoint}/${source.bucket}` : `s3://${source.bucket}`
    case 'huggingface':
      return `${source.repoId}@${source.revision}`
    case 'physionet-local':
      return `${source.datasetSlug}@${source.datasetVersion} (${source.rootDir})`
  }
}

export function SourcesTab({
  locale,
  session,
}: {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()

  const [kind, setKind] = useState<DataSourceKind>('local')
  const [sourceId, setSourceId] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')

  // Kind-specific fields
  const [rootDir, setRootDir] = useState('')
  const [defaultRelativePath, setDefaultRelativePath] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [s3Endpoint, setS3Endpoint] = useState('')
  const [s3Bucket, setS3Bucket] = useState('')
  const [s3Region, setS3Region] = useState('us-east-1')
  const [s3AccessKeyId, setS3AccessKeyId] = useState('')
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState('')
  const [hfRepoId, setHfRepoId] = useState('')
  const [hfRevision, setHfRevision] = useState('main')
  const [hfToken, setHfToken] = useState('')
  const [physioSlug, setPhysioSlug] = useState('mimic-iv-demo')
  const [physioVersion, setPhysioVersion] = useState('2.2')

  // Sync target fields
  const [syncAssetId, setSyncAssetId] = useState('')
  const [syncAssetTitle, setSyncAssetTitle] = useState('')
  const [syncAssetVersion, setSyncAssetVersion] = useState('1.0.0')
  const [syncRelativePath, setSyncRelativePath] = useState('')
  const [lastSyncResult, setLastSyncResult] = useState<DataSourceSyncResult | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const sourcesQuery = useQuery({
    queryKey: dataStudioQueryKeys.sources(session.actor.workspaceId),
    enabled: isAdmin,
    queryFn: ({ signal }) => listDataSources(signal),
  })

  const upsertMutation = useMutation({
    mutationFn: (payload: UpsertDataSourceRequest) => upsertDataSource(payload),
    onSuccess: async () => {
      setFormError(null)
      setSourceId('')
      setTitle('')
      setDescription('')
      setS3AccessKeyId('')
      setS3SecretAccessKey('')
      setHfToken('')
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.sources(session.actor.workspaceId),
      })
    },
    onError: err => {
      setFormError(err instanceof Error ? err.message : String(err))
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteDataSource(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.sources(session.actor.workspaceId),
      })
    },
  })

  const syncMutation = useMutation({
    mutationFn: (id: string) =>
      syncDataSource(id, {
        assetId: syncAssetId.trim() || `${id}-dataset`,
        version: syncAssetVersion.trim() || '1.0.0',
        title: syncAssetTitle.trim() || `${id} Synced Asset`,
        ...(syncRelativePath.trim().length > 0 ? { relativePath: syncRelativePath.trim() } : {}),
      }),
    onSuccess: async result => {
      setLastSyncResult(result)
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.catalogAssets(session.actor.workspaceId),
      })
    },
  })

  const handleSubmitSource = () => {
    const cleanId = sourceId.trim()
    const cleanTitle = title.trim()
    if (cleanId.length === 0 || cleanTitle.length === 0) {
      setFormError(zh ? '请填写数据源 ID 与名称。' : 'Source ID and title are required.')
      return
    }
    const baseFields = {
      sourceId: cleanId,
      title: cleanTitle,
      ...(description.trim().length > 0 ? { description: description.trim() } : {}),
    }

    let payload: UpsertDataSourceRequest
    switch (kind) {
      case 'local':
        payload = {
          source: {
            ...baseFields,
            kind: 'local',
            rootDir: rootDir.trim(),
            ...(defaultRelativePath.trim().length > 0 ? { defaultRelativePath: defaultRelativePath.trim() } : {}),
          },
        }
        break
      case 'http':
        payload = {
          source: {
            ...baseFields,
            kind: 'http',
            baseUrl: baseUrl.trim(),
            ...(defaultRelativePath.trim().length > 0 ? { defaultRelativePath: defaultRelativePath.trim() } : {}),
          },
        }
        break
      case 's3':
        payload = {
          source: {
            ...baseFields,
            kind: 's3',
            ...(s3Endpoint.trim().length > 0 ? { endpoint: s3Endpoint.trim() } : {}),
            bucket: s3Bucket.trim(),
            region: s3Region.trim() || 'us-east-1',
            forcePathStyle: true,
          },
          ...(s3AccessKeyId.trim().length > 0 && s3SecretAccessKey.trim().length > 0
            ? {
                credentials: {
                  kind: 's3',
                  accessKeyId: s3AccessKeyId.trim(),
                  secretAccessKey: s3SecretAccessKey.trim(),
                },
              }
            : {}),
        }
        break
      case 'huggingface':
        payload = {
          source: {
            ...baseFields,
            kind: 'huggingface',
            repoId: hfRepoId.trim(),
            revision: hfRevision.trim() || 'main',
            ...(defaultRelativePath.trim().length > 0 ? { defaultFilePath: defaultRelativePath.trim() } : {}),
          },
          ...(hfToken.trim().length > 0
            ? {
                credentials: {
                  kind: 'huggingface',
                  token: hfToken.trim(),
                },
              }
            : {}),
        }
        break
      case 'physionet-local':
        payload = {
          source: {
            ...baseFields,
            kind: 'physionet-local',
            rootDir: rootDir.trim(),
            datasetSlug: physioSlug.trim() || 'mimic-iv-demo',
            datasetVersion: physioVersion.trim() || '2.2',
          },
        }
        break
    }

    setFormError(null)
    upsertMutation.mutate(payload)
  }

  const sources = sourcesQuery.data?.items ?? []

  return (
    <div className="flex flex-col gap-4" data-testid="data-studio-sources-tab">
      {!isAdmin ? (
        <Alert>
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '仅管理员可登记和同步外部数据源' : 'Administrator Role Required'}</AlertTitle>
          <AlertDescription className="text-xs">
            {zh
              ? '请切换至管理员岗位以配置 Local / HTTP / S3 / Hugging Face / PhysioNet 本地数据源并触发同步。'
              : 'Switch to the administrator role to register and synchronize data sources.'}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Register Data Source Form */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <PlusIcon aria-hidden="true" className="size-4 text-info" />
            <CardTitle className="text-sm">
              {zh ? '登记数据源（Local / HTTP / S3 / Hugging Face / PhysioNet）' : 'Register Data Source'}
            </CardTitle>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '可直接点选下方常用医学科研数据源一键预填模板，所有远端密钥均为只写加密存储（不回传明文），同步时自动计算 SHA-256 并登记入目录。'
              : 'Pick a starter medical dataset template below or enter custom settings. Credentials are write-only and synced files are SHA-256 verified.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {/* Starter Source Presets — Zero Blank-Wall Onboarding */}
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3" data-testid="source-starter-presets">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <SparklesIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>{zh ? '一键预填常用医学数据源模板' : 'Quick-Fill Medical Data Source Presets'}</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {STARTER_SOURCE_PRESETS.map(preset => (
                <Button
                  className="h-auto flex-col items-start justify-start gap-0.5 px-2.5 py-2 text-left"
                  data-testid={`source-preset-${preset.id}`}
                  disabled={!isAdmin}
                  key={preset.id}
                  onClick={() => {
                    setKind(preset.kind)
                    setSourceId(preset.id)
                    setTitle(zh ? preset.titleZh : preset.titleEn)
                    setRootDir(preset.rootDir ?? '')
                    setBaseUrl(preset.baseUrl ?? '')
                    setDefaultRelativePath(preset.defaultRelativePath ?? '')
                    if (preset.physioSlug) setPhysioSlug(preset.physioSlug)
                    if (preset.physioVersion) setPhysioVersion(preset.physioVersion)
                    setFormError(null)
                  }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <span className="text-xs font-medium text-foreground">
                    {zh ? preset.labelZh : preset.labelEn}
                  </span>
                  <span className="text-[10px] font-normal text-muted-foreground">
                    {zh ? preset.descZh : preset.descEn}
                  </span>
                </Button>
              ))}
            </div>
          </div>

          <FieldGroup className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <Field>
              <FieldLabel htmlFor="ds-source-kind">{zh ? '源类型' : 'Source Kind'}</FieldLabel>
              <Select
                disabled={!isAdmin}
                onValueChange={v => {
                  if (v && isDataSourceKind(v)) setKind(v)
                }}
                value={kind}
              >
                <SelectTrigger className="h-8 text-xs" id="ds-source-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local">{zh ? '本机目录 (local)' : 'Local Directory'}</SelectItem>
                  <SelectItem value="http">{zh ? 'HTTP 开放数据 (http)' : 'HTTP(S) Open Data'}</SelectItem>
                  <SelectItem value="s3">{zh ? '对象存储 (s3)' : 'S3 Object Storage'}</SelectItem>
                  <SelectItem value="huggingface">{zh ? 'Hugging Face 数据集' : 'Hugging Face'}</SelectItem>
                  <SelectItem value="physionet-local">{zh ? 'PhysioNet 本地脱敏包' : 'PhysioNet Local'}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="ds-source-id">{zh ? '数据源 ID' : 'Source ID'}</FieldLabel>
              <Input
                className="h-8 text-xs"
                disabled={!isAdmin}
                id="ds-source-id"
                onChange={e => setSourceId(e.currentTarget.value)}
                placeholder="e.g. mimic-iv-local"
                value={sourceId}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="ds-source-title">{zh ? '显示名称' : 'Title'}</FieldLabel>
              <Input
                className="h-8 text-xs"
                disabled={!isAdmin}
                id="ds-source-title"
                onChange={e => setTitle(e.currentTarget.value)}
                placeholder={zh ? '如 MIMIC-IV Demo 2.2 本地目录' : 'e.g. MIMIC-IV Demo 2.2 Local'}
                value={title}
              />
            </Field>
          </FieldGroup>

          <FieldGroup className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {kind === 'local' || kind === 'physionet-local' ? (
              <Field>
                <FieldLabel htmlFor="ds-root-dir">{zh ? '本机根目录' : 'Local Root Directory'}</FieldLabel>
                <Input
                  className="h-8 font-mono text-xs"
                  disabled={!isAdmin}
                  id="ds-root-dir"
                  onChange={e => setRootDir(e.currentTarget.value)}
                  placeholder="/data/mimic-iv-demo"
                  value={rootDir}
                />
              </Field>
            ) : null}

            {kind === 'http' ? (
              <Field>
                <FieldLabel htmlFor="ds-base-url">{zh ? 'HTTP(S) 基础地址' : 'Base URL'}</FieldLabel>
                <Input
                  className="h-8 font-mono text-xs"
                  disabled={!isAdmin}
                  id="ds-base-url"
                  onChange={e => setBaseUrl(e.currentTarget.value)}
                  placeholder="https://example.org/datasets"
                  value={baseUrl}
                />
              </Field>
            ) : null}

            {kind === 's3' ? (
              <>
                <Field>
                  <FieldLabel htmlFor="ds-s3-endpoint">S3 HTTPS Endpoint</FieldLabel>
                  <Input
                    className="h-8 font-mono text-xs"
                    disabled={!isAdmin}
                    id="ds-s3-endpoint"
                    onChange={e => setS3Endpoint(e.currentTarget.value)}
                    placeholder="https://s3.example.org"
                    value={s3Endpoint}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ds-s3-bucket">Bucket / Region</FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      className="h-8 font-mono text-xs"
                      disabled={!isAdmin}
                      id="ds-s3-bucket"
                      onChange={e => setS3Bucket(e.currentTarget.value)}
                      placeholder="bucket-name"
                      value={s3Bucket}
                    />
                    <Input
                      aria-label="S3 Region"
                      className="h-8 w-32 font-mono text-xs"
                      disabled={!isAdmin}
                      onChange={e => setS3Region(e.currentTarget.value)}
                      value={s3Region}
                    />
                  </div>
                </Field>
                <Field>
                  <FieldLabel htmlFor="ds-s3-ak">{zh ? 'S3 Access Key（只写密钥）' : 'S3 Access Key (Write-only)'}</FieldLabel>
                  <Input
                    autoComplete="off"
                    className="h-8 font-mono text-xs"
                    data-agent-secret=""
                    disabled={!isAdmin}
                    id="ds-s3-ak"
                    onChange={e => setS3AccessKeyId(e.currentTarget.value)}
                    placeholder="AKIA…"
                    type="password"
                    value={s3AccessKeyId}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ds-s3-sk">{zh ? 'S3 Secret Access Key（只写密钥）' : 'S3 Secret Key (Write-only)'}</FieldLabel>
                  <Input
                    autoComplete="off"
                    className="h-8 font-mono text-xs"
                    data-agent-secret=""
                    disabled={!isAdmin}
                    id="ds-s3-sk"
                    onChange={e => setS3SecretAccessKey(e.currentTarget.value)}
                    placeholder="••••••••"
                    type="password"
                    value={s3SecretAccessKey}
                  />
                </Field>
              </>
            ) : null}

            {kind === 'huggingface' ? (
              <>
                <Field>
                  <FieldLabel htmlFor="ds-hf-repo">Hugging Face Repo ID</FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      className="h-8 font-mono text-xs"
                      disabled={!isAdmin}
                      id="ds-hf-repo"
                      onChange={e => setHfRepoId(e.currentTarget.value)}
                      placeholder="owner/dataset-name"
                      value={hfRepoId}
                    />
                    <Input
                      aria-label="Revision"
                      className="h-8 w-28 font-mono text-xs"
                      disabled={!isAdmin}
                      onChange={e => setHfRevision(e.currentTarget.value)}
                      value={hfRevision}
                    />
                  </div>
                </Field>
                <Field>
                  <FieldLabel htmlFor="ds-hf-token">{zh ? 'Hugging Face Token（只写密钥）' : 'HF Token (Write-only)'}</FieldLabel>
                  <Input
                    autoComplete="off"
                    className="h-8 font-mono text-xs"
                    data-agent-secret=""
                    disabled={!isAdmin}
                    id="ds-hf-token"
                    onChange={e => setHfToken(e.currentTarget.value)}
                    placeholder="hf_••••••••"
                    type="password"
                    value={hfToken}
                  />
                </Field>
              </>
            ) : null}

            {kind === 'physionet-local' ? (
              <Field>
                <FieldLabel htmlFor="ds-physio-slug">{zh ? 'PhysioNet 数据集标识 / 版本' : 'Dataset Slug / Version'}</FieldLabel>
                <div className="flex gap-2">
                  <Input
                    className="h-8 font-mono text-xs"
                    disabled={!isAdmin}
                    id="ds-physio-slug"
                    onChange={e => setPhysioSlug(e.currentTarget.value)}
                    value={physioSlug}
                  />
                  <Input
                    aria-label="Dataset Version"
                    className="h-8 w-24 font-mono text-xs"
                    disabled={!isAdmin}
                    onChange={e => setPhysioVersion(e.currentTarget.value)}
                    value={physioVersion}
                  />
                </div>
              </Field>
            ) : null}

            {kind === 'local' || kind === 'http' || kind === 'huggingface' ? (
              <Field>
                <FieldLabel htmlFor="ds-rel-path">{zh ? '默认相对路径（可选）' : 'Default Relative Path (Optional)'}</FieldLabel>
                <Input
                  className="h-8 font-mono text-xs"
                  disabled={!isAdmin}
                  id="ds-rel-path"
                  onChange={e => setDefaultRelativePath(e.currentTarget.value)}
                  placeholder="data/cohort.parquet"
                  value={defaultRelativePath}
                />
              </Field>
            ) : null}
          </FieldGroup>

          {formError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据源保存失败' : 'Failed to Save Source'}</AlertTitle>
              <AlertDescription className="text-xs">{formError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex justify-end">
            <Button
              data-agent-confirm=""
              data-testid="save-source-btn"
              disabled={!isAdmin || upsertMutation.isPending}
              onClick={handleSubmitSource}
              size="sm"
              type="button"
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
              <span>{upsertMutation.isPending ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存数据源' : 'Save Source')}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Registered Sources List + Sync Trigger */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm">{zh ? '已登记数据源与同步执行' : 'Registered Sources & Sync'}</CardTitle>
              <CardDescription className="text-xs">
                {zh
                  ? '填写同步目标资产 ID 与路径后点击「触发同步」，即可落盘 BlobStore 并校验 SHA-256。'
                  : 'Provide target asset ID/version and trigger sync to persist into BlobStore with SHA-256 verification.'}
              </CardDescription>
            </div>
            {isAdmin ? (
              <Button
                disabled={sourcesQuery.isFetching}
                onClick={() => void sourcesQuery.refetch()}
                size="xs"
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '刷新' : 'Refresh'}</span>
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {/* Sync override inputs */}
          <div className="grid grid-cols-1 gap-2 rounded-md border bg-muted/20 p-2.5 md:grid-cols-4">
            <Input
              aria-label={zh ? '同步资产 ID' : 'Sync Asset ID'}
              className="h-7 font-mono text-xs"
              disabled={!isAdmin}
              onChange={e => setSyncAssetId(e.currentTarget.value)}
              placeholder={zh ? '目标 assetId（可选）' : 'Target assetId'}
              value={syncAssetId}
            />
            <Input
              aria-label={zh ? '同步资产标题' : 'Sync Asset Title'}
              className="h-7 text-xs"
              disabled={!isAdmin}
              onChange={e => setSyncAssetTitle(e.currentTarget.value)}
              placeholder={zh ? '资产标题（可选）' : 'Asset title'}
              value={syncAssetTitle}
            />
            <Input
              aria-label={zh ? '同步版本' : 'Sync Version'}
              className="h-7 font-mono text-xs"
              disabled={!isAdmin}
              onChange={e => setSyncAssetVersion(e.currentTarget.value)}
              placeholder="1.0.0"
              value={syncAssetVersion}
            />
            <Input
              aria-label={zh ? '同步文件相对路径' : 'Sync Relative Path'}
              className="h-7 font-mono text-xs"
              disabled={!isAdmin}
              onChange={e => setSyncRelativePath(e.currentTarget.value)}
              placeholder={zh ? '文件相对路径（可选）' : 'Relative path (optional)'}
              value={syncRelativePath}
            />
          </div>

          {lastSyncResult ? (
            <Alert data-testid="source-sync-summary">
              <CheckCircle2Icon aria-hidden="true" />
              <AlertTitle>
                {zh ? '数据源同步完成' : 'Data Source Sync Completed'} — {lastSyncResult.assetId}@{lastSyncResult.version}
              </AlertTitle>
              <AlertDescription className="space-y-1 font-mono text-xs">
                <div>
                  format={lastSyncResult.format} · bytes={lastSyncResult.byteLength.toLocaleString()} ·
                  nature={lastSyncResult.nature} · classification={lastSyncResult.classification} ·
                  policy={lastSyncResult.policyDecision.decision}
                </div>
                <div className="break-all">SHA-256: {lastSyncResult.sha256}</div>
              </AlertDescription>
            </Alert>
          ) : null}

          {sourcesQuery.isError ? (
            <Alert data-testid="sources-query-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据源列表加载失败' : 'Failed to Load Data Sources'}</AlertTitle>
              <AlertDescription className="text-xs">
                {sourcesQuery.error instanceof Error ? sourcesQuery.error.message : String(sourcesQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {syncMutation.isError ? (
            <Alert data-testid="source-sync-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据源同步失败' : 'Sync Failed'}</AlertTitle>
              <AlertDescription className="text-xs">
                {syncMutation.error instanceof Error ? syncMutation.error.message : String(syncMutation.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {deleteMutation.isError ? (
            <Alert data-testid="source-delete-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '数据源删除失败' : 'Failed to Delete Data Source'}</AlertTitle>
              <AlertDescription className="text-xs">
                {deleteMutation.error instanceof Error ? deleteMutation.error.message : String(deleteMutation.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="overflow-x-auto rounded-lg border">
            <Table className="text-xs">
              <TableHeader>
                <TableRow className="bg-muted/40">
                  <TableHead>{zh ? '数据源' : 'Source'}</TableHead>
                  <TableHead>{zh ? '类型' : 'Kind'}</TableHead>
                  <TableHead>{zh ? '位置 / 仓库' : 'Location'}</TableHead>
                  <TableHead>{zh ? '凭据' : 'Credentials'}</TableHead>
                  <TableHead className="text-right">{zh ? '操作' : 'Actions'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sources.length === 0 ? (
                  <TableRow>
                    <TableCell className="py-6 text-center text-muted-foreground" colSpan={5}>
                      {sourcesQuery.isLoading
                        ? (zh ? '正在加载已登记数据源…' : 'Loading sources…')
                        : (zh ? '暂无已登记数据源，可在上方表单添加。' : 'No registered data sources yet.')}
                    </TableCell>
                  </TableRow>
                ) : (
                  sources.map(src => (
                    <TableRow key={src.sourceId}>
                      <TableCell>
                        <div className="font-medium text-foreground">{src.title}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{src.sourceId}</div>
                      </TableCell>
                      <TableCell>
                        <Badge className="font-mono text-[10px]" variant="outline">{src.kind}</Badge>
                      </TableCell>
                      <TableCell className="max-w-xs truncate font-mono text-[11px] text-muted-foreground">
                        {sourceLocationSummary(src)}
                      </TableCell>
                      <TableCell>
                        {src.hasCredentials ? (
                          <Badge className="gap-1 text-[10px]" variant="secondary">
                            <KeyRoundIcon aria-hidden="true" className="size-3" />
                            <span>{zh ? '已配置密钥' : 'Stored'}</span>
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">{zh ? '无需 / 未配置' : 'None'}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            data-agent-confirm=""
                            data-testid={`sync-source-btn-${src.sourceId}`}
                            disabled={!isAdmin || syncMutation.isPending}
                            onClick={() => syncMutation.mutate(src.sourceId)}
                            size="xs"
                            type="button"
                            variant="secondary"
                          >
                            <CloudDownloadIcon aria-hidden="true" className="size-3" />
                            <span>{zh ? '触发同步' : 'Sync'}</span>
                          </Button>
                          <Button
                            data-agent-confirm=""
                            data-testid={`delete-source-btn-${src.sourceId}`}
                            disabled={!isAdmin || deleteMutation.isPending}
                            onClick={() => deleteMutation.mutate(src.sourceId)}
                            size="xs"
                            type="button"
                            variant="destructive"
                          >
                            <Trash2Icon aria-hidden="true" className="size-3" />
                            <span>{zh ? '删除' : 'Delete'}</span>
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
