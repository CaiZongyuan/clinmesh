import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { CDS_PORT } from '../cds/ports.ts'
import { DIAGNOSTICS_PORT } from '../diagnostics/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createPharmacyRouter } from './http/routes.ts'
import {
  PHARMACY_DOMAIN_EVENTS,
  PHARMACY_INPATIENT_EXECUTION_ADMINISTERED_EVENT,
  PHARMACY_INPATIENT_EXECUTION_DISPENSED_EVENT,
  PHARMACY_INPATIENT_ORDER_ISSUED_EVENT,
  PHARMACY_PORT,
  PHARMACY_PRESCRIPTION_DISPENSED_EVENT,
  PHARMACY_PRESCRIPTION_ISSUED_EVENT,
  PHARMACY_PRESCRIPTION_WITHDRAWN_EVENT,
  type PharmacyPort,
} from './ports.ts'

export interface CreatePharmacyModuleOptions {
  readonly pharmacy: PharmacyPort
}

const PHARMACY_OWNED_TABLES = getTablesByOwner('pharmacy')

const PHARMACY_MODULE_METADATA = {
  id: 'pharmacy',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'billing', 'cds', 'diagnostics'],
  ownedTables: PHARMACY_OWNED_TABLES,
  providesPorts: [PHARMACY_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, BILLING_PORT, CDS_PORT, DIAGNOSTICS_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function registerPharmacyDomainEvents(
  context: Parameters<ModuleDefinition['register']>[0],
  pharmacy: PharmacyPort,
): void {
  const registered = new Set(context.events.registeredKinds())
  if (!registered.has(PHARMACY_PRESCRIPTION_ISSUED_EVENT.kind)) {
    context.events.registerEvent(PHARMACY_PRESCRIPTION_ISSUED_EVENT)
  }
  if (!registered.has(PHARMACY_PRESCRIPTION_DISPENSED_EVENT.kind)) {
    context.events.registerEvent(PHARMACY_PRESCRIPTION_DISPENSED_EVENT)
  }
  if (!registered.has(PHARMACY_PRESCRIPTION_WITHDRAWN_EVENT.kind)) {
    context.events.registerEvent(PHARMACY_PRESCRIPTION_WITHDRAWN_EVENT)
  }
  if (!registered.has(PHARMACY_INPATIENT_ORDER_ISSUED_EVENT.kind)) {
    context.events.registerEvent(PHARMACY_INPATIENT_ORDER_ISSUED_EVENT)
  }
  if (!registered.has(PHARMACY_INPATIENT_EXECUTION_DISPENSED_EVENT.kind)) {
    context.events.registerEvent(PHARMACY_INPATIENT_EXECUTION_DISPENSED_EVENT)
  }
  if (!registered.has(PHARMACY_INPATIENT_EXECUTION_ADMINISTERED_EVENT.kind)) {
    context.events.registerEvent(PHARMACY_INPATIENT_EXECUTION_ADMINISTERED_EVENT)
  }
  pharmacy.attachEventBus(context.events)
}

export function createPharmacyModule(options: CreatePharmacyModuleOptions): ModuleDefinition {
  return {
    ...PHARMACY_MODULE_METADATA,
    register(context) {
      context.ports.register(PHARMACY_PORT, options.pharmacy, { providerModuleId: 'pharmacy' })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(BILLING_PORT)
      context.ports.resolve(CDS_PORT)
      context.ports.resolve(DIAGNOSTICS_PORT)

      registerPharmacyDomainEvents(context, options.pharmacy)

      context.mountRoutes('/', createPharmacyRouter({
        identity,
        pharmacy: options.pharmacy,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Pharmacy module ready',
          details: {
            ownedTableCount: PHARMACY_OWNED_TABLES.length,
            domainEventCount: PHARMACY_DOMAIN_EVENTS.length,
          },
        }),
        shutdown: () => {
          options.pharmacy.detachEventBus()
        },
      }
    },
  }
}

export const pharmacyModule: ModuleDefinition = {
  ...PHARMACY_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(PHARMACY_PORT)) {
      throw new Error('pharmacyModule requires createPharmacyModule({ pharmacy }) to supply a PharmacyPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    context.ports.resolve(BILLING_PORT)
    context.ports.resolve(CDS_PORT)
    context.ports.resolve(DIAGNOSTICS_PORT)
    const pharmacy = context.ports.resolve(PHARMACY_PORT)

    registerPharmacyDomainEvents(context, pharmacy)

    context.mountRoutes('/', createPharmacyRouter({
      identity,
      pharmacy,
    }))

    return {
      healthCheck: () => ({
        ok: true,
        message: 'Pharmacy module ready',
        details: {
          ownedTableCount: PHARMACY_OWNED_TABLES.length,
          domainEventCount: PHARMACY_DOMAIN_EVENTS.length,
        },
      }),
      shutdown: () => {
        pharmacy.detachEventBus()
      },
    }
  },
}
