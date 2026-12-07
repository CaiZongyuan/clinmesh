import type { SessionContext } from '@clinmesh/contracts/his'
import type { AutomationSchedule } from '@clinmesh/contracts/automation'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Separator } from '@clinmesh/ui/components/separator'
import { Switch } from '@clinmesh/ui/components/switch'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BellRingIcon,
  CheckIcon,
  ChevronDownIcon,
  PlayIcon,
  PlusIcon,
  ShieldAlertIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react'
import { useState } from 'react'
import {
  bootstrapDefaultRadarSubscriptions,
  createAutomationSchedule,
  deleteAutomationSchedule,
  listAutomationSchedules,
  listAutomationTasks,
  listRetrievalSources,
  resolveAutomationTaskApproval,
  runAutomationScheduleNow,
  toggleAutomationSchedule,
} from '../../shell/retrieval-automation-api.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface RemindersSettingsPageProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}

function humanCadence(schedule: AutomationSchedule, zh: boolean): string {
  if (schedule.cadenceKind === 'once') {
    return zh
      ? `单次提醒 · ${schedule.runAt?.slice(0, 16).replace('T', ' ') ?? '待定'}`
      : `Once · ${schedule.runAt?.slice(0, 16) ?? 'pending'}`
  }
  if (schedule.cadenceKind === 'cron') {
    return zh ? `定期计划（${schedule.cronExpr ?? ''}）` : `Scheduled (${schedule.cronExpr ?? ''})`
  }
  const mins = schedule.intervalMinutes ?? 1440
  if (mins >= 10_080) return zh ? '每周一次' : 'Weekly'
  if (mins >= 1440) return zh ? '每天一次' : 'Daily'
  if (mins >= 60) return zh ? `每 ${Math.round(mins / 60)} 小时` : `Every ${Math.round(mins / 60)}h`
  return zh ? `每 ${mins} 分钟` : `Every ${mins}m`
}

export function RemindersSettingsPage({
  locale,
  session,
}: RemindersSettingsPageProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId

  const [createOpen, setCreateOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [preset, setPreset] = useState<'daily-digest' | 'retraction-check' | 'custom-reminder'>('daily-digest')
  const [intervalMinutes, setIntervalMinutes] = useState('1440')
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null)

  const schedulesQuery = useQuery({
    queryKey: ['automation-schedules', workspaceId],
    queryFn: ({ signal }) => listAutomationSchedules(signal),
  })

  const approvalsQuery = useQuery({
    queryKey: ['automation-tasks-blocked', workspaceId],
    queryFn: ({ signal }) => listAutomationTasks('blocked', signal),
  })

  const sourcesQuery = useQuery({
    queryKey: ['retrieval-sources-diagnostics', workspaceId],
    queryFn: ({ signal }) => listRetrievalSources(signal),
  })

  const createMutation = useMutation({
    mutationFn: () => {
      const handlerKey = preset === 'daily-digest'
        ? 'research.generateDigest'
        : preset === 'retraction-check'
          ? 'research.checkRetractions'
          : 'reminder.notify'
      const payload = preset === 'daily-digest' ? { period: 'daily' } : { body: description.trim() || title.trim() }
      return createAutomationSchedule({
        title: title.trim() || (preset === 'daily-digest' ? '每日医学前沿简报' : preset === 'retraction-check' ? '文献库每周撤稿核查' : '临床复查提醒'),
        description: description.trim() || undefined,
        targetKind: 'deterministic',
        handlerKey,
        payload,
        cadenceKind: 'interval',
        intervalMinutes: Math.max(5, Number.parseInt(intervalMinutes, 10) || 1440),
      })
    },
    onSuccess: (res) => {
      setCreateOpen(false)
      setTitle('')
      setDescription('')
      setBanner({ ok: true, text: zh ? `已创建「${res.schedule.title}」。` : `Created "${res.schedule.title}".` })
      void queryClient.invalidateQueries({ queryKey: ['automation-schedules', workspaceId] })
    },
    onError: (err) => {
      setBanner({ ok: false, text: err instanceof Error ? err.message : String(err) })
    },
  })

  const toggleMutation = useMutation({
    mutationFn: (vars: { id: string; active: boolean }) => toggleAutomationSchedule(vars.id, vars.active),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['automation-schedules', workspaceId] })
    },
  })

  const runNowMutation = useMutation({
    mutationFn: (id: string) => runAutomationScheduleNow(id),
    onSuccess: (res) => {
      setBanner({ ok: res.status === 'completed', text: res.summary })
      void queryClient.invalidateQueries({ queryKey: ['automation-schedules', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteAutomationSchedule(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['automation-schedules', workspaceId] })
    },
  })

  const approveMutation = useMutation({
    mutationFn: (vars: { id: string; decision: 'approve' | 'reject' }) =>
      resolveAutomationTaskApproval(vars.id, vars.decision),
    onSuccess: (_res, vars) => {
      setBanner({
        ok: true,
        text: vars.decision === 'approve'
          ? (zh ? '已确认执行，后续步骤将自动继续。' : 'Approved.')
          : (zh ? '已暂不处理该建议。' : 'Dismissed.'),
      })
      void queryClient.invalidateQueries({ queryKey: ['automation-tasks-blocked', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
  })

  const bootstrapDefaultsMutation = useMutation({
    mutationFn: () => bootstrapDefaultRadarSubscriptions(),
    onSuccess: (res) => {
      setBanner({
        ok: true,
        text: zh
          ? `已启用默认医学前沿早报与每周撤稿核查计划（共 ${res.subscriptions.length} 项默认期刊订阅，新增 ${res.created} 项）。`
          : `Default briefings & retraction checks activated (${res.subscriptions.length} subscriptions, ${res.created} newly created).`,
      })
      void queryClient.invalidateQueries({ queryKey: ['automation-schedules', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['retrieval-sources-diagnostics', workspaceId] })
    },
    onError: (err) => {
      setBanner({ ok: false, text: err instanceof Error ? err.message : String(err) })
    },
  })

  const schedules = schedulesQuery.data?.schedules ?? []
  const pendingApprovals = approvalsQuery.data?.tasks ?? []
  const sources = sourcesQuery.data?.sources ?? []

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-6" data-testid="reminders-settings-page">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-xl font-semibold tracking-tight">{zh ? '定时简报与提醒' : 'Reminders & Briefings'}</h2>
          <p className="text-sm text-muted-foreground">
            {zh
              ? '管理您的医学前沿早报、文献撤稿核查与临床随访提醒；助手发起的高风险或知识库更新均需先在此确认。'
              : 'Manage daily medical briefings, retraction checks, clinical reminders, and pending assistant approvals.'}
          </p>
        </div>

        <Dialog onOpenChange={setCreateOpen} open={createOpen}>
          <DialogTrigger render={<Button data-testid="create-reminder-trigger" size="sm" type="button" />}>
            <PlusIcon aria-hidden="true" className="mr-1.5 size-4" />
            {zh ? '新建定时提醒' : 'New Reminder'}
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{zh ? '新建定时简报或提醒' : 'New Schedule or Briefing'}</DialogTitle>
              <DialogDescription>
                {zh ? '设定触发类型与周期，到期后自动推送至顶栏提醒与已绑定的推送通道。' : 'Configure cadence and delivery for your recurring medical briefing or reminder.'}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-1.5">
                <Label>{zh ? '类型' : 'Type'}</Label>
                <Select
                  onValueChange={(v) => {
                    const next = v as typeof preset
                    setPreset(next)
                    if (next === 'retraction-check') setIntervalMinutes('10080')
                    else setIntervalMinutes('1440')
                  }}
                  value={preset}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="daily-digest">{zh ? '定期生成医学前沿简报' : 'Recurring Literature Briefing'}</SelectItem>
                    <SelectItem value="retraction-check">{zh ? '已收藏文献撤稿自动核查' : 'Retraction Alert Check'}</SelectItem>
                    <SelectItem value="custom-reminder">{zh ? '个人临床/科研定时提醒' : 'Personal Clinical Reminder'}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="rem-title">{zh ? '标题' : 'Title'}</Label>
                <Input
                  id="rem-title"
                  onChange={e => setTitle(e.target.value)}
                  placeholder={zh ? '如：每天早上 8 点神经科前沿早报' : 'e.g. Daily Neurology Briefing'}
                  value={title}
                />
              </div>
              <div className="space-y-1.5">
                <Label>{zh ? '频率' : 'Cadence'}</Label>
                <Select onValueChange={v => { if (v) setIntervalMinutes(v) }} value={intervalMinutes}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="60">{zh ? '每小时' : 'Hourly'}</SelectItem>
                    <SelectItem value="1440">{zh ? '每天一次' : 'Daily'}</SelectItem>
                    <SelectItem value="10080">{zh ? '每周一次' : 'Weekly'}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="rem-desc">{zh ? '备注说明（可选）' : 'Notes (Optional)'}</Label>
                <Textarea
                  id="rem-desc"
                  onChange={e => setDescription(e.target.value)}
                  placeholder={zh ? '补充需要关注的病种或提醒内容…' : 'Additional context...'}
                  rows={2}
                  value={description}
                />
              </div>
            </div>
            <DialogFooter>
              <Button onClick={() => setCreateOpen(false)} type="button" variant="ghost">
                {zh ? '取消' : 'Cancel'}
              </Button>
              <Button
                disabled={createMutation.isPending}
                onClick={() => createMutation.mutate()}
                type="button"
              >
                {zh ? '保存并启用' : 'Create'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      {banner ? (
        <Alert variant={banner.ok ? 'default' : 'destructive'}>
          <BellRingIcon className="size-4" />
          <AlertTitle>{banner.ok ? (zh ? '已执行' : 'Done') : (zh ? '提示' : 'Notice')}</AlertTitle>
          <AlertDescription>{banner.text}</AlertDescription>
        </Alert>
      ) : null}

      {/* Pending Human Approvals */}
      {pendingApprovals.length > 0 ? (
        <Card className="border-warning/40 bg-warning/5" data-testid="pending-approvals-card">
          <CardHeader className="pb-3">
            <div className="flex items-center gap-2">
              <ShieldAlertIcon aria-hidden="true" className="size-4 text-warning" />
              <CardTitle className="text-base">{zh ? `待您确认（${pendingApprovals.length} 项）` : `Awaiting Your Approval (${pendingApprovals.length})`}</CardTitle>
            </div>
            <CardDescription>
              {zh ? '以下为助手定时巡检生成的建议操作，在您明确确认前不会写入病历或知识库。' : 'Generated by scheduled assistant checks. Nothing is written until you approve.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="divide-y divide-border pt-0">
            {pendingApprovals.map(task => (
              <div className="flex flex-wrap items-start justify-between gap-4 py-3 first:pt-0 last:pb-0" key={task.id}>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-medium">{task.title}</p>
                  {task.detail ? <p className="text-xs text-muted-foreground">{task.detail}</p> : null}
                  {task.blockReason ? <p className="text-xs text-warning">{task.blockReason}</p> : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    disabled={approveMutation.isPending}
                    onClick={() => approveMutation.mutate({ id: task.id, decision: 'approve' })}
                    size="xs"
                    type="button"
                  >
                    <CheckIcon aria-hidden="true" className="mr-1 size-3.5" />
                    {zh ? '确认执行' : 'Approve'}
                  </Button>
                  <Button
                    disabled={approveMutation.isPending}
                    onClick={() => approveMutation.mutate({ id: task.id, decision: 'reject' })}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <XIcon aria-hidden="true" className="mr-1 size-3.5" />
                    {zh ? '暂不处理' : 'Dismiss'}
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {/* Recurring Schedules & Briefings */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{zh ? '我的定时简报与提醒' : 'My Active Reminders & Briefings'}</CardTitle>
          <CardDescription>
            {zh ? '服务重启后自动持久化恢复，权限变更时自动安全停用。' : 'Persisted across restarts and automatically paused if role permissions change.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          {schedules.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-6 text-center" data-testid="reminders-starter-empty">
              <p className="max-w-md text-sm text-muted-foreground">
                {zh
                  ? '尚未开启定时早报或撤稿核查。点击下方按钮一键启用默认医学配置（NEJM / Nature Medicine 早报 + 每周撤稿核查），或新建自定义提醒。'
                  : 'No active reminders yet. Enable starter medical briefings & weekly retraction checks in one click, or create a custom schedule.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  data-testid="bootstrap-default-reminders-btn"
                  disabled={bootstrapDefaultsMutation.isPending}
                  onClick={() => bootstrapDefaultsMutation.mutate()}
                  size="sm"
                  type="button"
                >
                  <SparklesIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  <span>
                    {bootstrapDefaultsMutation.isPending
                      ? (zh ? '正在启用默认计划…' : 'Setting up…')
                      : (zh ? '一键启用默认早报与撤稿核查' : 'Enable Starter Briefings & Retraction Checks')}
                  </span>
                </Button>
                <Button
                  onClick={() => setCreateOpen(true)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  <span>{zh ? '自定义提醒' : 'Custom Reminder'}</span>
                </Button>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {schedules.map(schedule => (
                <div className="flex flex-wrap items-center justify-between gap-4 py-3.5 first:pt-1 last:pb-1" key={schedule.id}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{schedule.title}</span>
                      <Badge variant="outline">{humanCadence(schedule, zh)}</Badge>
                      {schedule.status === 'revoked' ? (
                        <Badge variant="destructive">{zh ? '权限变更已停用' : 'Revoked'}</Badge>
                      ) : schedule.status === 'paused' ? (
                        <Badge variant="secondary">{zh ? '已暂停' : 'Paused'}</Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {schedule.nextRunAt
                        ? (zh ? `下次运行：${schedule.nextRunAt.slice(0, 16).replace('T', ' ')}` : `Next run: ${schedule.nextRunAt.slice(0, 16)}`)
                        : (schedule.revokeReason ?? (zh ? '已完成或暂停' : 'Completed or paused'))}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Switch
                      aria-label={zh ? `启停 ${schedule.title}` : `Toggle ${schedule.title}`}
                      checked={schedule.status === 'active'}
                      disabled={schedule.status === 'revoked' || toggleMutation.isPending}
                      onCheckedChange={checked => toggleMutation.mutate({ id: schedule.id, active: checked })}
                    />
                    <Button
                      disabled={runNowMutation.isPending || schedule.status === 'revoked'}
                      onClick={() => runNowMutation.mutate(schedule.id)}
                      size="xs"
                      title={zh ? '立即运行一次' : 'Run now'}
                      type="button"
                      variant="outline"
                    >
                      <PlayIcon aria-hidden="true" className="mr-1 size-3" />
                      {zh ? '立即运行' : 'Run'}
                    </Button>
                    <Button
                      aria-label={zh ? `删除 ${schedule.title}` : `Delete ${schedule.title}`}
                      data-agent-confirm="true"
                      onClick={() => deleteMutation.mutate(schedule.id)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2Icon aria-hidden="true" className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Collapsed Admin Diagnostics */}
      <Collapsible>
        <Card>
          <CardHeader className="py-3">
            <CollapsibleTrigger className="flex w-full items-center justify-between">
              <span className="text-sm font-medium text-muted-foreground">
                {zh ? `同步源状态与后台诊断（${sources.length} 个共享源）` : `Background Sync Diagnostics (${sources.length} sources)`}
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-4 text-muted-foreground" />
            </CollapsibleTrigger>
          </CardHeader>
          <CollapsiblePanel>
            <Separator />
            <CardContent className="pt-3">
              {sources.length === 0 ? (
                <p className="text-xs text-muted-foreground">{zh ? '当前工作区暂无共享期刊或 RSS 同步源。' : 'No shared sync sources registered yet.'}</p>
              ) : (
                <div className="divide-y divide-border text-xs">
                  {sources.map(src => (
                    <div className="flex flex-wrap items-center justify-between gap-2 py-2" key={src.id}>
                      <div>
                        <span className="font-medium text-foreground">{src.name}</span>
                        <span className="ml-2 text-muted-foreground">({src.providerId} · {src.totalItemsSynced} items)</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge variant={src.lastStatus === 'error' ? 'destructive' : 'outline'}>
                          {src.lastStatus === 'ok'
                            ? (zh ? '正常' : 'OK')
                            : src.lastStatus === 'error'
                              ? (zh ? '异常' : 'Error')
                              : (zh ? '待同步' : 'Idle')}
                        </Badge>
                        {src.lastSuccessWatermark ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {src.lastSuccessWatermark.slice(0, 16)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </CollapsiblePanel>
        </Card>
      </Collapsible>
    </div>
  )
}
