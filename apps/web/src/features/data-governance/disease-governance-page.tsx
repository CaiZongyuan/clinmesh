import type { SessionContext } from '@clinmesh/contracts/his'
import type { GovernanceGuidelineItem } from '@clinmesh/contracts/disease-pack-exam'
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
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpenIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  ClipboardCheckIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { useState } from 'react'
import {
  getDiseasePackCatalog,
  getGovernanceAuditTrail,
  getGovernanceGuidelines,
  runGovernanceExam,
  runGovernanceOverlayDryRun,
  simulateGovernanceGuidelineRetract,
} from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface DiseaseGovernancePageProps {
  locale: WorkspaceLocale
  session: SessionContext
}

function specialtyDisplayZh(specialty: string): string {
  const map: Readonly<Record<string, string>> = {
    cardiology: '心血管内科',
    endocrinology: '内分泌科',
    nephrology: '肾脏内科',
    cardiorenal: '心肾代谢',
    'general-medicine': '全科医学',
  }
  return map[specialty] ?? specialty
}

function formatAuditTimestamp(raw: string): string {
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return raw
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function auditActorVariant(category: 'clinician' | 'assistant' | 'safety-gate' | 'admin') {
  switch (category) {
    case 'clinician':
      return 'info' as const
    case 'assistant':
      return 'secondary' as const
    case 'safety-gate':
      return 'warning' as const
    default:
      return 'outline' as const
  }
}

export function DiseaseGovernancePage({
  locale,
  session,
}: DiseaseGovernancePageProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState<'packs' | 'exam' | 'audit'>('packs')
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null)
  const [injectFault, setInjectFault] = useState(false)
  const [auditPage, setAuditPage] = useState(1)
  const [inspectGuideline, setInspectGuideline] = useState<GovernanceGuidelineItem | null>(null)

  const scope = [
    'disease-governance',
    session.actor.workspaceId,
    session.actor.epoch,
    session.actor.practitionerRoleId,
  ] as const

  const catalogQuery = useQuery({
    queryFn: ({ signal }) => getDiseasePackCatalog(signal),
    queryKey: [...scope, 'catalog'],
  })

  const guidelinesQuery = useQuery({
    queryFn: ({ signal }) => getGovernanceGuidelines(signal),
    queryKey: [...scope, 'guidelines'],
  })

  const auditQuery = useQuery({
    queryFn: ({ signal }) => getGovernanceAuditTrail(auditPage, 25, signal),
    queryKey: [...scope, 'audit-trail', auditPage],
  })

  const packs = catalogQuery.data?.items ?? []
  const guidelineItems = guidelinesQuery.data?.items ?? []
  const auditItems = auditQuery.data?.items ?? []
  const targetPack = packs.find(item => item.id === selectedPackId)
    ?? packs.find(item => item.packType === 'full')
    ?? packs[0]

  const overlayDryRunMutation = useMutation({
    mutationFn: (input: { mode: 'tighten' | 'relax'; packId: string }) =>
      runGovernanceOverlayDryRun(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [...scope, 'audit-trail'] })
    },
  })

  const examMutation = useMutation({
    mutationFn: () => runGovernanceExam({
      simulateFaultyGuideline: injectFault,
    }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [...scope, 'audit-trail'] })
    },
  })

  const retractMutation = useMutation({
    mutationFn: (input: { retracted: boolean; sourceId: string }) =>
      simulateGovernanceGuidelineRetract(input),
    onSuccess: (updated) => {
      queryClient.setQueryData([...scope, 'guidelines'], updated)
      // 同步失效所有门诊/住院专病与指南缓存，临床端返回后立即感知撤回或恢复
      void queryClient.invalidateQueries({
        predicate: (query) => {
          const head = query.queryKey[0]
          if (head === 'disease-pack') return true
          return query.queryKey.some(part => (
            typeof part === 'string' && (part.includes('guideline') || part.includes('disease-pack'))
          ))
        },
      })
      void queryClient.invalidateQueries({ queryKey: [...scope, 'audit-trail'] })
    },
  })

  const totalAuditPages = auditQuery.data
    ? Math.max(1, Math.ceil(auditQuery.data.total / auditQuery.data.pageSize))
    : 1

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div
        className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-4 md:p-6"
        data-testid="disease-governance-page"
      >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon aria-hidden="true" className="size-5 text-info" />
            <h2 className="text-lg font-semibold text-foreground">
              {zh ? '专病管理与上线准入' : 'Disease Pack Governance & Admission'}
            </h2>
            {session.previewMode ? (
              <Badge variant="info">Preview</Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {zh
              ? '面向主任医师、科主任及医院管理团队的专病包安全底线预检、上线准入考场、锁定指南库与全链路脱敏留痕。'
              : 'Clinical governance view for chief physicians and hospital leadership: safety overlay verification, admission exam gates, locked guidelines, and sanitized audit trails.'}
          </p>
        </div>
      </header>

      <Tabs
        onValueChange={(value) => {
          if (value === 'packs' || value === 'exam' || value === 'audit') {
            setActiveTab(value)
          }
        }}
        value={activeTab}
      >
        <TabsList aria-label={zh ? '专病管理标签页' : 'Governance sections'} className="h-auto! flex-wrap">
          <TabsTrigger data-testid="gov-tab-packs" value="packs">
            {zh ? '专病包与安全底线' : 'Packs & Safety Floor'}
          </TabsTrigger>
          <TabsTrigger data-testid="gov-tab-exam" value="exam">
            {zh ? '上线准入考试' : 'Admission Exam'}
          </TabsTrigger>
          <TabsTrigger data-testid="gov-tab-audit" value="audit">
            {zh ? '指南与操作留痕' : 'Guidelines & Audit'}
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: 专病包与安全底线 */}
        <TabsContent className="mt-4 flex flex-col gap-4" value="packs">
          {catalogQuery.isError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '无法读取专病包目录' : 'Failed to load disease pack catalog'}</AlertTitle>
              <AlertDescription>{getWorkspaceErrorMessage(catalogQuery.error, messages)}</AlertDescription>
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3" data-testid="gov-pack-cards">
            {catalogQuery.isPending && packs.length === 0 ? (
              Array.from({ length: 3 }, (_, idx) => (
                <Card key={`pack-skeleton-${idx}`}>
                  <CardHeader className="space-y-2">
                    <Skeleton className="h-4 w-36" />
                    <Skeleton className="h-3 w-48" />
                  </CardHeader>
                  <CardContent className="flex items-center justify-between pt-0">
                    <Skeleton className="h-3 w-24" />
                    <Skeleton className="h-6 w-20" />
                  </CardContent>
                </Card>
              ))
            ) : packs.map(pack => {
              const selected = targetPack?.id === pack.id
              return (
                <Card
                  className={selected ? 'border-info/60 bg-info/5' : undefined}
                  key={pack.id}
                >
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-2">
                      <CardTitle className="text-sm">{zh ? pack.titleZh : pack.titleEn}</CardTitle>
                      <Badge variant={pack.status === 'active' ? (pack.packType === 'recognition' ? 'warning' : 'success') : 'outline'}>
                        {pack.status === 'active'
                          ? (pack.packType === 'recognition'
                              ? (zh ? '早筛中' : 'Screening')
                              : (zh ? '已启用' : 'Active'))
                          : pack.status}
                      </Badge>
                    </div>
                    <CardDescription className="text-xs">
                      {zh
                        ? `${specialtyDisplayZh(pack.specialty)} · 版本 ${pack.version} · ${pack.packType === 'full' ? '完整诊疗路径包' : '早筛识别包'}`
                        : `${pack.specialty} · v${pack.version} · ${pack.packType}`}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex items-center justify-between pt-0">
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {zh ? `覆盖 ${pack.supportedTasks.length} 类临床任务` : `${pack.supportedTasks.length} clinical tasks`}
                    </span>
                    <Button
                      onClick={() => {
                        setSelectedPackId(pack.id)
                        overlayDryRunMutation.reset()
                      }}
                      size="xs"
                      type="button"
                      variant={selected ? 'default' : 'outline'}
                    >
                      {selected ? (zh ? '已选测试目标' : 'Selected') : (zh ? '选为测试目标' : 'Select')}
                    </Button>
                  </CardContent>
                </Card>
              )
            })}
          </div>

          <Card data-testid="gov-overlay-dry-run-card">
            <CardHeader>
              <CardTitle className="text-sm">
                {zh ? '本院安全底线测试（规则只许收紧、不许放松）' : 'Hospital Safety Overlay Dry-Run (Tighten Only)'}
              </CardTitle>
              <CardDescription className="text-xs">
                {targetPack !== undefined
                  ? (zh
                      ? `当前预检对象：${targetPack.titleZh}。纯内存校验本院规则配置（只允许收紧安全阈值、严禁放宽红线），不改写运行态规则。`
                      : `Target pack: ${targetPack.titleEn}. Runs live in-memory safety overlay verification (tighten only) without mutating active config.`)
                  : (zh ? '暂无可预检的已注册专病包。' : 'No registered disease pack available.')}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-testid="gov-overlay-tighten-btn"
                  disabled={targetPack === undefined || overlayDryRunMutation.isPending}
                  onClick={() => {
                    if (targetPack !== undefined) {
                      overlayDryRunMutation.mutate({ mode: 'tighten', packId: targetPack.id })
                    }
                  }}
                  size="sm"
                  type="button"
                >
                  <ShieldCheckIcon aria-hidden="true" data-icon="inline-start" />
                  {zh ? '试调严：本院收紧安全底线' : 'Dry-run tighten safety rule'}
                </Button>
                <Button
                  data-testid="gov-overlay-relax-btn"
                  disabled={targetPack === undefined || overlayDryRunMutation.isPending}
                  onClick={() => {
                    if (targetPack !== undefined) {
                      overlayDryRunMutation.mutate({ mode: 'relax', packId: targetPack.id })
                    }
                  }}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  <ShieldAlertIcon aria-hidden="true" data-icon="inline-start" />
                  {zh ? '试放松：尝试放宽安全红线' : 'Dry-run relax red line'}
                </Button>
              </div>

              {overlayDryRunMutation.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '安全底线预检失败' : 'Dry-run request failed'}</AlertTitle>
                  <AlertDescription>{getWorkspaceErrorMessage(overlayDryRunMutation.error, messages)}</AlertDescription>
                </Alert>
              ) : null}

              {overlayDryRunMutation.data !== undefined ? (
                <Alert
                  data-testid="gov-overlay-result"
                  variant={overlayDryRunMutation.data.allowed ? 'default' : 'destructive'}
                >
                  {overlayDryRunMutation.data.allowed
                    ? <CheckCircle2Icon aria-hidden="true" className="text-success" />
                    : <ShieldAlertIcon aria-hidden="true" />}
                  <AlertTitle>{overlayDryRunMutation.data.summaryZh}</AlertTitle>
                  <AlertDescription className="space-y-1 text-xs">
                    <p>{overlayDryRunMutation.data.detailZh}</p>
                    <p className="text-[11px] opacity-80 tabular-nums">
                      {overlayDryRunMutation.data.allowed
                        ? (zh ? '校验结果：允许应用' : 'Result: Allowed')
                        : (zh ? '校验结果：安全红线硬拦截' : 'Result: Blocked by safety floor')}
                      {' · '}
                      {zh ? `生效红线 ${overlayDryRunMutation.data.effectiveRedLineCount} 条` : `${overlayDryRunMutation.data.effectiveRedLineCount} active red lines`}
                    </p>
                  </AlertDescription>
                </Alert>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: 上线准入考试 */}
        <TabsContent className="mt-4 flex flex-col gap-4" value="exam">
          <Card data-testid="gov-exam-card">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <CardTitle className="text-sm">
                    {zh ? '专病上线准入考场（考不过不准启用）' : 'Disease Pack Admission Exam Gate'}
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {zh
                      ? '确定性零 AI 调用执行全量专病包考核与公共安全陷阱验证，任一红线/指南锚定失败即阻断上线。'
                      : 'Deterministic zero-LLM admission test suite covering disease pack cases and public safety traps.'}
                  </CardDescription>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={injectFault}
                    data-testid="gov-exam-inject-fault"
                    onCheckedChange={(checked) => {
                      setInjectFault(checked)
                      examMutation.reset()
                    }}
                  />
                  <span>{zh ? '模拟注入一条失效指南' : 'Simulate injected faulty guideline'}</span>
                </label>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div>
                <Button
                  data-testid="gov-run-exam-btn"
                  disabled={examMutation.isPending}
                  onClick={() => examMutation.mutate()}
                  size="sm"
                  type="button"
                >
                  <ClipboardCheckIcon aria-hidden="true" data-icon="inline-start" />
                  {examMutation.isPending
                    ? (zh ? '正在运行上线准入考试…' : 'Running admission exam…')
                    : (zh ? '运行上线准入考试' : 'Run admission exam')}
                </Button>
              </div>

              {examMutation.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '准入考试执行失败' : 'Admission exam failed'}</AlertTitle>
                  <AlertDescription>{getWorkspaceErrorMessage(examMutation.error, messages)}</AlertDescription>
                </Alert>
              ) : null}

              {examMutation.data !== undefined ? (
                <div className="flex flex-col gap-3" data-testid="gov-exam-result">
                  <Alert variant={examMutation.data.blocksActivation ? 'destructive' : 'default'}>
                    {examMutation.data.blocksActivation
                      ? <ShieldAlertIcon aria-hidden="true" />
                      : <CheckCircle2Icon aria-hidden="true" className="text-success" />}
                    <AlertTitle>
                      {examMutation.data.blocksActivation
                        ? (zh ? '考试未通过，已禁止上线' : 'Exam failed — activation blocked')
                        : (zh ? '全部通过，允许院内启用' : 'All checks passed — eligible for activation')}
                    </AlertTitle>
                    <AlertDescription className="text-xs">
                      {examMutation.data.summaryZh}
                    </AlertDescription>
                  </Alert>

                  <div className="overflow-x-auto rounded-md border border-border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{zh ? '所属范围' : 'Scope'}</TableHead>
                          <TableHead>{zh ? '考核类别' : 'Category'}</TableHead>
                          <TableHead>{zh ? '归因层级' : 'Layer'}</TableHead>
                          <TableHead>{zh ? '结果' : 'Result'}</TableHead>
                          <TableHead>{zh ? '说明' : 'Detail'}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {examMutation.data.rows.map(row => (
                          <TableRow key={row.id}>
                            <TableCell className="font-medium">{row.packTitleZh}</TableCell>
                            <TableCell>{row.categoryLabelZh}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">{row.layerLabelZh}</TableCell>
                            <TableCell>
                              <Badge variant={row.passed ? 'success' : 'destructive'}>
                                {row.passed ? (zh ? '通过' : 'Pass') : (zh ? '拦截' : 'Blocked')}
                              </Badge>
                            </TableCell>
                            <TableCell className="max-w-md whitespace-normal text-xs text-muted-foreground">{row.detailZh}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 3: 指南与操作留痕 */}
        <TabsContent className="mt-4 flex flex-col gap-4" value="audit">
          <Card data-testid="gov-guidelines-card">
            <CardHeader>
              <CardTitle className="text-sm">
                {zh ? '锁定指南库' : 'Locked Guideline Sources'}
              </CardTitle>
              <CardDescription className="text-xs">
                {zh
                  ? '所有临床循证建议均锚定到只读锁定指南的实体页码；Preview 模式下可演练可逆撤回，临床端将立即进入“原文暂不可用”安全保护态。'
                  : 'All recommendations anchor to immutable locked guidelines; Preview mode supports reversible in-memory retraction.'}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {guidelinesQuery.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '无法读取锁定指南库' : 'Failed to load guidelines'}</AlertTitle>
                  <AlertDescription>{getWorkspaceErrorMessage(guidelinesQuery.error, messages)}</AlertDescription>
                </Alert>
              ) : null}

              {retractMutation.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '演练状态切换失败' : 'Retraction toggle failed'}</AlertTitle>
                  <AlertDescription>{getWorkspaceErrorMessage(retractMutation.error, messages)}</AlertDescription>
                </Alert>
              ) : null}

              <div className="overflow-x-auto rounded-md border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{zh ? '指南名称' : 'Guideline'}</TableHead>
                      <TableHead>{zh ? '页码' : 'Pages'}</TableHead>
                      <TableHead>{zh ? '关联专病' : 'Linked Packs'}</TableHead>
                      <TableHead>{zh ? '状态' : 'Status'}</TableHead>
                      <TableHead className="text-right">{zh ? '操作' : 'Actions'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {guidelinesQuery.isPending ? (
                      Array.from({ length: 3 }, (_, idx) => (
                        <TableRow key={`guide-skeleton-${idx}`}>
                          <TableCell colSpan={5}><Skeleton className="h-5 w-full" /></TableCell>
                        </TableRow>
                      ))
                    ) : guidelineItems.map(item => (
                      <TableRow data-testid={`gov-guideline-row-${item.sourceId}`} key={item.sourceId}>
                        <TableCell className="max-w-md whitespace-normal font-medium">
                          <div>{item.title}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {item.version} · {item.publisher}
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">{item.locator}</TableCell>
                        <TableCell className="whitespace-normal text-xs text-muted-foreground">
                          {item.packTitlesZh.join('、')}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={item.status === 'active'
                              ? 'success'
                              : item.status === 'retracted-preview'
                                ? 'destructive'
                                : 'outline'}
                          >
                            {item.status === 'active'
                              ? (zh ? '生效中' : 'Active')
                              : item.status === 'retracted-preview'
                                ? (zh ? '已模拟撤回' : 'Retracted (Preview)')
                                : (zh ? '本地未挂载原文' : 'Source not mounted')}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1.5">
                            <Button
                              data-testid={`gov-guideline-inspect-${item.sourceId}`}
                              onClick={() => setInspectGuideline(item)}
                              size="xs"
                              type="button"
                              variant="outline"
                            >
                              <BookOpenIcon aria-hidden="true" data-icon="inline-start" />
                              {zh ? '核对原文' : 'Inspect'}
                            </Button>
                            {guidelinesQuery.data?.previewRetractionSupported ? (
                              <Button
                                data-testid={`gov-guideline-retract-${item.sourceId}`}
                                disabled={retractMutation.isPending}
                                onClick={() => retractMutation.mutate({
                                  retracted: !item.retractedInPreview,
                                  sourceId: item.sourceId,
                                })}
                                size="xs"
                                type="button"
                                variant={item.retractedInPreview ? 'default' : 'destructive'}
                              >
                                {item.retractedInPreview ? (
                                  <>
                                    <RotateCcwIcon aria-hidden="true" data-icon="inline-start" />
                                    {zh ? '恢复生效' : 'Restore'}
                                  </>
                                ) : (
                                  zh ? '模拟撤回' : 'Simulate retract'
                                )}
                              </Button>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>

          <Card data-testid="gov-audit-card">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-1">
                  <CardTitle className="text-sm">
                    {zh ? '操作留痕（实时脱敏同步）' : 'Sanitized Audit Trail'}
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {zh
                      ? '记录临床医生、AI 助手与安全守卫的关键操作事件；仅展示脱敏元数据，不包含患者隐私或隐藏病例真值。'
                      : 'Tamper-evident audit events across clinicians, assistants, and safety gates (sanitized metadata only).'}
                  </CardDescription>
                </div>
                <Button
                  disabled={auditQuery.isFetching}
                  onClick={() => void auditQuery.refetch()}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
                  {zh ? '刷新留痕' : 'Refresh'}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {auditQuery.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '无法读取操作留痕' : 'Failed to load audit trail'}</AlertTitle>
                  <AlertDescription>{getWorkspaceErrorMessage(auditQuery.error, messages)}</AlertDescription>
                </Alert>
              ) : null}

              <div className="overflow-x-auto rounded-md border border-border">
                <Table className="tabular-nums">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-36">{zh ? '时间' : 'Time'}</TableHead>
                      <TableHead className="w-36">{zh ? '执行方' : 'Actor'}</TableHead>
                      <TableHead>{zh ? '业务操作' : 'Operation'}</TableHead>
                      <TableHead className="w-24">{zh ? '结果' : 'Outcome'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {auditQuery.isPending ? (
                      Array.from({ length: 4 }, (_, idx) => (
                        <TableRow key={`audit-skeleton-${idx}`}>
                          <TableCell colSpan={4}><Skeleton className="h-5 w-full" /></TableCell>
                        </TableRow>
                      ))
                    ) : auditItems.length === 0 ? (
                      <TableRow>
                        <TableCell className="text-center text-xs text-muted-foreground" colSpan={4}>
                          {zh ? '当前数据世代暂无操作留痕。' : 'No audit events recorded in this epoch yet.'}
                        </TableCell>
                      </TableRow>
                    ) : auditItems.map(event => (
                      <TableRow data-audit-operation={event.operation} key={event.auditId}>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {formatAuditTimestamp(event.timestamp)}
                        </TableCell>
                        <TableCell>
                          <Badge variant={auditActorVariant(event.actorCategory)}>
                            {event.actorLabelZh}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <div className="text-xs font-medium text-foreground">{event.operationLabelZh}</div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={event.outcome === 'success' ? 'success' : 'destructive'}>
                            {event.outcome === 'success' ? (zh ? '通过' : 'Success') : (zh ? '拦截/拒绝' : event.outcome)}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {totalAuditPages > 1 ? (
                <div className="flex items-center justify-end gap-2 text-xs">
                  <Button
                    disabled={auditPage <= 1}
                    onClick={() => setAuditPage(prev => Math.max(1, prev - 1))}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {zh ? '上一页' : 'Previous'}
                  </Button>
                  <span className="text-muted-foreground tabular-nums">
                    {auditPage} / {totalAuditPages}
                  </span>
                  <Button
                    disabled={auditPage >= totalAuditPages}
                    onClick={() => setAuditPage(prev => Math.min(totalAuditPages, prev + 1))}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {zh ? '下一页' : 'Next'}
                  </Button>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Sheet onOpenChange={open => { if (!open) setInspectGuideline(null) }} open={inspectGuideline !== null}>
        <SheetContent
          className="flex w-full flex-col gap-0 p-0 sm:max-w-lg"
          data-testid="gov-guideline-drawer"
          side="right"
        >
          <SheetHeader className="border-b border-border pr-12">
            <SheetTitle>{inspectGuideline?.title ?? (zh ? '指南原文核对' : 'Guideline Source')}</SheetTitle>
            <SheetDescription>
              {inspectGuideline
                ? `${inspectGuideline.version} · ${inspectGuideline.publisher} · ${inspectGuideline.locator}`
                : ''}
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
            {inspectGuideline?.retractedInPreview ? (
              <Alert variant="destructive">
                <ShieldAlertIcon aria-hidden="true" />
                <AlertTitle>{zh ? '当前处于模拟撤回保护态' : 'Simulated retraction active'}</AlertTitle>
                <AlertDescription>
                  {zh
                    ? '该指南已在 Preview 演练中模拟撤回，临床端关联专题与提示建议已自动停用；点击“恢复生效”可立即还原。'
                    : 'Retracted in Preview sandbox; linked clinical guidance is paused until restored.'}
                </AlertDescription>
              </Alert>
            ) : null}
            {inspectGuideline && inspectGuideline.passages.length > 0 ? (
              inspectGuideline.passages.map((passage, index) => (
                <article
                  className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-3"
                  key={`${inspectGuideline.sourceId}-${index}`}
                >
                  <Badge className="self-start" variant="outline">{passage.locator}</Badge>
                  <blockquote className="border-l-2 border-border pl-3 leading-relaxed whitespace-pre-wrap text-foreground">
                    {passage.text}
                  </blockquote>
                </article>
              ))
            ) : (
              <p className="text-muted-foreground">
                {zh
                  ? '本运行环境未挂载只读指南全文库（.data/clinmesh-guidelines.sqlite），仅展示已锁定的页码与关联专病元数据。'
                  : 'Read-only guideline corpus database is not mounted in this environment; showing locked metadata only.'}
              </p>
            )}
          </div>
        </SheetContent>
      </Sheet>
      </div>
    </div>
  )
}
