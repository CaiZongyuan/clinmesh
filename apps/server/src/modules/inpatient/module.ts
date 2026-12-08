import { z } from 'zod'
import {
  getTablesByOwner,
  type ModuleDefinition,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { CDS_PORT } from '../cds/ports.ts'
import {
  INPATIENT_SUBJECT_RESOLVER_PORT,
  type InpatientSubjectResolverPort,
} from '../clinical-evidence/ports.ts'
import { DIAGNOSTICS_PORT } from '../diagnostics/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { OUTPATIENT_PORT } from '../outpatient/ports.ts'
import { PHARMACY_PORT } from '../pharmacy/ports.ts'
import { createInpatientRouter } from './http/routes.ts'
import { InpatientAdmissionRepository } from './infra/inpatient-admission-repository.ts'
import {
  INPATIENT_ADMISSION_CREATED_EVENT,
  INPATIENT_DISCHARGE_SETTLED_EVENT,
  INPATIENT_DOMAIN_EVENTS,
  INPATIENT_PORT,
  INPATIENT_RECORD_ARCHIVED_EVENT,
  INPATIENT_SURGERY_COMPLETED_EVENT,
  INPATIENT_TRANSFER_COMPLETED_EVENT,
  type InpatientPort,
} from './ports.ts'

export interface CreateInpatientModuleOptions {
  readonly inpatient: InpatientPort
  readonly onDrgAgentAnalyze?: (event: OutboxHandlerInput) => Promise<OutboxHandlerResult>
}

const INPATIENT_OWNED_TABLES = getTablesByOwner('inpatient')

const INPATIENT_MODULE_METADATA = {
  id: 'inpatient',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: [
    'identity',
    'hospital-catalog',
    'cds',
    'diagnostics',
    'pharmacy',
    'billing',
    'outpatient',
  ],
  ownedTables: INPATIENT_OWNED_TABLES,
  providesPorts: [INPATIENT_PORT, INPATIENT_SUBJECT_RESOLVER_PORT],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    CDS_PORT,
    DIAGNOSTICS_PORT,
    PHARMACY_PORT,
    BILLING_PORT,
    OUTPATIENT_PORT,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createInpatientSubjectResolver(
  context: Parameters<ModuleDefinition['register']>[0],
): InpatientSubjectResolverPort {
  const admissions = context.unitOfWork === undefined
    ? undefined
    : new InpatientAdmissionRepository(context.unitOfWork.database)
  return {
    resolveInpatientSubject(scope, admissionId) {
      if (admissions === undefined) return undefined
      const row = admissions.findAdmission(scope, admissionId)
      if (row === undefined) return undefined
      const sourceCaseId = admissions.findAdmissionSourceCaseId(scope, admissionId)
      return {
        admissionId: row.admission_id,
        patientId: row.patient_id,
        ...(sourceCaseId === undefined ? {} : { sourceCaseId }),
      }
    },
    listPatientInpatientDischarges(scope, patientId) {
      if (admissions === undefined) return []
      return admissions.listPatientInpatientDischarges(scope, patientId)
    },
  }
}

function registerInpatientDomainEvents(
  context: Parameters<ModuleDefinition['register']>[0],
  inpatient: InpatientPort,
): void {
  const registered = new Set(context.events.registeredKinds())
  if (!registered.has(INPATIENT_ADMISSION_CREATED_EVENT.kind)) {
    context.events.registerEvent(INPATIENT_ADMISSION_CREATED_EVENT)
  }
  if (!registered.has(INPATIENT_TRANSFER_COMPLETED_EVENT.kind)) {
    context.events.registerEvent(INPATIENT_TRANSFER_COMPLETED_EVENT)
  }
  if (!registered.has(INPATIENT_SURGERY_COMPLETED_EVENT.kind)) {
    context.events.registerEvent(INPATIENT_SURGERY_COMPLETED_EVENT)
  }
  if (!registered.has(INPATIENT_DISCHARGE_SETTLED_EVENT.kind)) {
    context.events.registerEvent(INPATIENT_DISCHARGE_SETTLED_EVENT)
  }
  if (!registered.has(INPATIENT_RECORD_ARCHIVED_EVENT.kind)) {
    context.events.registerEvent(INPATIENT_RECORD_ARCHIVED_EVENT)
  }
  inpatient.attachEventBus(context.events)
}

export function createInpatientModule(options: CreateInpatientModuleOptions): ModuleDefinition {
  return {
    ...INPATIENT_MODULE_METADATA,
    register(context) {
      context.ports.register(INPATIENT_PORT, options.inpatient, { providerModuleId: 'inpatient' })
      context.ports.register(
        INPATIENT_SUBJECT_RESOLVER_PORT,
        createInpatientSubjectResolver(context),
        { providerModuleId: 'inpatient' },
      )

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(CDS_PORT)
      context.ports.resolve(DIAGNOSTICS_PORT)
      context.ports.resolve(PHARMACY_PORT)
      context.ports.resolve(BILLING_PORT)
      context.ports.resolve(OUTPATIENT_PORT)

      registerInpatientDomainEvents(context, options.inpatient)

      context.mountRoutes('/', createInpatientRouter({
        identity,
        inpatient: options.inpatient,
      }))

      if (options.onDrgAgentAnalyze !== undefined) {
        const handler = options.onDrgAgentAnalyze
        context.outbox.register({
          kind: 'inpatient.drg.agent.analyze',
          schema: z.unknown(),
          ownerModuleId: 'inpatient',
          handler: event => handler(event),
        })
      }

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Inpatient module ready',
          details: {
            ownedTableCount: INPATIENT_OWNED_TABLES.length,
            domainEventCount: INPATIENT_DOMAIN_EVENTS.length,
            drgEnabled: options.inpatient.drgEnabled,
          },
        }),
        shutdown: () => {
          options.inpatient.detachEventBus()
        },
      }
    },
  }
}

export const inpatientModule: ModuleDefinition = {
  ...INPATIENT_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(INPATIENT_PORT)) {
      throw new Error('inpatientModule requires createInpatientModule({ inpatient }) to supply an InpatientPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    context.ports.resolve(CDS_PORT)
    context.ports.resolve(DIAGNOSTICS_PORT)
    context.ports.resolve(PHARMACY_PORT)
    context.ports.resolve(BILLING_PORT)
    context.ports.resolve(OUTPATIENT_PORT)
    const inpatient = context.ports.resolve(INPATIENT_PORT)
    if (!context.ports.has(INPATIENT_SUBJECT_RESOLVER_PORT)) {
      context.ports.register(
        INPATIENT_SUBJECT_RESOLVER_PORT,
        createInpatientSubjectResolver(context),
        { providerModuleId: 'inpatient' },
      )
    }

    registerInpatientDomainEvents(context, inpatient)

    context.mountRoutes('/', createInpatientRouter({
      identity,
      inpatient,
    }))

    return {
      healthCheck: () => ({
        ok: true,
        message: 'Inpatient module ready',
        details: {
          ownedTableCount: INPATIENT_OWNED_TABLES.length,
          domainEventCount: INPATIENT_DOMAIN_EVENTS.length,
          drgEnabled: inpatient.drgEnabled,
        },
      }),
      shutdown: () => {
        inpatient.detachEventBus()
      },
    }
  },
}
