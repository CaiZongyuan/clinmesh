import {
  actorInboxItemSchema,
  automationCadenceKindSchema,
  automationScheduleSchema,
} from '@clinmesh/contracts/automation'
import { Command, Option } from 'commander'
import { z } from 'zod'
import type { PlatformCliBridge } from './apps-cli.ts'

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) {
    throw new Error(`Missing ${name} command context`)
  }
  return command
}

const genericJsonSchema = z.record(z.string(), z.unknown())

export function registerAutomationCommands(
  program: Command,
  bridge: PlatformCliBridge,
): void {
  const automation = program
    .command('automation')
    .description('定时提醒、周期前沿简报调度与个人待办收件箱管理')

  const schedules = automation
    .command('schedules')
    .description('持久化定时任务管理（list / create / pause / resume / delete）')

  schedules
    .command('list')
    .description('列出当前工作区及本人的定时提醒与周期简报任务')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation schedules list')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'automation.schedules.list',
        '/api/automation/v1/schedules',
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'automation schedules list' })
    })

  schedules
    .command('create')
    .description('创建持久化定时提醒或前沿简报调度任务')
    .requiredOption('--title <title>', '定时任务标题')
    .option('--description <text>', '说明文本')
    .addOption(new Option('--cadence-kind <kind>', '调度类型').choices(['once', 'interval', 'cron']).default('interval'))
    .option('--in-minutes <n>', '单次延迟分钟数（cadenceKind=once）')
    .option('--interval-minutes <n>', '周期间隔分钟数（cadenceKind=interval）')
    .option('--cron-expr <expr>', '5 段 UTC Cron 表达式（cadenceKind=cron）')
    .addOption(
      new Option('--handler-key <key>', '确定性处理器')
        .choices(['reminder.notify', 'retrieval.syncDueSources', 'research.generateDigest', 'research.checkRetractions'])
        .default('reminder.notify'),
    )
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation schedules create')
      const opts = cmd.opts<{
        title: string
        description?: string
        cadenceKind: string
        inMinutes?: string
        intervalMinutes?: string
        cronExpr?: string
        handlerKey: string
        profile: string
      }>()
      const cadenceKind = automationCadenceKindSchema.parse(opts.cadenceKind)
      const data = await bridge.humanMutation(
        opts.profile,
        'automation.schedules.create',
        '/api/automation/v1/schedules',
        {
          title: opts.title,
          ...(opts.description ? { description: opts.description } : {}),
          targetKind: 'deterministic',
          handlerKey: opts.handlerKey,
          cadenceKind,
          ...(opts.inMinutes ? { inMinutes: Number.parseInt(opts.inMinutes, 10) } : {}),
          ...(opts.intervalMinutes ? { intervalMinutes: Number.parseInt(opts.intervalMinutes, 10) } : {}),
          ...(opts.cronExpr ? { cronExpr: opts.cronExpr } : {}),
        },
        z.object({ schedule: automationScheduleSchema }).or(automationScheduleSchema),
      )
      bridge.writeSuccess(data, { command: 'automation schedules create' })
    })

  schedules
    .command('pause')
    .description('暂停指定定时任务')
    .argument('<scheduleId>', '定时任务 ID')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation schedules pause')
      const scheduleId = String(args[0] ?? '')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'automation.schedules.pause',
        `/api/automation/v1/schedules/${encodeURIComponent(scheduleId)}/pause`,
        {},
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'automation schedules pause' })
    })

  schedules
    .command('resume')
    .description('恢复指定定时任务')
    .argument('<scheduleId>', '定时任务 ID')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation schedules resume')
      const scheduleId = String(args[0] ?? '')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'automation.schedules.resume',
        `/api/automation/v1/schedules/${encodeURIComponent(scheduleId)}/resume`,
        {},
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'automation schedules resume' })
    })

  schedules
    .command('delete')
    .description('删除指定定时任务')
    .argument('<scheduleId>', '定时任务 ID')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation schedules delete')
      const scheduleId = String(args[0] ?? '')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanDelete(
        opts.profile,
        'automation.schedules.delete',
        `/api/automation/v1/schedules/${encodeURIComponent(scheduleId)}`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'automation schedules delete' })
    })

  const inbox = automation
    .command('inbox')
    .description('个人提醒与前沿简报收件箱（list / read / snooze）')

  inbox
    .command('list')
    .description('列出当前医生的个人提醒与简报收件箱条目')
    .addOption(new Option('--state <state>', '状态筛选').choices(['all', 'unread', 'read', 'snoozed', 'archived']).default('unread'))
    .option('--limit <n>', '返回条数上限', '20')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation inbox list')
      const opts = cmd.opts<{ state: string; limit: string; profile: string }>()
      const qs = `?state=${encodeURIComponent(opts.state)}&limit=${encodeURIComponent(opts.limit)}`
      const data = await bridge.humanQuery(
        opts.profile,
        'automation.inbox.list',
        `/api/automation/v1/inbox${qs}`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'automation inbox list' })
    })

  inbox
    .command('read')
    .description('将收件箱条目更新为已读（read）或归档（archived）')
    .argument('<inboxItemId>', '收件箱条目 ID')
    .addOption(new Option('--state <state>', '目标状态').choices(['read', 'archived']).default('read'))
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation inbox read')
      const inboxItemId = String(args[0] ?? '')
      const opts = cmd.opts<{ state: 'read' | 'archived'; profile: string }>()
      const data = await bridge.humanPatch(
        opts.profile,
        'automation.inbox.update',
        `/api/automation/v1/inbox/${encodeURIComponent(inboxItemId)}`,
        { state: opts.state },
        z.object({ item: actorInboxItemSchema }).or(actorInboxItemSchema),
      )
      bridge.writeSuccess(data, { command: 'automation inbox read' })
    })

  inbox
    .command('snooze')
    .description('将收件箱提醒延后指定分钟数重新浮现')
    .argument('<inboxItemId>', '收件箱条目 ID')
    .option('--minutes <n>', '延后分钟数', '60')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'automation inbox snooze')
      const inboxItemId = String(args[0] ?? '')
      const opts = cmd.opts<{ minutes: string; profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'automation.inbox.snooze',
        `/api/automation/v1/inbox/${encodeURIComponent(inboxItemId)}/snooze`,
        { minutes: Number.parseInt(opts.minutes, 10) || 60 },
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'automation inbox snooze' })
    })
}
