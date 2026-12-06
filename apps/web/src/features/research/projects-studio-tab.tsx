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
import { Empty, EmptyDescription, EmptyTitle } from '@clinmesh/ui/components/empty'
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
  CheckCircle2Icon,
  ClipboardCheckIcon,
  FlaskConicalIcon,
  LockIcon,
  PackageCheckIcon,
  PlayIcon,
  PlusIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  XCircleIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { BundleInspectorDrawer } from './bundle-inspector-drawer.tsx'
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
  verifyAndBundleResearchExperiment,
} from './research-studio-api.ts'
import type { ResearchLocale } from './source-config-sheet.tsx'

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

export interface ProjectsStudioTabProps {
  readonly locale: ResearchLocale
  readonly session: SessionContext
  readonly savedPapers: readonly ResearchPaper[]
  readonly evidenceRecords: readonly EvidenceRecord[]
  readonly onNavigate?: ((path: string) => void) | undefined
}

export function ProjectsStudioTab({
  locale,
  session,
  savedPapers,
  evidenceRecords,
  onNavigate,
}: ProjectsStudioTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId

  // Selected project & experiment
  const [selectedProjectId, setSelectedProjectId] = useState<string>('')
  const [selectedExperimentId, setSelectedExperimentId] = useState<string>('')
  const [actionError, setActionError] = useState<string | null>(null)

  // New project composer
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [researchQuestion, setResearchQuestion] = useState('')
  const [studyDesign, setStudyDesign] = useState<ResearchStudyDesignType>('cross-sectional-survey')
  const [assetId, setAssetId] = useState('nhanes-diabetes-ckd-2021-2023')
  const [assetVersion, setAssetVersion] = useState('1.0.0')
  const [exposureVariable, setExposureVariable] = useState('LBXGH')
  const [outcomeVariable, setOutcomeVariable] = useState('eGFR')
  const [covariatesInput, setCovariatesInput] = useState('LBXSCR, RIDAGEYR, RIAGENDR')
  const [surveyRequired, setSurveyRequired] = useState(true)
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

  const projects = projectsQuery.data?.projects ?? []

  useEffect(() => {
    if (projects.length === 0) {
      setSelectedProjectId('')
      return
    }
    if (!projects.some(p => p.id === selectedProjectId)) {
      setSelectedProjectId(projects[0]!.id)
    }
  }, [projects, selectedProjectId])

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
          patientIdColumn: 'SEQN',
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

  const handleOpenBundleDrawer = (experimentId: string) => {
    setAppDraftHandoff(null)
    setOpenArtifactHandoff(null)
    setHandoffError(null)
    setInspectedExperimentId(experimentId)
  }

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
    <div className="flex flex-col gap-5" data-testid="research-projects-studio-tab">
      {/* Clinical Knowledge Firewall Banner */}
      <Alert data-testid="studio-clinical-firewall-banner">
        <ShieldAlertIcon aria-hidden="true" />
        <AlertTitle>
          {zh ? '科研项目工作室 · 临床知识硬防火墙生效中' : 'Research Studio · Clinical Knowledge Firewall Active'}
        </AlertTitle>
        <AlertDescription className="text-xs">
          {zh
            ? '所有 Study Protocol、两层 Independent Verifier 校验报告、不可变 Research Bundle（packKind: research-bundle）及实验模型资产均归属探索性科研域（exploratory-research-only），跨 Epoch 存续，严禁写入临床诊疗规则。'
            : 'All Study Protocols, Two-Layer Independent Verifier reports, immutable Research Bundles, and experimental model entries remain isolated in exploratory-research-only scope across Epoch resets.'}
        </AlertDescription>
      </Alert>

      {actionError ? (
        <Alert data-testid="studio-action-error-alert" variant="destructive">
          <XCircleIcon aria-hidden="true" />
          <AlertTitle>{zh ? '操作受阻或校验未通过' : 'Action Blocked or Verification Failed'}</AlertTitle>
          <AlertDescription className="text-xs">{actionError}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* Left Column: Project List + Study Protocol Composer */}
        <div className="flex flex-col gap-4 lg:col-span-5">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-sm">{zh ? '新建科研课题与 Study Protocol' : 'New Study Protocol'}</CardTitle>
                  <CardDescription className="text-xs">
                    {zh ? '支持一键载入 Playbook C（NHANES 复杂抽样加权研究）模板' : 'Load Playbook C NHANES template in one click'}
                  </CardDescription>
                </div>
                <Button
                  data-testid="load-playbook-c-template-btn"
                  onClick={handleLoadPlaybookCTemplate}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <SparklesIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '载入 Playbook C 模板' : 'Playbook C Template'}</span>
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-2.5">
              <div className="flex flex-col gap-1">
                <Label className="text-xs" htmlFor="studio-project-title">
                  {zh ? '课题名称' : 'Project Title'}
                </Label>
                <Input
                  data-testid="studio-project-title-input"
                  id="studio-project-title"
                  onChange={e => setTitle(e.currentTarget.value)}
                  placeholder={zh ? '如：NHANES 成人糖尿病与肾功能加权研究' : 'Study title'}
                  value={title}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label className="text-xs" htmlFor="studio-study-design">
                  {zh ? '研究设计类型' : 'Study Design'}
                </Label>
                <Select
                  onValueChange={(value) => {
                    const parsed = researchStudyDesignTypeSchema.safeParse(value)
                    if (parsed.success) setStudyDesign(parsed.data)
                  }}
                  value={studyDesign}
                >
                  <SelectTrigger data-testid="studio-study-design-select" id="studio-study-design">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {researchStudyDesignTypeSchema.options.map(option => (
                      <SelectItem key={option} value={option}>
                        {zh ? STUDY_DESIGN_LABELS[option].zh : STUDY_DESIGN_LABELS[option].en}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1">
                <Label className="text-xs" htmlFor="studio-research-question">
                  {zh ? '研究问题 (PICO / 假设)' : 'Research Question'}
                </Label>
                <Textarea
                  data-testid="studio-research-question-input"
                  id="studio-research-question"
                  onChange={e => setResearchQuestion(e.currentTarget.value)}
                  placeholder={zh ? '明确暴露、结局、目标人群与统计效应量…' : 'State exposure, outcome, population, and estimand…'}
                  rows={2}
                  value={researchQuestion}
                />
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2 flex flex-col gap-1">
                  <Label className="text-xs" htmlFor="studio-asset-id">
                    {zh ? '主数据集 Asset ID' : 'Primary Asset ID'}
                  </Label>
                  <Input
                    data-testid="studio-asset-id-input"
                    id="studio-asset-id"
                    onChange={e => setAssetId(e.currentTarget.value)}
                    value={assetId}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs" htmlFor="studio-asset-version">
                    {zh ? '版本' : 'Version'}
                  </Label>
                  <Input
                    id="studio-asset-version"
                    onChange={e => setAssetVersion(e.currentTarget.value)}
                    value={assetVersion}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <Label className="text-xs" htmlFor="studio-exposure-var">
                    {zh ? '暴露变量' : 'Exposure Variable'}
                  </Label>
                  <Input
                    id="studio-exposure-var"
                    onChange={e => setExposureVariable(e.currentTarget.value)}
                    value={exposureVariable}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs" htmlFor="studio-outcome-var">
                    {zh ? '结局变量' : 'Outcome Variable'}
                  </Label>
                  <Input
                    id="studio-outcome-var"
                    onChange={e => setOutcomeVariable(e.currentTarget.value)}
                    value={outcomeVariable}
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <Label className="text-xs" htmlFor="studio-covariates">
                  {zh ? '协变量（逗号分隔）' : 'Covariates (comma-separated)'}
                </Label>
                <Input
                  id="studio-covariates"
                  onChange={e => setCovariatesInput(e.currentTarget.value)}
                  value={covariatesInput}
                />
              </div>

              <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
                <div className="flex flex-col">
                  <span className="text-xs font-medium">
                    {zh ? '强制复杂抽样权重设计 (NHANES)' : 'Require Survey Weights (NHANES)'}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {zh ? '启用后 Layer 1 硬门禁强制校验权重/分层/PSU' : 'Layer 1 hard gate enforces weight/strata/PSU'}
                  </span>
                </div>
                <Switch
                  aria-label={zh ? '强制复杂抽样权重设计' : 'Require survey design'}
                  checked={surveyRequired}
                  onCheckedChange={setSurveyRequired}
                />
              </div>

              {surveyRequired ? (
                <div className="grid grid-cols-3 gap-2">
                  <Input
                    aria-label={zh ? '权重列' : 'Weight column'}
                    onChange={e => setWeightColumn(e.currentTarget.value)}
                    placeholder="WTMEC2YR"
                    value={weightColumn}
                  />
                  <Input
                    aria-label={zh ? '分层列' : 'Strata column'}
                    onChange={e => setStrataColumn(e.currentTarget.value)}
                    placeholder="SDMVSTRA"
                    value={strataColumn}
                  />
                  <Input
                    aria-label={zh ? 'PSU 列' : 'PSU column'}
                    onChange={e => setPsuColumn(e.currentTarget.value)}
                    placeholder="SDMVPSU"
                    value={psuColumn}
                  />
                </div>
              ) : null}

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
                <PlusIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '创建科研项目' : 'Create Research Project'}</span>
              </Button>
            </CardContent>
          </Card>

          {/* Saved Projects List */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">
                {zh ? `工作区科研项目 (${projects.length})` : `Workspace Projects (${projects.length})`}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {projects.length === 0 ? (
                <Empty className="py-6">
                  <EmptyTitle className="text-sm">{zh ? '暂无科研项目' : 'No research projects yet'}</EmptyTitle>
                  <EmptyDescription className="text-xs">
                    {zh ? '可点击上方「载入 Playbook C 模板」快速立项并体验双层验证闭环。' : 'Load the Playbook C template above to start a verified study.'}
                  </EmptyDescription>
                </Empty>
              ) : (
                projects.map((proj) => {
                  const isSelected = proj.id === selectedProjectId
                  return (
                    <div
                      className={`flex flex-col gap-2 rounded-md border p-3 ${isSelected ? 'border-primary bg-muted/40' : 'border-border bg-card'}`}
                      data-testid={`project-card-${proj.id}`}
                      key={proj.id}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <Button
                          className="h-auto justify-start p-0 text-left font-medium"
                          data-testid={`select-project-btn-${proj.id}`}
                          onClick={() => setSelectedProjectId(proj.id)}
                          type="button"
                          variant="ghost"
                        >
                          <span className="line-clamp-2 text-sm text-foreground">{proj.title}</span>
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
                          {proj.status}
                        </Badge>
                        <Badge variant="outline">
                          {zh ? STUDY_DESIGN_LABELS[proj.studyDesign].zh : STUDY_DESIGN_LABELS[proj.studyDesign].en}
                        </Badge>
                        <span className="text-muted-foreground tabular-nums">
                          {zh ? `${proj.experimentCount} 轮实验` : `${proj.experimentCount} exp`}
                        </span>
                      </div>
                    </div>
                  )
                })
              )}
            </CardContent>
          </Card>
        </div>

        {/* Right Column: Selected Project Workbench */}
        <div className="flex flex-col gap-4 lg:col-span-7">
          {!selectedProject ? (
            <Card>
              <CardContent className="py-12">
                <Empty>
                  <EmptyTitle>{zh ? '请选择或创建一个科研项目' : 'Select or Create a Research Project'}</EmptyTitle>
                  <EmptyDescription className="text-xs">
                    {zh
                      ? '立项后可执行数据可行性核验、运行带锁定的分析实验、查看两层 Independent Verifier 门禁报告，并审阅下载不可变 Research Bundle。'
                      : 'Run feasibility checks, execute locked experiments, inspect Two-Layer Independent Verifier gates, and download immutable Research Bundles.'}
                  </EmptyDescription>
                </Empty>
              </CardContent>
            </Card>
          ) : (
            <>
              {/* Step 1: Protocol Summary & Feasibility Check */}
              <Card data-testid="selected-project-feasibility-card">
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <CardTitle className="text-base">{selectedProject.title}</CardTitle>
                      <CardDescription className="mt-1 text-xs">
                        {selectedProject.protocol.researchQuestion}
                      </CardDescription>
                    </div>
                    <Button
                      data-testid="run-feasibility-btn"
                      disabled={feasibilityMutation.isPending}
                      onClick={() => feasibilityMutation.mutate(selectedProject.id)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <ClipboardCheckIcon aria-hidden="true" className="size-3.5" />
                      <span>{zh ? '执行可行性分析' : 'Run Feasibility Check'}</span>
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
                    <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-3" data-testid="feasibility-report-panel">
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
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {feasibilityReport.checkedAt}
                        </span>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        {feasibilityReport.checks.map((check, idx) => (
                          <div className="flex items-start justify-between gap-2 text-xs" key={`${check.code}-${idx}`}>
                            <span className="text-foreground">{check.message}</span>
                            <Badge variant={gateStatusBadgeVariant(check.status)}>{check.status}</Badge>
                          </div>
                        ))}
                      </div>

                      {feasibilityReport.datasetSummaries.length > 0 ? (
                        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                          {feasibilityReport.datasetSummaries.map(ds => (
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]" key={`${ds.assetId}@${ds.version}`}>
                              <span className="font-mono font-medium">{ds.assetId}@{ds.version}</span>
                              <Badge variant={ds.nature === 'observed' ? 'success' : 'warning'}>{ds.nature}</Badge>
                              <Badge variant="outline">{ds.classification}</Badge>
                              {ds.rowCount !== null ? (
                                <span className="tabular-nums text-muted-foreground">n={ds.rowCount}</span>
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

              {/* Step 2: Experiments & Two-Layer Independent Verifier */}
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <FlaskConicalIcon aria-hidden="true" className="size-4 text-primary" />
                    <span>{zh ? '实验代码与两层 Independent Verifier' : 'Experiments & Two-Layer Independent Verifier'}</span>
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {zh
                      ? 'Layer 1 为 100% 确定性纯代码硬门禁（零 LLM）；Layer 2 为隔离只读方法学审稿，永不覆盖 Layer 1 失败。'
                      : 'Layer 1 runs deterministic pure-code hard gates; Layer 2 performs isolated read-only review and can never override a Layer 1 failure.'}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  {/* New Experiment Form */}
                  <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label={zh ? '实验标题' : 'Experiment title'}
                        className="flex-1"
                        data-testid="new-experiment-title-input"
                        onChange={e => setExpTitle(e.currentTarget.value)}
                        placeholder={zh ? '新建实验标题（如：NHANES 2021-2023 加权主分析）' : 'New experiment title'}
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
                        <PlusIcon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '登记实验' : 'Create Experiment'}</span>
                      </Button>
                    </div>
                    <Textarea
                      aria-label={zh ? '分析脚本 analysis.py' : 'Analysis script analysis.py'}
                      className="font-mono text-xs"
                      data-testid="new-experiment-script-textarea"
                      onChange={e => setExpScript(e.currentTarget.value)}
                      rows={5}
                      value={expScript}
                    />
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">
                        {zh ? '校验时附带 Layer 2 隔离上下文只读方法学审稿' : 'Include Layer 2 isolated read-only methodology review'}
                      </span>
                      <Switch
                        aria-label={zh ? '启用 Layer 2 审稿' : 'Enable Layer 2 review'}
                        checked={runLayer2Review}
                        onCheckedChange={setRunLayer2Review}
                      />
                    </div>
                  </div>

                  {/* Experiments Selector & Actions */}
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
                        <div className="flex flex-col gap-3 rounded-md border border-border p-3" data-testid="selected-experiment-panel">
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
                                {selectedExperiment.status}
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
                                <PlayIcon aria-hidden="true" className="size-3.5" />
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
                                  <PackageCheckIcon aria-hidden="true" className="size-3.5" />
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
                                {selectedExperiment.reproducibilityHash ? (
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    repro:{selectedExperiment.reproducibilityHash.slice(0, 14)}
                                  </span>
                                ) : null}
                              </div>

                              <div className="grid gap-1.5 sm:grid-cols-2" data-testid="verifier-layer1-gates-grid">
                                {selectedExperiment.verification.layer1Checks.map(check => (
                                  <div
                                    className="flex flex-col gap-1 rounded border border-border bg-muted/20 p-2 text-xs"
                                    data-testid={`verifier-gate-${check.code}`}
                                    key={check.code}
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="font-medium">
                                        {zh ? GATE_LABELS[check.code].zh : GATE_LABELS[check.code].en}
                                      </span>
                                      <Badge variant={gateStatusBadgeVariant(check.status)}>{check.status}</Badge>
                                    </div>
                                    <p className="text-[11px] text-muted-foreground">{check.message}</p>
                                  </div>
                                ))}
                              </div>

                              {/* Layer 2 Isolated Read-Only Reviewer */}
                              {selectedExperiment.verification.layer2Review ? (
                                <div
                                  className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-xs"
                                  data-testid="verifier-layer2-review-card"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 font-medium">
                                      <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-primary" />
                                      <span>{zh ? 'Layer 2 隔离只读方法学审稿' : 'Layer 2 Isolated Read-Only Review'}</span>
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
                                        {selectedExperiment.verification.layer2Review.verdict}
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

                          {/* Interactive Results Summary (KPI Cards + Bar Chart + Subgroup Table) */}
                          {selectedExperiment.outputs ? (
                            <div className="flex flex-col gap-3 border-t border-border pt-3" data-testid="experiment-results-summary">
                              <div className="text-xs font-medium text-foreground">
                                {zh ? '统计结果与亚组对比' : 'Statistical Metrics & Subgroups'}
                              </div>
                              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                                {selectedExperiment.outputs.metrics.map(metric => (
                                  <div className="rounded-md border border-border bg-muted/20 p-2.5" key={metric.key}>
                                    <div className="flex items-center justify-between gap-1">
                                      <span className="truncate text-[11px] text-muted-foreground">{metric.label}</span>
                                      {metric.weighted ? (
                                        <Badge variant="info">{zh ? '加权' : 'Weighted'}</Badge>
                                      ) : null}
                                    </div>
                                    <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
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

              {/* Step 3: Experimental Research Model Registry */}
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
        </div>
      </div>

      <Separator className="sr-only" />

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
