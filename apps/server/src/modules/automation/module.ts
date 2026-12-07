import type { AutomationSchedule } from '@clinmesh/contracts/automation'
import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { AutomationService, type WebhookFetchLike } from './application/automation-service.ts'
import { createAutomationRouter } from './http/routes.ts'
import { AUTOMATION_PORT, type AutomationPort } from './ports.ts'

export const AUTOMATION_MODULE_METADATA = {
  id: 'automation',
  layer: 3,
  tier: 'domain',
  dependsOn: ['identity', 'data-governance'],
  ownedTables: [
    'automation_inbox_item',
    'automation_notification_delivery',
    'automation_schedule',
    'automation_schedule_run',
    'automation_task',
    'automation_webhook_channel',
  ],
  providesPorts: [AUTOMATION_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateAutomationModuleOptions {
  readonly database: ClinMeshDatabase
  readonly now?: (() => Date) | undefined
  readonly fetchImpl?: WebhookFetchLike | undefined
  readonly allowLoopbackWebhooks?: boolean | undefined
  readonly permissionChecker?: ((schedule: AutomationSchedule) => boolean | Promise<boolean>) | undefined
  readonly onAttach?: (port: AutomationPort) => void
  readonly onDetach?: () => void
}

export function createAutomationModule(options: CreateAutomationModuleOptions): ModuleDefinition {
  return {
    ...AUTOMATION_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const service = new AutomationService({
        database: options.database,
        dataGovernance,
        now: options.now,
        fetchImpl: options.fetchImpl,
        allowLoopbackWebhooks: options.allowLoopbackWebhooks,
        permissionChecker: options.permissionChecker,
      })
      context.ports.register(AUTOMATION_PORT, service, {
        providerModuleId: 'automation',
      })
      const router = createAutomationRouter({ identity, automation: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Unified durable automation scheduler, coordinated approval tasks & actor inbox',
        }),
        shutdown: () => {
          options.onDetach?.()
        },
      }
    },
  }
}
