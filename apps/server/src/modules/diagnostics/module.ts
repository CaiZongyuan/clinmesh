import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createDiagnosticsRouter } from './http/routes.ts'
import {
  DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
  DIAGNOSTICS_DOMAIN_EVENTS,
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_REPORT_ACKNOWLEDGED_EVENT,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  DIAGNOSTICS_REQUEST_CREATED_EVENT,
  DIAGNOSTICS_REQUEST_STATUS_CHANGED_EVENT,
  type DiagnosticsPort,
} from './ports.ts'

export interface CreateDiagnosticsModuleOptions {
  readonly diagnostics: DiagnosticsPort
}

const DIAGNOSTICS_OWNED_TABLES = getTablesByOwner('diagnostics')

const DIAGNOSTICS_MODULE_METADATA = {
  id: 'diagnostics',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'billing'],
  ownedTables: DIAGNOSTICS_OWNED_TABLES,
  providesPorts: [DIAGNOSTICS_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, BILLING_PORT],
  publishesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK],
} as const satisfies Omit<ModuleDefinition, 'register'>

function registerDiagnosticsDomainEvents(
  context: Parameters<ModuleDefinition['register']>[0],
  diagnostics: DiagnosticsPort,
): void {
  const registered = new Set(context.events.registeredKinds())
  if (!registered.has(DIAGNOSTICS_REQUEST_CREATED_EVENT.kind)) {
    context.events.registerEvent(DIAGNOSTICS_REQUEST_CREATED_EVENT)
  }
  if (!registered.has(DIAGNOSTICS_REQUEST_STATUS_CHANGED_EVENT.kind)) {
    context.events.registerEvent(DIAGNOSTICS_REQUEST_STATUS_CHANGED_EVENT)
  }
  if (!registered.has(DIAGNOSTICS_REPORT_ACKNOWLEDGED_EVENT.kind)) {
    context.events.registerEvent(DIAGNOSTICS_REPORT_ACKNOWLEDGED_EVENT)
  }
  if (!registered.has(DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT.kind)) {
    context.events.registerEvent(DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT)
  }
  diagnostics.attachEventBus(context.events)
}

export function createDiagnosticsModule(options: CreateDiagnosticsModuleOptions): ModuleDefinition {
  return {
    ...DIAGNOSTICS_MODULE_METADATA,
    register(context) {
      context.ports.register(DIAGNOSTICS_PORT, options.diagnostics, { providerModuleId: 'diagnostics' })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(BILLING_PORT)

      registerDiagnosticsDomainEvents(context, options.diagnostics)

      context.mountRoutes('/', createDiagnosticsRouter({
        identity,
        diagnostics: options.diagnostics,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Diagnostics module ready',
          details: {
            ownedTableCount: DIAGNOSTICS_OWNED_TABLES.length,
            domainEventCount: DIAGNOSTICS_DOMAIN_EVENTS.length,
          },
        }),
        shutdown: () => {
          options.diagnostics.detachEventBus()
        },
      }
    },
  }
}

export const diagnosticsModule: ModuleDefinition = {
  ...DIAGNOSTICS_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(DIAGNOSTICS_PORT)) {
      throw new Error('diagnosticsModule requires createDiagnosticsModule({ diagnostics }) to supply a DiagnosticsPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    context.ports.resolve(BILLING_PORT)
    const diagnostics = context.ports.resolve(DIAGNOSTICS_PORT)

    registerDiagnosticsDomainEvents(context, diagnostics)

    context.mountRoutes('/', createDiagnosticsRouter({
      identity,
      diagnostics,
    }))

    return {
      healthCheck: () => ({
        ok: true,
        message: 'Diagnostics module ready',
        details: {
          ownedTableCount: DIAGNOSTICS_OWNED_TABLES.length,
          domainEventCount: DIAGNOSTICS_DOMAIN_EVENTS.length,
        },
      }),
      shutdown: () => {
        diagnostics.detachEventBus()
      },
    }
  },
}
