import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { CDS_PORT } from '../cds/ports.ts'
import { DIAGNOSTICS_PORT } from '../diagnostics/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import { PHARMACY_PORT } from '../pharmacy/ports.ts'
import { resolveClinicalDepartmentScope } from './application/outpatient-workflow-context.ts'
import { createPrevisitRouter } from './http/previsit-routes.ts'
import { createOutpatientRouter } from './http/routes.ts'
import {
  OUTPATIENT_CONSULTATION_STARTED_EVENT,
  OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT,
  OUTPATIENT_DOCUMENT_SIGNED_EVENT,
  OUTPATIENT_DOMAIN_EVENTS,
  OUTPATIENT_ENCOUNTER_COMPLETED_EVENT,
  OUTPATIENT_PORT,
  OUTPATIENT_REGISTRATION_CREATED_EVENT,
  OUTPATIENT_TRIAGE_RECORDED_EVENT,
  type OutpatientPort,
} from './ports.ts'

export interface CreateOutpatientModuleOptions {
  readonly outpatient: OutpatientPort
}

const OUTPATIENT_OWNED_TABLES = getTablesByOwner('outpatient')

const OUTPATIENT_MODULE_METADATA = {
  id: 'outpatient',
  layer: 2,
  tier: 'domain',
  dependsOn: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing'],
  ownedTables: OUTPATIENT_OWNED_TABLES,
  providesPorts: [OUTPATIENT_PORT],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    CDS_PORT,
    DIAGNOSTICS_PORT,
    PHARMACY_PORT,
    BILLING_PORT,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

function registerOutpatientDomainEvents(
  context: Parameters<ModuleDefinition['register']>[0],
  outpatient: OutpatientPort,
): void {
  const registered = new Set(context.events.registeredKinds())
  if (!registered.has(OUTPATIENT_REGISTRATION_CREATED_EVENT.kind)) {
    context.events.registerEvent(OUTPATIENT_REGISTRATION_CREATED_EVENT)
  }
  if (!registered.has(OUTPATIENT_TRIAGE_RECORDED_EVENT.kind)) {
    context.events.registerEvent(OUTPATIENT_TRIAGE_RECORDED_EVENT)
  }
  if (!registered.has(OUTPATIENT_CONSULTATION_STARTED_EVENT.kind)) {
    context.events.registerEvent(OUTPATIENT_CONSULTATION_STARTED_EVENT)
  }
  if (!registered.has(OUTPATIENT_DOCUMENT_SIGNED_EVENT.kind)) {
    context.events.registerEvent(OUTPATIENT_DOCUMENT_SIGNED_EVENT)
  }
  if (!registered.has(OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT.kind)) {
    context.events.registerEvent(OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT)
  }
  if (!registered.has(OUTPATIENT_ENCOUNTER_COMPLETED_EVENT.kind)) {
    context.events.registerEvent(OUTPATIENT_ENCOUNTER_COMPLETED_EVENT)
  }
  outpatient.attachEventBus(context.events)
}

export function createOutpatientModule(options: CreateOutpatientModuleOptions): ModuleDefinition {
  return {
    ...OUTPATIENT_MODULE_METADATA,
    register(context) {
      context.ports.register(OUTPATIENT_PORT, options.outpatient, { providerModuleId: 'outpatient' })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(CDS_PORT)
      context.ports.resolve(DIAGNOSTICS_PORT)
      context.ports.resolve(PHARMACY_PORT)
      context.ports.resolve(BILLING_PORT)

      registerOutpatientDomainEvents(context, options.outpatient)

      const channel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
      let registeredPrevisitResolver = false
      if (channel !== undefined && options.outpatient.previsit !== undefined && options.outpatient.findPrevisitRegistration !== undefined) {
        const findPrevisitRegistration = options.outpatient.findPrevisitRegistration.bind(options.outpatient)
        channel.registerResolver('previsit', (target, issuer) => {
          const visit = findPrevisitRegistration(target)
          if (visit === undefined) return undefined
          const departmentScope = resolveClinicalDepartmentScope(issuer?.organizationId)
          const canIssue = issuer?.roleCode === 'registrar'
            || ((issuer?.roleCode === 'triage-nurse' || issuer?.roleCode === 'outpatient-doctor')
              && (departmentScope === undefined || departmentScope === visit.departmentId))
          return { ...visit, canIssue }
        })
        registeredPrevisitResolver = true
        context.mountRoutes('/', createPrevisitRouter({
          identity,
          channel,
          previsit: options.outpatient.previsit,
        }))
      }

      context.mountRoutes('/', createOutpatientRouter({
        identity,
        outpatient: options.outpatient,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Outpatient module ready',
          details: {
            ownedTableCount: OUTPATIENT_OWNED_TABLES.length,
            domainEventCount: OUTPATIENT_DOMAIN_EVENTS.length,
          },
        }),
        shutdown: () => {
          if (registeredPrevisitResolver) {
            channel?.unregisterResolver('previsit')
            registeredPrevisitResolver = false
          }
          options.outpatient.detachEventBus()
        },
      }
    },
  }
}

export const outpatientModule: ModuleDefinition = {
  ...OUTPATIENT_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(OUTPATIENT_PORT)) {
      throw new Error('outpatientModule requires createOutpatientModule({ outpatient }) to supply an OutpatientPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    context.ports.resolve(CDS_PORT)
    context.ports.resolve(DIAGNOSTICS_PORT)
    context.ports.resolve(PHARMACY_PORT)
    context.ports.resolve(BILLING_PORT)
    const outpatient = context.ports.resolve(OUTPATIENT_PORT)

    registerOutpatientDomainEvents(context, outpatient)

    context.mountRoutes('/', createOutpatientRouter({
      identity,
      outpatient,
    }))

    return {
      healthCheck: () => ({
        ok: true,
        message: 'Outpatient module ready',
        details: {
          ownedTableCount: OUTPATIENT_OWNED_TABLES.length,
          domainEventCount: OUTPATIENT_DOMAIN_EVENTS.length,
        },
      }),
      shutdown: () => {
        outpatient.detachEventBus()
      },
    }
  },
}
