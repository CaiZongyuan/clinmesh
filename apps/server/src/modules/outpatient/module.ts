import {
  getTablesByOwner,
  type ModuleDefinition,
  type ModuleLinkContext,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { CDS_PORT } from '../cds/ports.ts'
import {
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  type OutpatientSubjectResolverPort,
} from '../clinical-evidence/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_PUBLISHED_HOOK } from '../diagnostics/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { PHARMACY_PORT } from '../pharmacy/ports.ts'
import { createOutpatientRouter } from './http/routes.ts'
import { OutpatientCaseRepository } from './infra/outpatient-case-repository.ts'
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
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'cds', 'diagnostics', 'pharmacy', 'billing'],
  ownedTables: OUTPATIENT_OWNED_TABLES,
  providesPorts: [OUTPATIENT_PORT, OUTPATIENT_SUBJECT_RESOLVER_PORT],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    CDS_PORT,
    DIAGNOSTICS_PORT,
    PHARMACY_PORT,
    BILLING_PORT,
  ],
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createOutpatientSubjectResolver(
  context: Parameters<ModuleDefinition['register']>[0],
): OutpatientSubjectResolverPort {
  const cases = context.unitOfWork === undefined
    ? undefined
    : new OutpatientCaseRepository(context.unitOfWork.database)
  return {
    resolveOutpatientSubject(scope, caseId) {
      if (cases === undefined) return undefined
      const row = cases.findCaseById(scope, caseId)
      if (row === undefined) return undefined
      const arrivedAt = cases.findCaseArrivedAt(scope, caseId)
      const revisitSourceCaseId = cases.findOutpatientCaseSourceId(scope, caseId)
      return {
        caseId: row.case_id,
        encounterId: row.encounter_id,
        patientId: row.patient_id,
        ...(arrivedAt === undefined ? {} : { arrivedAt }),
        ...(revisitSourceCaseId === undefined ? {} : { revisitSourceCaseId }),
      }
    },
    listPatientOutpatientEncounters(scope, patientId) {
      if (cases === undefined) return []
      return cases.listPatientOutpatientEncounters(scope, patientId)
    },
  }
}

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

function linkOutpatientHooks(
  context: ModuleLinkContext,
  outpatient: OutpatientPort,
): void {
  const inTransactionHooks = context.kernel.inTransactionHooks
  if (inTransactionHooks === undefined) {
    throw new Error(
      'outpatient module requires kernel.inTransactionHooks during link() to subscribe to diagnostics.report-published',
    )
  }
  inTransactionHooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
    subscriberModuleId: 'outpatient',
    handler: (payload, hookContext) => {
      // 仅检验报告以报告卡形式注入门诊医患对话；功能检查、放射与病理报告不注入患者对话卡片。
      if (payload.kind !== 'laboratory') return
      outpatient.appendReportCardTurn(
        hookContext.transaction,
        payload.context,
        payload.caseId,
        {
          reportName: payload.reportName ?? '检验报告',
          reportReference: payload.reportReference,
        },
      )
    },
  })
}

export function createOutpatientModule(options: CreateOutpatientModuleOptions): ModuleDefinition {
  return {
    ...OUTPATIENT_MODULE_METADATA,
    register(context) {
      context.ports.register(OUTPATIENT_PORT, options.outpatient, { providerModuleId: 'outpatient' })
      context.ports.register(
        OUTPATIENT_SUBJECT_RESOLVER_PORT,
        createOutpatientSubjectResolver(context),
        { providerModuleId: 'outpatient' },
      )

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(CDS_PORT)
      context.ports.resolve(DIAGNOSTICS_PORT)
      context.ports.resolve(PHARMACY_PORT)
      context.ports.resolve(BILLING_PORT)

      registerOutpatientDomainEvents(context, options.outpatient)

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
        close: () => {
          options.outpatient.detachEventBus()
        },
      }
    },
    link(context) {
      linkOutpatientHooks(context, options.outpatient)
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
    if (!context.ports.has(OUTPATIENT_SUBJECT_RESOLVER_PORT)) {
      context.ports.register(
        OUTPATIENT_SUBJECT_RESOLVER_PORT,
        createOutpatientSubjectResolver(context),
        { providerModuleId: 'outpatient' },
      )
    }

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
      close: () => {
        outpatient.detachEventBus()
      },
    }
  },
  link(context) {
    linkOutpatientHooks(context, context.ports.resolve(OUTPATIENT_PORT))
  },
}
