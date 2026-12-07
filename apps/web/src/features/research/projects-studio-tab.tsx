import type { SessionContext } from '@clinmesh/contracts/his'
import type { EvidenceRecord, ResearchPaper } from '@clinmesh/contracts/research'
import {
  PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
  researchStudyDesignTypeSchema,
  type ResearchAppDraftHandoffResponse,
  type ResearchExperiment,
  type ResearchModelRegistryEntry,
  type ResearchOpenArtifactHandoffResponse,
  type ResearchProject,
  type ResearchStudyDesignType,
  type VerifierGateCheck,
} from '@clinmesh/contracts/research-studio'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Progress } from '@clinmesh/ui/components/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Separator } from '@clinmesh/ui/components/separator'
import { Switch } from '@clinmesh/ui/components/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ClipboardCheckIcon,
  Code2Icon,
  DatabaseIcon,
  FlaskConicalIcon,
  HeartPulseIcon,
  LockIcon,
  PackageCheckIcon,
  PlayIcon,
  PlusIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  StethoscopeIcon,
  Trash2Icon,
  XCircleIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  useSpaceNavigationStore,
  type ResearchStudySeed,
} from '../../shell/space-navigation-store.ts'
import { BundleInspectorDrawer } from './bundle-inspector-drawer.tsx'
import { ForestPlotSvg } from './forest-plot-svg.tsx'
import {
  checkResearchProjectFeasibility,
  createResearchExperiment,
  createResearchProject,
  deleteResearchProject,
  getResearchExperimentBundle,
  getResearchProjectDetail,
  handoffResearchAppDraft,
  handoffResearchOpenArtifact,
  listResearchProjects,
  listStudioAvailableDatasets,
  verifyAndBundleResearchExperiment,
} from './research-studio-api.ts'
import {
  formatProjectStatusLabel,
  formatVerdictLabel,
  type ResearchLocale,
} from './types.ts'

const STUDY_DESIGN_LABELS: Readonly<Record<ResearchStudyDesignType, { readonly zh: string; readonly en: string }>> = {
  'cross-sectional-survey': { zh: '横断面复杂抽样调查', en: 'Cross-Sectional Survey' },
  'retrospective-cohort': { zh: '回顾性队列研究', en: 'Retrospective Cohort' },
  'diagnostic-accuracy': { zh: '诊断试验准确性研究', en: 'Diagnostic Accuracy' },
  'prediction-model': { zh: '临床预测模型研究', en: 'Prediction Model' },
  'meta-analysis': { zh: '系统评价与 Meta 分析', en: 'Meta-Analysis' },
  exploratory: { zh: '探索性数据分析', en: 'Exploratory Study' },
}

const GATE_LABELS: Readonly<Record<VerifierGateCheck['code'], { readonly zh: string; readonly en: string }>> = {
  JOIN_ROW_INFLATION: { zh: 'Join 行数膨胀检测', en: 'Join Row Inflation' },
  UNIT_AND_CODE_CONSISTENCY: { zh: '单位与编码一致性', en: 'Unit & Code Consistency' },
  AVAILABLE_AT_FUTURE_LEAK: { zh: 'availableAt 未来信息防泄漏', en: 'Future-Time Leak Check' },
  PATIENT_SPLIT_LEAKAGE: { zh: '患者级划分隔离校验', en: 'Patient Split Leakage' },
  NHANES_SURVEY_WEIGHT_REQUIRED: { zh: 'NHANES 复杂抽样权重校验', en: 'NHANES Survey Weights' },
  DATA_USAGE_POLICY_COMPLIANCE: { zh: 'Data Usage Policy 策略合规', en: 'Data Usage Policy' },
  OBSERVED_RESEARCH_DATA_NATURE: { zh: '观测数据真实性 (Data Nature)', en: 'Observed Data Nature' },
  FIXED_SNAPSHOT_REPRODUCIBILITY_HASH: { zh: '固定快照复跑哈希一致', en: 'Snapshot Reproducibility Hash' },
}

function gateStatusBadgeVariant(status: 'pass' | 'warn' | 'fail'): 'success' | 'warning' | 'destructive' {
  if (status === 'pass') return 'success'
  if (status === 'warn') return 'warning'
  return 'destructive'
}

function formatNatureBadge(nature: string, zh: boolean): string {
  if (nature === 'observed') return zh ? '真实脱敏观测数据' : 'Observed'
  if (nature === 'simulated') return zh ? '教学模拟数据' : 'Simulated'
  if (nature === 'mixed') return zh ? '混合数据' : 'Mixed'
  return nature
}

function formatGateStatusLabel(status: 'pass' | 'warn' | 'fail', zh: boolean): string {
  if (status === 'pass') return zh ? '通过' : 'Pass'
  if (status === 'warn') return zh ? '提示' : 'Warn'
  return zh ? '未通过' : 'Failed'
}

export interface ProjectsStudioTabProps {
  readonly locale: ResearchLocale
  readonly session: SessionContext
  readonly advancedMode?: boolean | undefined
  readonly savedPapers: readonly ResearchPaper[]
  readonly evidenceRecords: readonly EvidenceRecord[]
  readonly initialProjectId?: string | null | undefined
  readonly onConsumeProjectId?: (() => void) | undefined
  readonly initialSeed?: ResearchStudySeed | null | undefined
  readonly onConsumeSeed?: (() => void) | undefined
  readonly onNavigate?: ((path: string) => void) | undefined
}

export function ProjectsStudioTab({
  locale,
  session,
  advancedMode = false,
  savedPapers,
  evidenceRecords,
  initialProjectId = null,
  onConsumeProjectId,
  initialSeed = null,
  onConsumeSeed,
  onNavigate,
}: ProjectsStudioTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId
  const setPendingDataStudioTarget = useSpaceNavigationStore(state => state.setPendingDataStudioTarget)
  const reportSpaceView = useSpaceNavigationStore(state => state.reportSpaceView)

  // Selected project, composer mode & experiment
  const [selectedProjectId, setSelectedProjectId] = useState<string>('')
  const [composerOpen, setComposerOpen] = useState(false)
  const [selectedExperimentId, setSelectedExperimentId] = useState<string>('')
  const [actionError, setActionError] = useState<string | null>(null)

  // Clean Study Protocol Composer defaults (clinician-friendly out of the box)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [researchQuestion, setResearchQuestion] = useState('')
  const [studyDesign, setStudyDesign] = useState<ResearchStudyDesignType>('retrospective-cohort')
  const [assetId, setAssetId] = useState('specialty_diabetes_cohort')
  const [assetVersion, setAssetVersion] = useState('1.0.0')
  const [exposureVariable, setExposureVariable] = useState('hba1c_pct')
  const [outcomeVariable, setOutcomeVariable] = useState('egfr')
  const [covariatesInput, setCovariatesInput] = useState('age, sex, sbp_mmhg')
  const [surveyRequired, setSurveyRequired] = useState(false)
  const [weightColumn, setWeightColumn] = useState('WTMEC2YR')
  const [strataColumn, setStrataColumn] = useState('SDMVSTRA')
  const [psuColumn, setPsuColumn] = useState('SDMVPSU')

  // New experiment composer
  const [expTitle, setExpTitle] = useState('')
  const [expScript, setExpScript] = useState(PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT)
  const [runLayer2Review, setRunLayer2Review] = useState(true)

  // Bundle drawer state (server archive owned by TanStack Query via inspectedExperimentId)
  const [inspectedExperimentId, setInspectedExperimentId] = useState<string | null>(null)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  const [appDraftHandoff, setAppDraftHandoff] = useState<ResearchAppDraftHandoffResponse | null>(null)
  const [openArtifactHandoff, setOpenArtifactHandoff] = useState<ResearchOpenArtifactHandoffResponse | null>(null)

  const projectsQuery = useQuery({
    queryKey: ['research-studio-projects', workspaceId],
    queryFn: ({ signal }) => listResearchProjects(signal),
  })

  const availableDatasetsQuery = useQuery({
    queryKey: ['research-studio-datasets', workspaceId],
    queryFn: ({ signal }) => listStudioAvailableDatasets(signal),
    retry: false,
  })
  const availableDatasets = availableDatasetsQuery.data?.datasets ?? []

  // Pick up cross-space handoff seed from /data or Article Reader
  useEffect(() => {
    if (!initialSeed) return
    setComposerOpen(true)
    if (initialSeed.articleTitle) {
      setTitle(zh ? `循证专题：${initialSeed.articleTitle.slice(0, 42)}` : `Study: ${initialSeed.articleTitle.slice(0, 48)}`)
      setResearchQuestion(
        initialSeed.articleSummary
          ? `${initialSeed.articleTitle} — ${initialSeed.articleSummary.slice(0, 180)}`
          : initialSeed.articleTitle,
      )
    } else if (initialSeed.datasetTitle) {
      setTitle(zh ? `基于 ${initialSeed.datasetTitle} 的临床队列研究` : `Clinical Cohort Study on ${initialSeed.datasetTitle}`)
    }
    if (initialSeed.assetId) {
      setAssetId(initialSeed.assetId)
      setSurveyRequired(initialSeed.assetId.toLowerCase().includes('nhanes'))
    } else if (initialSeed.datasetKey) {
      setAssetId(initialSeed.datasetKey)
      setSurveyRequired(initialSeed.datasetKey.toLowerCase().includes('nhanes'))
    }
    if (initialSeed.assetVersion) {
      setAssetVersion(initialSeed.assetVersion)
    }
    onConsumeSeed?.()
  }, [initialSeed, onConsumeSeed, zh])

  const projects = projectsQuery.data?.projects ?? []

  useEffect(() => {
    if (!initialProjectId) return
    if (projects.some(p => p.id === initialProjectId)) {
      setSelectedProjectId(initialProjectId)
      setComposerOpen(false)
      onConsumeProjectId?.()
    } else if (!projectsQuery.isLoading) {
      setSelectedProjectId(initialProjectId)
      onConsumeProjectId?.()
    }
  }, [initialProjectId, onConsumeProjectId, projects, projectsQuery.isLoading])

  useEffect(() => {
    if (projects.length === 0) {
      setSelectedProjectId('')
      return
    }
    if (!projects.some(p => p.id === selectedProjectId)) {
      setSelectedProjectId(projects[0]!.id)
    }
  }, [projects, selectedProjectId])

  useEffect(() => {
    reportSpaceView('research', {
      entities: {
        projectId: selectedProjectId || null,
      },
    })
  }, [reportSpaceView, selectedProjectId])

  const projectDetailQuery = useQuery({
    queryKey: ['research-studio-project-detail', workspaceId, selectedProjectId],
    enabled: selectedProjectId.length > 0,
    queryFn: ({ signal }) => getResearchProjectDetail(selectedProjectId, signal),
  })

  const detail = projectDetailQuery.data
  const selectedProject: ResearchProject | undefined = detail?.project
  const experiments: readonly ResearchExperiment[] = detail?.experiments ?? []
  const models: readonly ResearchModelRegistryEntry[] = detail?.models ?? []
  const feasibilityReport = selectedProject?.feasibility ?? null

  const bundleQuery = useQuery({
    queryKey: ['research-studio-bundle', workspaceId, inspectedExperimentId],
    enabled: inspectedExperimentId !== null,
    queryFn: ({ signal }) => getResearchExperimentBundle(inspectedExperimentId!, signal),
  })

  useEffect(() => {
    if (experiments.length === 0) {
      setSelectedExperimentId('')
      return
    }
    if (!experiments.some(e => e.id === selectedExperimentId)) {
      setSelectedExperimentId(experiments[0]!.id)
    }
  }, [experiments, selectedExperimentId])

  const selectedExperiment = experiments.find(e => e.id === selectedExperimentId) ?? experiments[0]

  const createProjectMutation = useMutation({
    mutationFn: () => {
      const covariates = covariatesInput
        .split(/[,;，]/)
        .map(s => s.trim())
        .filter(Boolean)
      return createResearchProject({
        title: title.trim(),
        description: description.trim(),
        protocol: {
          title: title.trim(),
          researchQuestion: researchQuestion.trim() || title.trim(),
          studyDesign,
          dataMode: 'observed-only',
          datasetRefs: [
            {
              assetId: assetId.trim(),
              version: assetVersion.trim() || '1.0.0',
              alias: 'primary_cohort',
              role: 'primary',
            },
          ],
          exposureVariable: exposureVariable.trim(),
          outcomeVariable: outcomeVariable.trim(),
          covariates,
          patientIdColumn: surveyRequired ? 'SEQN' : 'patient_id',
          ...(surveyRequired
            ? {
                surveyDesign: {
                  weightColumn: weightColumn.trim() || 'WTMEC2YR',
                  strataColumn: strataColumn.trim() || 'SDMVSTRA',
                  psuColumn: psuColumn.trim() || 'SDMVPSU',
                  required: true,
                },
              }
            : {}),
          linkedPaperIds: savedPapers.slice(0, 3).map(p => p.id),
          linkedEvidenceIds: evidenceRecords.slice(0, 3).map(e => e.id),
        },
      })
    },
    onSuccess: (created) => {
      setActionError(null)
      setSelectedProjectId(created.id)
      setComposerOpen(false)
      setTitle('')
      setDescription('')
      setResearchQuestion('')
      void queryClient.invalidateQueries({ queryKey: ['research-studio-projects', workspaceId] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err))
    },
  })

  const deleteProjectMutation = useMutation({
    mutationFn: (projectId: string) => deleteResearchProject(projectId),
    onSuccess: (_deleted, projectId) => {
      setActionError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-studio-projects', workspaceId] })
      queryClient.removeQueries({ queryKey: ['research-studio-project-detail', workspaceId, projectId] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err))
    },
  })

  const feasibilityMutation = useMutation({
    mutationFn: (projectId: string) => checkResearchProjectFeasibility(projectId, {}),
    onSuccess: (_report, projectId) => {
      setActionError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-studio-projects', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['research-studio-project-detail', workspaceId, projectId] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err))
    },
  })

  const createExperimentMutation = useMutation({
    mutationFn: (variables: {
      readonly projectId: string
      readonly title: string
      readonly analysisScript: string
    }) =>
      createResearchExperiment(variables.projectId, {
        title: variables.title,
        analysisScript: variables.analysisScript,
      }),
    onSuccess: (created, variables) => {
      setActionError(null)
      setExpTitle('')
      setSelectedExperimentId(created.id)
      void queryClient.invalidateQueries({
        queryKey: ['research-studio-project-detail', workspaceId, variables.projectId],
      })
      void queryClient.invalidateQueries({ queryKey: ['research-studio-projects', workspaceId] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err))
    },
  })

  const verifyAndBundleMutation = useMutation({
    mutationFn: (variables: {
      readonly projectId: string
      readonly experimentId: string
      readonly runLayer2Review: boolean
    }) =>
      verifyAndBundleResearchExperiment(variables.experimentId, {
        executeLocalPython: true,
        runLayer2Review: variables.runLayer2Review,
        publishBundle: true,
      }),
    onSuccess: (_result, variables) => {
      setActionError(null)
      void queryClient.invalidateQueries({
        queryKey: ['research-studio-project-detail', workspaceId, variables.projectId],
      })
      void queryClient.invalidateQueries({ queryKey: ['research-studio-projects', workspaceId] })
      void queryClient.invalidateQueries({
        queryKey: ['research-studio-bundle', workspaceId, variables.experimentId],
      })
    },
    onError: (err, variables) => {
      setActionError(err instanceof Error ? err.message : String(err))
      void queryClient.invalidateQueries({
        queryKey: ['research-studio-project-detail', workspaceId, variables.projectId],
      })
    },
  })

  const appDraftHandoffMutation = useMutation({
    mutationFn: (experimentId: string) => handoffResearchAppDraft(experimentId),
    onSuccess: (handoff) => {
      setHandoffError(null)
      setAppDraftHandoff(handoff)
    },
    onError: (err) => {
      setHandoffError(err instanceof Error ? err.message : String(err))
    },
  })

  const openArtifactHandoffMutation = useMutation({
    mutationFn: (experimentId: string) => handoffResearchOpenArtifact(experimentId),
    onSuccess: (handoff) => {
      setHandoffError(null)
      setOpenArtifactHandoff(handoff)
    },
    onError: (err) => {
      setHandoffError(err instanceof Error ? err.message : String(err))
    },
  })

  const handleLoadPlaybookCTemplate = () => {
    setComposerOpen(true)
    setTitle(zh ? 'Playbook C: NHANES 糖尿病与肾功能加权研究' : 'Playbook C: NHANES Diabetes & CKD Survey-Weighted Study')
    setDescription(
      zh
        ? '基于 CDC NHANES 真实观测队列评估糖尿病（HbA1c >= 6.5%）与慢性肾脏病（eGFR < 60）的复杂抽样加权患病率差异。'
        : 'Survey-weighted analysis of diabetes (HbA1c >= 6.5%) and CKD (eGFR < 60) prevalence using NHANES WTMEC2YR/SDMVSTRA/SDMVPSU.',
    )
    setResearchQuestion(
      zh
        ? '纳入 NHANES 复杂抽样权重（WTMEC2YR）、分层（SDMVSTRA）与 PSU（SDMVPSU）后，糖尿病成人与非糖尿病成人的加权 CKD 患病率差值是多少？'
        : 'What is the survey-weighted difference in CKD prevalence between adults with and without diabetes in NHANES?',
    )
    setStudyDesign('cross-sectional-survey')
    setAssetId('nhanes-diabetes-ckd-2021-2023')
    setAssetVersion('1.0.0')
    setExposureVariable('LBXGH')
    setOutcomeVariable('eGFR')
    setCovariatesInput('LBXSCR, RIDAGEYR, RIAGENDR')
    setSurveyRequired(true)
    setWeightColumn('WTMEC2YR')
    setStrataColumn('SDMVSTRA')
    setPsuColumn('SDMVPSU')
    setExpScript(PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT)
  }

  const handleLoadDiabetesCohortTemplate = () => {
    setComposerOpen(true)
    setTitle(zh ? '本院专病代谢队列：糖化血红蛋白控制与肾功能进展关联' : 'Diabetes Cohort: HbA1c Control & Renal Function')
    setDescription(
      zh
        ? '依托本院脱敏专病糖尿病随访队列（specialty_diabetes_cohort），分析 HbA1c 分层与 eGFR 下降及尿微量白蛋白的临床关联。'
        : 'Retrospective analysis of HbA1c control strata and eGFR progression in the local diabetes specialty cohort.',
    )
    setResearchQuestion(
      zh
        ? '在 2 型糖尿病门诊随访患者中，糖化血红蛋白（HbA1c ≥ 7.5%）与肾小球滤过率（eGFR）下降是否存在显著独立关联？'
        : 'Is elevated HbA1c (>=7.5%) independently associated with reduced eGFR in outpatient T2DM patients?',
    )
    setStudyDesign('retrospective-cohort')
    setAssetId('specialty_diabetes_cohort')
    setAssetVersion('1.0.0')
    setExposureVariable('hba1c_pct')
    setOutcomeVariable('egfr')
    setCovariatesInput('age, sex, sbp_mmhg, bmi')
    setSurveyRequired(false)
  }

  const handleLoadCardioRiskTemplate = () => {
    setComposerOpen(true)
    setTitle(zh ? '心肾代谢多因素风险分层与血压达标回顾性研究' : 'Cardiorenal Metabolic Risk & Blood Pressure Control')
    setDescription(
      zh
        ? '基于脱敏慢病随访数据评估收缩压（SBP）达标与糖脂代谢联合风险分层特征。'
        : 'Evaluate systolic blood pressure control and cardiometabolic risk clustering.',
    )
    setResearchQuestion(
      zh
        ? '在合并高血压与糖代谢异常的随访人群中，收缩压 ≥ 140 mmHg 对早期肾脏标志物（eGFR / UACR）的影响程度如何？'
        : 'How does SBP >= 140 mmHg impact early renal biomarkers in cardiometabolic patients?',
    )
    setStudyDesign('prediction-model')
    setAssetId('specialty_diabetes_cohort')
    setAssetVersion('1.0.0')
    setExposureVariable('sbp_mmhg')
    setOutcomeVariable('egfr')
    setCovariatesInput('age, hba1c_pct, bmi')
    setSurveyRequired(false)
  }

  const handleOpenBundleDrawer = (experimentId: string) => {
    setAppDraftHandoff(null)
    setOpenArtifactHandoff(null)
    setHandoffError(null)
    setInspectedExperimentId(experimentId)
  }

  const studyDesignItems = useMemo(
    () =>
      researchStudyDesignTypeSchema.options.map(option => ({
        value: option,
        label: zh ? STUDY_DESIGN_LABELS[option].zh : STUDY_DESIGN_LABELS[option].en,
      })),
    [zh],
  )

  const datasetSelectItems = useMemo(
    () =>
      availableDatasets.map((ds) => {
        const targetId = ds.assetId ?? ds.datasetKey
        const natureLabel = ds.nature === 'observed'
          ? (zh ? '真实观测' : 'Observed')
          : (zh ? '教学模拟' : 'Simulated')
        const rowSuffix = ds.rowCountEstimate !== undefined ? ` · ${ds.rowCountEstimate.toLocaleString()} 行` : ''
        return {
          value: targetId,
          label: `${ds.title} (${natureLabel}${rowSuffix})`,
        }
      }),
    [availableDatasets, zh],
  )

  const matchedDatasetValue = useMemo(() => {
    const found = availableDatasets.find(ds => (ds.assetId ?? ds.datasetKey) === assetId || ds.datasetKey === assetId)
    return found ? (found.assetId ?? found.datasetKey) : null
  }, [availableDatasets, assetId])

  const showComposer = composerOpen || projects.length === 0 || !selectedProject

  const drawerOpen = inspectedExperimentId !== null
  const bundleArchive = inspectedExperimentId !== null ? (bundleQuery.data ?? null) : null
  const bundleErrorMessage =
    handoffError
    ?? (bundleQuery.error instanceof Error
      ? bundleQuery.error.message
      : bundleQuery.error
        ? String(bundleQuery.error)
        : null)
  const activeAppDraftHandoff =
    appDraftHandoff !== null && appDraftHandoff.sourceExperimentId === inspectedExperimentId
      ? appDraftHandoff
      : null
  const activeOpenArtifactHandoff =
    openArtifactHandoff !== null && openArtifactHandoff.sourceExperimentId === inspectedExperimentId
      ? openArtifactHandoff
      : null

  const maxSubgroupEstimate = selectedExperiment?.outputs?.subgroups.reduce(
    (max, row) => Math.max(max, row.estimate),
    0,
  ) ?? 0

  return (
    <div className="flex flex-col gap-4 pb-8" data-testid="research-projects-studio-tab">
      {/* Quiet Single-Line Firewall Notice */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 px-3.5 py-2 text-xs text-muted-foreground"
        data-testid="studio-clinical-firewall-banner"
      >
        <div className="flex items-center gap-2">
          <ShieldAlertIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
          <span>
            <strong className="font-medium text-foreground">
              {zh ? '临床研究隔离域：' : 'Research Isolation: '}
            </strong>
            {advancedMode
              ? (zh
                  ? 'Study Protocol、两层 Independent Verifier 与不可变 Research Bundle 均归属 exploratory-research-only，严禁写入临床诊疗规则。'
                  : 'Study Protocols, Two-Layer Verifier reports, and Research Bundles remain strictly in exploratory-research-only scope.')
              : (zh
                  ? '所有课题方案、数据质控报告与可复现成果包均独立保存在科研空间，不会影响真实临床诊疗规则。'
                  : 'Study protocols, QC reports, and reproducible bundles stay strictly inside the research workspace.')}
          </span>
        </div>
      </div>

      {actionError ? (
        <Alert data-testid="studio-action-error-alert" variant="destructive">
          <XCircleIcon aria-hidden="true" />
          <AlertTitle>{zh ? '操作受阻或校验未通过' : 'Action Blocked or Verification Failed'}</AlertTitle>
          <AlertDescription className="text-xs">{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {/* Clean Master-Detail Clinical Study Workspace */}
      <div className="grid gap-5 lg:grid-cols-[300px_minmax(0,1fr)] lg:items-start">
        {/* Left Clean Project Directory (NO giant form squeezed in here!) */}
        <aside className="flex flex-col gap-3">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
              <div>
                <CardTitle className="text-sm">
                  {zh ? `我的临床课题 (${projects.length})` : `Clinical Studies (${projects.length})`}
                </CardTitle>
                <CardDescription className="text-[11px]">
                  {zh ? '选择课题查看 4 步研究进度' : 'Pick a study to inspect workflow'}
                </CardDescription>
              </div>
              <Button
                data-testid="open-study-composer-btn"
                onClick={() => setComposerOpen(true)}
                size="xs"
                type="button"
                variant={showComposer ? 'secondary' : 'default'}
              >
                <PlusIcon aria-hidden="true" className="mr-1 size-3.5" />
                {zh ? '新建' : 'New'}
              </Button>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 pt-0">
              {projects.length === 0 ? (
                <div className="space-y-2.5 rounded-lg border border-dashed border-border bg-muted/20 p-3.5 text-xs text-muted-foreground">
                  <div className="font-medium text-foreground">
                    {zh ? '4 步完成可复现临床研究' : '4-Step Reproducible Study Flow'}
                  </div>
                  <ol className="list-decimal space-y-1 pl-4 leading-relaxed">
                    <li>{zh ? '在右侧选定临床研究模板或自定义方案' : 'Pick a template or define PICO protocol'}</li>
                    <li>{zh ? '自动执行数据可行性与合规策略核验' : 'Run dataset feasibility & policy check'}</li>
                    <li>{zh ? '运行统计分析与 8 项防泄漏质控门禁' : 'Run analysis & 8 deterministic QC gates'}</li>
                    <li>{zh ? '打包不可变复现成果与亚组森林图' : 'Export immutable bundle & forest plot'}</li>
                  </ol>
                </div>
              ) : (
                projects.map((proj) => {
                  const isSelected = !showComposer && proj.id === selectedProjectId
                  return (
                    <div
                      className={`flex flex-col gap-2 rounded-lg border p-3 transition-colors ${
                        isSelected ? 'border-info bg-accent/25' : 'border-border bg-card hover:border-info/40'
                      }`}
                      data-testid={`project-card-${proj.id}`}
                      key={proj.id}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <Button
                          className="h-auto flex-1 justify-start p-0 text-left font-medium whitespace-normal"
                          data-testid={`select-project-btn-${proj.id}`}
                          onClick={() => {
                            setSelectedProjectId(proj.id)
                            setComposerOpen(false)
                          }}
                          type="button"
                          variant="ghost"
                        >
                          <span className="line-clamp-2 text-sm leading-snug text-foreground">{proj.title}</span>
                        </Button>
                        <Button
                          aria-label={zh ? `删除科研项目 ${proj.title}` : `Delete ${proj.title}`}
                          data-agent-confirm=""
                          data-testid={`delete-project-btn-${proj.id}`}
                          onClick={() => deleteProjectMutation.mutate(proj.id)}
                          size="icon"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2Icon aria-hidden="true" className="size-3.5 text-destructive" />
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <Badge variant={proj.status === 'verified' ? 'success' : proj.status === 'feasible' ? 'info' : 'secondary'}>
                          {formatProjectStatusLabel(proj.status, zh)}
                        </Badge>
                        <Badge variant="outline">
                          {zh ? STUDY_DESIGN_LABELS[proj.studyDesign].zh : STUDY_DESIGN_LABELS[proj.studyDesign].en}
                        </Badge>
                        <span className="text-muted-foreground tabular-nums">
                          {zh ? `${proj.experimentCount} 轮分析` : `${proj.experimentCount} runs`}
                        </span>
                      </div>
                    </div>
                  )
                })
              )}
            </CardContent>
          </Card>
        </aside>

        {/* Right Spacious Primary Workspace: Either Guided Study Composer OR 4-Step Study Workbench */}
        <section className="flex min-w-0 flex-col gap-4">
          {showComposer ? (
            <Card data-testid="study-composer-card">
              <CardHeader className="border-b pb-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <CardTitle className="font-serif text-lg font-semibold">
                      {zh ? '发起新的临床研究课题' : 'Start a New Clinical Study'}
                    </CardTitle>
                    <CardDescription className="mt-1 text-xs">
                      {zh
                        ? '先选择下方推荐临床模板一键填充，或直接指定本院脱敏队列与暴露/结局变量立项。'
                        : 'Choose a starter clinical study template below or configure your own cohort and variables.'}
                    </CardDescription>
                  </div>
                  {projects.length > 0 && selectedProject ? (
                    <Button onClick={() => setComposerOpen(false)} size="xs" type="button" variant="ghost">
                      <ArrowLeftIcon aria-hidden="true" className="mr-1 size-3.5" />
                      {zh ? '返回当前课题' : 'Back to Study'}
                    </Button>
                  ) : null}
                </div>
              </CardHeader>

              <CardContent className="space-y-6 pt-5">
                {/* 3 Clean Visual Quick-Start Clinical Study Templates */}
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-foreground">
                    {zh ? '① 推荐示范研究模板（点击一键填表）' : '1. Starter Study Templates'}
                  </div>
                  <div className="grid gap-3 md:grid-cols-3">
                    <Button
                      className="h-auto flex-col items-start gap-1.5 rounded-lg border border-info/35 bg-accent/20 p-3.5 text-left whitespace-normal hover:bg-accent/40"
                      data-testid="load-playbook-c-template-btn"
                      onClick={handleLoadPlaybookCTemplate}
                      type="button"
                      variant="ghost"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <SparklesIcon aria-hidden="true" className="size-4 text-info" />
                        <Badge variant="secondary">{zh ? '完整闭环示范' : 'Playbook C'}</Badge>
                      </div>
                      <div className="text-xs font-semibold text-foreground">
                        {zh ? 'NHANES 糖尿病与 CKD 加权队列' : 'NHANES Diabetes & CKD Weighted'}
                      </div>
                      <p className="text-[11px] leading-relaxed font-normal text-muted-foreground">
                        {zh ? '含复杂抽样权重与 8 项防泄漏门禁的完整可复现示范研究。' : 'Survey-weighted diabetes & CKD study with full 8-gate verifier.'}
                      </p>
                    </Button>

                    <Button
                      className="h-auto flex-col items-start gap-1.5 rounded-lg border border-border bg-card p-3.5 text-left whitespace-normal hover:border-info/40 hover:bg-muted/30"
                      onClick={handleLoadDiabetesCohortTemplate}
                      type="button"
                      variant="ghost"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <StethoscopeIcon aria-hidden="true" className="size-4 text-info" />
                        <Badge variant="outline">{zh ? '本院 180 例队列' : 'Local Cohort'}</Badge>
                      </div>
                      <div className="text-xs font-semibold text-foreground">
                        {zh ? '专病糖尿病血糖与肾功能关联' : 'Local T2DM HbA1c & eGFR Study'}
                      </div>
                      <p className="text-[11px] leading-relaxed font-normal text-muted-foreground">
                        {zh ? '直接连接本院专病代谢随访队列，探索 HbA1c 分层与 eGFR。' : 'Uses local specialty_diabetes_cohort for HbA1c & eGFR.'}
                      </p>
                    </Button>

                    <Button
                      className="h-auto flex-col items-start gap-1.5 rounded-lg border border-border bg-card p-3.5 text-left whitespace-normal hover:border-info/40 hover:bg-muted/30"
                      onClick={handleLoadCardioRiskTemplate}
                      type="button"
                      variant="ghost"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <HeartPulseIcon aria-hidden="true" className="size-4 text-info" />
                        <Badge variant="outline">{zh ? '风险分层' : 'Risk Model'}</Badge>
                      </div>
                      <div className="text-xs font-semibold text-foreground">
                        {zh ? '心肾代谢血压达标预测研究' : 'Cardiorenal BP Risk Stratification'}
                      </div>
                      <p className="text-[11px] leading-relaxed font-normal text-muted-foreground">
                        {zh ? '评估收缩压控制水平与糖脂代谢多因素对早期肾损伤的影响。' : 'Assess systolic BP control and early renal injury risk.'}
                      </p>
                    </Button>
                  </div>
                </div>

                <Separator />

                {/* Clean 2-Column Spacious Study Protocol Form */}
                <div className="space-y-4">
                  <div className="text-xs font-semibold text-foreground">
                    {zh ? '② 研究方案与核心变量设定' : '2. Study Protocol & Key Variables'}
                  </div>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="studio-project-title">
                        {zh ? '课题名称（必填）' : 'Study Title (Required)'}
                      </Label>
                      <Input
                        data-testid="studio-project-title-input"
                        id="studio-project-title"
                        onChange={e => setTitle(e.currentTarget.value)}
                        placeholder={zh ? '如：2 型糖尿病门诊人群血糖控制与肾功能进展队列研究' : 'Study title'}
                        value={title}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="studio-study-design">
                        {zh ? '研究设计类型' : 'Study Design'}
                      </Label>
                      <Select
                        items={studyDesignItems}
                        onValueChange={(value) => {
                          const parsed = researchStudyDesignTypeSchema.safeParse(value)
                          if (parsed.success) setStudyDesign(parsed.data)
                        }}
                        value={studyDesign}
                      >
                        <SelectTrigger className="w-full" data-testid="studio-study-design-select" id="studio-study-design">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {studyDesignItems.map(option => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="studio-research-question">
                      {zh ? '临床研究问题（PICO / 研究假设）' : 'Clinical Research Question (PICO)'}
                    </Label>
                    <Textarea
                      data-testid="studio-research-question-input"
                      id="studio-research-question"
                      onChange={e => setResearchQuestion(e.currentTarget.value)}
                      placeholder={zh ? '一句话明确目标人群、暴露因素、结局指标与预期临床意义…' : 'State target population, exposure, outcome, and clinical question…'}
                      rows={2}
                      value={researchQuestion}
                    />
                  </div>

                  {/* Full-width Dataset Picker + Identifier */}
                  <div className="grid gap-4 md:grid-cols-2">
                    {availableDatasets.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor="studio-dataset-picker">
                            {zh ? '选择分析数据集' : 'Select Cohort Dataset'}
                          </Label>
                          {onNavigate ? (
                            <Button
                              className="h-auto px-1.5 py-0.5 text-[11px]"
                              onClick={() => {
                                setPendingDataStudioTarget({
                                  datasetKey: assetId.trim() || availableDatasets[0]!.datasetKey,
                                  tab: 'overview',
                                })
                                onNavigate('/data')
                              }}
                              size="xs"
                              type="button"
                              variant="ghost"
                            >
                              <DatabaseIcon aria-hidden="true" className="mr-1 size-3" />
                              <span>{zh ? '去数据工作台查看' : 'Data Studio'}</span>
                              <ArrowUpRightIcon aria-hidden="true" className="ml-0.5 size-3" />
                            </Button>
                          ) : null}
                        </div>
                        <Select
                          items={datasetSelectItems}
                          onValueChange={(value) => {
                            if (!value) return
                            const picked = availableDatasets.find(ds => (ds.assetId ?? ds.datasetKey) === value || ds.datasetKey === value)
                            setAssetId(picked?.assetId ?? value)
                            setAssetVersion(picked?.version ?? '1.0.0')
                            setSurveyRequired((picked?.assetId ?? value).toLowerCase().includes('nhanes'))
                          }}
                          value={matchedDatasetValue}
                        >
                          <SelectTrigger className="w-full" data-testid="studio-dataset-picker" id="studio-dataset-picker">
                            <SelectValue placeholder={zh ? '从本院数据工作台选择队列或自定义标识…' : 'Pick a dataset from Data Studio…'} />
                          </SelectTrigger>
                          <SelectContent>
                            {datasetSelectItems.map(item => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}

                    <div className="grid grid-cols-3 gap-2">
                      <div className="col-span-2 space-y-1.5">
                        <Label htmlFor="studio-asset-id">
                          {zh ? '数据集标识 (Asset ID)' : 'Dataset Asset ID'}
                        </Label>
                        <Input
                          data-testid="studio-asset-id-input"
                          id="studio-asset-id"
                          onChange={e => setAssetId(e.currentTarget.value)}
                          value={assetId}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="studio-asset-version">
                          {zh ? '版本' : 'Version'}
                        </Label>
                        <Input
                          id="studio-asset-version"
                          onChange={e => setAssetVersion(e.currentTarget.value)}
                          value={assetVersion}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Clean 3-Column Variable Definitions */}
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="studio-exposure-var">{zh ? '暴露变量 (Exposure)' : 'Exposure Variable'}</Label>
                      <Input
                        id="studio-exposure-var"
                        onChange={e => setExposureVariable(e.currentTarget.value)}
                        placeholder="hba1c_pct / LBXGH"
                        value={exposureVariable}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="studio-outcome-var">{zh ? '结局变量 (Outcome)' : 'Outcome Variable'}</Label>
                      <Input
                        id="studio-outcome-var"
                        onChange={e => setOutcomeVariable(e.currentTarget.value)}
                        placeholder="egfr / eGFR"
                        value={outcomeVariable}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="studio-covariates">{zh ? '校正协变量（逗号分隔）' : 'Covariates'}</Label>
                      <Input
                        id="studio-covariates"
                        onChange={e => setCovariatesInput(e.currentTarget.value)}
                        placeholder="age, sex, sbp_mmhg"
                        value={covariatesInput}
                      />
                    </div>
                  </div>

                  {/* Survey Weights Toggle — Quiet & Collapsed Unless Needed (NHANES) */}
                  <div className="rounded-lg border border-border bg-muted/20 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="text-xs font-medium text-foreground">
                          {zh ? '启用复杂抽样权重校验（NHANES 调查专用）' : 'Require Survey Design Weights (NHANES)'}
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          {zh
                            ? '仅横断面抽样调查需要开启；启用后第 1 层质控门禁将强制核验权重、分层与 PSU 列。'
                            : 'Only needed for complex survey studies; enforces weight, strata, and PSU columns.'}
                        </p>
                      </div>
                      <Switch
                        aria-label={zh ? '强制复杂抽样权重设计' : 'Require survey design'}
                        checked={surveyRequired}
                        onCheckedChange={setSurveyRequired}
                      />
                    </div>

                    {surveyRequired ? (
                      <div className="mt-3 grid gap-2.5 border-t border-border/70 pt-3 sm:grid-cols-3">
                        <div className="space-y-1">
                          <Label className="text-[11px]" htmlFor="survey-weight">{zh ? '权重列' : 'Weight Column'}</Label>
                          <Input
                            aria-label={zh ? '权重列' : 'Weight column'}
                            id="survey-weight"
                            onChange={e => setWeightColumn(e.currentTarget.value)}
                            placeholder="WTMEC2YR"
                            value={weightColumn}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-[11px]" htmlFor="survey-strata">{zh ? '分层列' : 'Strata Column'}</Label>
                          <Input
                            aria-label={zh ? '分层列' : 'Strata column'}
                            id="survey-strata"
                            onChange={e => setStrataColumn(e.currentTarget.value)}
                            placeholder="SDMVSTRA"
                            value={strataColumn}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-[11px]" htmlFor="survey-psu">{zh ? 'PSU 列' : 'PSU Column'}</Label>
                          <Input
                            aria-label={zh ? 'PSU 列' : 'PSU column'}
                            id="survey-psu"
                            onChange={e => setPsuColumn(e.currentTarget.value)}
                            placeholder="SDMVPSU"
                            value={psuColumn}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                  <p className="text-xs text-muted-foreground">
                    {zh
                      ? `自动关联当前文献库与证据卡（${savedPapers.length} 篇文献 · ${evidenceRecords.length} 条 PICO）`
                      : `Auto-links workspace literature (${savedPapers.length}) & PICO evidence (${evidenceRecords.length})`}
                  </p>
                  <Button
                    data-testid="create-research-project-btn"
                    disabled={
                      createProjectMutation.isPending
                      || title.trim().length === 0
                      || assetId.trim().length === 0
                      || exposureVariable.trim().length === 0
                      || outcomeVariable.trim().length === 0
                    }
                    onClick={() => createProjectMutation.mutate()}
                    size="sm"
                    type="button"
                  >
                    <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    <span>{createProjectMutation.isPending ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建临床研究课题' : 'Create Study Project')}</span>
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : (
            /* 4-Step Clinical Study Workbench for Selected Project */
            <>
              {/* 4-Step Clinical Study Progress Stepper */}
              {(() => {
                const step1Done = true
                const step2Done = Boolean(feasibilityReport?.feasible)
                const step3Done = Boolean(selectedExperiment?.verification?.layer1Passed)
                const step4Done = Boolean(selectedExperiment?.bundleAssetId)
                const steps = [
                  { id: '1', label: zh ? '① 研究方案' : '1. Protocol', done: step1Done },
                  { id: '2', label: zh ? '② 数据可行性' : '2. Feasibility', done: step2Done },
                  { id: '3', label: zh ? '③ 统计与双层质控' : '3. Stats & QC', done: step3Done },
                  { id: '4', label: zh ? '④ 不可变复现包' : '4. Bundle', done: step4Done },
                ]
                return (
                  <div
                    className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-card p-3 sm:grid-cols-4"
                    data-testid="study-lifecycle-stepper"
                  >
                    {steps.map(step => (
                      <div
                        className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs ${
                          step.done
                            ? 'border-success/40 bg-success/10 font-medium text-foreground'
                            : 'border-border bg-muted/20 text-muted-foreground'
                        }`}
                        key={step.id}
                      >
                        {step.done ? (
                          <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                        ) : (
                          <span className="size-2 shrink-0 rounded-full bg-border" />
                        )}
                        <span className="truncate">{step.label}</span>
                      </div>
                    ))}
                  </div>
                )
              })()}

              {/* Step 1 & 2: Protocol Summary & Feasibility Check */}
              <Card data-testid="selected-project-feasibility-card">
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <CardTitle className="font-serif text-lg font-semibold">{selectedProject.title}</CardTitle>
                      <CardDescription className="mt-1 text-xs leading-relaxed">
                        {selectedProject.protocol.researchQuestion}
                      </CardDescription>
                    </div>
                    <Button
                      data-testid="run-feasibility-btn"
                      disabled={feasibilityMutation.isPending}
                      onClick={() => feasibilityMutation.mutate(selectedProject.id)}
                      size="sm"
                      type="button"
                      variant={feasibilityReport?.feasible ? 'outline' : 'default'}
                    >
                      <ClipboardCheckIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                      <span>{feasibilityMutation.isPending ? (zh ? '核验中…' : 'Checking…') : (zh ? '执行可行性分析' : 'Run Feasibility Check')}</span>
                    </Button>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge variant="outline">
                      {zh ? '暴露：' : 'Exposure: '}{selectedProject.protocol.exposureVariable}
                    </Badge>
                    <Badge variant="outline">
                      {zh ? '结局：' : 'Outcome: '}{selectedProject.protocol.outcomeVariable}
                    </Badge>
                    {selectedProject.protocol.covariates.length > 0 ? (
                      <Badge variant="secondary">
                        {zh ? '协变量：' : 'Covariates: '}{selectedProject.protocol.covariates.join(', ')}
                      </Badge>
                    ) : null}
                    {selectedProject.protocol.surveyDesign?.required ? (
                      <Badge variant="info">
                        {zh ? '抽样权重：' : 'Survey: '}
                        {selectedProject.protocol.surveyDesign.weightColumn ?? 'WTMEC2YR'} /
                        {selectedProject.protocol.surveyDesign.strataColumn ?? 'SDMVSTRA'} /
                        {selectedProject.protocol.surveyDesign.psuColumn ?? 'SDMVPSU'}
                      </Badge>
                    ) : null}
                  </div>

                  {feasibilityReport ? (
                    <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/20 p-3.5" data-testid="feasibility-report-panel">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Badge variant={feasibilityReport.feasible ? 'success' : 'destructive'}>
                            {feasibilityReport.feasible
                              ? (zh ? '可行性通过' : 'Feasible')
                              : (zh ? '存在阻断项' : 'Blocked')}
                          </Badge>
                          <Badge variant={feasibilityReport.policyAllowed ? 'success' : 'destructive'}>
                            {feasibilityReport.policyAllowed
                              ? (zh ? 'Policy Gateway 放行' : 'Policy Allowed')
                              : (zh ? 'Policy Guard 拦截' : 'Policy Blocked')}
                          </Badge>
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {feasibilityReport.checkedAt}
                        </span>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        {feasibilityReport.checks.map((check, idx) => (
                          <div className="flex items-start justify-between gap-2 text-xs" key={`${check.code}-${idx}`}>
                            <span className="text-foreground">{check.message}</span>
                            <Badge variant={gateStatusBadgeVariant(check.status)}>
                              {formatGateStatusLabel(check.status, zh)}
                            </Badge>
                          </div>
                        ))}
                      </div>

                      {feasibilityReport.datasetSummaries.length > 0 ? (
                        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                          {feasibilityReport.datasetSummaries.map(ds => (
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]" key={`${ds.assetId}@${ds.version}`}>
                              <span className="font-mono font-medium">{ds.assetId}@{ds.version}</span>
                              <Badge variant={ds.nature === 'observed' ? 'success' : 'warning'}>
                                {formatNatureBadge(ds.nature, zh)}
                              </Badge>
                              {advancedMode ? (
                                <Badge variant="outline">{ds.classification}</Badge>
                              ) : null}
                              {ds.rowCount !== null ? (
                                <span className="tabular-nums text-muted-foreground">n={ds.rowCount.toLocaleString()}</span>
                              ) : null}
                              <span className="text-muted-foreground">
                                {zh ? '命中变量：' : 'Matched: '}{ds.matchedVariables.join(', ') || '—'}
                              </span>
                              {ds.missingVariables.length > 0 ? (
                                <span className="text-destructive">
                                  {zh ? '缺失：' : 'Missing: '}{ds.missingVariables.join(', ')}
                                </span>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              {/* Step 3 & 4: Statistical Analysis, Two-Layer Independent Verifier & Forest Plot */}
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <FlaskConicalIcon aria-hidden="true" className="size-4 text-info" />
                    <span>{zh ? '统计分析与双层独立质控复核' : 'Statistical Analysis & Independent QC'}</span>
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {zh
                      ? '第 1 层自动运行 8 项确定性防泄漏与统计硬门禁；第 2 层以物理隔离只读视角进行方法学审稿，永不覆盖第 1 层阻断项。'
                      : 'Layer 1 runs 8 deterministic hard gates; Layer 2 performs isolated read-only methodology review.'}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3.5">
                  {/* New Experiment Bar */}
                  <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/20 p-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label={zh ? '实验标题' : 'Experiment title'}
                        className="flex-1"
                        data-testid="new-experiment-title-input"
                        onChange={e => setExpTitle(e.currentTarget.value)}
                        placeholder={zh ? '输入本轮分析标题（如：NHANES 2021-2023 加权主分析）' : 'New analysis run title'}
                        value={expTitle}
                      />
                      <Button
                        data-testid="create-experiment-btn"
                        disabled={createExperimentMutation.isPending || expScript.trim().length === 0}
                        onClick={() =>
                          createExperimentMutation.mutate({
                            projectId: selectedProject.id,
                            title: expTitle.trim() || `Experiment · ${selectedProject.title}`,
                            analysisScript: expScript,
                          })}
                        size="sm"
                        type="button"
                      >
                        <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                        <span>{zh ? '登记分析实验' : 'Create Experiment'}</span>
                      </Button>
                    </div>
                    <details className="rounded-md border border-border/70 bg-card px-3 py-2" open={advancedMode}>
                      <summary className="flex cursor-pointer items-center justify-between text-xs font-medium text-muted-foreground select-none">
                        <span className="inline-flex items-center gap-1.5">
                          <Code2Icon aria-hidden="true" className="size-3.5" />
                          <span>
                            {advancedMode
                              ? (zh ? '统计分析脚本 (analysis.py · 可编辑)' : 'Analysis Script (analysis.py · Editable)')
                              : (zh ? '已预置可复现统计脚本（点击展开查看或自定义 analysis.py）' : 'Standard analysis.py ready (click to view/edit)')}
                          </span>
                        </span>
                        <span className="font-mono text-[10px]">Python</span>
                      </summary>
                      <div className="mt-2">
                        <Textarea
                          aria-label={zh ? '分析脚本 analysis.py' : 'Analysis script analysis.py'}
                          className="font-mono text-xs"
                          data-testid="new-experiment-script-textarea"
                          onChange={e => setExpScript(e.currentTarget.value)}
                          rows={advancedMode ? 8 : 5}
                          value={expScript}
                        />
                      </div>
                    </details>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">
                        {zh ? '校验时附带独立方法学审稿（隔离只读视角）' : 'Include isolated read-only methodology review'}
                      </span>
                      <Switch
                        aria-label={zh ? '启用 Layer 2 审稿' : 'Enable Layer 2 review'}
                        checked={runLayer2Review}
                        onCheckedChange={setRunLayer2Review}
                      />
                    </div>
                  </div>

                  {/* Experiments Selector & Selected Experiment Panel */}
                  {experiments.length > 0 ? (
                    <div className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {experiments.map(exp => (
                          <Button
                            data-testid={`select-experiment-btn-${exp.id}`}
                            key={exp.id}
                            onClick={() => setSelectedExperimentId(exp.id)}
                            size="xs"
                            type="button"
                            variant={selectedExperiment?.id === exp.id ? 'default' : 'outline'}
                          >
                            <span>#{exp.experimentNumber} {exp.title}</span>
                          </Button>
                        ))}
                      </div>

                      {selectedExperiment ? (
                        <div className="flex flex-col gap-3.5 rounded-lg border border-border p-4" data-testid="selected-experiment-panel">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold">
                                #{selectedExperiment.experimentNumber} · {selectedExperiment.title}
                              </span>
                              <Badge
                                variant={
                                  selectedExperiment.status === 'bundled' || selectedExperiment.status === 'verified'
                                    ? 'success'
                                    : selectedExperiment.status === 'failed-verification'
                                      ? 'destructive'
                                      : 'secondary'
                                }
                              >
                                {formatProjectStatusLabel(selectedExperiment.status, zh)}
                              </Badge>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                data-agent-confirm=""
                                data-testid={`verify-and-bundle-btn-${selectedExperiment.id}`}
                                disabled={
                                  verifyAndBundleMutation.isPending
                                  || selectedExperiment.status === 'bundled'
                                }
                                onClick={() =>
                                  verifyAndBundleMutation.mutate({
                                    projectId: selectedProject.id,
                                    experimentId: selectedExperiment.id,
                                    runLayer2Review,
                                  })}
                                size="sm"
                                type="button"
                              >
                                <PlayIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                                <span>{zh ? '运行双层校验并发布复现包' : 'Verify & Publish Bundle'}</span>
                              </Button>
                              {selectedExperiment.bundleAssetId ? (
                                <Button
                                  data-testid={`open-bundle-drawer-btn-${selectedExperiment.id}`}
                                  onClick={() => handleOpenBundleDrawer(selectedExperiment.id)}
                                  size="sm"
                                  type="button"
                                  variant="outline"
                                >
                                  <PackageCheckIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                                  <span>{zh ? '查看复现包抽屉' : 'Inspect Bundle'}</span>
                                </Button>
                              ) : null}
                            </div>
                          </div>

                          {/* Layer 1 Deterministic Hard Gates */}
                          {selectedExperiment.verification ? (
                            <div className="flex flex-col gap-3" data-testid="verifier-report-section">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge
                                  data-testid="verifier-layer1-status-badge"
                                  variant={selectedExperiment.verification.layer1Passed ? 'success' : 'destructive'}
                                >
                                  {selectedExperiment.verification.layer1Passed ? (
                                    <CheckCircle2Icon aria-hidden="true" className="size-3" />
                                  ) : (
                                    <XCircleIcon aria-hidden="true" className="size-3" />
                                  )}
                                  <span>
                                    {selectedExperiment.verification.layer1Passed
                                      ? (zh ? 'Layer 1 硬门禁全部通过' : 'Layer 1 Passed')
                                      : (zh ? 'Layer 1 硬门禁阻断发布' : 'Layer 1 Blocked')}
                                  </span>
                                </Badge>
                                {advancedMode && selectedExperiment.reproducibilityHash ? (
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    repro:{selectedExperiment.reproducibilityHash.slice(0, 14)}
                                  </span>
                                ) : null}
                              </div>

                              <div className="grid gap-2 sm:grid-cols-2" data-testid="verifier-layer1-gates-grid">
                                {selectedExperiment.verification.layer1Checks.map(check => (
                                  <div
                                    className="flex flex-col gap-1 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
                                    data-testid={`verifier-gate-${check.code}`}
                                    key={check.code}
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="font-medium">
                                        {zh ? GATE_LABELS[check.code].zh : GATE_LABELS[check.code].en}
                                      </span>
                                      <Badge variant={gateStatusBadgeVariant(check.status)}>
                                        {formatGateStatusLabel(check.status, zh)}
                                      </Badge>
                                    </div>
                                    <p className="text-[11px] text-muted-foreground">{check.message}</p>
                                    {advancedMode ? (
                                      <span className="font-mono text-[10px] text-muted-foreground/80">{check.code}</span>
                                    ) : null}
                                  </div>
                                ))}
                              </div>

                              {/* Layer 2 Isolated Read-Only Reviewer */}
                              {selectedExperiment.verification.layer2Review ? (
                                <div
                                  className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3.5 text-xs"
                                  data-testid="verifier-layer2-review-card"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 font-medium">
                                      <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-info" />
                                      <span>{zh ? '独立方法学审稿意见' : 'Independent Methodology Review'}</span>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge variant="outline">
                                        <LockIcon aria-hidden="true" className="size-3" />
                                        <span>{zh ? '零共享对话 · 物理只读' : 'Isolated · Read-Only'}</span>
                                      </Badge>
                                      <Badge
                                        variant={
                                          selectedExperiment.verification.layer2Review.verdict === 'pass'
                                            ? 'success'
                                            : selectedExperiment.verification.layer2Review.verdict === 'pass-with-limitations'
                                              ? 'warning'
                                              : 'destructive'
                                        }
                                      >
                                        {formatVerdictLabel(selectedExperiment.verification.layer2Review.verdict, zh)}
                                      </Badge>
                                    </div>
                                  </div>

                                  {selectedExperiment.verification.layer2Review.methodologyLimitations.length > 0 ? (
                                    <div>
                                      <div className="font-medium text-foreground">{zh ? '方法学局限：' : 'Limitations:'}</div>
                                      <ul className="mt-0.5 list-disc pl-4 text-muted-foreground">
                                        {selectedExperiment.verification.layer2Review.methodologyLimitations.map((item, i) => (
                                          <li key={i}>{item}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  ) : null}

                                  {selectedExperiment.verification.layer2Review.counterexamples.length > 0 ? (
                                    <div>
                                      <div className="font-medium text-foreground">{zh ? '潜在反例：' : 'Counterexamples:'}</div>
                                      <ul className="mt-0.5 list-disc pl-4 text-muted-foreground">
                                        {selectedExperiment.verification.layer2Review.counterexamples.map((item, i) => (
                                          <li key={i}>{item}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  ) : null}

                                  {selectedExperiment.verification.layer2Review.recommendations.length > 0 ? (
                                    <div>
                                      <div className="font-medium text-foreground">{zh ? '改进建议：' : 'Recommendations:'}</div>
                                      <ul className="mt-0.5 list-disc pl-4 text-muted-foreground">
                                        {selectedExperiment.verification.layer2Review.recommendations.map((item, i) => (
                                          <li key={i}>{item}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ) : null}

                          {/* Interactive Results Summary (KPI Cards + Forest Plot + Subgroup Table) */}
                          {selectedExperiment.outputs ? (
                            <div className="flex flex-col gap-3 border-t border-border pt-3.5" data-testid="experiment-results-summary">
                              <div className="text-xs font-semibold text-foreground">
                                {zh ? '统计结果与亚组森林图对比' : 'Statistical Metrics & Subgroup Forest Plot'}
                              </div>
                              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                                {selectedExperiment.outputs.metrics.map(metric => (
                                  <div className="rounded-md border border-border bg-muted/20 p-3" key={metric.key}>
                                    <div className="flex items-center justify-between gap-1">
                                      <span className="truncate text-[11px] text-muted-foreground">{metric.label}</span>
                                      {metric.weighted ? (
                                        <Badge variant="info">{zh ? '加权' : 'Weighted'}</Badge>
                                      ) : null}
                                    </div>
                                    <div className="mt-1 text-base font-semibold text-foreground tabular-nums">
                                      {metric.value === null ? '—' : String(metric.value)}
                                      {metric.unit ? (
                                        <span className="ml-1 text-[11px] font-normal text-muted-foreground">
                                          {metric.unit}
                                        </span>
                                      ) : null}
                                    </div>
                                    {metric.ciLower !== undefined && metric.ciUpper !== undefined ? (
                                      <div className="mt-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                                        95% CI [{metric.ciLower}, {metric.ciUpper}]
                                      </div>
                                    ) : null}
                                  </div>
                                ))}
                              </div>

                              {selectedExperiment.outputs.subgroups.length > 0 ? (
                                <>
                                  <ForestPlotSvg
                                    locale={locale}
                                    mode={selectedExperiment.outputs.subgroups.every(row => !row.unit || row.unit === 'HR' || row.unit === 'OR' || row.unit === 'RR') && selectedExperiment.outputs.subgroups.every(row => row.estimate > 0 && row.estimate < 10) ? 'ratio' : 'rate'}
                                    rows={selectedExperiment.outputs.subgroups.map(row => ({
                                      label: row.group,
                                      sampleSize: row.n,
                                      estimate: row.estimate,
                                      ciLower: row.ciLower,
                                      ciUpper: row.ciUpper,
                                      unit: row.unit,
                                      note: row.weightedN !== undefined ? `${zh ? '加权' : 'Weighted'} ${row.weightedN.toLocaleString()}` : undefined,
                                    }))}
                                    subtitle={zh ? '各分层亚组点估计与 95% 置信区间分布图' : 'Subgroup point estimates and 95% confidence intervals'}
                                    title={zh ? '亚组效应对比森林图' : 'Subgroup Effect Forest Plot'}
                                  />

                                  {advancedMode ? (
                                    <div className="flex flex-col gap-2">
                                      {selectedExperiment.outputs.subgroups.map((row) => {
                                        const pct = maxSubgroupEstimate > 0
                                          ? Math.min(100, Math.round((row.estimate / maxSubgroupEstimate) * 100))
                                          : 0
                                        return (
                                          <div className="flex flex-col gap-1" key={row.group}>
                                            <div className="flex items-center justify-between text-xs">
                                              <span className="font-mono">{row.group}</span>
                                              <span className="font-medium tabular-nums">
                                                {row.estimate}{row.unit ?? ''} (n={row.n})
                                              </span>
                                            </div>
                                            <Progress aria-label={row.group} value={pct} />
                                          </div>
                                        )
                                      })}
                                    </div>
                                  ) : null}

                                  <Table>
                                    <TableHeader>
                                      <TableRow>
                                        <TableHead>{zh ? '分层亚组' : 'Subgroup'}</TableHead>
                                        <TableHead className="text-right">n</TableHead>
                                        <TableHead className="text-right">{zh ? '加权人群' : 'Weighted N'}</TableHead>
                                        <TableHead className="text-right">{zh ? '估计值' : 'Estimate'}</TableHead>
                                        <TableHead className="text-right">95% CI</TableHead>
                                      </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                      {selectedExperiment.outputs.subgroups.map(row => (
                                        <TableRow key={row.group}>
                                          <TableCell className="font-mono text-xs">{row.group}</TableCell>
                                          <TableCell className="text-right tabular-nums">{row.n}</TableCell>
                                          <TableCell className="text-right tabular-nums">
                                            {row.weightedN !== undefined ? row.weightedN.toLocaleString() : '—'}
                                          </TableCell>
                                          <TableCell className="text-right font-medium tabular-nums">
                                            {row.estimate}{row.unit ?? ''}
                                          </TableCell>
                                          <TableCell className="text-right font-mono text-xs tabular-nums">
                                            {row.ciLower !== undefined && row.ciUpper !== undefined
                                              ? `[${row.ciLower}, ${row.ciUpper}]`
                                              : '—'}
                                          </TableCell>
                                        </TableRow>
                                      ))}
                                    </TableBody>
                                  </Table>
                                </>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              {/* Experimental Research Model Registry */}
              {models.length > 0 ? (
                <Card data-testid="research-model-registry-card">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">
                      {zh ? `研究模型登记清单 (${models.length})` : `Experimental Model Registry (${models.length})`}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2">
                    {models.map(model => (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border p-2.5 text-xs" key={model.id}>
                        <div>
                          <span className="font-medium">{model.modelName}@{model.version}</span>
                          <span className="ml-2 text-muted-foreground">{model.manifest.framework} · {model.manifest.modelType}</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={model.status === 'experimental' ? 'warning' : 'secondary'}>
                            {model.status}
                          </Badge>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {model.artifactSha256.slice(0, 12)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </CardContent>
                </Card>
              ) : null}
            </>
          )}
        </section>
      </div>

      <BundleInspectorDrawer
        appDraftHandoff={activeAppDraftHandoff}
        archive={bundleArchive}
        errorMessage={bundleErrorMessage}
        handingOffAppDraft={appDraftHandoffMutation.isPending}
        handingOffOpenArtifact={openArtifactHandoffMutation.isPending}
        loading={bundleQuery.isFetching}
        locale={locale}
        onHandoffAppDraft={() => {
          if (inspectedExperimentId !== null) {
            setHandoffError(null)
            appDraftHandoffMutation.mutate(inspectedExperimentId)
          }
        }}
        onHandoffOpenArtifact={() => {
          if (inspectedExperimentId !== null) {
            setHandoffError(null)
            openArtifactHandoffMutation.mutate(inspectedExperimentId)
          }
        }}
        onNavigate={onNavigate}
        onOpenChange={(open) => {
          if (!open) {
            setInspectedExperimentId(null)
            setHandoffError(null)
          }
        }}
        open={drawerOpen}
        openArtifactHandoff={activeOpenArtifactHandoff}
      />
    </div>
  )
}
