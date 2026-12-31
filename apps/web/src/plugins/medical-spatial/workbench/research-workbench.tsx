import type { MedicalSpatialSessionResponse } from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BoxIcon,
  DownloadIcon,
  FolderIcon,
  FolderPlusIcon,
  GitCompareArrowsIcon,
  HomeIcon,
  LayersIcon,
  LoaderCircleIcon,
  PackagePlusIcon,
  PanelRightIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  UploadIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MedicalSpatialWorkbenchHandoffTarget } from '../../../shell/medical-spatial-handoff.ts'
import type { WorkspaceLocale } from '../../../shell/workspace-i18n.ts'
import {
  NativeMprViewer,
  type NativeMprViewState,
  type NativeMprViewStateOverride,
} from '../components/native-mpr-viewer.tsx'
import type {
  MprPolygonEvent,
  MprReviewDiffOverlay,
  MprSegmentOverlay,
  MprSpatialCommentPin,
  MprStrokeEvent,
} from '../components/mpr-viewport.tsx'
import {
  MedicalSpatialCoreClientError,
  type CoreArtifactSummary,
  type CoreComponentsResult,
  type CoreDraftSummary,
  type CoreJobSnapshot,
  type CoreProjectSummary,
  type CoreResearchRunItem,
  type CoreReviewRequestItem,
  type CoreRunReplaySnapshot,
  type CoreSavedSceneItem,
  type CoreSegmentSummary,
  type CoreSpatialCommentItem,
  type CoreSpatialVolumeResult,
  type CoreSurfaceDistanceResult,
  type CoreVascularTerritoryResult,
  type MedicalSpatialCoreClient,
} from '../core/core-client.ts'
import { createBlankNiftiMaskAsset } from '../core/blank-mask.ts'
import {
  SEGMENT_PALETTE_RGB,
  clampVoxel,
  corePlaneForSliceAxis,
  describePlaneGeometry,
  parseArtifactRefString,
  planePixelToWorldLPS,
  voxelToWorldLPS,
  worldLPSToVoxel,
  type ArtifactRef,
  type DistanceMeasurementRecord,
  type MprPlane,
  type Vec3,
} from '../core/mpr-geometry.ts'
import {
  parseMsbgBinarySurface,
  serializeMsbgToBinaryStl,
  serializeMsbgToObj,
  type ParsedMsbgSurface,
  type SurfaceMeshLayer,
} from '../core/msbg-surface.ts'
import { SequentialMutationQueue } from '../core/stroke-queue.ts'
import { NativeVolumeStore, type SegmentIntensityStats } from '../core/volume-store.ts'
import { getMedicalSpatialStatus } from '../medical-spatial-api.ts'
import { AiSegmentationDialog } from './ai-segmentation-dialog.tsx'
import { CommentsReviewPanel } from './comments-review-panel.tsx'
import { GeometryPanel, type SurfaceQueueEntry } from './geometry-panel.tsx'
import { ImportImagingDialog } from './import-dialog.tsx'
import { CreateProjectDialog, ImportProjectArchiveDialog } from './project-dialogs.tsx'
import { RegistrationDialog } from './registration-dialog.tsx'
import { ResearchHistoryPanel } from './research-history-panel.tsx'
import { SegmentationPanel } from './segmentation-panel.tsx'

type NavSection = 'directory' | 'projects' | 'library'

function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  URL.revokeObjectURL(url)
}

export interface ResearchWorkbenchProps {
  readonly locale: WorkspaceLocale
  readonly spatialSession: MedicalSpatialSessionResponse
  readonly client: MedicalSpatialCoreClient
  readonly readOnly: boolean
  readonly pendingHandoff?: MedicalSpatialWorkbenchHandoffTarget | null | undefined
  readonly onConsumeHandoff?: ((nonce: number) => void) | undefined
  readonly onDirtyChange?: ((dirty: boolean) => void) | undefined
}

export function ResearchWorkbench({
  locale,
  spatialSession,
  client,
  readOnly,
  pendingHandoff = null,
  onConsumeHandoff,
  onDirtyChange,
}: ResearchWorkbenchProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()

  const [navSection, setNavSection] = useState<NavSection>('directory')
  const [searchText, setSearchText] = useState('')
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [openStudy, setOpenStudy] = useState<{
    readonly projectId: string
    readonly volumeRef: ArtifactRef
    readonly title: string
  } | null>(null)
  const [activeSegmentationRef, setActiveSegmentationRef] = useState<ArtifactRef | null>(null)
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [inspectorTab, setInspectorTab] = useState<'segmentation' | 'geometry' | 'review' | 'history'>('segmentation')
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [importArchiveOpen, setImportArchiveOpen] = useState(false)
  const [aiDialogOpen, setAiDialogOpen] = useState(false)
  const [registrationDialogOpen, setRegistrationDialogOpen] = useState(false)
  const [exportingProjectId, setExportingProjectId] = useState<string | null>(null)
  const [actionBanner, setActionBanner] = useState<{ readonly kind: 'info' | 'error'; readonly message: string } | null>(null)

  // M3 interactive segmentation & draft state
  const [segmentSummaries, setSegmentSummaries] = useState<CoreSegmentSummary[]>([])
  const [segmentVisibility, setSegmentVisibility] = useState<Record<string, boolean>>({})
  const [segmentOpacity, setSegmentOpacity] = useState<Record<string, number>>({})
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null)
  const [activeDraft, setActiveDraft] = useState<CoreDraftSummary | null>(null)
  const [draftEditCount, setDraftEditCount] = useState(0)
  const [pendingEdits, setPendingEdits] = useState(0)
  const [segBusyAction, setSegBusyAction] = useState<string | null>(null)
  const [segErrorMessage, setSegErrorMessage] = useState<string | null>(null)

  const mutationQueueRef = useRef<SequentialMutationQueue | null>(null)
  const draftHeadRef = useRef<ArtifactRef | null>(null)
  const activeDraftRef = useRef<CoreDraftSummary | null>(null)
  const reconstructGenRef = useRef(0)
  const reconstructAbortRef = useRef<AbortController | null>(null)
  const p1AbortRef = useRef<AbortController | null>(null)
  const p1JobIdRef = useRef<string | null>(null)
  draftHeadRef.current = activeDraft?.head ?? activeSegmentationRef
  activeDraftRef.current = activeDraft

  const [p1ProgressPct, setP1ProgressPct] = useState<number | null>(null)
  const [p1StageText, setP1StageText] = useState<string | null>(null)

  // M4 3D surface reconstruction & quantitative geometry state
  const [surfaceQueue, setSurfaceQueue] = useState<Record<string, SurfaceQueueEntry>>({})
  const [parsedSurfaces, setParsedSurfaces] = useState<Record<string, ParsedMsbgSurface>>({})
  const [volumeReport, setVolumeReport] = useState<CoreSpatialVolumeResult | null>(null)
  const [volumeBusy, setVolumeBusy] = useState(false)
  const [componentsReport, setComponentsReport] = useState<CoreComponentsResult | null>(null)
  const [surfaceDistanceReport, setSurfaceDistanceReport] = useState<CoreSurfaceDistanceResult | null>(null)
  const [surfaceDistanceBusy, setSurfaceDistanceBusy] = useState(false)
  const [territoryReport, setTerritoryReport] = useState<CoreVascularTerritoryResult | null>(null)
  const [territoryBusy, setTerritoryBusy] = useState(false)
  const [geomErrorMessage, setGeomErrorMessage] = useState<string | null>(null)
  const [measurements, setMeasurements] = useState<DistanceMeasurementRecord[]>([])
  const [currentCrosshairVoxel, setCurrentCrosshairVoxel] = useState<readonly [number, number, number] | null>(null)

  // M6 spatial comments, review queue diff & read-only run replay state
  const [comments, setComments] = useState<CoreSpatialCommentItem[]>([])
  const [pendingAnchorLps, setPendingAnchorLps] = useState<Vec3 | null>(null)
  const [reviews, setReviews] = useState<CoreReviewRequestItem[]>([])
  const [activeDiffReviewId, setActiveDiffReviewId] = useState<string | null>(null)
  const [soloPolicyConfirmReviewId, setSoloPolicyConfirmReviewId] = useState<string | null>(null)
  const [reviewDiff, setReviewDiff] = useState<MprReviewDiffOverlay | null>(null)
  const [reviewBusyAction, setReviewBusyAction] = useState<string | null>(null)
  const [reviewErrorMessage, setReviewErrorMessage] = useState<string | null>(null)
  const [runs, setRuns] = useState<CoreResearchRunItem[]>([])
  const [scenes, setScenes] = useState<CoreSavedSceneItem[]>([])
  const [sceneBusy, setSceneBusy] = useState(false)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [runsLoading, setRunsLoading] = useState(false)
  const [replayingRunId, setReplayingRunId] = useState<string | null>(null)
  const [activeReplay, setActiveReplay] = useState<CoreRunReplaySnapshot | null>(null)
  const [historyErrorMessage, setHistoryErrorMessage] = useState<string | null>(null)
  const [crosshairOverride, setCrosshairOverride] = useState<readonly [number, number, number] | null>(null)
  const [viewStateOverride, setViewStateOverride] = useState<NativeMprViewStateOverride | null>(null)
  const [sseState, setSseState] = useState<'connecting' | 'connected' | 'reconnecting' | 'fallback'>('connecting')
  const latestViewStateRef = useRef<NativeMprViewState | null>(null)
  const viewOverrideNonceRef = useRef(0)

  const commentPins = useMemo<MprSpatialCommentPin[]>(() => (
    comments.map(c => ({
      id: c.commentId,
      body: c.message,
      author: c.authorId,
      status: c.status,
      anchorLps: c.pointLPS,
    }))
  ), [comments])

  const surfaceLayers = useMemo<SurfaceMeshLayer[]>(() => {
    const out: SurfaceMeshLayer[] = []
    const added = new Set<string>()
    segmentSummaries.forEach((seg, idx) => {
      const surface = parsedSurfaces[seg.segmentId]
      const entry = surfaceQueue[seg.segmentId]
      if (!surface) return
      added.add(seg.segmentId)
      out.push({
        id: seg.segmentId,
        surface,
        colorRgb: SEGMENT_PALETTE_RGB[idx % SEGMENT_PALETTE_RGB.length]!,
        opacity: segmentOpacity[seg.segmentId] ?? 0.9,
        visible: entry?.visible ?? true,
      })
    })
    let extraIdx = segmentSummaries.length
    for (const [segId, surface] of Object.entries(parsedSurfaces)) {
      if (added.has(segId)) continue
      const entry = surfaceQueue[segId]
      out.push({
        id: segId,
        surface,
        colorRgb: SEGMENT_PALETTE_RGB[extraIdx % SEGMENT_PALETTE_RGB.length]!,
        opacity: segmentOpacity[segId] ?? 0.9,
        visible: entry?.visible ?? true,
      })
      extraIdx += 1
    }
    return out
  }, [parsedSurfaces, segmentOpacity, segmentSummaries, surfaceQueue])

  const segments = useMemo<MprSegmentOverlay[]>(() => (
    segmentSummaries.map((seg, idx) => ({
      id: seg.segmentId,
      name: seg.label,
      colorRgb: SEGMENT_PALETTE_RGB[idx % SEGMENT_PALETTE_RGB.length]!,
      visible: segmentVisibility[seg.segmentId] ?? true,
      opacity: segmentOpacity[seg.segmentId] ?? 1,
    }))
  ), [segmentOpacity, segmentSummaries, segmentVisibility])

  useEffect(() => {
    const queue = new SequentialMutationQueue()
    mutationQueueRef.current = queue
    const unsub = queue.subscribe(() => setPendingEdits(queue.pendingCount))
    return () => {
      unsub()
      queue.dispose()
      mutationQueueRef.current = null
    }
  }, [openStudy?.projectId, openStudy?.volumeRef.id])

  const hasUnsavedDraft = !readOnly && activeDraft?.status === 'open' && (draftEditCount > 0 || pendingEdits > 0)

  useEffect(() => {
    onDirtyChange?.(hasUnsavedDraft)
  }, [hasUnsavedDraft, onDirtyChange])

  useEffect(() => {
    if (!hasUnsavedDraft) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [hasUnsavedDraft])

  const projectsQuery = useQuery({
    queryKey: ['ms-projects', spatialSession.leaseId],
    queryFn: ({ signal }) => client.listProjects(signal),
    retry: false,
  })

  const projects: readonly CoreProjectSummary[] = projectsQuery.data ?? []

  // Auto-select first project if none selected yet
  useEffect(() => {
    if (selectedProjectId === null && projects.length > 0) {
      setSelectedProjectId(projects[0]!.projectId)
    }
  }, [projects, selectedProjectId])

  const projectDetailsQueries = useQueries({
    queries: projects.map(project => ({
      queryKey: ['ms-project-inspect', spatialSession.leaseId, project.projectId],
      queryFn: ({ signal }: { signal: AbortSignal }) => client.inspectProject(project.projectId, signal),
      retry: false,
      staleTime: 10_000,
    })),
  })

  const artifactsByProject = useMemo(() => {
    const map = new Map<string, readonly CoreArtifactSummary[]>()
    projects.forEach((project, idx) => {
      const data = projectDetailsQueries[idx]?.data
      if (data) map.set(project.projectId, data.artifacts)
    })
    return map
  }, [projectDetailsQueries, projects])

  const activeProject = useMemo(
    () => projects.find(p => p.projectId === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  )
  const activeArtifacts = selectedProjectId ? (artifactsByProject.get(selectedProjectId) ?? []) : []
  const activeVolumes = useMemo(() => activeArtifacts.filter(a => a.kind === 'volume'), [activeArtifacts])
  const activeSegmentations = useMemo(() => activeArtifacts.filter(a => a.kind === 'segmentation'), [activeArtifacts])
  const activeMeshes = useMemo(() => activeArtifacts.filter(a => a.kind === 'mesh'), [activeArtifacts])
  const activeRegistrations = useMemo(() => activeArtifacts.filter(a => a.kind === 'registration'), [activeArtifacts])

  const allLibraryVolumes = useMemo(() => {
    const out: Array<{ readonly project: CoreProjectSummary; readonly artifact: CoreArtifactSummary }> = []
    for (const project of projects) {
      const list = artifactsByProject.get(project.projectId) ?? []
      for (const art of list) {
        if (art.kind === 'volume') {
          out.push({ project, artifact: art })
        }
      }
    }
    return out
  }, [artifactsByProject, projects])

  const totalSegmentationCount = useMemo(() => {
    let count = 0
    for (const list of artifactsByProject.values()) {
      count += list.filter(a => a.kind === 'segmentation').length
    }
    return count
  }, [artifactsByProject])

  // Manage NativeVolumeStore lifecycle for the currently open study
  const volumeStore = useMemo(() => {
    if (!openStudy) return null
    return new NativeVolumeStore({
      client,
      projectId: openStudy.projectId,
      volumeRef: openStudy.volumeRef,
    })
  }, [client, openStudy])

  const [volumeHasGrid, setVolumeHasGrid] = useState(false)
  const [volumeStatsTick, setVolumeStatsTick] = useState(0)

  useEffect(() => {
    setVolumeHasGrid(false)
    setVolumeStatsTick(0)
    if (!volumeStore) return
    let lastMaskVersion = -1
    let lastReady = false
    const unsub = volumeStore.subscribe(() => {
      if (volumeStore.grid !== null) setVolumeHasGrid(true)
      const snap = volumeStore.getSnapshot()
      if (snap.maskVersion !== lastMaskVersion || snap.volumeReady !== lastReady) {
        lastMaskVersion = snap.maskVersion
        lastReady = snap.volumeReady
        setVolumeStatsTick(t => t + 1)
      }
    })
    void volumeStore.startHydration(0.5)
    return () => {
      unsub()
      volumeStore.dispose()
    }
  }, [volumeStore])

  const segmentStats = useMemo<Readonly<Record<string, SegmentIntensityStats>>>(() => {
    void volumeStatsTick
    if (!volumeStore || !activeSegmentationRef || segmentSummaries.length === 0) return {}
    const out: Record<string, SegmentIntensityStats> = {}
    for (const seg of segmentSummaries) {
      const st = volumeStore.computeSegmentIntensityStats(activeSegmentationRef, seg.segmentId)
      if (st) out[seg.segmentId] = st
    }
    return out
  }, [activeSegmentationRef, segmentSummaries, volumeStatsTick, volumeStore])

  const refreshWorkspace = useCallback(async (projectId?: string) => {
    await queryClient.invalidateQueries({ queryKey: ['ms-projects', spatialSession.leaseId] })
    if (projectId) {
      await queryClient.invalidateQueries({ queryKey: ['ms-project-inspect', spatialSession.leaseId, projectId] })
    } else {
      await queryClient.invalidateQueries({ queryKey: ['ms-project-inspect', spatialSession.leaseId] })
    }
  }, [queryClient, spatialSession.leaseId])

  const resetStudyTransientState = useCallback(() => {
    reconstructGenRef.current += 1
    reconstructAbortRef.current?.abort()
    reconstructAbortRef.current = null
    p1AbortRef.current?.abort()
    p1AbortRef.current = null
    p1JobIdRef.current = null
    setP1ProgressPct(null)
    setP1StageText(null)
    activeDraftRef.current = null
    draftHeadRef.current = null
    setActiveSegmentationRef(null)
    setSegmentSummaries([])
    setSegmentVisibility({})
    setSegmentOpacity({})
    setActiveSegmentId(null)
    setActiveDraft(null)
    setDraftEditCount(0)
    setSegErrorMessage(null)
    setSurfaceQueue({})
    setParsedSurfaces({})
    setVolumeReport(null)
    setComponentsReport(null)
    setSurfaceDistanceReport(null)
    setTerritoryReport(null)
    setGeomErrorMessage(null)
    setMeasurements([])
    setCurrentCrosshairVoxel(null)
    setActiveDiffReviewId(null)
    setSoloPolicyConfirmReviewId(null)
    setReviewDiff(null)
    setReviewErrorMessage(null)
    setPendingAnchorLps(null)
    setActiveReplay(null)
    setScenes([])
    setHistoryErrorMessage(null)
    setCrosshairOverride(null)
    setViewStateOverride(null)
  }, [])

  useEffect(() => () => {
    reconstructGenRef.current += 1
    reconstructAbortRef.current?.abort()
    p1AbortRef.current?.abort()
  }, [])

  const handleOpenVolume = useCallback((projectId: string, artifact: CoreArtifactSummary) => {
    const isSameStudy = openStudy?.projectId === projectId
      && openStudy.volumeRef.id === artifact.pinnedRef.id
      && openStudy.volumeRef.revision === artifact.pinnedRef.revision
    setSelectedProjectId(projectId)
    if (!isSameStudy) {
      resetStudyTransientState()
    }
    setOpenStudy({
      projectId,
      volumeRef: artifact.pinnedRef,
      title: artifact.name ?? artifact.id,
    })
    setActionBanner(null)
  }, [openStudy, resetStudyTransientState])

  useEffect(() => {
    if (pendingHandoff === null || readOnly) return
    const parsedRef = parseArtifactRefString(pendingHandoff.volumeRef)
    onConsumeHandoff?.(pendingHandoff.nonce)
    if (parsedRef === null) return
    const sameOpenStudy = openStudy !== null
      && openStudy.projectId === pendingHandoff.projectId
      && openStudy.volumeRef.id === parsedRef.id
      && openStudy.volumeRef.revision === parsedRef.revision
    setSelectedProjectId(pendingHandoff.projectId)
    if (!sameOpenStudy) {
      resetStudyTransientState()
      setOpenStudy({
        projectId: pendingHandoff.projectId,
        volumeRef: parsedRef,
        title: pendingHandoff.title,
      })
    }
    setInspectorOpen(true)
    setInspectorTab('segmentation')
    setActionBanner({
      kind: 'info',
      message: zh
        ? (pendingHandoff.alreadyImported
            ? '已打开该临床胸部 CT 的三维科研副本：可继续在右侧点击「AI 自动分割」或切至「3D/几何」进行 3D 表面重建。'
            : '已从临床报告桥接胸部 CT 副本：可在右侧点击「AI 自动分割」或切至「3D/几何」进行 3D 表面重建。')
        : (pendingHandoff.alreadyImported
            ? 'Opened existing research copy of this clinical chest CT. Continue AI auto-segmentation or 3D surface reconstruction on the right.'
            : 'Bridged clinical chest CT into the research workbench. Run AI Auto-Seg or 3D/Geometry reconstruction on the right.'),
    })
    void refreshWorkspace(pendingHandoff.projectId)
  }, [onConsumeHandoff, openStudy, pendingHandoff, readOnly, refreshWorkspace, resetStudyTransientState, zh])

  const handleExportProject = useCallback(async (projectId: string) => {
    if (!spatialSession.exportAllowed) {
      setActionBanner({
        kind: 'error',
        message: zh ? '当前部署策略未开放导出到本机文件，已拦截项目包导出。' : 'Local file export is disabled by deployment policy.',
      })
      return
    }
    setExportingProjectId(projectId)
    setActionBanner(null)
    try {
      const { blob, fileName } = await client.exportProjectArchive(projectId)
      triggerBrowserDownload(blob, fileName)
      setActionBanner({
        kind: 'info',
        message: zh ? `已导出研究项目包：${fileName}` : `Exported project package: ${fileName}`,
      })
    } catch (error) {
      setActionBanner({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setExportingProjectId(null)
    }
  }, [client, spatialSession.exportAllowed, zh])

  const handleDistanceMeasured = useCallback((record: Omit<DistanceMeasurementRecord, 'id' | 'label'>) => {
    setMeasurements(prev => [
      ...prev,
      {
        ...record,
        id: `dist-${Date.now()}-${prev.length + 1}`,
        label: `D${prev.length + 1}`,
      },
    ])
  }, [])

  // Inspect active segmentation, discover open draft, and hydrate visible 3D segment masks
  useEffect(() => {
    if (!openStudy || !activeSegmentationRef || !volumeStore) {
      setSegmentSummaries([])
      setActiveDraft(null)
      setDraftEditCount(0)
      setActiveSegmentId(null)
      return
    }
    const controller = new AbortController()
    const projectId = openStudy.projectId
    const segRef = activeSegmentationRef

    void (async () => {
      try {
        setSegErrorMessage(null)
        const drafts = await client.listDrafts(projectId, segRef.id, controller.signal).catch(() => [])
        const openDraft = drafts.find(d => d.status === 'open') ?? null
        const effectiveRef = openDraft ? openDraft.head : segRef
        if (controller.signal.aborted) return

        if (openDraft) {
          setActiveDraft(openDraft)
          const inspectedDraft = await client.inspectDraft(projectId, openDraft.draftId, controller.signal)
          if (controller.signal.aborted) return
          setSegmentSummaries(inspectedDraft.segments)
          setDraftEditCount(inspectedDraft.editCount)
          setActiveSegmentId(prev => (
            prev && inspectedDraft.segments.some(s => s.segmentId === prev)
              ? prev
              : (inspectedDraft.segments[0]?.segmentId ?? null)
          ))
          if (effectiveRef.revision !== segRef.revision) {
            setActiveSegmentationRef(effectiveRef)
          }
          for (const seg of inspectedDraft.segments) {
            void volumeStore.hydrateSegmentMask(effectiveRef, seg.segmentId)
          }
        } else {
          setActiveDraft(null)
          setDraftEditCount(0)
          const inspected = await client.inspectSegmentation(projectId, segRef, controller.signal)
          if (controller.signal.aborted) return
          setSegmentSummaries(inspected.segments)
          setActiveSegmentId(prev => (
            prev && inspected.segments.some(s => s.segmentId === prev)
              ? prev
              : (inspected.segments[0]?.segmentId ?? null)
          ))
          for (const seg of inspected.segments) {
            void volumeStore.hydrateSegmentMask(segRef, seg.segmentId)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setSegErrorMessage(error instanceof Error ? error.message : String(error))
        }
      }
    })()

    return () => {
      controller.abort()
    }
  }, [activeSegmentationRef?.id, activeSegmentationRef?.revision, client, openStudy?.projectId, openStudy?.volumeRef.id, volumeStore])

  const ensureOpenDraft = useCallback(async (projectId: string, baseRef: ArtifactRef): Promise<CoreDraftSummary> => {
    const existing = activeDraftRef.current
    if (existing && existing.status === 'open' && existing.artifactId === baseRef.id) {
      return existing
    }
    const created = await client.createDraft(projectId, baseRef)
    activeDraftRef.current = created
    draftHeadRef.current = created.head
    setActiveDraft(created)
    return created
  }, [client])

  const syncAfterDraftMutation = useCallback(async (
    projectId: string,
    draftId: string,
    nextHead: ArtifactRef,
    options?: {
      readonly prevHead?: ArtifactRef | null | undefined
      readonly segmentIdToRefresh?: string | undefined
      readonly plane?: MprPlane | undefined
      readonly sliceIndex?: number | undefined
    },
  ) => {
    const prevHead = options?.prevHead ?? draftHeadRef.current
    draftHeadRef.current = nextHead
    setActiveSegmentationRef(nextHead)
    const inspected = await client.inspectDraft(projectId, draftId)
    activeDraftRef.current = inspected.draft
    setActiveDraft(inspected.draft)
    setSegmentSummaries(inspected.segments)
    setDraftEditCount(inspected.editCount)
    if (volumeStore) {
      if (options?.segmentIdToRefresh) {
        await volumeStore.refreshSegmentAfterEdit({
          prevSegRef: prevHead,
          nextSegRef: nextHead,
          segmentId: options.segmentIdToRefresh,
          plane: options.plane,
          sliceIndex: options.sliceIndex,
        })
      } else {
        for (const seg of inspected.segments) {
          await volumeStore.hydrateSegmentMask(nextHead, seg.segmentId, true)
        }
        if (prevHead && prevHead.id === nextHead.id && prevHead.revision !== nextHead.revision) {
          volumeStore.evictArtifactRevisions(nextHead.id, nextHead.revision)
        }
      }
    }
    void refreshWorkspace(projectId)
  }, [client, refreshWorkspace, volumeStore])

  const handleCreateBlankSegmentation = useCallback(async (label: string) => {
    if (!openStudy || !volumeStore?.grid || readOnly) return
    setSegBusyAction('create-blank')
    setSegErrorMessage(null)
    try {
      const maskAsset = await createBlankNiftiMaskAsset(volumeStore.grid)
      const segId = `seg-${Date.now().toString(36)}`
      const imported = await client.importNiftiMask({
        projectId: openStudy.projectId,
        referenceVolume: openStudy.volumeRef,
        fileName: maskAsset.fileName,
        bytes: maskAsset.bytes,
        segmentId: segId,
        segmentLabel: label,
        segmentationName: label,
      })
      if (!imported.segmentationRef) {
        throw new Error(zh ? '创建空白分割失败：未返回分割工件引用。' : 'Failed to create blank segmentation.')
      }
      const draft = await client.createDraft(openStudy.projectId, imported.segmentationRef)
      activeDraftRef.current = draft
      draftHeadRef.current = draft.head
      setActiveDraft(draft)
      setActiveSegmentationRef(draft.head)
      setActiveSegmentId(segId)
      await syncAfterDraftMutation(openStudy.projectId, draft.draftId, draft.head, {
        prevHead: null,
        segmentIdToRefresh: segId,
      })
    } catch (error) {
      setSegErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSegBusyAction(null)
    }
  }, [client, openStudy, readOnly, syncAfterDraftMutation, volumeStore, zh])

  const handleOpenDraft = useCallback(async () => {
    if (!openStudy || !activeSegmentationRef || readOnly) return
    setSegBusyAction('open-draft')
    setSegErrorMessage(null)
    try {
      const draft = await ensureOpenDraft(openStudy.projectId, activeSegmentationRef)
      await syncAfterDraftMutation(openStudy.projectId, draft.draftId, draft.head)
    } catch (error) {
      setSegErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSegBusyAction(null)
    }
  }, [activeSegmentationRef, ensureOpenDraft, openStudy, readOnly, syncAfterDraftMutation])

  const handleStrokeComplete = useCallback((event: MprStrokeEvent) => {
    if (readOnly || !openStudy || !volumeStore?.grid || !activeSegmentationRef || !activeSegmentId) {
      if (!readOnly && !activeSegmentationRef) {
        setSegErrorMessage(zh ? '请先在右侧「分割」面板新建或选择一个分割图层后再涂抹。' : 'Create or select a segmentation layer before painting.')
      }
      return
    }
    const queue = mutationQueueRef.current
    if (!queue) return
    const grid = volumeStore.grid
    const planeDesc = describePlaneGeometry(grid, event.plane)
    const corePlane = corePlaneForSliceAxis(planeDesc.sliceAxis)
    const projectId = openStudy.projectId
    const segId = activeSegmentId
    const pointsLPS = event.pointsPixel.map(([u, v]) =>
      planePixelToWorldLPS(grid, event.plane, event.sliceIndex, u, v),
    )

    void queue.enqueue(async () => {
      try {
        setSegErrorMessage(null)
        const baseRef = draftHeadRef.current ?? activeSegmentationRef
        const draft = await ensureOpenDraft(projectId, baseRef)
        const expectedHead = draftHeadRef.current ?? draft.head
        const res = await client.applyStroke({
          projectId,
          draftId: draft.draftId,
          expectedHead,
          segmentId: segId,
          operation: event.operation,
          plane: corePlane,
          sliceIndex: event.sliceIndex,
          pointsLPS,
          radiusMm: event.radiusMm,
        })
        await syncAfterDraftMutation(projectId, draft.draftId, res.head, {
          prevHead: expectedHead,
          segmentIdToRefresh: segId,
          plane: event.plane,
          sliceIndex: event.sliceIndex,
        })
      } catch (error) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      }
    })
  }, [activeSegmentId, activeSegmentationRef, client, ensureOpenDraft, openStudy, readOnly, syncAfterDraftMutation, volumeStore, zh])

  const handlePolygonComplete = useCallback((event: MprPolygonEvent) => {
    if (readOnly || !openStudy || !volumeStore?.grid || !activeSegmentationRef || !activeSegmentId) {
      if (!readOnly && !activeSegmentationRef) {
        setSegErrorMessage(zh ? '请先在右侧「分割」面板新建或选择一个分割图层后再闭合轮廓。' : 'Create or select a segmentation layer first.')
      }
      return
    }
    const queue = mutationQueueRef.current
    if (!queue) return
    const grid = volumeStore.grid
    const desc = describePlaneGeometry(grid, event.plane)
    const corePlane = corePlaneForSliceAxis(desc.sliceAxis)
    const projectId = openStudy.projectId
    const segId = activeSegmentId
    const polygonLPS = event.pointsPixel.map(([u, v]) =>
      planePixelToWorldLPS(grid, event.plane, event.sliceIndex, u, v),
    )
    const action = event.tool === 'contour-fill'
      ? 'fill'
      : event.tool === 'scissors-cut'
        ? 'scissors-cut-inside'
        : 'scissors-keep-inside'

    void queue.enqueue(async () => {
      try {
        setSegErrorMessage(null)
        const baseRef = draftHeadRef.current ?? activeSegmentationRef
        const draft = await ensureOpenDraft(projectId, baseRef)
        const expectedHead = draftHeadRef.current ?? draft.head
        const res = await client.applyContour({
          projectId,
          draftId: draft.draftId,
          expectedHead,
          segmentId: segId,
          action,
          plane: corePlane,
          sliceIndex: event.sliceIndex,
          polygonLPS,
          normalLPS: desc.normalLPS,
        })
        await syncAfterDraftMutation(projectId, draft.draftId, res.head, {
          prevHead: expectedHead,
          segmentIdToRefresh: segId,
          plane: event.plane,
          sliceIndex: event.sliceIndex,
        })
      } catch (error) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      }
    })
  }, [activeSegmentId, activeSegmentationRef, client, ensureOpenDraft, openStudy, readOnly, syncAfterDraftMutation, volumeStore, zh])

  const handleUndo = useCallback(() => {
    if (readOnly || !openStudy || !activeDraftRef.current) return
    const queue = mutationQueueRef.current
    if (!queue) return
    const projectId = openStudy.projectId
    void queue.enqueue(async () => {
      setSegBusyAction('undo')
      setSegErrorMessage(null)
      try {
        const draft = activeDraftRef.current
        const head = draftHeadRef.current
        if (!draft || !head) return
        const res = await client.undoDraft(projectId, draft.draftId, head)
        await syncAfterDraftMutation(projectId, draft.draftId, res.head)
      } catch (error) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      } finally {
        setSegBusyAction(null)
      }
    })
  }, [client, openStudy, readOnly, syncAfterDraftMutation])

  const handleRedo = useCallback(() => {
    if (readOnly || !openStudy || !activeDraftRef.current) return
    const queue = mutationQueueRef.current
    if (!queue) return
    const projectId = openStudy.projectId
    void queue.enqueue(async () => {
      setSegBusyAction('redo')
      setSegErrorMessage(null)
      try {
        const draft = activeDraftRef.current
        const head = draftHeadRef.current
        if (!draft || !head) return
        const res = await client.redoDraft(projectId, draft.draftId, head)
        await syncAfterDraftMutation(projectId, draft.draftId, res.head)
      } catch (error) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      } finally {
        setSegBusyAction(null)
      }
    })
  }, [client, openStudy, readOnly, syncAfterDraftMutation])

  const handleCompactCheckpoint = useCallback(() => {
    if (readOnly || !openStudy || !activeDraftRef.current) return
    const queue = mutationQueueRef.current
    if (!queue) return
    const projectId = openStudy.projectId
    void queue.enqueue(async () => {
      setSegBusyAction('compact')
      setSegErrorMessage(null)
      try {
        const draft = activeDraftRef.current
        const head = draftHeadRef.current
        if (!draft || !head) return
        const nextHead = await client.compactDraftCheckpoint(projectId, draft.draftId, head)
        await syncAfterDraftMutation(projectId, draft.draftId, nextHead)
        setActionBanner({
          kind: 'info',
          message: zh ? `已保存紧凑修订检查点（${nextHead.id}@${nextHead.revision}）` : `Checkpoint compacted (${nextHead.id}@${nextHead.revision})`,
        })
      } catch (error) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      } finally {
        setSegBusyAction(null)
      }
    })
  }, [client, openStudy, readOnly, syncAfterDraftMutation, zh])

  const handleRenameSegment = useCallback((segmentId: string, nextLabel: string) => {
    if (readOnly || !openStudy || !activeDraftRef.current) return
    const queue = mutationQueueRef.current
    if (!queue) return
    const projectId = openStudy.projectId
    void queue.enqueue(async () => {
      setSegBusyAction('rename')
      setSegErrorMessage(null)
      try {
        const draft = activeDraftRef.current
        const head = draftHeadRef.current
        if (!draft || !head) return
        const nextHead = await client.updateSegmentSemantics({
          projectId,
          draftId: draft.draftId,
          expectedHead: head,
          segmentId,
          label: nextLabel,
        })
        await syncAfterDraftMutation(projectId, draft.draftId, nextHead, {
          prevHead: head,
          segmentIdToRefresh: segmentId,
        })
      } catch (error) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      } finally {
        setSegBusyAction(null)
      }
    })
  }, [client, openStudy, readOnly, syncAfterDraftMutation])

  const loadExistingMeshArtifact = useCallback(async (
    projectId: string,
    meshRef: ArtifactRef,
    signal?: AbortSignal,
    expectedGen?: number,
  ) => {
    try {
      const inspected = await client.inspectMesh(projectId, meshRef, signal)
      if (!inspected || signal?.aborted) return
      if (expectedGen !== undefined && reconstructGenRef.current !== expectedGen) return
      if (inspected.binaryGeometryAssetId && !inspected.isEmpty) {
        const bin = await client.readAsset(inspected.binaryGeometryAssetId, { projectId, signal })
        if (signal?.aborted) return
        if (expectedGen !== undefined && reconstructGenRef.current !== expectedGen) return
        const parsed = parseMsbgBinarySurface(bin.bytes)
        setParsedSurfaces(prev => ({ ...prev, [inspected.segmentId]: parsed }))
      }
      setSurfaceQueue(prev => ({
        ...prev,
        [inspected.segmentId]: {
          segmentId: inspected.segmentId,
          status: 'ready',
          progressPct: 100,
          visible: prev[inspected.segmentId]?.visible ?? true,
          result: inspected,
        },
      }))
    } catch {
      // Non-fatal: user can still manually trigger VTK reconstruction.
    }
  }, [client])

  // Auto-hydrate persisted 3D meshes in the active project (including meshes created before reopen
  // or auto-reconstructed by AI segmentation) so the 3D viewport is populated immediately.
  const activeMeshesKey = useMemo(
    () => activeMeshes.map(m => `${m.id}@${m.latestRevision}`).join(','),
    [activeMeshes],
  )
  useEffect(() => {
    if (!openStudy || activeMeshes.length === 0) return
    const controller = new AbortController()
    const gen = reconstructGenRef.current
    const projectId = openStudy.projectId
    const targetSegId = activeSegmentationRef?.id ?? null
    const matchingMeshes = activeMeshes.filter((mesh) => {
      if (!targetSegId) return true
      const rawSrc = mesh.payload?.sourceSegmentation
      if (rawSrc && typeof rawSrc === 'object' && 'id' in rawSrc && typeof (rawSrc as { id?: unknown }).id === 'string') {
        return (rawSrc as { id: string }).id === targetSegId
      }
      return true
    })
    void Promise.all(
      matchingMeshes.map(mesh => loadExistingMeshArtifact(projectId, mesh.pinnedRef, controller.signal, gen)),
    )
    return () => {
      controller.abort()
    }
  }, [activeMeshesKey, activeSegmentationRef?.id, loadExistingMeshArtifact, openStudy?.projectId, openStudy?.volumeRef.id])

  const handleReconstructSegment = useCallback(async (
    segmentId: string,
    smoothingIterations: number,
    batchSignal?: AbortSignal,
    batchGen?: number,
  ) => {
    if (!openStudy || !activeSegmentationRef || readOnly) return
    const projectId = openStudy.projectId
    const segRef = draftHeadRef.current ?? activeSegmentationRef
    const gen = batchGen ?? reconstructGenRef.current
    const controller = batchSignal ? null : new AbortController()
    const signal = batchSignal ?? controller!.signal
    if (controller) {
      reconstructAbortRef.current?.abort()
      reconstructAbortRef.current = controller
    }
    setGeomErrorMessage(null)
    setSurfaceQueue(prev => ({
      ...prev,
      [segmentId]: {
        segmentId,
        status: 'running',
        progressPct: 10,
        visible: prev[segmentId]?.visible ?? true,
        result: prev[segmentId]?.result,
      },
    }))
    try {
      const result = await client.reconstructSurface({
        projectId,
        segmentation: segRef,
        segmentId,
        smoothingIterations,
        signal,
        onJobProgress: (snap) => {
          if (signal.aborted || reconstructGenRef.current !== gen) return
          const pct = typeof snap.progress === 'number' ? Math.min(95, Math.round(snap.progress * 100)) : 50
          setSurfaceQueue(prev => {
            const cur = prev[segmentId]
            if (!cur || cur.status !== 'running') return prev
            return { ...prev, [segmentId]: { ...cur, progressPct: pct } }
          })
        },
      })
      if (signal.aborted || reconstructGenRef.current !== gen) return
      if (result.binaryGeometryAssetId && !result.isEmpty) {
        const bin = await client.readAsset(result.binaryGeometryAssetId, { projectId, signal })
        if (signal.aborted || reconstructGenRef.current !== gen) return
        const parsed = parseMsbgBinarySurface(bin.bytes)
        setParsedSurfaces(prev => ({ ...prev, [segmentId]: parsed }))
      }
      setSurfaceQueue(prev => ({
        ...prev,
        [segmentId]: {
          segmentId,
          status: 'ready',
          progressPct: 100,
          visible: prev[segmentId]?.visible ?? true,
          result,
        },
      }))
      void refreshWorkspace(projectId)
    } catch (error) {
      if (signal.aborted || reconstructGenRef.current !== gen) return
      const msg = error instanceof Error ? error.message : String(error)
      setSurfaceQueue(prev => ({
        ...prev,
        [segmentId]: {
          segmentId,
          status: 'failed',
          progressPct: 0,
          visible: prev[segmentId]?.visible ?? true,
          errorMessage: msg,
        },
      }))
    }
  }, [activeSegmentationRef, client, openStudy, readOnly, refreshWorkspace])

  const handleReconstructAll = useCallback((smoothingIterations: number) => {
    reconstructGenRef.current += 1
    reconstructAbortRef.current?.abort()
    const gen = reconstructGenRef.current
    const controller = new AbortController()
    reconstructAbortRef.current = controller
    const targets = [...segmentSummaries]
    void (async () => {
      for (const seg of targets) {
        if (controller.signal.aborted || reconstructGenRef.current !== gen) break
        await handleReconstructSegment(seg.segmentId, smoothingIterations, controller.signal, gen)
      }
    })()
  }, [handleReconstructSegment, segmentSummaries])

  const currentCrosshairLps = useMemo<Vec3 | null>(() => (
    volumeStore?.grid && currentCrosshairVoxel ? voxelToWorldLPS(volumeStore.grid, currentCrosshairVoxel) : null
  ), [currentCrosshairVoxel, volumeHasGrid, volumeStore])

  const handleCancelP1Op = useCallback(() => {
    p1AbortRef.current?.abort()
    p1AbortRef.current = null
    if (p1JobIdRef.current) {
      void client.cancelJob(p1JobIdRef.current).catch(() => undefined)
      p1JobIdRef.current = null
    }
    setP1ProgressPct(null)
    setP1StageText(null)
    setSegBusyAction(null)
  }, [client])

  const runDraftP1Operator = useCallback((options: {
    readonly busyKey: string
    readonly initialStage: string
    readonly execute: (ctx: {
      readonly projectId: string
      readonly draftId: string
      readonly expectedHead: ArtifactRef
      readonly segmentId: string
      readonly signal: AbortSignal
      readonly onJobId: (jobId: string) => void
      readonly onJobProgress: (snap: CoreJobSnapshot) => void
    }) => Promise<{ readonly nextHead: ArtifactRef; readonly summary: string }>
  }) => {
    if (readOnly || !openStudy || !activeSegmentationRef || !activeSegmentId) return
    const queue = mutationQueueRef.current
    if (!queue) return
    const projectId = openStudy.projectId
    const segId = activeSegmentId
    void queue.enqueue(async () => {
      const controller = new AbortController()
      p1AbortRef.current?.abort()
      p1AbortRef.current = controller
      p1JobIdRef.current = null
      setSegBusyAction(options.busyKey)
      setSegErrorMessage(null)
      setP1ProgressPct(10)
      setP1StageText(options.initialStage)
      try {
        const baseRef = draftHeadRef.current ?? activeSegmentationRef
        const draft = await ensureOpenDraft(projectId, baseRef)
        const expectedHead = draftHeadRef.current ?? draft.head
        const { nextHead, summary } = await options.execute({
          projectId,
          draftId: draft.draftId,
          expectedHead,
          segmentId: segId,
          signal: controller.signal,
          onJobId: (jobId) => { p1JobIdRef.current = jobId },
          onJobProgress: (snap) => {
            if (controller.signal.aborted) return
            if (typeof snap.progress === 'number') setP1ProgressPct(Math.min(95, Math.round(snap.progress * 100)))
            if (snap.stage) setP1StageText(snap.stage)
          },
        })
        if (controller.signal.aborted) return
        setVolumeReport(null)
        await syncAfterDraftMutation(projectId, draft.draftId, nextHead, { prevHead: expectedHead })
        setActionBanner({ kind: 'info', message: summary })
      } catch (error) {
        if (!controller.signal.aborted) {
          setSegErrorMessage(error instanceof Error ? error.message : String(error))
        }
      } finally {
        if (p1AbortRef.current === controller) {
          p1AbortRef.current = null
          p1JobIdRef.current = null
        }
        setP1ProgressPct(null)
        setP1StageText(null)
        setSegBusyAction(null)
      }
    })
  }, [activeSegmentId, activeSegmentationRef, ensureOpenDraft, openStudy, readOnly, syncAfterDraftMutation])

  const handleRunMorphology = useCallback((
    operation: 'dilate' | 'erode' | 'open' | 'close' | 'fillHoles',
    radiusMm: number,
  ) => {
    runDraftP1Operator({
      busyKey: 'morphology',
      initialStage: zh ? `正在执行形态学运算（${operation}）…` : `Running morphology (${operation})…`,
      execute: async (ctx) => {
        const res = await client.runSegmentationMorphology({
          projectId: ctx.projectId,
          draftId: ctx.draftId,
          expectedHead: ctx.expectedHead,
          segmentId: ctx.segmentId,
          operation,
          radiusMm,
          signal: ctx.signal,
          onJobId: ctx.onJobId,
          onJobProgress: ctx.onJobProgress,
        })
        return {
          nextHead: res.head ?? res.segmentation,
          summary: zh
            ? `形态学处理（${operation}）完成，当前体素 ${res.voxelCountAfter.toLocaleString()}。`
            : `Morphology (${operation}) complete.`,
        }
      },
    })
  }, [client, runDraftP1Operator, zh])

  const handleRunFilterIslands = useCallback((
    mode: 'keep-largest' | 'keep-top-k' | 'min-volume-mm3',
    value: number,
  ) => {
    runDraftP1Operator({
      busyKey: 'filter-islands',
      initialStage: zh ? '正在执行连通岛屿过滤…' : 'Filtering islands…',
      execute: async (ctx) => {
        const res = await client.runSegmentationFilterIslands({
          projectId: ctx.projectId,
          draftId: ctx.draftId,
          expectedHead: ctx.expectedHead,
          segmentId: ctx.segmentId,
          mode,
          ...(mode === 'keep-top-k' ? { topK: value } : {}),
          ...(mode === 'min-volume-mm3' ? { minVolumeMm3: value } : {}),
          signal: ctx.signal,
          onJobId: ctx.onJobId,
          onJobProgress: ctx.onJobProgress,
        })
        return {
          nextHead: res.head ?? res.segmentation,
          summary: zh
            ? `岛屿过滤完成：保留 ${res.keptComponentCount} 个连通块，清除 ${res.removedComponentCount} 个噪点。`
            : `Filtered islands: kept ${res.keptComponentCount}, removed ${res.removedComponentCount}.`,
        }
      },
    })
  }, [client, runDraftP1Operator, zh])

  const handleRunInterpolate = useCallback(() => {
    runDraftP1Operator({
      busyKey: 'interpolate',
      initialStage: zh ? '正在执行层间形态插值…' : 'Interpolating slices…',
      execute: async (ctx) => {
        const res = await client.runSegmentationInterpolate({
          projectId: ctx.projectId,
          draftId: ctx.draftId,
          expectedHead: ctx.expectedHead,
          segmentId: ctx.segmentId,
          signal: ctx.signal,
          onJobId: ctx.onJobId,
          onJobProgress: ctx.onJobProgress,
        })
        return {
          nextHead: res.head ?? res.segmentation,
          summary: zh
            ? `层间插值完成：补全 ${res.interpolatedSliceCount} 层（新增 ${res.addedVoxelCount.toLocaleString()} 体素）。`
            : `Interpolated ${res.interpolatedSliceCount} slices.`,
        }
      },
    })
  }, [client, runDraftP1Operator, zh])

  const handleRunRegionGrow = useCallback((params: {
    readonly lower: number
    readonly upper: number
    readonly maxRadiusMm: number
    readonly maxGrowthVoxels: number
  }) => {
    if (!openStudy || !currentCrosshairLps) return
    const volume = openStudy.volumeRef
    const seed = currentCrosshairLps
    runDraftP1Operator({
      busyKey: 'region-grow',
      initialStage: zh ? '正在执行有界 3D 区域生长…' : 'Running bounded region grow…',
      execute: async (ctx) => {
        const res = await client.runSegmentationRegionGrow({
          projectId: ctx.projectId,
          volume,
          draftId: ctx.draftId,
          expectedHead: ctx.expectedHead,
          segmentId: ctx.segmentId,
          seedsLPS: [seed],
          method: 'connected-threshold',
          lowerIntensity: params.lower,
          upperIntensity: params.upper,
          combineMode: 'union',
          maxRadiusMm: params.maxRadiusMm,
          maxGrowthVoxels: params.maxGrowthVoxels,
          signal: ctx.signal,
          onJobId: ctx.onJobId,
          onJobProgress: ctx.onJobProgress,
        })
        return {
          nextHead: res.head ?? res.segmentation,
          summary: zh
            ? `区域生长完成：新增 ${res.grownVoxelCount.toLocaleString()} 体素（${res.grownVolumeMl.toFixed(2)} mL）。`
            : `Region grow complete (${res.grownVolumeMl.toFixed(2)} mL).`,
        }
      },
    })
  }, [client, currentCrosshairLps, openStudy, runDraftP1Operator, zh])

  const handleRunComponents = useCallback(async () => {
    if (!openStudy || !activeSegmentationRef || !activeSegmentId) return
    const controller = new AbortController()
    p1AbortRef.current?.abort()
    p1AbortRef.current = controller
    p1JobIdRef.current = null
    setSegBusyAction('components')
    setSegErrorMessage(null)
    setP1ProgressPct(20)
    setP1StageText(zh ? '正在统计三维连通分量…' : 'Analyzing connected components…')
    try {
      const segRef = draftHeadRef.current ?? activeSegmentationRef
      const report = await client.computeSegmentationComponents({
        projectId: openStudy.projectId,
        segmentation: segRef,
        segmentId: activeSegmentId,
        signal: controller.signal,
        onJobId: (jobId) => { p1JobIdRef.current = jobId },
        onJobProgress: (snap) => {
          if (typeof snap.progress === 'number') setP1ProgressPct(Math.min(95, Math.round(snap.progress * 100)))
        },
      })
      if (!controller.signal.aborted) {
        setComponentsReport(report)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setSegErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (p1AbortRef.current === controller) {
        p1AbortRef.current = null
        p1JobIdRef.current = null
      }
      setP1ProgressPct(null)
      setP1StageText(null)
      setSegBusyAction(null)
    }
  }, [activeSegmentId, activeSegmentationRef, client, openStudy, zh])

  const handleComputeSurfaceDistance = useCallback(async (segIdA: string, segIdB: string) => {
    if (readOnly || !openStudy) return
    const meshA = surfaceQueue[segIdA]?.result?.mesh
    const meshB = surfaceQueue[segIdB]?.result?.mesh
    if (!meshA || !meshB) return
    setSurfaceDistanceBusy(true)
    setGeomErrorMessage(null)
    try {
      const computed = await client.computeSurfaceDistance({
        projectId: openStudy.projectId,
        meshA,
        meshB,
      })
      const inspected = computed.measurement
        ? await client.inspectSurfaceDistance(openStudy.projectId, computed.measurement).catch(() => computed)
        : computed
      setSurfaceDistanceReport(inspected)
      if (volumeStore?.grid) {
        const mid: Vec3 = [
          (inspected.pointA[0] + inspected.pointB[0]) / 2,
          (inspected.pointA[1] + inspected.pointB[1]) / 2,
          (inspected.pointA[2] + inspected.pointB[2]) / 2,
        ]
        const midVox = clampVoxel(volumeStore.grid, worldLPSToVoxel(volumeStore.grid, mid))
        setCrosshairOverride(midVox)
        const axDesc = describePlaneGeometry(volumeStore.grid, 'axial')
        setMeasurements(prev => [
          ...prev.filter(m => !m.id.startsWith('sdist-')),
          {
            id: `sdist-${Date.now()}`,
            label: `${surfaceQueue[segIdA]?.result?.label ?? segIdA}↔${surfaceQueue[segIdB]?.result?.label ?? segIdB}`,
            pointALps: inspected.pointA,
            pointBLps: inspected.pointB,
            distanceMm: inspected.distanceMm,
            plane: 'axial',
            sliceIndex: midVox[axDesc.sliceAxis],
          },
        ])
      }
    } catch (error) {
      setGeomErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSurfaceDistanceBusy(false)
    }
  }, [client, openStudy, readOnly, surfaceQueue, volumeStore])

  const handleComputeVascularTerritory = useCallback(async (organSegmentId: string, vesselSegmentIds: readonly string[]) => {
    if (readOnly || !openStudy || !activeSegmentationRef) return
    setTerritoryBusy(true)
    setGeomErrorMessage(null)
    try {
      const segRef = draftHeadRef.current ?? activeSegmentationRef
      const report = await client.computeVascularTerritory({
        projectId: openStudy.projectId,
        segmentation: segRef,
        organSegmentId,
        vesselSegmentIds,
      })
      setTerritoryReport(report)
      setActionBanner({
        kind: 'info',
        message: zh
          ? `流域分区完成：派生工件 ${report.territorySegmentation.id}@${report.territorySegmentation.revision}（${report.territories.length} 个分区）。`
          : `Vascular territory computed (${report.territories.length} partitions).`,
      })
      void refreshWorkspace(openStudy.projectId)
    } catch (error) {
      setGeomErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setTerritoryBusy(false)
    }
  }, [activeSegmentationRef, client, openStudy, readOnly, refreshWorkspace, zh])

  const handleJumpToLps = useCallback((pointLps: Vec3) => {
    if (!volumeStore?.grid) return
    setCrosshairOverride(clampVoxel(volumeStore.grid, worldLPSToVoxel(volumeStore.grid, pointLps)))
  }, [volumeStore])

  const handleComputeVolume = useCallback(async () => {
    if (!openStudy || !activeSegmentationRef) return
    const segRef = draftHeadRef.current ?? activeSegmentationRef
    setVolumeBusy(true)
    setGeomErrorMessage(null)
    try {
      const report = await client.computeSpatialVolume(openStudy.projectId, segRef)
      setVolumeReport(report)
    } catch (error) {
      setGeomErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setVolumeBusy(false)
    }
  }, [activeSegmentationRef, client, openStudy])

  const handleExportVolumeNifti = useCallback(async () => {
    if (!openStudy) return
    if (!spatialSession.exportAllowed) {
      setActionBanner({
        kind: 'error',
        message: zh ? '当前部署策略未开放本机导出，已拦截体数据 NIfTI 导出。' : 'Local file export is disabled by deployment policy.',
      })
      return
    }
    setActionBanner(null)
    try {
      const { blob, fileName } = await client.exportVolumeNifti({
        projectId: openStudy.projectId,
        volume: openStudy.volumeRef,
      })
      triggerBrowserDownload(blob, fileName)
      setActionBanner({
        kind: 'info',
        message: zh ? `已导出体数据 NIfTI：${fileName}` : `Exported volume NIfTI: ${fileName}`,
      })
    } catch (error) {
      setActionBanner({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }, [client, openStudy, spatialSession.exportAllowed, zh])

  const handleExportSegNifti = useCallback(async () => {
    if (!openStudy || !activeSegmentationRef) return
    if (!spatialSession.exportAllowed) {
      setSegErrorMessage(zh ? '当前策略限制导出到本机文件。' : 'Local file export is restricted by policy.')
      return
    }
    setSegBusyAction('export-nifti')
    setSegErrorMessage(null)
    try {
      const segRef = draftHeadRef.current ?? activeSegmentationRef
      const exported = await client.exportSegmentationNifti({
        projectId: openStudy.projectId,
        segmentation: segRef,
      })
      for (const file of exported) {
        triggerBrowserDownload(file.blob, file.fileName)
      }
      setActionBanner({
        kind: 'info',
        message: zh
          ? `已导出 ${exported.length} 个 NIfTI 分割掩膜文件。`
          : `Exported ${exported.length} NIfTI segmentation file(s).`,
      })
    } catch (error) {
      setSegErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSegBusyAction(null)
    }
  }, [activeSegmentationRef, client, openStudy, spatialSession.exportAllowed, zh])

  const handleExportSegDicom = useCallback(async () => {
    if (!openStudy || !activeSegmentationRef) return
    if (!spatialSession.exportAllowed) {
      setSegErrorMessage(zh ? '当前策略限制导出到本机文件。' : 'Local file export is restricted by policy.')
      return
    }
    setSegBusyAction('export-seg')
    setSegErrorMessage(null)
    try {
      const segRef = draftHeadRef.current ?? activeSegmentationRef
      const { blob, fileName } = await client.exportSegmentationDicomSeg({
        projectId: openStudy.projectId,
        segmentation: segRef,
      })
      triggerBrowserDownload(blob, fileName)
      setActionBanner({
        kind: 'info',
        message: zh ? `已导出标准 DICOM SEG：${fileName}` : `Exported DICOM SEG: ${fileName}`,
      })
    } catch (error) {
      setSegErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSegBusyAction(null)
    }
  }, [activeSegmentationRef, client, openStudy, spatialSession.exportAllowed, zh])

  const assertLiveExportAllowed = useCallback(async (): Promise<boolean> => {
    if (!spatialSession.exportAllowed || readOnly) {
      setGeomErrorMessage(zh ? '当前策略限制导出到本机文件。' : 'Local file export is restricted by policy.')
      return false
    }
    try {
      const liveStatus = await getMedicalSpatialStatus()
      if (!liveStatus.exportAllowed) {
        setGeomErrorMessage(zh ? '当前部署策略已关闭本机文件导出权限，已拦截下载。' : 'Local file export has been disabled by deployment policy.')
        return false
      }
      return true
    } catch (error) {
      setGeomErrorMessage(error instanceof Error ? error.message : (zh ? '无法核验本机导出策略，已拒绝导出。' : 'Unable to verify export policy.'))
      return false
    }
  }, [readOnly, spatialSession.exportAllowed, zh])

  const handleExportVtp = useCallback(async (entry: SurfaceQueueEntry) => {
    if (!openStudy || !entry.result) return
    if (!spatialSession.exportAllowed || readOnly) {
      setGeomErrorMessage(zh ? '当前策略限制导出到本机文件。' : 'Local file export is restricted by policy.')
      return
    }
    setGeomErrorMessage(null)
    try {
      try {
        const exported = await client.exportFormalMesh({
          projectId: openStudy.projectId,
          mesh: entry.result.mesh,
          fallbackName: entry.result.label || entry.segmentId,
        })
        triggerBrowserDownload(exported.blob, exported.fileName)
        return
      } catch (formalErr) {
        // Never bypass server 403 policy or read-only rejection via unguarded readAsset fallback
        if (formalErr instanceof MedicalSpatialCoreClientError && formalErr.status === 403) {
          throw formalErr
        }
        if (!entry.result.vtpAssetId) throw formalErr
        if (!(await assertLiveExportAllowed())) return
      }
      const asset = await client.readAsset(entry.result.vtpAssetId, { projectId: openStudy.projectId })
      triggerBrowserDownload(
        new Blob([new Uint8Array(asset.bytes)], { type: 'application/xml' }),
        `${entry.result.label || entry.segmentId}.vtp`,
      )
    } catch (error) {
      setGeomErrorMessage(error instanceof Error ? error.message : String(error))
    }
  }, [assertLiveExportAllowed, client, openStudy, readOnly, spatialSession.exportAllowed, zh])

  const handleExportStl = useCallback(async (entry: SurfaceQueueEntry) => {
    if (!(await assertLiveExportAllowed())) return
    const surface = parsedSurfaces[entry.segmentId]
    if (!surface || surface.triangleCount === 0) {
      setGeomErrorMessage(zh ? '当前三维表面尚未加载或为空，无法导出 STL。' : 'Surface mesh is not loaded or empty.')
      return
    }
    const label = entry.result?.label || entry.segmentId
    const stlBytes = serializeMsbgToBinaryStl(surface, `ClinMesh ${label} LPS mm`)
    triggerBrowserDownload(new Blob([new Uint8Array(stlBytes)], { type: 'model/stl' }), `${label}.stl`)
  }, [assertLiveExportAllowed, parsedSurfaces, zh])

  const handleExportObj = useCallback(async (entry: SurfaceQueueEntry) => {
    if (!(await assertLiveExportAllowed())) return
    const surface = parsedSurfaces[entry.segmentId]
    if (!surface || surface.triangleCount === 0) {
      setGeomErrorMessage(zh ? '当前三维表面尚未加载或为空，无法导出 OBJ。' : 'Surface mesh is not loaded or empty.')
      return
    }
    const label = entry.result?.label || entry.segmentId
    const objText = serializeMsbgToObj(surface, label)
    triggerBrowserDownload(new Blob([objText], { type: 'text/plain;charset=utf-8' }), `${label}.obj`)
  }, [assertLiveExportAllowed, parsedSurfaces, zh])

  const handleJumpToMeasurement = useCallback((record: DistanceMeasurementRecord) => {
    if (!volumeStore?.grid) return
    const mid: Vec3 = [
      (record.pointALps[0] + record.pointBLps[0]) / 2,
      (record.pointALps[1] + record.pointBLps[1]) / 2,
      (record.pointALps[2] + record.pointBLps[2]) / 2,
    ]
    setCrosshairOverride(clampVoxel(volumeStore.grid, worldLPSToVoxel(volumeStore.grid, mid)))
  }, [volumeStore])

  const refreshCollaborationState = useCallback(async (projectId: string, volumeId?: string, signal?: AbortSignal) => {
    setRunsLoading(true)
    try {
      const [commentList, reviewList, runList, sceneList] = await Promise.all([
        client.listComments(projectId, volumeId, signal).catch(() => []),
        client.listReviews(projectId, signal).catch(() => []),
        client.listRuns(projectId, signal).catch(() => []),
        client.listScenes(projectId, volumeId, signal).catch(() => []),
      ])
      if (signal?.aborted) return
      setComments(prev => {
        const prevReplies = new Map(prev.map(c => [c.commentId, c.replies]))
        return commentList.map(c => ({
          ...c,
          replies: c.replies ?? prevReplies.get(c.commentId),
        }))
      })
      setReviews(reviewList)
      setRuns(runList)
      setScenes(sceneList)
    } finally {
      setRunsLoading(false)
    }
  }, [client])

  useEffect(() => {
    if (!openStudy) {
      setComments([])
      setReviews([])
      setRuns([])
      setScenes([])
      setActiveDiffReviewId(null)
      setReviewDiff(null)
      setActiveReplay(null)
      setPendingAnchorLps(null)
      return
    }
    const controller = new AbortController()
    void refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id, controller.signal)
    return () => {
      controller.abort()
    }
  }, [openStudy?.projectId, openStudy?.volumeRef.id, refreshCollaborationState])

  // Real-time SSE event subscription via same-origin proxy with Last-Event-ID & graceful polling fallback
  useEffect(() => {
    const controller = new AbortController()
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let pendingWorkspaceRefresh = false
    let pendingCollabRefresh = false
    const targetProjectId = openStudy?.projectId ?? selectedProjectId ?? undefined

    const scheduleRefresh = (workspaceChanged: boolean, collabChanged: boolean) => {
      pendingWorkspaceRefresh = pendingWorkspaceRefresh || workspaceChanged
      pendingCollabRefresh = pendingCollabRefresh || collabChanged
      if (debounceTimer !== null) return
      debounceTimer = globalThis.setTimeout(() => {
        debounceTimer = null
        const doWorkspace = pendingWorkspaceRefresh
        const doCollab = pendingCollabRefresh
        pendingWorkspaceRefresh = false
        pendingCollabRefresh = false
        if (doWorkspace) void refreshWorkspace(targetProjectId)
        if (doCollab && openStudy) {
          void refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
        }
      }, 250)
    }

    setSseState('connecting')
    void client.subscribeWorkspaceEvents({
      projectId: targetProjectId,
      signal: controller.signal,
      onConnectionChange: (nextState) => {
        if (!controller.signal.aborted) setSseState(nextState)
      },
      onEvent: (evt) => {
        const t = evt.eventType
        const workspaceChanged = t.startsWith('project.')
          || t.startsWith('artifact.')
          || t.startsWith('draft.')
          || t.startsWith('scene.')
          || t === 'job.succeeded'
        const collabChanged = t.startsWith('comment.')
          || t.startsWith('review.')
          || t.startsWith('run.')
          || t.startsWith('scene.')
        if (workspaceChanged || collabChanged) {
          scheduleRefresh(workspaceChanged, collabChanged)
        }
      },
    })

    return () => {
      controller.abort()
      if (debounceTimer !== null) globalThis.clearTimeout(debounceTimer)
    }
  }, [client, openStudy?.projectId, openStudy?.volumeRef.id, refreshCollaborationState, refreshWorkspace, selectedProjectId])

  // Gentle fallback polling only when SSE stream is unavailable
  useEffect(() => {
    if (sseState !== 'fallback') return
    const timer = globalThis.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshWorkspace(openStudy?.projectId ?? selectedProjectId ?? undefined)
      if (openStudy) {
        void refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
      }
    }, 15_000)
    return () => globalThis.clearInterval(timer)
  }, [openStudy, refreshCollaborationState, refreshWorkspace, selectedProjectId, sseState])

  const handleCommentPointPick = useCallback((pointLps: Vec3, _plane: MprPlane, _sliceIndex: number) => {
    if (readOnly) return
    setPendingAnchorLps(pointLps)
    setInspectorOpen(true)
    setInspectorTab('review')
  }, [readOnly])

  const handleCreateComment = useCallback(async (message: string) => {
    if (readOnly || !openStudy || !pendingAnchorLps) return
    setReviewBusyAction('create-comment')
    setReviewErrorMessage(null)
    try {
      const frameId = volumeStore?.descriptor?.frameId ?? 'patient-lps'
      await client.createComment({
        projectId: openStudy.projectId,
        volume: openStudy.volumeRef,
        target: activeSegmentationRef,
        segmentId: activeSegmentId,
        frameId,
        pointLPS: pendingAnchorLps,
        message,
      })
      setPendingAnchorLps(null)
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [activeSegmentId, activeSegmentationRef, client, openStudy, pendingAnchorLps, readOnly, refreshCollaborationState, volumeStore])

  const handleJumpToComment = useCallback((comment: CoreSpatialCommentItem) => {
    if (!volumeStore?.grid) return
    setCrosshairOverride(clampVoxel(volumeStore.grid, worldLPSToVoxel(volumeStore.grid, comment.pointLPS)))
  }, [volumeStore])

  const handleResolveComment = useCallback(async (commentId: string, nextStatus: 'resolved' | 'open') => {
    if (readOnly || !openStudy) return
    setReviewBusyAction('resolve-comment')
    setReviewErrorMessage(null)
    try {
      await client.resolveComment(openStudy.projectId, commentId, nextStatus)
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [client, openStudy, readOnly, refreshCollaborationState])

  const handleLoadCommentReplies = useCallback(async (commentId: string) => {
    if (!openStudy) return
    try {
      const { replies } = await client.inspectComment(openStudy.projectId, commentId)
      setComments(prev => prev.map(item => (
        item.commentId === commentId ? { ...item, replies } : item
      )))
    } catch {
      // Non-fatal: replies stay empty if inspect fails.
    }
  }, [client, openStudy])

  const handleReplyComment = useCallback(async (commentId: string, message: string) => {
    if (readOnly || !openStudy) return
    setReviewBusyAction('reply-comment')
    setReviewErrorMessage(null)
    try {
      const reply = await client.replyToComment(openStudy.projectId, commentId, message)
      setComments(prev => prev.map(item => (
        item.commentId === commentId
          ? { ...item, replies: [...(item.replies ?? []), reply] }
          : item
      )))
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [client, openStudy, readOnly, refreshCollaborationState])

  const handleSubmitReview = useCallback(async (note: string) => {
    if (readOnly || !openStudy || !activeDraftRef.current) return
    setReviewBusyAction('submit-review')
    setReviewErrorMessage(null)
    try {
      const draft = activeDraftRef.current
      const head = draftHeadRef.current ?? draft.head
      await client.submitDraftForReview({
        projectId: openStudy.projectId,
        draftId: draft.draftId,
        expectedCandidate: head,
        note: note || undefined,
      })
      setActiveDraft(null)
      setDraftEditCount(0)
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
      void refreshWorkspace(openStudy.projectId)
      setActionBanner({
        kind: 'info',
        message: zh ? '已提交草稿至审核队列，可进行差异对比与批准。' : 'Submitted draft to the review queue.',
      })
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [client, openStudy, readOnly, refreshCollaborationState, refreshWorkspace, zh])

  const handleToggleReviewDiff = useCallback(async (review: CoreReviewRequestItem) => {
    if (activeDiffReviewId === review.reviewId) {
      setActiveDiffReviewId(null)
      setReviewDiff(null)
      return
    }
    if (!openStudy || !volumeStore?.grid) return
    setReviewBusyAction('diff')
    setReviewErrorMessage(null)
    try {
      const [nx, ny, nz] = volumeStore.grid.dimensionsXYZ
      const totalVoxels = nx * ny * nz
      const diffReport = await client
        .diffSegmentationRevisions(openStudy.projectId, review.comparisonBaseline, review.candidate)
        .catch(() => null)
      const changedSegIds = diffReport
        ? diffReport.segments.filter(s => !s.unchanged).map(s => s.segmentId)
        : []
      const fallbackSegIds = segmentSummaries.length > 0
        ? segmentSummaries.map(s => s.segmentId)
        : (activeSegmentId ? [activeSegmentId] : [])
      const targetSegIds = changedSegIds.length > 0 ? changedSegIds : fallbackSegIds

      if (targetSegIds.length === 0) {
        setActiveDiffReviewId(review.reviewId)
        setReviewDiff(null)
        return
      }
      await Promise.all(targetSegIds.flatMap(segId => [
        volumeStore.hydrateSegmentMask(review.comparisonBaseline, segId),
        volumeStore.hydrateSegmentMask(review.candidate, segId),
      ]))
      const added = new Uint8Array(totalVoxels)
      const removed = new Uint8Array(totalVoxels)
      for (const segId of targetSegIds) {
        const baseMask = volumeStore.getSegmentMask3D(review.comparisonBaseline, segId)
        const candMask = volumeStore.getSegmentMask3D(review.candidate, segId)
        if (!baseMask && !candMask) continue
        for (let i = 0; i < totalVoxels; i += 1) {
          const b = (baseMask?.[i] ?? 0) > 0
          const c = (candMask?.[i] ?? 0) > 0
          if (c && !b) added[i] = 1
          else if (b && !c) removed[i] = 1
        }
      }
      setActiveDiffReviewId(review.reviewId)
      setReviewDiff({ addedMask3D: added, removedMask3D: removed })
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [activeDiffReviewId, activeSegmentId, client, openStudy, segmentSummaries, volumeStore])

  const handleApproveReview = useCallback(async (review: CoreReviewRequestItem) => {
    if (readOnly || !openStudy) return
    setReviewBusyAction('approve')
    setReviewErrorMessage(null)
    setSoloPolicyConfirmReviewId(null)
    try {
      const approvedHead = await client.approveReview({
        projectId: openStudy.projectId,
        review,
        reason: zh ? '科研工作台审核通过' : 'Approved in research workbench',
      })
      setActiveSegmentationRef(approvedHead)
      setActiveDiffReviewId(null)
      setReviewDiff(null)
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
      void refreshWorkspace(openStudy.projectId)
      setActionBanner({
        kind: 'info',
        message: zh ? `已批准修订 ${approvedHead.id}@${approvedHead.revision}` : `Approved revision ${approvedHead.id}@${approvedHead.revision}`,
      })
    } catch (error) {
      if (error instanceof MedicalSpatialCoreClientError && (error.status === 403 || error.status === 409)) {
        setSoloPolicyConfirmReviewId(review.reviewId)
        setReviewErrorMessage(
          zh
            ? '当前审核策略禁止直接自审：请由另一位协作者审核，或在下方显式确认切换为单人科研自审模式。'
            : 'Self-approval blocked by review policy. Ask another reviewer or confirm switching to solo-research mode below.',
        )
      } else {
        setReviewErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setReviewBusyAction(null)
    }
  }, [client, openStudy, readOnly, refreshCollaborationState, refreshWorkspace, zh])

  const handleConfirmSoloPolicyAndApprove = useCallback(async (review: CoreReviewRequestItem) => {
    if (readOnly || !openStudy) return
    setReviewBusyAction('approve')
    setReviewErrorMessage(null)
    try {
      await client.setReviewPolicy(openStudy.projectId, 'solo-research')
      const approvedHead = await client.approveReview({
        projectId: openStudy.projectId,
        review,
        explicitSelfReview: true,
        reason: zh ? '显式确认单人科研自审通过' : 'Explicitly confirmed solo-research self-review approval',
      })
      setActiveSegmentationRef(approvedHead)
      setSoloPolicyConfirmReviewId(null)
      setActiveDiffReviewId(null)
      setReviewDiff(null)
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
      void refreshWorkspace(openStudy.projectId)
      setActionBanner({
        kind: 'info',
        message: zh ? `已切换为单人自审并批准修订 ${approvedHead.id}@${approvedHead.revision}` : `Switched to solo policy and approved ${approvedHead.id}@${approvedHead.revision}`,
      })
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [client, openStudy, readOnly, refreshCollaborationState, refreshWorkspace, zh])

  const handleRejectReview = useCallback(async (review: CoreReviewRequestItem, reason: string) => {
    if (readOnly || !openStudy) return
    setReviewBusyAction('reject')
    setReviewErrorMessage(null)
    try {
      await client.rejectReview({ projectId: openStudy.projectId, review, reason })
      setActiveDiffReviewId(null)
      setReviewDiff(null)
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
    } catch (error) {
      setReviewErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewBusyAction(null)
    }
  }, [client, openStudy, readOnly, refreshCollaborationState])

  const handleReplayRun = useCallback(async (runId: string) => {
    if (!openStudy) return
    setReplayingRunId(runId)
    setHistoryErrorMessage(null)
    try {
      const replay = await client.replayRunOp(openStudy.projectId, runId)
      setActiveReplay(replay)
    } catch (error) {
      setHistoryErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setReplayingRunId(null)
    }
  }, [client, openStudy])

  const handleSaveScene = useCallback(async (name: string) => {
    if (readOnly || !openStudy) return
    setSceneBusy(true)
    setHistoryErrorMessage(null)
    try {
      const view = latestViewStateRef.current
      const grid = volumeStore?.grid
      const fallbackCrosshair: readonly [number, number, number] = grid
        ? [
            Math.floor((grid.dimensionsXYZ[0] - 1) / 2),
            Math.floor((grid.dimensionsXYZ[1] - 1) / 2),
            Math.floor((grid.dimensionsXYZ[2] - 1) / 2),
          ]
        : [0, 0, 0]
      await client.saveScene({
        projectId: openStudy.projectId,
        name,
        volumeRef: openStudy.volumeRef,
        segmentationRef: draftHeadRef.current ?? activeSegmentationRef,
        draftId: activeDraftRef.current?.draftId ?? null,
        viewport: {
          layout: view?.layout === 'single' ? 'refine' : 'mpr',
          show3DPanel: view?.layout === '2x2' || view?.layout === '3d',
          activePlane: view?.singlePlane ?? 'axial',
          crosshairVoxel: view?.crosshairVoxel ?? fallbackCrosshair,
          zoom: 1,
          pan: [0, 0],
          windowWidth: view?.windowWidth ?? 1500,
          windowLevel: view?.windowLevel ?? -600,
          showOverlay: true,
          selectedSegmentId: activeSegmentId,
          segmentAppearance: segmentSummaries.map(seg => ({
            segmentId: seg.segmentId,
            visible: segmentVisibility[seg.segmentId] ?? true,
            opacity: segmentOpacity[seg.segmentId] ?? 1,
          })),
        },
      })
      await refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)
      setActionBanner({
        kind: 'info',
        message: zh ? `已保存场景「${name}」` : `Saved scene "${name}"`,
      })
    } catch (error) {
      setHistoryErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSceneBusy(false)
    }
  }, [
    activeSegmentId,
    activeSegmentationRef,
    client,
    openStudy,
    readOnly,
    refreshCollaborationState,
    segmentOpacity,
    segmentSummaries,
    segmentVisibility,
    volumeStore,
    zh,
  ])

  const handleRestoreScene = useCallback(async (sceneItem: CoreSavedSceneItem) => {
    if (!openStudy) return
    setSceneBusy(true)
    setHistoryErrorMessage(null)
    try {
      const inspected = await client.inspectScene(openStudy.projectId, sceneItem.scene).catch(() => null)
      const target = inspected ?? sceneItem
      if (target.segmentationRef) {
        setActiveSegmentationRef(target.segmentationRef)
      }
      if (target.viewport.selectedSegmentId) {
        setActiveSegmentId(target.viewport.selectedSegmentId)
      }
      if (target.viewport.segmentAppearance.length > 0) {
        const nextVis: Record<string, boolean> = {}
        const nextOp: Record<string, number> = {}
        for (const item of target.viewport.segmentAppearance) {
          nextVis[item.segmentId] = item.visible
          nextOp[item.segmentId] = item.opacity
        }
        setSegmentVisibility(prev => ({ ...prev, ...nextVis }))
        setSegmentOpacity(prev => ({ ...prev, ...nextOp }))
      }
      viewOverrideNonceRef.current += 1
      setViewStateOverride({
        nonce: viewOverrideNonceRef.current,
        layout: target.viewport.layout === 'refine' ? 'single' : (target.viewport.show3DPanel ? '2x2' : '1+2'),
        singlePlane: target.viewport.activePlane,
        windowWidth: target.viewport.windowWidth,
        windowLevel: target.viewport.windowLevel,
        crosshairVoxel: target.viewport.crosshairVoxel,
      })
      setActionBanner({
        kind: 'info',
        message: zh ? `已恢复场景「${target.name}」视图状态` : `Restored scene "${target.name}"`,
      })
    } catch (error) {
      setHistoryErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSceneBusy(false)
    }
  }, [client, openStudy, zh])

  const handleRestoreRevision = useCallback(async (targetRevision: number) => {
    if (readOnly || !openStudy || !activeSegmentationRef) return
    const queue = mutationQueueRef.current
    if (!queue) return
    const projectId = openStudy.projectId
    const segId = activeSegmentationRef.id
    void queue.enqueue(async () => {
      setRestoreBusy(true)
      setHistoryErrorMessage(null)
      try {
        const baseRef = draftHeadRef.current ?? activeSegmentationRef
        const draft = await ensureOpenDraft(projectId, baseRef)
        const expectedHead = draftHeadRef.current ?? draft.head
        const res = await client.restoreSegmentationRevision({
          projectId,
          draftId: draft.draftId,
          expectedHead,
          restoreFrom: { id: segId, revision: targetRevision },
        })
        await syncAfterDraftMutation(projectId, draft.draftId, res.head, { prevHead: expectedHead })
        setActionBanner({
          kind: 'info',
          message: zh
            ? `已将分割历史版本 v${targetRevision} 恢复至草稿（${res.head.id}@${res.head.revision}）`
            : `Restored revision v${targetRevision} into draft (${res.head.id}@${res.head.revision})`,
        })
      } catch (error) {
        setHistoryErrorMessage(error instanceof Error ? error.message : String(error))
      } finally {
        setRestoreBusy(false)
      }
    })
  }, [activeSegmentationRef, client, ensureOpenDraft, openStudy, readOnly, syncAfterDraftMutation, zh])

  const queryLower = searchText.trim().toLowerCase()
  const filteredProjects = useMemo(
    () => (queryLower
      ? projects.filter(p => p.name.toLowerCase().includes(queryLower) || p.projectId.toLowerCase().includes(queryLower))
      : projects),
    [projects, queryLower],
  )
  const filteredLibraryVolumes = useMemo(
    () => (queryLower
      ? allLibraryVolumes.filter(({ project, artifact }) =>
          (artifact.name ?? artifact.id).toLowerCase().includes(queryLower)
          || project.name.toLowerCase().includes(queryLower))
      : allLibraryVolumes),
    [allLibraryVolumes, queryLower],
  )

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      data-agent-hidden="true"
      data-testid="ms-research-workbench-shell"
    >
      {/* Left Navigation & Project Explorer Sidebar */}
      <aside className="flex w-64 shrink-0 flex-col border-r bg-muted/15 text-xs">
        <div className="space-y-2 border-b p-2.5">
          <div className="relative">
            <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={zh ? '搜索项目与影像' : 'Search projects and volumes'}
              className="h-7 pl-7 text-xs"
              onChange={e => setSearchText(e.target.value)}
              placeholder={zh ? '搜索项目或影像…' : 'Search…'}
              value={searchText}
            />
          </div>
          <nav aria-label={zh ? '科研工作台导航' : 'Research workbench navigation'} className="flex flex-col gap-0.5">
            <Button
              className="h-7 justify-start gap-2 px-2 text-xs"
              data-testid="ms-nav-directory"
              onClick={() => { resetStudyTransientState(); setOpenStudy(null); setNavSection('directory') }}
              size="xs"
              type="button"
              variant={openStudy === null && navSection === 'directory' ? 'secondary' : 'ghost'}
            >
              <HomeIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '研究目录' : 'Directory'}</span>
            </Button>
            <Button
              className="h-7 justify-start gap-2 px-2 text-xs"
              data-testid="ms-nav-projects"
              onClick={() => { resetStudyTransientState(); setOpenStudy(null); setNavSection('projects') }}
              size="xs"
              type="button"
              variant={openStudy === null && navSection === 'projects' ? 'secondary' : 'ghost'}
            >
              <FolderIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '研究项目' : 'Projects'}</span>
              <Badge className="ml-auto h-4 px-1.5 text-[10px] tabular-nums" variant="secondary">
                {projects.length}
              </Badge>
            </Button>
            <Button
              className="h-7 justify-start gap-2 px-2 text-xs"
              data-testid="ms-nav-library"
              onClick={() => { resetStudyTransientState(); setOpenStudy(null); setNavSection('library') }}
              size="xs"
              type="button"
              variant={openStudy === null && navSection === 'library' ? 'secondary' : 'ghost'}
            >
              <LayersIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '影像库' : 'Library'}</span>
              <Badge className="ml-auto h-4 px-1.5 text-[10px] tabular-nums" variant="secondary">
                {allLibraryVolumes.length}
              </Badge>
            </Button>
          </nav>
        </div>

        {/* Active project artifact tree */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2.5">
          <div className="mb-2 flex items-center justify-between gap-1">
            <span className="truncate font-semibold text-foreground">
              {activeProject ? activeProject.name : (zh ? '未选择项目' : 'No project')}
            </span>
            <Button
              aria-label={zh ? '刷新目录' : 'Refresh'}
              onClick={() => void refreshWorkspace(selectedProjectId ?? undefined)}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <RefreshCwIcon aria-hidden="true" className="size-3" />
            </Button>
          </div>

          {!readOnly && activeProject ? (
            <div className="mb-3 flex flex-wrap gap-1">
              <Button
                className="flex-1"
                data-testid="ms-sidebar-import-btn"
                onClick={() => setImportDialogOpen(true)}
                size="xs"
                type="button"
                variant="outline"
              >
                <UploadIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '导入影像' : 'Import'}</span>
              </Button>
              <Button
                agentResponsibility
                data-testid="ms-sidebar-export-btn"
                disabled={!spatialSession.exportAllowed || exportingProjectId === activeProject.projectId}
                onClick={() => void handleExportProject(activeProject.projectId)}
                size="xs"
                title={spatialSession.exportAllowed
                  ? (zh ? '导出当前项目为 .msproj.tar 归档包' : 'Export .msproj.tar package')
                  : (zh ? '当前策略限制本机导出' : 'Local export restricted by policy')}
                type="button"
                variant="ghost"
              >
                <DownloadIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '导出' : 'Export'}</span>
              </Button>
            </div>
          ) : null}

          <div className="space-y-3">
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                {zh ? `三维体数据 (${activeVolumes.length})` : `Volumes (${activeVolumes.length})`}
              </div>
              {activeVolumes.length === 0 ? (
                <p className="rounded border border-dashed px-2 py-2 text-[11px] text-muted-foreground">
                  {zh ? '尚无体数据，可点击「导入影像」上传 DICOM 或 NIfTI。' : 'No volumes yet.'}
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  {activeVolumes.map(vol => {
                    const isOpen = openStudy?.projectId === selectedProjectId
                      && openStudy?.volumeRef.id === vol.pinnedRef.id
                    return (
                      <Button
                        className="h-auto justify-start gap-1.5 px-2 py-1.5 text-left text-xs"
                        data-testid={`ms-volume-item-${vol.id}`}
                        key={`${vol.id}@${vol.latestRevision}`}
                        onClick={() => selectedProjectId && handleOpenVolume(selectedProjectId, vol)}
                        size="xs"
                        type="button"
                        variant={isOpen ? 'secondary' : 'ghost'}
                      >
                        <BoxIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                        <span className="min-w-0 flex-1 truncate">{vol.name ?? vol.id}</span>
                      </Button>
                    )
                  })}
                </div>
              )}
            </div>

            <div>
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                {zh ? `分割标注 (${activeSegmentations.length})` : `Segmentations (${activeSegmentations.length})`}
              </div>
              {activeSegmentations.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  {zh ? '暂无分割修订' : 'No segmentations'}
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  {activeSegmentations.map(seg => {
                    const selected = activeSegmentationRef?.id === seg.pinnedRef.id
                      && activeSegmentationRef?.revision === seg.pinnedRef.revision
                    return (
                      <Button
                        className="h-auto justify-start gap-1.5 px-2 py-1 text-left text-xs"
                        key={`${seg.id}@${seg.latestRevision}`}
                        onClick={() => {
                          if (activeSegmentationRef?.id !== seg.pinnedRef.id) {
                            reconstructGenRef.current += 1
                            reconstructAbortRef.current?.abort()
                            setSurfaceQueue({})
                            setParsedSurfaces({})
                            setVolumeReport(null)
                            setActiveDiffReviewId(null)
                            setReviewDiff(null)
                          }
                          setActiveSegmentationRef(seg.pinnedRef)
                        }}
                        size="xs"
                        type="button"
                        variant={selected ? 'secondary' : 'ghost'}
                      >
                        <LayersIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
                        <span className="min-w-0 flex-1 truncate">{seg.name ?? seg.id}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">v{seg.latestRevision}</span>
                      </Button>
                    )
                  })}
                </div>
              )}
            </div>

            {activeMeshes.length > 0 ? (
              <div>
                <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                  {zh ? `3D 网格 (${activeMeshes.length})` : `3D Meshes (${activeMeshes.length})`}
                </div>
                <div className="flex flex-col gap-1">
                  {activeMeshes.map(mesh => (
                    <Button
                      className="h-auto justify-start gap-1.5 px-2 py-1 text-left text-xs"
                      data-testid={`ms-mesh-item-${mesh.id}`}
                      key={`${mesh.id}@${mesh.latestRevision}`}
                      onClick={() => {
                        const targetProjectId = openStudy?.projectId ?? selectedProjectId
                        if (!targetProjectId) return
                        if (!openStudy && activeVolumes[0]) {
                          handleOpenVolume(targetProjectId, activeVolumes[0])
                        }
                        setInspectorOpen(true)
                        setInspectorTab('geometry')
                        void loadExistingMeshArtifact(targetProjectId, mesh.pinnedRef)
                      }}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      <BoxIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                      <span className="min-w-0 flex-1 truncate">{mesh.name ?? mesh.id}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">v{mesh.latestRevision}</span>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            {activeRegistrations.length > 0 ? (
              <div>
                <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                  {zh ? `配准变换 (${activeRegistrations.length})` : `Registrations (${activeRegistrations.length})`}
                </div>
                <div className="flex flex-col gap-1">
                  {activeRegistrations.map(reg => (
                    <Button
                      className="h-auto justify-start gap-1.5 px-2 py-1 text-left text-xs"
                      data-testid={`ms-registration-item-${reg.id}`}
                      key={`${reg.id}@${reg.latestRevision}`}
                      onClick={() => { if (!readOnly) setRegistrationDialogOpen(true) }}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      <GitCompareArrowsIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                      <span className="min-w-0 flex-1 truncate">{reg.name ?? reg.id}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">v{reg.latestRevision}</span>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {/* Bottom quick actions */}
        {!readOnly ? (
          <div className="flex flex-col gap-1 border-t p-2">
            <Button
              className="w-full justify-start"
              data-testid="ms-new-project-btn"
              onClick={() => setCreateProjectOpen(true)}
              size="xs"
              type="button"
              variant="outline"
            >
              <FolderPlusIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '新建研究项目' : 'New Project'}</span>
            </Button>
            <Button
              className="w-full justify-start"
              data-testid="ms-import-archive-btn"
              onClick={() => setImportArchiveOpen(true)}
              size="xs"
              type="button"
              variant="ghost"
            >
              <PackagePlusIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '导入项目包 (.msproj.tar)' : 'Import .msproj.tar'}</span>
            </Button>
          </div>
        ) : null}
      </aside>

      {/* Main Content Area */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {actionBanner !== null ? (
          <div className="shrink-0 border-b px-3 py-2">
            <Alert variant={actionBanner.kind === 'error' ? 'destructive' : 'default'}>
              {actionBanner.kind === 'error' ? <AlertTriangleIcon aria-hidden="true" /> : null}
              <AlertDescription className="flex items-center justify-between gap-2 text-xs">
                <span>{actionBanner.message}</span>
                <Button onClick={() => setActionBanner(null)} size="xs" type="button" variant="ghost">
                  {zh ? '关闭' : 'Dismiss'}
                </Button>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        {openStudy !== null && volumeStore !== null ? (
          /* Active Study MPR + Right Inspector */
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  data-testid="ms-back-to-hub-btn"
                  onClick={() => { resetStudyTransientState(); setOpenStudy(null) }}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '返回目录' : 'Back'}</span>
                </Button>
                <span className="truncate font-medium text-foreground">{openStudy.title}</span>
                <Badge className="font-mono text-[10px]" variant="outline">
                  {openStudy.volumeRef.id}@{openStudy.volumeRef.revision}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5">
                {!readOnly ? (
                  <>
                    <Button
                      agentResponsibility
                      data-testid="ms-export-volume-nifti-btn"
                      disabled={!spatialSession.exportAllowed}
                      onClick={() => void handleExportVolumeNifti()}
                      size="xs"
                      title={spatialSession.exportAllowed
                        ? (zh ? '导出当前三维体数据为无损 NIfTI (.nii.gz)' : 'Export volume as lossless NIfTI')
                        : (zh ? '当前部署策略限制本机导出' : 'Local export restricted')}
                      type="button"
                      variant="ghost"
                    >
                      <DownloadIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '导出 NIfTI' : 'Export NIfTI'}</span>
                    </Button>
                    <Button
                      data-testid="ms-open-registration-btn"
                      onClick={() => setRegistrationDialogOpen(true)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <GitCompareArrowsIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '配准/重采样' : 'Register'}</span>
                    </Button>
                    <Button
                      onClick={() => setImportDialogOpen(true)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <UploadIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '导入掩膜/影像' : 'Import'}</span>
                    </Button>
                  </>
                ) : null}
                <Button
                  onClick={() => setInspectorOpen(v => !v)}
                  size="xs"
                  type="button"
                  variant={inspectorOpen ? 'secondary' : 'ghost'}
                >
                  <PanelRightIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '分析面板' : 'Inspector'}</span>
                </Button>
              </div>
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <NativeMprViewer
                activeSegmentId={activeSegmentId}
                commentPins={commentPins}
                crosshairOverride={crosshairOverride}
                locale={locale}
                measurements={measurements}
                onCommentPointPick={readOnly ? undefined : handleCommentPointPick}
                onCrosshairChange={setCurrentCrosshairVoxel}
                onDistanceMeasured={handleDistanceMeasured}
                onPolygonComplete={handlePolygonComplete}
                onSelectCommentPin={(commentId) => {
                  const found = comments.find(c => c.commentId === commentId)
                  if (found) {
                    handleJumpToComment(found)
                    setInspectorOpen(true)
                    setInspectorTab('review')
                  }
                }}
                onStrokeComplete={handleStrokeComplete}
                onViewStateChange={(state) => { latestViewStateRef.current = state }}
                readOnly={readOnly}
                reviewDiff={reviewDiff}
                segmentationRef={activeSegmentationRef}
                segments={segments}
                showSurface3d
                store={volumeStore}
                surfaceLayers={surfaceLayers}
                viewStateOverride={viewStateOverride}
              />

              {inspectorOpen ? (
                <aside className="flex w-76 shrink-0 flex-col border-l bg-card text-xs">
                  <Tabs
                    className="flex min-h-0 flex-1 flex-col gap-0"
                    onValueChange={(v) => {
                      if (v === 'segmentation' || v === 'geometry' || v === 'review' || v === 'history') {
                        setInspectorTab(v)
                      }
                    }}
                    value={inspectorTab}
                  >
                    <TabsList className="w-full shrink-0 rounded-none border-b">
                      <TabsTrigger className="text-xs" value="segmentation">{zh ? '分割' : 'Seg'}</TabsTrigger>
                      <TabsTrigger className="text-xs" value="geometry">{zh ? '3D/几何' : '3D'}</TabsTrigger>
                      <TabsTrigger className="text-xs" value="review">{zh ? '批注/审核' : 'Review'}</TabsTrigger>
                      <TabsTrigger className="text-xs" value="history">{zh ? '记录' : 'Runs'}</TabsTrigger>
                    </TabsList>
                    <TabsContent className="min-h-0 flex-1 overflow-y-auto p-3" value="segmentation">
                      <SegmentationPanel
                        activeDraft={activeDraft}
                        activeSegmentId={activeSegmentId}
                        activeSegmentationRef={activeSegmentationRef}
                        busyAction={segBusyAction}
                        canCreateBlank={volumeHasGrid}
                        componentsReport={componentsReport}
                        crosshairLps={currentCrosshairLps}
                        editCount={draftEditCount}
                        errorMessage={segErrorMessage}
                        exportAllowed={spatialSession.exportAllowed}
                        locale={locale}
                        onChangeSegmentOpacity={(segId, op) => setSegmentOpacity(prev => ({ ...prev, [segId]: op }))}
                        onCompactCheckpoint={handleCompactCheckpoint}
                        onCreateBlankSegmentation={label => void handleCreateBlankSegmentation(label)}
                        onExportSegDicom={() => void handleExportSegDicom()}
                        onExportSegNifti={() => void handleExportSegNifti()}
                        onJumpToLps={handleJumpToLps}
                        onOpenAiSheet={readOnly ? undefined : () => setAiDialogOpen(true)}
                        onOpenDraft={() => void handleOpenDraft()}
                        onRedo={handleRedo}
                        onRenameSegment={handleRenameSegment}
                        onRequestSubmitReview={() => setInspectorTab('review')}
                        onRunComponents={() => void handleRunComponents()}
                        onRunFilterIslands={handleRunFilterIslands}
                        onRunInterpolate={handleRunInterpolate}
                        onRunMorphology={handleRunMorphology}
                        onRunRegionGrow={handleRunRegionGrow}
                        onCancelP1Op={handleCancelP1Op}
                        onSelectSegment={setActiveSegmentId}
                        onToggleSegmentVisible={(segId) => {
                          const nextVisible = !(segmentVisibility[segId] ?? true)
                          const nextVisibility = { ...segmentVisibility, [segId]: nextVisible }
                          setSegmentVisibility(nextVisibility)
                          if (volumeStore && activeSegmentationRef) {
                            const visibleIds = segmentSummaries
                              .filter(seg => nextVisibility[seg.segmentId] ?? true)
                              .map(seg => seg.segmentId)
                            const prioritized = nextVisible
                              ? [segId, ...visibleIds.filter(id => id !== segId)]
                              : visibleIds
                            const targets = prioritized.slice(0, volumeStore.getMaxResidentMaskCount())
                            for (const id of targets) {
                              if (volumeStore.hasSegmentMask3D(activeSegmentationRef, id)) {
                                volumeStore.getSegmentMask3D(activeSegmentationRef, id)
                              }
                            }
                            for (const id of targets) {
                              if (!volumeStore.hasSegmentMask3D(activeSegmentationRef, id)) {
                                void volumeStore.hydrateSegmentMask(activeSegmentationRef, id)
                              }
                            }
                          }
                        }}
                        onUndo={handleUndo}
                        overlays={segments}
                        p1ProgressPct={p1ProgressPct}
                        p1StageText={p1StageText}
                        pendingEdits={pendingEdits}
                        readOnly={readOnly}
                        segments={segmentSummaries}
                      />
                    </TabsContent>
                    <TabsContent className="min-h-0 flex-1 overflow-y-auto p-3" value="geometry">
                      <GeometryPanel
                        activeSegmentationRef={activeSegmentationRef}
                        errorMessage={geomErrorMessage}
                        exportAllowed={spatialSession.exportAllowed}
                        intensityUnit={volumeStore.descriptor?.intensityUnit}
                        locale={locale}
                        measurements={measurements}
                        modality={volumeStore.descriptor?.modality}
                        onComputeSurfaceDistance={(a, b) => void handleComputeSurfaceDistance(a, b)}
                        onComputeVascularTerritory={(org, vessels) => void handleComputeVascularTerritory(org, vessels)}
                        onComputeVolume={() => void handleComputeVolume()}
                        onDeleteMeasurement={id => setMeasurements(prev => prev.filter(m => m.id !== id))}
                        onExportObj={entry => void handleExportObj(entry)}
                        onExportStl={entry => void handleExportStl(entry)}
                        onExportVtp={entry => void handleExportVtp(entry)}
                        onJumpToLps={handleJumpToLps}
                        onJumpToMeasurement={handleJumpToMeasurement}
                        onReconstructAll={handleReconstructAll}
                        onReconstructSegment={(segId, iter) => void handleReconstructSegment(segId, iter)}
                        onToggleSurfaceVisible={(segId) => {
                          setSurfaceQueue(prev => {
                            const cur = prev[segId]
                            if (!cur) return prev
                            return { ...prev, [segId]: { ...cur, visible: !cur.visible } }
                          })
                        }}
                        readOnly={readOnly}
                        segmentStats={segmentStats}
                        segments={segmentSummaries}
                        surfaceDistanceBusy={surfaceDistanceBusy}
                        surfaceDistanceReport={surfaceDistanceReport}
                        surfaceQueue={surfaceQueue}
                        territoryBusy={territoryBusy}
                        territoryReport={territoryReport}
                        volumeBusy={volumeBusy}
                        volumeReport={volumeReport}
                      />
                    </TabsContent>
                    <TabsContent className="min-h-0 flex-1 overflow-y-auto p-3" value="review">
                      <CommentsReviewPanel
                        activeDiffReviewId={activeDiffReviewId}
                        activeDraft={activeDraft}
                        busyAction={reviewBusyAction}
                        comments={comments}
                        errorMessage={reviewErrorMessage}
                        locale={locale}
                        onApproveReview={r => void handleApproveReview(r)}
                        onCancelSoloPolicyConfirm={() => setSoloPolicyConfirmReviewId(null)}
                        onClearPendingAnchor={() => setPendingAnchorLps(null)}
                        onConfirmSoloPolicyAndApprove={r => void handleConfirmSoloPolicyAndApprove(r)}
                        onCreateComment={msg => void handleCreateComment(msg)}
                        onJumpToComment={handleJumpToComment}
                        onLoadCommentReplies={id => void handleLoadCommentReplies(id)}
                        onRejectReview={(r, reason) => void handleRejectReview(r, reason)}
                        onReplyComment={(id, msg) => void handleReplyComment(id, msg)}
                        onResolveComment={(id, status) => void handleResolveComment(id, status)}
                        onSubmitReview={note => void handleSubmitReview(note)}
                        onToggleReviewDiff={r => void handleToggleReviewDiff(r)}
                        pendingAnchorLps={pendingAnchorLps}
                        readOnly={readOnly}
                        reviews={reviews}
                        soloPolicyConfirmReviewId={soloPolicyConfirmReviewId}
                      />
                    </TabsContent>
                    <TabsContent className="min-h-0 flex-1 overflow-y-auto p-3" value="history">
                      <ResearchHistoryPanel
                        activeReplay={activeReplay}
                        activeSegmentationLatestRevision={
                          activeSegmentations.find(a => a.id === activeSegmentationRef?.id)?.latestRevision
                            ?? activeSegmentationRef?.revision
                            ?? 0
                        }
                        activeSegmentationRef={activeSegmentationRef}
                        artifacts={activeArtifacts}
                        errorMessage={historyErrorMessage}
                        loading={runsLoading}
                        locale={locale}
                        onCloseReplay={() => setActiveReplay(null)}
                        onRefresh={() => openStudy && void refreshCollaborationState(openStudy.projectId, openStudy.volumeRef.id)}
                        onReplayRun={runId => void handleReplayRun(runId)}
                        onRestoreRevision={rev => void handleRestoreRevision(rev)}
                        onRestoreScene={scene => void handleRestoreScene(scene)}
                        onSaveScene={name => void handleSaveScene(name)}
                        readOnly={readOnly}
                        replayingRunId={replayingRunId}
                        restoreBusy={restoreBusy}
                        runs={runs}
                        sceneBusy={sceneBusy}
                        scenes={scenes}
                      />
                    </TabsContent>
                  </Tabs>
                </aside>
              ) : null}
            </div>
          </div>
        ) : (
          /* Directory / Projects / Library Hub View */
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {projectsQuery.isLoading ? (
              <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted-foreground">
                <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin" />
                <span>{zh ? '正在加载研究项目目录…' : 'Loading research projects…'}</span>
              </div>
            ) : projectsQuery.isError ? (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertDescription className="text-xs">
                  {projectsQuery.error instanceof Error ? projectsQuery.error.message : String(projectsQuery.error)}
                </AlertDescription>
              </Alert>
            ) : navSection === 'library' ? (
              <div className="mx-auto max-w-5xl space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">{zh ? '三维影像库' : '3D Volume Library'}</h2>
                    <p className="text-xs text-muted-foreground">
                      {zh ? '汇总当前工作空间全部项目中的 CT / NIfTI 体数据，点击即可进入原生三平面 MPR 阅片。' : 'All CT and NIfTI volumes across your projects.'}
                    </p>
                  </div>
                  {!readOnly && activeProject ? (
                    <Button onClick={() => setImportDialogOpen(true)} size="xs" type="button">
                      <UploadIcon aria-hidden="true" className="size-3.5" />
                      <span>{zh ? '导入影像' : 'Import Imaging'}</span>
                    </Button>
                  ) : null}
                </div>

                {filteredLibraryVolumes.length === 0 ? (
                  <Card>
                    <CardContent className="flex flex-col items-center gap-3 py-10 text-center text-xs text-muted-foreground">
                      <BoxIcon aria-hidden="true" className="size-8 text-muted-foreground/60" />
                      <p>{zh ? '影像库暂无体数据。请先创建项目并导入 DICOM 或 NIfTI 影像。' : 'No volumes found in library.'}</p>
                      {!readOnly ? (
                        <Button
                          onClick={() => (activeProject ? setImportDialogOpen(true) : setCreateProjectOpen(true))}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {activeProject ? (zh ? '导入影像' : 'Import Imaging') : (zh ? '新建项目' : 'New Project')}
                        </Button>
                      ) : null}
                    </CardContent>
                  </Card>
                ) : (
                  <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
                    {filteredLibraryVolumes.map(({ project, artifact }) => (
                      <Card key={`${project.projectId}:${artifact.id}`}>
                        <CardHeader className="pb-2">
                          <div className="flex items-start justify-between gap-2">
                            <CardTitle className="truncate text-sm">{artifact.name ?? artifact.id}</CardTitle>
                            <Badge variant="outline">
                              {typeof artifact.payload?.modality === 'string' ? artifact.payload.modality : '3D'}
                            </Badge>
                          </div>
                          <CardDescription className="truncate text-xs">
                            {zh ? `项目：${project.name}` : `Project: ${project.name}`}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="flex items-center justify-between gap-2 pt-0 text-xs">
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {artifact.pinnedRef.id}@{artifact.pinnedRef.revision}
                          </span>
                          <Button
                            data-testid={`ms-open-volume-btn-${artifact.id}`}
                            onClick={() => handleOpenVolume(project.projectId, artifact)}
                            size="xs"
                            type="button"
                          >
                            {zh ? '三维阅片' : 'Open MPR'}
                          </Button>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              /* Directory & Projects View */
              <div className="mx-auto max-w-5xl space-y-5">
                {navSection === 'directory' ? (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Card>
                      <CardHeader className="pb-1">
                        <CardDescription className="text-xs">{zh ? '研究项目' : 'Projects'}</CardDescription>
                        <CardTitle className="text-2xl tabular-nums">{projects.length}</CardTitle>
                      </CardHeader>
                    </Card>
                    <Card>
                      <CardHeader className="pb-1">
                        <CardDescription className="text-xs">{zh ? '三维体数据' : '3D Volumes'}</CardDescription>
                        <CardTitle className="text-2xl tabular-nums">{allLibraryVolumes.length}</CardTitle>
                      </CardHeader>
                    </Card>
                    <Card>
                      <CardHeader className="pb-1">
                        <CardDescription className="text-xs">{zh ? '分割标注修订' : 'Segmentations'}</CardDescription>
                        <CardTitle className="text-2xl tabular-nums">{totalSegmentationCount}</CardTitle>
                      </CardHeader>
                    </Card>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">
                      {navSection === 'directory'
                        ? (zh ? '三维影像研究目录' : '3D Research Directory')
                        : (zh ? '全部研究项目' : 'All Research Projects')}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      {zh
                        ? '支持多项目隔离管理、DICOM / NIfTI 体数据与掩膜导入、原生三平面 MPR 阅片与 .msproj.tar 离线归档交换。'
                        : 'Manage multi-project DICOM/NIfTI volumes, native 3D MPR viewing, and offline .msproj.tar packages.'}
                    </p>
                  </div>
                  {!readOnly ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        data-testid="ms-hub-new-project-btn"
                        onClick={() => setCreateProjectOpen(true)}
                        size="xs"
                        type="button"
                      >
                        <FolderPlusIcon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '新建项目' : 'New Project'}</span>
                      </Button>
                      {activeProject ? (
                        <Button
                          data-testid="ms-hub-import-btn"
                          onClick={() => setImportDialogOpen(true)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <UploadIcon aria-hidden="true" className="size-3.5" />
                          <span>{zh ? '导入影像' : 'Import Imaging'}</span>
                        </Button>
                      ) : null}
                      <Button
                        onClick={() => setImportArchiveOpen(true)}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        <PackagePlusIcon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '导入项目包' : 'Import Archive'}</span>
                      </Button>
                    </div>
                  ) : null}
                </div>

                {filteredProjects.length === 0 ? (
                  <Card>
                    <CardContent className="flex flex-col items-center gap-3 py-10 text-center text-xs text-muted-foreground">
                      <SparklesIcon aria-hidden="true" className="size-8 text-info/70" />
                      <p>{zh ? '当前尚无三维影像研究项目，点击下方按钮立即创建第一个项目。' : 'No research projects yet. Create your first project below.'}</p>
                      {!readOnly ? (
                        <Button onClick={() => setCreateProjectOpen(true)} size="xs" type="button">
                          <FolderPlusIcon aria-hidden="true" className="size-3.5" />
                          <span>{zh ? '新建研究项目' : 'Create Project'}</span>
                        </Button>
                      ) : null}
                    </CardContent>
                  </Card>
                ) : (
                  <div className="grid gap-3 md:grid-cols-2">
                    {filteredProjects.map(project => {
                      const arts = artifactsByProject.get(project.projectId) ?? []
                      const vols = arts.filter(a => a.kind === 'volume')
                      const segs = arts.filter(a => a.kind === 'segmentation')
                      const isSelected = selectedProjectId === project.projectId
                      return (
                        <Card
                          className={isSelected ? 'border-info/60' : undefined}
                          data-testid={`ms-project-card-${project.projectId}`}
                          key={project.projectId}
                        >
                          <CardHeader className="pb-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <CardTitle className="truncate text-sm">{project.name}</CardTitle>
                                <CardDescription className="font-mono text-[11px]">{project.projectId}</CardDescription>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <Badge variant="secondary">
                                  {zh ? `${vols.length} 体数据` : `${vols.length} vol`}
                                </Badge>
                                <Badge variant="outline">
                                  {zh ? `${segs.length} 分割` : `${segs.length} seg`}
                                </Badge>
                              </div>
                            </div>
                          </CardHeader>
                          <CardContent className="flex flex-wrap items-center gap-2 pt-0 text-xs">
                            <Button
                              onClick={() => {
                                setSelectedProjectId(project.projectId)
                                if (vols[0]) handleOpenVolume(project.projectId, vols[0])
                              }}
                              size="xs"
                              type="button"
                              variant={vols.length > 0 ? 'default' : 'outline'}
                            >
                              {vols.length > 0 ? (zh ? '打开三维阅片' : 'Open 3D MPR') : (zh ? '选中项目' : 'Select')}
                            </Button>
                            {!readOnly ? (
                              <>
                                <Button
                                  onClick={() => {
                                    setSelectedProjectId(project.projectId)
                                    setImportDialogOpen(true)
                                  }}
                                  size="xs"
                                  type="button"
                                  variant="outline"
                                >
                                  <UploadIcon aria-hidden="true" className="size-3" />
                                  <span>{zh ? '导入影像' : 'Import'}</span>
                                </Button>
                                <Button
                                  agentResponsibility
                                  disabled={!spatialSession.exportAllowed || exportingProjectId === project.projectId}
                                  onClick={() => void handleExportProject(project.projectId)}
                                  size="xs"
                                  type="button"
                                  variant="ghost"
                                >
                                  <DownloadIcon aria-hidden="true" className="size-3" />
                                  <span>
                                    {exportingProjectId === project.projectId
                                      ? (zh ? '导出中…' : 'Exporting…')
                                      : (zh ? '导出包' : 'Export')}
                                  </span>
                                </Button>
                              </>
                            ) : null}
                          </CardContent>
                        </Card>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Dialogs */}
      <CreateProjectDialog
        client={client}
        locale={locale}
        onCreated={(created) => {
          setSelectedProjectId(created.projectId)
          setActionBanner({
            kind: 'info',
            message: zh ? `已创建研究项目「${created.name}」` : `Created project "${created.name}"`,
          })
          void refreshWorkspace(created.projectId)
        }}
        onOpenChange={setCreateProjectOpen}
        open={createProjectOpen}
      />

      {activeProject ? (
        <ImportImagingDialog
          client={client}
          defaultReferenceVolume={openStudy?.volumeRef ?? activeVolumes[0]?.pinnedRef ?? null}
          locale={locale}
          onImported={({ volumeRef, segmentationRef }) => {
            void refreshWorkspace(activeProject.projectId)
            if (volumeRef) {
              const isDifferentVolume = !openStudy
                || openStudy.projectId !== activeProject.projectId
                || openStudy.volumeRef.id !== volumeRef.id
                || openStudy.volumeRef.revision !== volumeRef.revision
              if (isDifferentVolume) {
                resetStudyTransientState()
              }
              setOpenStudy({
                projectId: activeProject.projectId,
                volumeRef,
                title: volumeRef.id,
              })
            }
            if (segmentationRef) {
              setActiveSegmentationRef(segmentationRef)
            }
            setActionBanner({
              kind: 'info',
              message: zh ? '影像数据导入成功并已刷新项目目录。' : 'Imaging data imported successfully.',
            })
          }}
          onOpenChange={setImportDialogOpen}
          open={importDialogOpen}
          projectId={activeProject.projectId}
          volumeArtifacts={activeVolumes}
        />
      ) : null}

      {openStudy && !readOnly ? (
        <AiSegmentationDialog
          client={client}
          locale={locale}
          onCompleted={(segRef, summary) => {
            setActiveSegmentationRef(segRef)
            setActionBanner({ kind: 'info', message: summary })
            void refreshWorkspace(openStudy.projectId)
          }}
          onOpenChange={setAiDialogOpen}
          open={aiDialogOpen}
          projectId={openStudy.projectId}
          volumeRef={openStudy.volumeRef}
        />
      ) : null}

      {openStudy && !readOnly ? (
        <RegistrationDialog
          client={client}
          defaultFixedVolume={openStudy.volumeRef}
          locale={locale}
          onCompleted={(summary, derived) => {
            setActionBanner({ kind: 'info', message: summary })
            if (derived?.kind === 'segmentation') {
              setActiveSegmentationRef(derived.ref)
            }
            void refreshWorkspace(openStudy.projectId)
          }}
          onOpenChange={setRegistrationDialogOpen}
          open={registrationDialogOpen}
          projectId={openStudy.projectId}
          registrations={activeRegistrations}
          segmentations={activeSegmentations}
          volumes={activeVolumes}
        />
      ) : null}

      <ImportProjectArchiveDialog
        client={client}
        locale={locale}
        onImported={(importedProjectId) => {
          setSelectedProjectId(importedProjectId)
          resetStudyTransientState()
          setOpenStudy(null)
          setNavSection('projects')
          setActionBanner({
            kind: 'info',
            message: zh ? `已成功导入项目归档包（${importedProjectId}）` : `Imported project archive (${importedProjectId})`,
          })
          void refreshWorkspace(importedProjectId)
        }}
        onOpenChange={setImportArchiveOpen}
        open={importArchiveOpen}
      />
    </div>
  )
}
