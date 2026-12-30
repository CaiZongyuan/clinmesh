import { containsLocalFilesystemPath, type MedicalSpatialSessionResponse } from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Kbd } from '@clinmesh/ui/components/kbd'
import { Progress } from '@clinmesh/ui/components/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Slider } from '@clinmesh/ui/components/slider'
import { Switch } from '@clinmesh/ui/components/switch'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BoxIcon,
  CpuIcon,
  DownloadIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SettingsCard, SettingsRow, SettingsSection } from '../../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../../shell/workspace-i18n.ts'
import { MedicalSpatialCoreClient, type CoreAiModelsState } from '../core/core-client.ts'
import { CT_WINDOW_PRESETS, type HangingLayoutId } from '../core/mpr-geometry.ts'
import { useMedicalSpatialViewerPreferences } from '../core/viewer-preferences.ts'
import {
  createMedicalSpatialResearchSession,
  getMedicalSpatialStatus,
  medicalSpatialQueryKeys,
  useMedicalSpatialLeaseLifecycle,
} from '../medical-spatial-api.ts'

export function MedicalSpatialViewerPreferencesSettings({
  locale,
}: {
  readonly locale: WorkspaceLocale
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const { preferences, updatePreferences, resetPreferences } = useMedicalSpatialViewerPreferences()

  return (
    <SettingsSection
      action={(
        <Button onClick={resetPreferences} size="xs" type="button" variant="ghost">
          <RotateCcwIcon aria-hidden="true" className="size-3" />
          <span>{zh ? '恢复默认' : 'Reset'}</span>
        </Button>
      )}
      description={zh
        ? '本机持久化，修改后即时同步至临床胸部 CT 三维 MPR 与科研三维工作台。'
        : 'Saved locally and synced immediately to both clinical CT 3D MPR and the research workbench.'}
      title={<h3 className="text-sm font-semibold">{zh ? '三维影像阅片偏好' : '3D Imaging Viewer Preferences'}</h3>}
    >
      <SettingsCard>
        <SettingsRow
          anchor="ms-hanging-layout"
          description={zh ? '打开三维 MPR 阅片时的默认分屏布局。' : 'Default hanging layout when opening 3D MPR.'}
          label={zh ? '默认分屏布局' : 'Default Hanging Layout'}
        >
          <ToggleGroup
            aria-label={zh ? '三维默认分屏布局' : 'Default 3D hanging layout'}
            data-testid="ms-pref-layout-toggle"
            onValueChange={(values) => {
              const next = (values as HangingLayoutId[])[0]
              if (next) updatePreferences({ hangingLayout: next })
            }}
            size="sm"
            spacing={0}
            value={[preferences.hangingLayout]}
            variant="outline"
          >
            <ToggleGroupItem value="2x2">2×2</ToggleGroupItem>
            <ToggleGroupItem value="1+2">1+2</ToggleGroupItem>
            <ToggleGroupItem value="single">{zh ? '单平面' : 'Single'}</ToggleGroupItem>
            <ToggleGroupItem value="3d">3D</ToggleGroupItem>
          </ToggleGroup>
        </SettingsRow>

        <SettingsRow
          anchor="ms-default-ct-window"
          description={zh ? '胸部或体部 CT 首次加载时默认采用的窗宽窗位预设。' : 'Default CT window/level preset on volume open.'}
          label={zh ? 'CT 默认窗宽窗位' : 'Default CT Window Preset'}
        >
          <Select
            onValueChange={(val) => {
              if (val === 'lung' || val === 'mediastinum' || val === 'bone' || val === 'abdomen' || val === 'liver-narrow') {
                updatePreferences({ defaultCtWindowPreset: val })
              }
            }}
            value={preferences.defaultCtWindowPreset}
          >
            <SelectTrigger aria-label={zh ? 'CT 默认窗宽窗位' : 'Default CT Window'} className="w-44" data-testid="ms-pref-window-select" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CT_WINDOW_PRESETS.map(preset => (
                <SelectItem key={preset.id} value={preset.id}>
                  {zh ? `${preset.labelZh} (W${preset.width}/L${preset.level})` : `${preset.labelEn} (W${preset.width}/L${preset.level})`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>

        <SettingsRow
          anchor="ms-mask-opacity"
          description={zh ? '多平面分割掩膜叠加层的全局不透明度（10%–100%）。' : 'Global opacity for 3D segmentation overlays (10%–100%).'}
          label={zh ? '分割掩膜默认不透明度' : 'Segmentation Mask Opacity'}
        >
          <div className="flex w-44 items-center gap-2">
            <Slider
              data-testid="ms-pref-mask-opacity-slider"
              max={100}
              min={10}
              onValueChange={(val) => {
                const num = Array.isArray(val) ? val[0] : val
                if (typeof num === 'number') updatePreferences({ maskOpacityPct: num })
              }}
              step={5}
              thumbLabel={zh ? '分割掩膜不透明度' : 'Mask opacity'}
              value={preferences.maskOpacityPct}
            />
            <span className="w-10 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums">
              {preferences.maskOpacityPct}%
            </span>
          </div>
        </SettingsRow>

        <SettingsRow
          anchor="ms-contour-only"
          description={zh ? '仅绘制分割区域外缘轮廓线，减少对病灶内部灰度的遮挡。' : 'Render only outer contours of masks to keep lesion texture unobstructed.'}
          label={zh ? '仅显示轮廓线模式' : 'Contour-only Mask Rendering'}
        >
          <Switch
            aria-label={zh ? '仅显示轮廓线模式' : 'Contour-only mode'}
            checked={preferences.contourOnly}
            data-testid="ms-pref-contour-switch"
            onCheckedChange={contourOnly => updatePreferences({ contourOnly })}
          />
        </SettingsRow>

        <SettingsRow
          description={zh ? '在三维 MPR 视口内支持免切换工具的快捷交互手势。' : 'Quick mouse gestures active inside any 3D MPR viewport.'}
          label={zh ? '三维视口交互手势' : '3D Viewport Gestures'}
        >
          <div className="flex flex-wrap items-center justify-end gap-1.5 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1"><Kbd>{zh ? '滚轮' : 'Wheel'}</Kbd>{zh ? '切层' : 'Slice'}</span>
            <span className="inline-flex items-center gap-1"><Kbd>{zh ? '右键拖' : 'R-Drag'}</Kbd>{zh ? '调窗' : 'W/L'}</span>
            <span className="inline-flex items-center gap-1"><Kbd>{zh ? '中键拖' : 'M-Drag'}</Kbd>{zh ? '平移' : 'Pan'}</span>
          </div>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  )
}

function isCoreWorkspaceJobProjectIdReceiptError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('"projectId"') && msg.includes('received null')
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || host === '::1'
    || host === '::'
    || host.startsWith('fe80:')
    || host.startsWith('fc')
    || host.startsWith('fd')
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!ipv4) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  return (
    a === 0
    || a === 10
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
  )
}

export function isValidPublicAiModelEndpoint(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 1024 || containsLocalFilesystemPath(trimmed)) {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) return false
    return true
  } catch {
    return false
  }
}

export function MedicalSpatialEngineSettings({
  locale,
}: {
  readonly locale: WorkspaceLocale
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [aiSession, setAiSession] = useState<MedicalSpatialSessionResponse | null>(null)
  const [aiState, setAiState] = useState<CoreAiModelsState | null>(null)
  const [aiLoading, setAiLoading] = useState(false)
  const [aiSaving, setAiSaving] = useState(false)
  const [weightsBusy, setWeightsBusy] = useState<'verify' | 'download' | null>(null)
  const [weightsProgressPct, setWeightsProgressPct] = useState(0)
  const [weightsStageText, setWeightsStageText] = useState<string | null>(null)
  const [aiMessage, setAiMessage] = useState<{ readonly tone: 'success' | 'info'; readonly text: string } | null>(null)
  const [aiError, setAiError] = useState<string | null>(null)
  const weightsAbortRef = useRef<AbortController | null>(null)
  const weightsJobIdRef = useRef<string | null>(null)

  const [draftModelId, setDraftModelId] = useState('')
  const [draftBackend, setDraftBackend] = useState<'totalsegmentator' | 'heuristic-smoke' | 'http' | 'external-cli' | 'interactive-prompt'>('totalsegmentator')
  const [draftDevice, setDraftDevice] = useState<'auto' | 'gpu' | 'cpu'>('auto')
  const [draftAuto3d, setDraftAuto3d] = useState(false)
  const [draftModelEndpoint, setDraftModelEndpoint] = useState('')

  const statusQuery = useQuery({
    queryKey: medicalSpatialQueryKeys.status,
    queryFn: ({ signal }) => getMedicalSpatialStatus(signal),
    retry: false,
  })

  useEffect(() => () => {
    weightsAbortRef.current?.abort()
  }, [])

  useMedicalSpatialLeaseLifecycle({
    session: aiSession,
    onInvalidated: () => {
      weightsAbortRef.current?.abort()
      weightsJobIdRef.current = null
      setWeightsBusy(null)
      setAiSession(null)
      setAiState(null)
    },
  })

  const loadAiModels = useCallback(async () => {
    setAiLoading(true)
    setAiError(null)
    setAiMessage(null)
    try {
      let session = aiSession
      if (!session) {
        const wantReadOnly = statusQuery.data?.writeAllowed === false
        try {
          session = await createMedicalSpatialResearchSession({ readOnly: wantReadOnly })
        } catch {
          if (wantReadOnly) throw new Error(zh ? '无法建立只读三维引擎查询会话。' : 'Failed to open read-only 3D engine session.')
          session = await createMedicalSpatialResearchSession({ readOnly: true })
        }
        setAiSession(session)
      }
      const client = new MedicalSpatialCoreClient({
        coreProxyBasePath: session.coreProxyBasePath,
        workspaceId: session.workspaceId,
      })
      const state = await client.listAiModels()
      setAiState(state)
      setDraftModelId(state.config.defaultModelId)
      setDraftBackend(state.config.backend)
      setDraftDevice(state.config.device)
      setDraftAuto3d(state.config.autoReconstruct3d)
      setDraftModelEndpoint(state.config.modelEndpoint ?? '')
    } catch (error) {
      setAiError(error instanceof Error ? error.message : String(error))
    } finally {
      setAiLoading(false)
    }
  }, [aiSession, statusQuery.data?.writeAllowed, zh])

  const saveAiConfig = useCallback(async () => {
    if (!aiSession) return
    setAiSaving(true)
    setAiError(null)
    setAiMessage(null)
    try {
      const client = new MedicalSpatialCoreClient({
        coreProxyBasePath: aiSession.coreProxyBasePath,
        workspaceId: aiSession.workspaceId,
      })
      const trimmedEndpoint = draftModelEndpoint.trim()
      if (draftBackend === 'http') {
        if (trimmedEndpoint.length === 0) {
          setAiError(zh ? '选择 HTTP 推理后端时必须填写远程端点 URL。' : 'HTTP inference backend requires a public endpoint URL.')
          setAiSaving(false)
          return
        }
        if (!isValidPublicAiModelEndpoint(trimmedEndpoint)) {
          setAiError(
            zh
              ? '远程 HTTP 推理端点须为不含认证信息的公网 http(s) URL，禁止本机回环、私网 IP 或文件系统路径。'
              : 'Endpoint must be a public http(s) URL without credentials, loopback/private IPs, or local paths.',
          )
          setAiSaving(false)
          return
        }
      } else if (trimmedEndpoint.length > 0 && !isValidPublicAiModelEndpoint(trimmedEndpoint)) {
        setAiError(
          zh
            ? '远程 HTTP 推理端点格式不合法（禁止回环/私网地址与本机路径）。'
            : 'Invalid remote HTTP inference endpoint URL.',
        )
        setAiSaving(false)
        return
      }
      const updated = await client.configureAiModels({
        defaultModelId: draftModelId || undefined,
        backend: draftBackend,
        device: draftDevice,
        autoReconstruct3d: draftAuto3d,
        ...(trimmedEndpoint.length > 0 ? { modelEndpoint: trimmedEndpoint } : {}),
      })
      setAiState(updated)
      setDraftModelEndpoint(updated.config.modelEndpoint ?? trimmedEndpoint)
      setAiMessage({
        tone: 'success',
        text: zh ? '已保存本地三维 AI 分割模型配置。' : 'Saved local 3D AI model configuration.',
      })
    } catch (error) {
      setAiError(error instanceof Error ? error.message : String(error))
    } finally {
      setAiSaving(false)
    }
  }, [aiSession, draftAuto3d, draftBackend, draftDevice, draftModelEndpoint, draftModelId, zh])

  const cancelPrepareWeights = useCallback(() => {
    weightsAbortRef.current?.abort()
    if (aiSession && weightsJobIdRef.current) {
      const client = new MedicalSpatialCoreClient({
        coreProxyBasePath: aiSession.coreProxyBasePath,
        workspaceId: aiSession.workspaceId,
      })
      void client.cancelJob(weightsJobIdRef.current).catch(() => undefined)
      weightsJobIdRef.current = null
    }
    setWeightsBusy(null)
    setWeightsStageText(null)
  }, [aiSession])

  const runPrepareWeights = useCallback(async (verifyOnly: boolean) => {
    if (!aiSession || !draftModelId) return
    setWeightsBusy(verifyOnly ? 'verify' : 'download')
    setWeightsProgressPct(10)
    setWeightsStageText(
      verifyOnly
        ? (zh ? '正在校验本地模型权重完整性…' : 'Verifying local model weights…')
        : (zh ? '正在下载并校验模型权重…' : 'Downloading and verifying model weights…'),
    )
    setAiError(null)
    setAiMessage(null)

    const controller = new AbortController()
    weightsAbortRef.current = controller
    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: aiSession.coreProxyBasePath,
      workspaceId: aiSession.workspaceId,
    })

    try {
      // Upstream Core v12 `completeJobResult` validates `OperationReceiptSchema.projectId` as non-null string.
      // Attach an existing workspace project when available so the job receipt commits cleanly without
      // creating a stray project in an empty workspace.
      const existingProjects = await client.listProjects(controller.signal).catch(() => [])
      const attachedProjectId = existingProjects[0]?.projectId
      const result = await client.prepareAiWeights({
        modelId: draftModelId,
        projectId: attachedProjectId,
        verifyOnly,
        signal: controller.signal,
        onJobId: (jobId) => {
          weightsJobIdRef.current = jobId
        },
        onJobProgress: (snap) => {
          const pct = typeof snap.progress === 'number'
            ? Math.max(12, Math.min(98, Math.round(snap.progress > 1 ? snap.progress : snap.progress * 100)))
            : 50
          setWeightsProgressPct(pct)
          if (snap.stage) {
            setWeightsStageText(snap.stage)
          }
        },
      })
      setWeightsProgressPct(100)
      const refreshed = await client.listAiModels(controller.signal).catch(() => null)
      if (refreshed) {
        setAiState(refreshed)
      }
      if (result.ready) {
        const shaSuffix = result.weightsSha256 ? ` (SHA-256 ${result.weightsSha256.slice(0, 12)})` : ''
        setAiMessage({
          tone: 'success',
          text: zh
            ? `模型「${result.displayName}」权重已就绪${shaSuffix}`
            : `Weights ready for "${result.displayName}"${shaSuffix}`,
        })
      } else {
        const missing = result.datasets.filter(d => !d.ready).map(d => d.datasetId)
        setAiMessage({
          tone: 'info',
          text: zh
            ? `模型「${result.displayName}」尚未检测到完整本地权重${missing.length > 0 ? `（缺失：${missing.join(', ')}）` : ''}，安装 TotalSegmentator 后可点「下载权重」获取。`
            : `Local weights not ready for "${result.displayName}"${missing.length > 0 ? ` (missing: ${missing.join(', ')})` : ''}.`,
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (isCoreWorkspaceJobProjectIdReceiptError(error)) {
          // Core already executed weight inspection/download before its workspace-scoped receipt schema
          // rejected `projectId: null` on an empty workspace; refresh live model status from Core.
          const refreshed = await client.listAiModels(controller.signal).catch(() => null)
          if (refreshed) {
            setAiState(refreshed)
            const targetModel = refreshed.models.find(m => m.id === draftModelId)
            const displayName = targetModel?.displayName ?? draftModelId
            if (targetModel?.weightsReady) {
              setAiMessage({
                tone: 'success',
                text: zh
                  ? `模型「${displayName}」本地权重已就绪。`
                  : `Local weights are ready for "${displayName}".`,
              })
            } else {
              setAiMessage({
                tone: 'info',
                text: zh
                  ? `模型「${displayName}」尚未检测到完整本地权重；安装 TotalSegmentator 后可点击「下载权重」自动获取。`
                  : `Local weights not ready for "${displayName}"; install TotalSegmentator and click Download Weights.`,
              })
            }
            return
          }
        }
        setAiError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setWeightsBusy(null)
      weightsJobIdRef.current = null
    }
  }, [aiSession, draftModelId, zh])

  const statusData = statusQuery.data

  return (
    <SettingsSection
      action={(
        <Button
          disabled={statusQuery.isFetching}
          onClick={() => void statusQuery.refetch()}
          size="xs"
          type="button"
          variant="ghost"
        >
          <RefreshCwIcon aria-hidden="true" className="size-3" />
          <span>{zh ? '刷新状态' : 'Refresh'}</span>
        </Button>
      )}
      description={zh
        ? '查看本机 Medical Spatial Core 计算引擎、Python 3.12 Worker 状态并管理本地 AI 自动分割默认模型预设（不暴露宿主机绝对路径）。'
        : 'Inspect local Medical Spatial Core & Python 3.12 Worker diagnostics and configure local AI auto-segmentation presets.'}
      title={(
        <div className="flex items-center gap-2">
          <BoxIcon aria-hidden="true" className="size-4 text-info" />
          <h3 className="text-sm font-semibold">{zh ? '三维影像引擎与本地 AI 模型' : '3D Imaging Engine & Local AI Models'}</h3>
        </div>
      )}
    >
      <SettingsCard>
        <SettingsRow
          description={statusData?.degradedMessage ?? (zh ? '本机无头 Core 同源代理与 Python SimpleITK/VTK 计算服务状态。' : 'Local headless Core proxy & Python SimpleITK/VTK status.')}
          label={zh ? '三维核心引擎状态' : '3D Core Engine Status'}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {statusData ? (
              <>
                <Badge variant={statusData.state === 'ready' ? 'success' : statusData.state === 'degraded' ? 'warning' : 'destructive'}>
                  {statusData.state === 'ready'
                    ? (zh ? 'Core 就绪' : 'Core Ready')
                    : statusData.state === 'degraded'
                      ? (zh ? '降级运行' : 'Degraded')
                      : (zh ? '未配置' : 'Unavailable')}
                </Badge>
                <Badge variant={statusData.pythonWorkerAvailable ? 'success' : 'secondary'}>
                  {statusData.pythonWorkerAvailable
                    ? (zh ? 'Python 3.12 Worker 就绪' : 'Python 3.12 Ready')
                    : (zh ? 'Worker 不可用' : 'Worker Unavailable')}
                </Badge>
                <Badge variant="outline">
                  {zh ? `活跃会话 ${statusData.activeLeaseCount}` : `${statusData.activeLeaseCount} active`}
                </Badge>
              </>
            ) : (
              <span className="text-xs text-muted-foreground">{zh ? '检查中…' : 'Checking…'}</span>
            )}
          </div>
        </SettingsRow>

        <SettingsRow
          description={zh
            ? '按需连接本机 Core 查询本地已安装的 AI 分割模型、GPU 显存状态与默认推理参数。'
            : 'Connect on demand to inspect installed local AI models, GPU availability, and default inference parameters.'}
          label={zh ? '本地 AI 分割模型管理' : 'Local AI Segmentation Models'}
        >
          <Button
            agentResponsibility
            data-testid="ms-settings-load-ai-btn"
            disabled={aiLoading || !statusData?.available}
            onClick={() => void loadAiModels()}
            size="xs"
            type="button"
            variant="outline"
          >
            {aiLoading ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
            ) : (
              <CpuIcon aria-hidden="true" className="size-3.5" />
            )}
            <span>{aiState ? (zh ? '刷新模型清单' : 'Reload Models') : (zh ? '加载本地 AI 模型配置' : 'Load AI Model Config')}</span>
          </Button>
        </SettingsRow>

        {aiError !== null ? (
          <div className="px-4 py-2">
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription className="text-xs">{aiError}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {aiMessage !== null ? (
          <div className={aiMessage.tone === 'success' ? 'px-4 py-2 text-xs text-success' : 'px-4 py-2 text-xs text-info'} role="status">
            {aiMessage.text}
          </div>
        ) : null}

        {aiState ? (
          <div className="space-y-3 border-t px-4 py-3 text-xs" data-testid="ms-settings-ai-config-panel">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={aiState.runtime.cudaAvailable ? 'success' : 'secondary'}>
                {aiState.runtime.cudaAvailable ? (aiState.runtime.gpuName ?? 'CUDA GPU') : 'CPU'}
              </Badge>
              <Badge variant={aiState.runtime.totalsegmentatorInstalled ? 'success' : 'outline'}>
                {aiState.runtime.totalsegmentatorInstalled ? 'TotalSegmentator Ready' : 'TotalSegmentator Not Installed'}
              </Badge>
              <Badge variant="outline">
                {zh ? `共 ${aiState.models.length} 个模型预设` : `${aiState.models.length} model presets`}
              </Badge>
              {(() => {
                const selected = aiState.models.find(m => m.id === draftModelId)
                if (!selected) return null
                return (
                  <Badge variant={selected.weightsReady ? 'success' : 'secondary'}>
                    {selected.weightsReady
                      ? (zh ? '权重已就绪' : 'Weights Ready')
                      : (zh ? '权重待下载' : 'Weights Pending')}
                  </Badge>
                )
              })()}
              {aiSession?.readOnly ? (
                <Badge variant="warning">{zh ? '只读模式（部署策略禁止写入）' : 'Read-only (policy restricted)'}</Badge>
              ) : null}
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-muted-foreground">{zh ? '默认模型预设' : 'Default Model'}</div>
                <Select onValueChange={v => { if (v) setDraftModelId(v) }} value={draftModelId}>
                  <SelectTrigger className="w-full" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {aiState.models.map(m => (
                      <SelectItem key={m.id} value={m.id}>{m.displayName}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-medium text-muted-foreground">{zh ? '默认推理后端' : 'Default Backend'}</div>
                <Select
                  onValueChange={v => {
                    if (v === 'totalsegmentator' || v === 'heuristic-smoke' || v === 'http' || v === 'external-cli' || v === 'interactive-prompt') {
                      setDraftBackend(v)
                    }
                  }}
                  value={draftBackend}
                >
                  <SelectTrigger className="w-full" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {aiState.backends.map(b => (
                      <SelectItem key={b.id} value={b.id}>{b.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-medium text-muted-foreground">{zh ? '默认计算设备' : 'Compute Device'}</div>
                <Select
                  onValueChange={v => {
                    if (v === 'auto' || v === 'gpu' || v === 'cpu') setDraftDevice(v)
                  }}
                  value={draftDevice}
                >
                  <SelectTrigger className="w-full" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">{zh ? '自动（GPU 优先）' : 'Auto'}</SelectItem>
                    <SelectItem value="gpu">GPU</SelectItem>
                    <SelectItem value="cpu">CPU</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {(draftBackend === 'http' || draftModelEndpoint.length > 0) ? (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-muted-foreground">
                  {zh ? '远程 HTTP 推理服务端点 URL（受白名单约束，禁止本机路径）' : 'Remote HTTP Inference Endpoint URL'}
                </div>
                <Input
                  aria-label={zh ? '远程 HTTP 推理服务端点 URL' : 'Remote HTTP inference endpoint URL'}
                  className="h-8 text-xs font-mono"
                  data-testid="ms-settings-model-endpoint-input"
                  disabled={aiSession?.readOnly === true}
                  onChange={e => setDraftModelEndpoint(e.target.value)}
                  placeholder="https://ai-inference.example.org/v1/infer"
                  value={draftModelEndpoint}
                />
              </div>
            ) : null}

            {weightsBusy !== null ? (
              <div className="space-y-1.5 rounded-md border bg-muted/30 p-2.5" data-testid="ms-settings-weights-progress">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-foreground">
                    <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-info" />
                    <span>{weightsStageText ?? (zh ? '正在处理模型权重…' : 'Processing model weights…')}</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-muted-foreground tabular-nums">{weightsProgressPct}%</span>
                    <Button
                      data-testid="ms-settings-cancel-weights-btn"
                      onClick={cancelPrepareWeights}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {zh ? '取消' : 'Cancel'}
                    </Button>
                  </div>
                </div>
                <Progress value={weightsProgressPct} />
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-2">
                <Switch
                  aria-label={zh ? 'AI 分割后自动重建 3D 表面' : 'Auto reconstruct 3D after AI segmentation'}
                  checked={draftAuto3d}
                  data-agent-responsibility="true"
                  onCheckedChange={setDraftAuto3d}
                />
                <span>{zh ? 'AI 分割后默认自动重建 3D 表面' : 'Auto-reconstruct 3D after AI segmentation'}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  agentResponsibility
                  data-testid="ms-settings-verify-weights-btn"
                  disabled={weightsBusy !== null || !draftModelId || aiSession?.readOnly === true}
                  onClick={() => void runPrepareWeights(true)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <ShieldCheckIcon aria-hidden="true" className="size-3" />
                  <span>{weightsBusy === 'verify' ? (zh ? '校验中…' : 'Verifying…') : (zh ? '校验权重' : 'Verify Weights')}</span>
                </Button>
                <Button
                  agentResponsibility
                  data-testid="ms-settings-download-weights-btn"
                  disabled={weightsBusy !== null || !draftModelId || aiSession?.readOnly === true}
                  onClick={() => void runPrepareWeights(false)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <DownloadIcon aria-hidden="true" className="size-3" />
                  <span>{weightsBusy === 'download' ? (zh ? '下载中…' : 'Downloading…') : (zh ? '下载权重' : 'Download Weights')}</span>
                </Button>
                <Button
                  agentResponsibility
                  data-testid="ms-settings-save-ai-btn"
                  disabled={aiSaving || weightsBusy !== null || aiSession?.readOnly === true}
                  onClick={() => void saveAiConfig()}
                  size="xs"
                  type="button"
                >
                  <SaveIcon aria-hidden="true" className="size-3" />
                  <span>{aiSaving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存 AI 配置' : 'Save AI Config')}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  )
}
