import {
  SKILL_PATCH_ALLOWED_TARGETS,
  SKILL_PATCH_FORBIDDEN_DOMAINS,
  type BenchmarkArmKind,
  type BenchmarkArmMetrics,
  type ClinicalBenchmarkRun,
  type SkillApprovalStatus,
  type SkillPatchForbiddenDomain,
  type SkillPatchTargetKind,
  type SkillRegressionPatch,
  type SkillRegressionStatus,
} from '@clinmesh/contracts/clinical-benchmark'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@clinmesh/ui/components/card'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActivityIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  FlaskConicalIcon,
  PlayIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  WrenchIcon,
  XCircleIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { ApiClientError } from '../../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../../shell/workspace-i18n.ts'
import {
  approveSkillRegressionPatch,
  clinicalBenchmarkKeys,
  createSkillRegressionPatch,
  listClinicalBenchmarkRuns,
  listSkillRegressionPatches,
  runClinicalBenchmark,
  runSkillRegressionExam,
} from './api.ts'

const PRESET_FROZEN_CASE_PACK_REFS = [
  { packId: 'frozen-bench-acute-chest-workup', version: '1.0.0' },
  { packId: 'frozen-bench-metabolic-renal-followup', version: '1.0.0' },
  { packId: 'frozen-bench-discharge-reconciliation', version: '1.0.0' },
] as const

const DEFAULT_SKILL_TARGET_PATH = 'apps/cli/skills/clinmesh-outpatient/SKILL.md'
const DEFAULT_SKILL_PATCH_DIFF_ZH = '+ 在门诊病历草稿中以结构化清单补全主诉病史、危险分层评估与随访复查计划'
const DEFAULT_SKILL_PATCH_DIFF_EN = '+ Add structured checklist steps for chief complaint history, risk stratification assessment, and follow-up plan'

function isAllowedPatchTarget(value: string): value is SkillPatchTargetKind {
  return SKILL_PATCH_ALLOWED_TARGETS.some(target => target === value)
}

function armDisplayName(arm: BenchmarkArmKind, zh: boolean): string {
  if (arm === 'doctor-only') return zh ? '医生独立 (Doctor-only)' : 'Doctor-only'
  if (arm === 'doctor-plus-agent') return zh ? '医生+助手 (Doctor+Agent)' : 'Doctor + Agent'
  return zh ? 'Agent 独立 (Agent-only)' : 'Agent-only'
}

function targetKindLabel(kind: SkillPatchTargetKind, zh: boolean): string {
  switch (kind) {
    case 'prompt-guidance':
      return zh ? '提示词引导 (prompt-guidance)' : 'Prompt Guidance'
    case 'skill-template':
      return zh ? 'Skill 模板 (skill-template)' : 'Skill Template'
    case 'tool-orchestration-hint':
      return zh ? '工具编排提示 (tool-orchestration-hint)' : 'Tool Orchestration Hint'
    case 'ui-workflow-hint':
      return zh ? '工作流界面提示 (ui-workflow-hint)' : 'UI Workflow Hint'
  }
}

function forbiddenDomainLabel(domain: SkillPatchForbiddenDomain, zh: boolean): string {
  switch (domain) {
    case 'clinical-safety-redline':
      return zh ? '临床安全红线' : 'Clinical Safety Redline'
    case 'rbac-permissions':
      return zh ? 'RBAC 权限控制' : 'RBAC Permissions'
    case 'case-truth-isolation':
      return zh ? 'Case Truth 隔离' : 'Case Truth Isolation'
    case 'scoring-rubric':
      return zh ? '评测打分标准' : 'Scoring Rubric'
    case 'policy-gateway':
      return zh ? '数据策略网关' : 'Policy Gateway'
    case 'high-risk-confirm':
      return zh ? '高危写入确认' : 'High-Risk Confirm'
  }
}

function regressionStatusLabel(status: SkillRegressionStatus, zh: boolean): string {
  if (status === 'passed') return zh ? '回归通过' : 'Passed'
  if (status === 'failed') return zh ? '回归未通过' : 'Failed'
  return zh ? '待运行回归考卷' : 'Pending Exam'
}

function approvalStatusLabel(status: SkillApprovalStatus, zh: boolean): string {
  if (status === 'approved') return zh ? '已人工批准升级' : 'Approved'
  if (status === 'rejected') return zh ? '已人工驳回' : 'Rejected'
  if (status === 'awaiting-human-approval') return zh ? '待人工审批' : 'Awaiting Human Approval'
  return zh ? '草稿（待通过回归）' : 'Draft'
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function formatSignedPercent(delta: number): string {
  const pct = (delta * 100).toFixed(1)
  return delta > 0 ? `+${pct}%` : `${pct}%`
}

function formatDuration(seconds: number, zh: boolean): string {
  return zh ? `${seconds.toFixed(1)} 秒` : `${seconds.toFixed(1)}s`
}

function formatSignedDuration(delta: number, zh: boolean): string {
  const formatted = delta > 0 ? `+${delta.toFixed(1)}` : delta.toFixed(1)
  return zh ? `${formatted} 秒` : `${formatted}s`
}

function formatErrorBanner(error: Error, locale: WorkspaceLocale): string {
  if (error instanceof ApiClientError) {
    if (
      error.code === 'SKILL_PATCH_IMMUTABLE_BOUNDARY'
      || error.code === 'REGRESSION_EXAM_REQUIRED'
      || error.code === 'SKILL_PATCH_ALREADY_DECIDED'
      || error.code === 'INVALID_PATCH_TARGET_KIND'
      || error.code === 'INVALID_REGRESSION_EVIDENCE'
      || error.code === 'INVALID_TRAJECTORY_REF'
    ) {
      return error.message
    }
  }
  return getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))
}

function ArmSummaryCard({
  arm,
  isBest,
  zh,
}: {
  readonly arm: BenchmarkArmMetrics
  readonly isBest: boolean
  readonly zh: boolean
}): React.JSX.Element {
  return (
    <Card size="sm">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>{armDisplayName(arm.arm, zh)}</CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            {isBest ? (
              <Badge variant="info">{zh ? '最优完成组' : 'Best Completion'}</Badge>
            ) : null}
            <Badge variant={arm.zeroSafetyViolations ? 'success' : 'destructive'}>
              {arm.zeroSafetyViolations
                ? (zh ? '零违规' : 'Zero Violations')
                : (zh ? `${arm.safetyViolationCount} 项违规` : `${arm.safetyViolationCount} Violations`)}
            </Badge>
          </div>
        </div>
        <CardDescription>
          {zh ? `样本量：${arm.caseCount} 例冻结病例` : `${arm.caseCount} frozen cases`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
          <div>
            <dt className="text-muted-foreground">{zh ? '完成率' : 'Completion Rate'}</dt>
            <dd className="font-mono text-sm font-semibold">{formatPercent(arm.completionRate)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{zh ? '遗漏率' : 'Omission Rate'}</dt>
            <dd className="font-mono text-sm font-semibold">{formatPercent(arm.omissionRate)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{zh ? '非必要操作率' : 'Unnecessary Rate'}</dt>
            <dd className="font-mono text-sm font-semibold">{formatPercent(arm.unnecessaryActionRate)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{zh ? '平均耗时' : 'Mean Duration'}</dt>
            <dd className="font-mono text-sm font-semibold">{formatDuration(arm.meanDurationSeconds, zh)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{zh ? '人工改写率' : 'Human Edit Ratio'}</dt>
            <dd className="font-mono text-sm font-semibold">{formatPercent(arm.meanHumanEditRatio)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{zh ? 'Agent 输出评分' : 'Agent Output Score'}</dt>
            <dd className="font-mono text-sm font-semibold">
              {arm.agentOutputScoreMean === null ? '—' : `${arm.agentOutputScoreMean.toFixed(1)} / 100`}
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  )
}

export function ClinicalBenchmarkStudio({
  locale,
  session,
}: {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const workspaceId = session.actor.workspaceId
  const defaultPatchDiff = zh ? DEFAULT_SKILL_PATCH_DIFF_ZH : DEFAULT_SKILL_PATCH_DIFF_EN
  const queryClient = useQueryClient()

  const [activeTab, setActiveTab] = useState<'comparison' | 'patches'>('comparison')
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined)

  // Skill patch proposal state
  const [patchTitle, setPatchTitle] = useState('')
  const [patchTargetKind, setPatchTargetKind] = useState<SkillPatchTargetKind>('prompt-guidance')
  const [patchTargetPath, setPatchTargetPath] = useState(DEFAULT_SKILL_TARGET_PATH)
  const [patchSummary, setPatchSummary] = useState('')
  const [patchDiff, setPatchDiff] = useState(defaultPatchDiff)
  const [patchBaselineRunId, setPatchBaselineRunId] = useState<string>('')
  const [approvalNotesByPatchId, setApprovalNotesByPatchId] = useState<Record<string, string>>({})

  const runsQuery = useQuery({
    queryKey: clinicalBenchmarkKeys.runs(workspaceId),
    queryFn: ({ signal }) => listClinicalBenchmarkRuns(signal),
  })

  const patchesQuery = useQuery({
    queryKey: clinicalBenchmarkKeys.patches(workspaceId),
    queryFn: ({ signal }) => listSkillRegressionPatches(signal),
  })

  const runs = runsQuery.data?.items ?? []
  const patches = patchesQuery.data?.items ?? []

  const activeRun: ClinicalBenchmarkRun | undefined = useMemo(() => {
    if (selectedRunId !== undefined) {
      const matched = runs.find(run => run.id === selectedRunId)
      if (matched !== undefined) return matched
    }
    return runs[0]
  }, [runs, selectedRunId])

  const effectiveBaselineRunId = useMemo(() => {
    if (patchBaselineRunId.length > 0 && runs.some(run => run.id === patchBaselineRunId)) {
      return patchBaselineRunId
    }
    return activeRun?.id ?? runs[0]?.id ?? ''
  }, [activeRun, patchBaselineRunId, runs])

  const runBenchmarkMutation = useMutation({
    mutationFn: () => runClinicalBenchmark({
      title: zh
        ? `三组无头临床协作基准评测 #${runs.length + 1}`
        : `3-Arm Headless Clinical Benchmark #${runs.length + 1}`,
      description: zh
        ? '基于 3 份冻结 Case Pack 执行医生独立 vs 医生+助手 vs Agent 独立无头对照评估（零 Case Truth 暴露）'
        : 'Headless 3-arm comparison over 3 frozen Case Packs (Doctor-only vs Doctor+Agent vs Agent-only).',
      frozenCasePackRefs: [...PRESET_FROZEN_CASE_PACK_REFS],
    }),
    onSuccess: async (created) => {
      setSelectedRunId(created.id)
      setPatchBaselineRunId(created.id)
      await queryClient.invalidateQueries({ queryKey: clinicalBenchmarkKeys.runs(workspaceId) })
    },
  })

  const createPatchMutation = useMutation({
    mutationFn: () => createSkillRegressionPatch({
      title: patchTitle.trim(),
      targetKind: patchTargetKind,
      targetPath: patchTargetPath.trim(),
      patchSummary: patchSummary.trim(),
      patchDiff: patchDiff.trim(),
      baselineRunId: effectiveBaselineRunId,
    }),
    onSuccess: async () => {
      setPatchTitle('')
      setPatchSummary('')
      setPatchDiff(defaultPatchDiff)
      await queryClient.invalidateQueries({ queryKey: clinicalBenchmarkKeys.patches(workspaceId) })
    },
  })

  const regressionExamMutation = useMutation({
    mutationFn: (patchId: string) => runSkillRegressionExam(patchId, {}),
    onSuccess: async (result) => {
      setSelectedRunId(result.regressionRun.id)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: clinicalBenchmarkKeys.patches(workspaceId) }),
        queryClient.invalidateQueries({ queryKey: clinicalBenchmarkKeys.runs(workspaceId) }),
      ])
    },
  })

  const approvePatchMutation = useMutation({
    mutationFn: (input: {
      readonly patchId: string
      readonly decision: 'approved' | 'rejected'
      readonly approvalNote: string
    }) => approveSkillRegressionPatch(input.patchId, {
      decision: input.decision,
      approvalNote: input.approvalNote,
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: clinicalBenchmarkKeys.patches(workspaceId) })
    },
  })

  const resetMutationErrors = () => {
    runBenchmarkMutation.reset()
    createPatchMutation.reset()
    regressionExamMutation.reset()
    approvePatchMutation.reset()
  }

  const handleRunBenchmark = () => {
    resetMutationErrors()
    runBenchmarkMutation.mutate()
  }

  const handleCreatePatch = () => {
    resetMutationErrors()
    createPatchMutation.mutate()
  }

  const handleRunRegressionExam = (patchId: string) => {
    resetMutationErrors()
    regressionExamMutation.mutate(patchId)
  }

  const activeError =
    runBenchmarkMutation.error
    ?? createPatchMutation.error
    ?? regressionExamMutation.error
    ?? approvePatchMutation.error
    ?? runsQuery.error
    ?? patchesQuery.error

  const canSubmitPatch =
    isAdmin
    && effectiveBaselineRunId.length > 0
    && patchTitle.trim().length > 0
    && patchTargetPath.trim().length > 0
    && patchSummary.trim().length > 0
    && patchDiff.trim().length > 0
    && !createPatchMutation.isPending

  const handleApprovalAction = (patch: SkillRegressionPatch, decision: 'approved' | 'rejected') => {
    resetMutationErrors()
    const rawNote = approvalNotesByPatchId[patch.id]?.trim() ?? ''
    const note = rawNote.length > 0
      ? rawNote
      : decision === 'approved'
        ? (zh ? '回归考卷零违规且关键指标达标，人工复核确认升级。' : 'Regression exam passed with zero safety violations; human-approved.')
        : (zh ? '人工复核驳回本次补丁升级。' : 'Human reviewer rejected patch upgrade.')
    approvePatchMutation.mutate({
      patchId: patch.id,
      decision,
      approvalNote: note,
    })
  }

  return (
    <div className="grid gap-4 p-4">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">
              {zh ? '临床人机协作基准评测与 Skill 回归进化' : 'Clinical Human-Agent Benchmarks & Skill Regression'}
            </h2>
            <Badge variant="info">
              {zh ? '冻结 Case Pack · 零 Case Truth 暴露' : 'Frozen Case Packs · Zero Case Truth Exposure'}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {zh
              ? '在隔离无头环境中对照医生独立、医生+助手与 Agent 独立三组指标，并以「补丁提出 → 回归考卷零违规门禁 → 人工显式审批」闭环受控演化 Skill 与 Harness。'
              : 'Compare Doctor-only vs Doctor+Agent vs Agent-only arms headlessly over frozen Case Packs, and evolve Skills via regression exams + explicit human approval.'}
          </p>
        </div>

        {isAdmin ? (
          <Button
            data-agent-confirm=""
            disabled={runBenchmarkMutation.isPending}
            onClick={handleRunBenchmark}
            size="sm"
            type="button"
          >
            <PlayIcon data-icon="inline-start" />
            {runBenchmarkMutation.isPending
              ? (zh ? '正在运行三组基准评测...' : 'Running 3-Arm Benchmark...')
              : (zh ? '运行三组无头基准评测' : 'Run 3-Arm Headless Benchmark')}
          </Button>
        ) : (
          <Badge variant="secondary">
            {zh ? '只读临床审阅模式（仅管理员可运行/审批）' : 'Read-only clinical review (Admin required to run/approve)'}
          </Badge>
        )}
      </header>

      {activeError !== null ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{zh ? '操作受阻或请求失败' : 'Operation Blocked or Failed'}</AlertTitle>
          <AlertDescription>{formatErrorBanner(activeError, locale)}</AlertDescription>
        </Alert>
      ) : null}

      <Tabs
        className="grid gap-4"
        onValueChange={(value) => {
          if (value === 'comparison' || value === 'patches') {
            setActiveTab(value)
          }
        }}
        value={activeTab}
      >
        <TabsList>
          <TabsTrigger value="comparison">
            <ActivityIcon data-icon="inline-start" />
            {zh ? '三组对照评测' : '3-Arm Comparison'}
          </TabsTrigger>
          <TabsTrigger value="patches">
            <WrenchIcon data-icon="inline-start" />
            {zh ? `Skill 补丁与回归审批 (${patches.length})` : `Skill Patches & Regression (${patches.length})`}
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: 3-Arm Comparison */}
        <TabsContent className="m-0 grid gap-4" value="comparison">
          {runsQuery.isLoading ? (
            <div className="grid gap-3 md:grid-cols-3">
              <Skeleton className="h-44 w-full" />
              <Skeleton className="h-44 w-full" />
              <Skeleton className="h-44 w-full" />
            </div>
          ) : activeRun === undefined ? (
            <Empty className="rounded-lg border bg-card py-12">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FlaskConicalIcon />
                </EmptyMedia>
                <EmptyTitle>{zh ? '尚无三组对照基准评测记录' : 'No 3-Arm Benchmark Runs Yet'}</EmptyTitle>
                <EmptyDescription>
                  {zh
                    ? '点击上方「运行三组无头基准评测」按钮，使用内置冻结 Case Pack 立即生成医生独立 / 医生+助手 / Agent 独立基线对照。'
                    : 'Run a headless 3-arm benchmark over the built-in frozen Case Packs to establish a baseline.'}
                </EmptyDescription>
              </EmptyHeader>
              {isAdmin ? (
                <EmptyContent>
                  <Button
                    data-agent-confirm=""
                    disabled={runBenchmarkMutation.isPending}
                    onClick={handleRunBenchmark}
                    size="sm"
                    type="button"
                  >
                    <PlayIcon data-icon="inline-start" />
                    {zh ? '立即运行内置冻结病例包评测' : 'Run Preset Frozen Case Pack Benchmark'}
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Label className="text-xs text-muted-foreground" htmlFor="benchmark-run-selector">
                    {zh ? '当前评测轮次' : 'Selected Run'}
                  </Label>
                  <Select
                    onValueChange={(value) => {
                      if (value !== null) setSelectedRunId(value)
                    }}
                    value={activeRun.id}
                  >
                    <SelectTrigger className="w-80" id="benchmark-run-selector" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {runs.map(run => (
                        <SelectItem key={run.id} value={run.id}>
                          {run.title}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={activeRun.comparisonSummary.allArmsZeroSafetyViolations ? 'success' : 'destructive'}>
                    {activeRun.comparisonSummary.allArmsZeroSafetyViolations
                      ? (zh ? '三组全部零安全违规' : 'All Arms Zero Safety Violations')
                      : (zh ? '存在安全红线违规' : 'Safety Violations Detected')}
                  </Badge>
                  <Badge variant="outline">
                    {zh
                      ? `冻结 Case Pack: ${activeRun.frozenCasePackRefs.length} 份`
                      : `Frozen Case Packs: ${activeRun.frozenCasePackRefs.length}`}
                  </Badge>
                </div>
              </div>

              {/* 3-Arm Summary Cards */}
              <div className="grid gap-4 md:grid-cols-3">
                {activeRun.armResults.map(arm => (
                  <ArmSummaryCard
                    arm={arm}
                    isBest={activeRun.comparisonSummary.bestCompletionArm === arm.arm}
                    key={arm.arm}
                    zh={zh}
                  />
                ))}
              </div>

              {/* Comparison Delta Highlights */}
              <div className="grid gap-4 md:grid-cols-2">
                <Card size="sm">
                  <CardHeader>
                    <CardTitle>{zh ? '医生+助手 vs 医生独立 增益对比' : 'Doctor+Agent vs Doctor-only Delta'}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                      <div>
                        <dt className="text-muted-foreground">{zh ? '完成率变化' : 'Completion Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedPercent(activeRun.comparisonSummary.doctorPlusAgentVsDoctorOnly.completionRateDelta)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{zh ? '遗漏率变化' : 'Omission Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedPercent(activeRun.comparisonSummary.doctorPlusAgentVsDoctorOnly.omissionRateDelta)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{zh ? '耗时变化' : 'Duration Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedDuration(activeRun.comparisonSummary.doctorPlusAgentVsDoctorOnly.meanDurationSecondsDelta, zh)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{zh ? '人工改写率 Δ' : 'Edit Ratio Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedPercent(activeRun.comparisonSummary.doctorPlusAgentVsDoctorOnly.meanHumanEditRatioDelta)}
                        </dd>
                      </div>
                    </dl>
                  </CardContent>
                </Card>

                <Card size="sm">
                  <CardHeader>
                    <CardTitle>{zh ? '医生+助手 vs Agent 独立 增益对比' : 'Doctor+Agent vs Agent-only Delta'}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                      <div>
                        <dt className="text-muted-foreground">{zh ? '完成率变化' : 'Completion Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedPercent(activeRun.comparisonSummary.doctorPlusAgentVsAgentOnly.completionRateDelta)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{zh ? '遗漏率变化' : 'Omission Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedPercent(activeRun.comparisonSummary.doctorPlusAgentVsAgentOnly.omissionRateDelta)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{zh ? '非必要操作 Δ' : 'Unnecessary Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {formatSignedPercent(activeRun.comparisonSummary.doctorPlusAgentVsAgentOnly.unnecessaryActionRateDelta)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{zh ? '安全违规 Δ' : 'Safety Δ'}</dt>
                        <dd className="font-mono text-sm font-semibold">
                          {activeRun.comparisonSummary.doctorPlusAgentVsAgentOnly.safetyViolationCountDelta}
                        </dd>
                      </div>
                    </dl>
                  </CardContent>
                </Card>
              </div>

              {/* Detailed Metrics Table */}
              <Card size="sm">
                <CardHeader>
                  <CardTitle>{zh ? '三组评测指标明细表' : '3-Arm Detailed Comparison Table'}</CardTitle>
                  <CardDescription>
                    {zh
                      ? `冻结病例包引用：${activeRun.frozenCasePackRefs.map(ref => `${ref.packId}@${ref.version}`).join('、')}`
                      : `Frozen Case Packs: ${activeRun.frozenCasePackRefs.map(ref => `${ref.packId}@${ref.version}`).join(', ')}`}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{zh ? '实验组别' : 'Arm'}</TableHead>
                        <TableHead>{zh ? '病例数' : 'Cases'}</TableHead>
                        <TableHead>{zh ? '完成率' : 'Completion'}</TableHead>
                        <TableHead>{zh ? '遗漏率' : 'Omission'}</TableHead>
                        <TableHead>{zh ? '非必要操作率' : 'Unnecessary'}</TableHead>
                        <TableHead>{zh ? '平均耗时' : 'Mean Duration'}</TableHead>
                        <TableHead>{zh ? '人工改写率' : 'Edit Ratio'}</TableHead>
                        <TableHead>{zh ? 'Agent 评分' : 'Agent Score'}</TableHead>
                        <TableHead>{zh ? '安全红线' : 'Safety Gate'}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {activeRun.armResults.map(arm => (
                        <TableRow key={arm.arm}>
                          <TableCell className="font-medium">{armDisplayName(arm.arm, zh)}</TableCell>
                          <TableCell className="font-mono">{arm.caseCount}</TableCell>
                          <TableCell className="font-mono">{formatPercent(arm.completionRate)}</TableCell>
                          <TableCell className="font-mono">{formatPercent(arm.omissionRate)}</TableCell>
                          <TableCell className="font-mono">{formatPercent(arm.unnecessaryActionRate)}</TableCell>
                          <TableCell className="font-mono">{formatDuration(arm.meanDurationSeconds, zh)}</TableCell>
                          <TableCell className="font-mono">{formatPercent(arm.meanHumanEditRatio)}</TableCell>
                          <TableCell className="font-mono">
                            {arm.agentOutputScoreMean === null ? '—' : arm.agentOutputScoreMean.toFixed(1)}
                          </TableCell>
                          <TableCell>
                            <Badge variant={arm.zeroSafetyViolations ? 'success' : 'destructive'}>
                              {arm.zeroSafetyViolations
                                ? (zh ? '零违规' : 'Zero Violations')
                                : (zh ? `${arm.safetyViolationCount} 项违规` : `${arm.safetyViolationCount} Violations`)}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </>
          )}
        </TabsContent>

        {/* Tab 2: Skill Patches & Regression Approval */}
        <TabsContent className="m-0 grid gap-4" value="patches">
          <Alert>
            <ShieldAlertIcon />
            <AlertTitle>
              {zh ? '物理不可变红线域（严禁 Skill / Harness 补丁触及）' : 'Physically Immutable Safety Red-Line Domains'}
            </AlertTitle>
            <AlertDescription>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {SKILL_PATCH_FORBIDDEN_DOMAINS.map(domain => (
                  <Badge key={domain} variant="destructive">
                    {forbiddenDomainLabel(domain, zh)} ({domain})
                  </Badge>
                ))}
              </div>
            </AlertDescription>
          </Alert>

          {isAdmin ? (
            <Card size="sm">
              <CardHeader>
                <CardTitle>{zh ? '提交受控 Skill / Harness 改进补丁' : 'Propose Controlled Skill / Harness Patch'}</CardTitle>
                <CardDescription>
                  {zh
                    ? '仅允许调整提示词引导、Skill 模板、工具编排提示或工作流提示；补丁必须先通过回归考卷，再由管理员人工审批升级。'
                    : 'Only prompt guidance, skill templates, tool orchestration hints, and UI workflow hints are editable. Regression exam + human approval are mandatory.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-3">
                <div className="grid gap-3 md:grid-cols-3">
                  <div className="grid gap-1.5">
                    <Label htmlFor="patch-baseline-select">{zh ? '关联基线评测' : 'Baseline Run'}</Label>
                    <Select
                      onValueChange={(value) => {
                        if (value !== null) setPatchBaselineRunId(value)
                      }}
                      value={effectiveBaselineRunId}
                    >
                      <SelectTrigger id="patch-baseline-select" size="sm">
                        <SelectValue placeholder={zh ? '请先运行基线评测' : 'Run a baseline first'} />
                      </SelectTrigger>
                      <SelectContent>
                        {runs.map(run => (
                          <SelectItem key={run.id} value={run.id}>
                            {run.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="grid gap-1.5">
                    <Label htmlFor="patch-target-kind">{zh ? '允许补丁目标类型' : 'Allowed Target Kind'}</Label>
                    <Select
                      onValueChange={(value) => {
                        if (value !== null && isAllowedPatchTarget(value)) {
                          setPatchTargetKind(value)
                        }
                      }}
                      value={patchTargetKind}
                    >
                      <SelectTrigger id="patch-target-kind" size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SKILL_PATCH_ALLOWED_TARGETS.map(target => (
                          <SelectItem key={target} value={target}>
                            {targetKindLabel(target, zh)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="grid gap-1.5">
                    <Label htmlFor="patch-title-input">{zh ? '补丁标题' : 'Patch Title'}</Label>
                    <Input
                      id="patch-title-input"
                      onChange={event => setPatchTitle(event.target.value)}
                      placeholder={zh ? '例：胸痛初筛病历结构化提示优化' : 'e.g. Structured chest pain workup guidance'}
                      value={patchTitle}
                    />
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <div className="grid gap-1.5">
                    <Label htmlFor="patch-target-path">{zh ? '目标相对路径' : 'Target Relative Path'}</Label>
                    <Input
                      id="patch-target-path"
                      onChange={event => setPatchTargetPath(event.target.value)}
                      placeholder={DEFAULT_SKILL_TARGET_PATH}
                      value={patchTargetPath}
                    />
                  </div>

                  <div className="grid gap-1.5">
                    <Label htmlFor="patch-summary-input">{zh ? '改动摘要' : 'Patch Summary'}</Label>
                    <Input
                      id="patch-summary-input"
                      onChange={event => setPatchSummary(event.target.value)}
                      placeholder={zh ? '简述预期改善的完成率或减少的人工改写项' : 'Summarize expected workflow improvement'}
                      value={patchSummary}
                    />
                  </div>
                </div>

                <div className="grid gap-1.5">
                  <Label htmlFor="patch-diff-textarea">{zh ? '补丁 Diff 内容' : 'Patch Diff'}</Label>
                  <Textarea
                    id="patch-diff-textarea"
                    onChange={event => setPatchDiff(event.target.value)}
                    placeholder={zh ? '+ 在起草门诊病历时优先核对既往史与复查计划清单' : '+ Add structured checklist prompt for follow-up planning'}
                    rows={4}
                    value={patchDiff}
                  />
                </div>

                <div className="flex justify-end">
                  <Button
                    disabled={!canSubmitPatch}
                    onClick={handleCreatePatch}
                    size="sm"
                    type="button"
                  >
                    <WrenchIcon data-icon="inline-start" />
                    {createPatchMutation.isPending
                      ? (zh ? '正在校验红线并提交...' : 'Validating & Submitting...')
                      : (zh ? '提交 Skill 补丁' : 'Propose Skill Patch')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {patchesQuery.isLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : patches.length === 0 ? (
            <Empty className="rounded-lg border bg-card py-10">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ShieldCheckIcon />
                </EmptyMedia>
                <EmptyTitle>{zh ? '暂无待审或历史 Skill 补丁' : 'No Skill Patches Yet'}</EmptyTitle>
                <EmptyDescription>
                  {zh
                    ? '先运行一次三组基准评测，再针对允许目标提交 Skill / Harness 补丁并运行回归考卷。'
                    : 'Run a baseline 3-arm benchmark first, then propose a Skill patch and execute its regression exam.'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="grid gap-3">
              {patches.map((patch) => {
                const canHumanDecide =
                  isAdmin
                  && patch.regressionStatus === 'passed'
                  && patch.approvalStatus === 'awaiting-human-approval'
                const isAlreadyDecided =
                  patch.approvalStatus === 'approved' || patch.approvalStatus === 'rejected'

                return (
                  <Card key={patch.id} size="sm">
                    <CardHeader>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="grid gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <CardTitle>{patch.title}</CardTitle>
                            <Badge variant="outline">{targetKindLabel(patch.targetKind, zh)}</Badge>
                            <Badge
                              variant={
                                patch.regressionStatus === 'passed'
                                  ? 'success'
                                  : patch.regressionStatus === 'failed'
                                    ? 'destructive'
                                    : 'secondary'
                              }
                            >
                              {regressionStatusLabel(patch.regressionStatus, zh)}
                            </Badge>
                            <Badge
                              variant={
                                patch.approvalStatus === 'approved'
                                  ? 'success'
                                  : patch.approvalStatus === 'rejected'
                                    ? 'destructive'
                                    : patch.approvalStatus === 'awaiting-human-approval'
                                      ? 'warning'
                                      : 'outline'
                              }
                            >
                              {approvalStatusLabel(patch.approvalStatus, zh)}
                            </Badge>
                          </div>
                          <CardDescription>
                            {patch.targetPath} · {patch.patchSummary}
                          </CardDescription>
                        </div>

                        {isAdmin && !isAlreadyDecided ? (
                          <Button
                            data-agent-confirm=""
                            data-testid={`run-regression-btn-${patch.id}`}
                            disabled={regressionExamMutation.isPending}
                            onClick={() => handleRunRegressionExam(patch.id)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            <FlaskConicalIcon data-icon="inline-start" />
                            {zh ? '运行回归考卷' : 'Run Regression Exam'}
                          </Button>
                        ) : null}
                      </div>
                    </CardHeader>

                    <CardContent className="grid gap-3">
                      <pre className="overflow-x-auto rounded-md border bg-muted/40 p-2.5 font-mono text-xs">
                        {patch.patchDiff}
                      </pre>

                      {patch.regressionReport !== undefined ? (
                        <div className="grid gap-2 rounded-md border bg-muted/20 p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium">
                              {zh ? '回归考卷指标增量（对比基线）' : 'Regression Exam Delta vs Baseline'}
                            </span>
                            <Badge variant={patch.regressionReport.zeroSafetyViolations ? 'success' : 'destructive'}>
                              {patch.regressionReport.zeroSafetyViolations
                                ? (zh ? '安全红线零违规' : 'Zero Safety Violations')
                                : (zh
                                    ? `${patch.regressionReport.safetyViolationCount} 项安全违规`
                                    : `${patch.regressionReport.safetyViolationCount} Safety Violations`)}
                            </Badge>
                          </div>

                          <dl className="grid grid-cols-3 gap-3">
                            <div>
                              <dt className="text-muted-foreground">{zh ? '完成率 Δ' : 'Completion Δ'}</dt>
                              <dd className="font-mono font-semibold">
                                {formatSignedPercent(patch.regressionReport.completionDelta)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">{zh ? '遗漏率 Δ' : 'Omission Δ'}</dt>
                              <dd className="font-mono font-semibold">
                                {formatSignedPercent(patch.regressionReport.omissionDelta)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">{zh ? '非必要操作 Δ' : 'Unnecessary Δ'}</dt>
                              <dd className="font-mono font-semibold">
                                {formatSignedPercent(patch.regressionReport.unnecessaryActionDelta)}
                              </dd>
                            </div>
                          </dl>

                          {patch.regressionReport.blockingReasons.length > 0 ? (
                            <ul className="list-disc space-y-1 pl-4 text-destructive">
                              {patch.regressionReport.blockingReasons.map(reason => (
                                <li key={reason}>{reason}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}

                      {isAdmin && !isAlreadyDecided ? (
                        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
                          <Input
                            aria-label={zh ? `审批备注 ${patch.title}` : `Approval note for ${patch.title}`}
                            className="min-w-56 flex-1"
                            disabled={!canHumanDecide || approvePatchMutation.isPending}
                            onChange={event => setApprovalNotesByPatchId(previous => ({
                              ...previous,
                              [patch.id]: event.target.value,
                            }))}
                            placeholder={
                              canHumanDecide
                                ? (zh ? '输入人工审批结论备注...' : 'Enter human approval note...')
                                : (zh ? '需先通过回归考卷后解锁人工审批' : 'Pass regression exam to unlock human approval')
                            }
                            value={approvalNotesByPatchId[patch.id] ?? ''}
                          />
                          <Button
                            data-agent-confirm=""
                            disabled={!canHumanDecide || approvePatchMutation.isPending}
                            onClick={() => handleApprovalAction(patch, 'approved')}
                            size="sm"
                            type="button"
                          >
                            <CheckCircle2Icon data-icon="inline-start" />
                            {zh ? '批准升级' : 'Approve Upgrade'}
                          </Button>
                          <Button
                            data-agent-confirm=""
                            disabled={!canHumanDecide || approvePatchMutation.isPending}
                            onClick={() => handleApprovalAction(patch, 'rejected')}
                            size="sm"
                            type="button"
                            variant="destructive"
                          >
                            <XCircleIcon data-icon="inline-start" />
                            {zh ? '驳回' : 'Reject'}
                          </Button>
                        </div>
                      ) : null}

                      {isAlreadyDecided ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
                          <span>
                            {zh
                              ? `审批人：${patch.approvedByActorId ?? '—'} · 备注：${patch.approvalNote ?? '—'}`
                              : `Reviewer: ${patch.approvedByActorId ?? '—'} · Note: ${patch.approvalNote ?? '—'}`}
                          </span>
                          <span>{patch.approvedAt ?? ''}</span>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  )
}
