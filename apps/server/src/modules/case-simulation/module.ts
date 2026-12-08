import {
  getTablesByOwner,
  WorkspaceRepository,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  type ClinicalEvidencePort,
} from '../clinical-evidence/ports.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { DIAGNOSTICS_PORT, DiagnosticsRepository } from '../diagnostics/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { INPATIENT_PORT } from '../inpatient/ports.ts'
import { OUTPATIENT_PORT } from '../outpatient/ports.ts'
import { PHARMACY_PORT } from '../pharmacy/ports.ts'
import {
  registerSimulationOutboxHandlers,
  SIMULATION_OUTBOX_HANDLER_KINDS,
} from './application/simulation-outbox-handlers.ts'
import { createSyntheticExternalVisibleHistoryReader } from './application/synthetic-external-evidence-reader.ts'
import { createCaseSimulationRouter } from './http/routes.ts'
import {
  CASE_SIMULATION_DOMAIN_EVENTS,
  CASE_SIMULATION_PORT,
  SCENARIO_EPOCH_RESET_EVENT,
  SCENARIO_INSTALLED_EVENT,
  SYNTHETIC_CASE_STARTED_EVENT,
  type CaseSimulationAiPort,
  type CaseSimulationPort,
} from './ports.ts'

export interface CreateCaseSimulationModuleOptions {
  readonly ai?: CaseSimulationAiPort | undefined
  readonly aiTimeoutMs?: number | undefined
  readonly caseSimulation: CaseSimulationPort
  readonly diagnosticsRepo?: DiagnosticsRepository | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly processLisOrder?: Parameters<typeof registerSimulationOutboxHandlers>[1]['processLisOrder']
  readonly workspaceRepo?: WorkspaceRepository | undefined
}

const CASE_SIMULATION_OWNED_TABLES = getTablesByOwner('case-simulation')

const CASE_SIMULATION_MODULE_METADATA = {
  id: 'case-simulation',
  layer: 3,
  tier: 'domain',
  worlds: ['sandbox'],
  requires: [
    'identity',
    'hospital-catalog',
    'data-governance',
    'diagnostics',
    'pharmacy',
    'outpatient',
    'inpatient',
  ],
  optionalConsumes: ['clinical-evidence'],
  ownedTables: CASE_SIMULATION_OWNED_TABLES,
  providesPorts: [CASE_SIMULATION_PORT],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    DATA_GOVERNANCE_PORT,
    DIAGNOSTICS_PORT,
    PHARMACY_PORT,
    OUTPATIENT_PORT,
    INPATIENT_PORT,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

function registerCaseSimulationDomainEvents(
  context: Parameters<ModuleDefinition['register']>[0],
  caseSimulation: CaseSimulationPort,
): void {
  const registered = new Set(context.events.registeredKinds())
  if (!registered.has(SCENARIO_EPOCH_RESET_EVENT.kind)) {
    context.events.registerEvent(SCENARIO_EPOCH_RESET_EVENT)
  }
  if (!registered.has(SCENARIO_INSTALLED_EVENT.kind)) {
    context.events.registerEvent(SCENARIO_INSTALLED_EVENT)
  }
  if (!registered.has(SYNTHETIC_CASE_STARTED_EVENT.kind)) {
    context.events.registerEvent(SYNTHETIC_CASE_STARTED_EVENT)
  }
  caseSimulation.attachEventBus(context.events)
}

export function createCaseSimulationModule(options: CreateCaseSimulationModuleOptions): ModuleDefinition {
  return {
    ...CASE_SIMULATION_MODULE_METADATA,
    register(context) {
      context.ports.register(CASE_SIMULATION_PORT, options.caseSimulation, {
        providerModuleId: 'case-simulation',
      })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(DATA_GOVERNANCE_PORT)
      const diagnostics = context.ports.resolve(DIAGNOSTICS_PORT)
      context.ports.resolve(PHARMACY_PORT)
      context.ports.resolve(OUTPATIENT_PORT)
      context.ports.resolve(INPATIENT_PORT)

      registerCaseSimulationDomainEvents(context, options.caseSimulation)

      context.mountRoutes('/', createCaseSimulationRouter({
        identity,
        caseSimulation: options.caseSimulation,
      }))

      const diagnosticsRepo = options.diagnosticsRepo
        ?? (context.unitOfWork === undefined ? undefined : new DiagnosticsRepository(context.unitOfWork.database))
      const workspaceRepo = options.workspaceRepo
        ?? context.unitOfWork?.workspaces
        ?? (context.unitOfWork === undefined ? undefined : new WorkspaceRepository(context.unitOfWork.database))

      registerSimulationOutboxHandlers(context.outbox, {
        ai: options.ai,
        aiTimeoutMs: options.aiTimeoutMs,
        caseSimulation: options.caseSimulation,
        diagnostics,
        diagnosticsRepo,
        generationAbortSignal: options.generationAbortSignal,
        identity,
        processLisOrder: options.processLisOrder,
        workspaceRepo,
      })

      let linkedClinicalEvidence: ClinicalEvidencePort | undefined
      return {
        link(linkContext) {
          if (linkContext.unitOfWork === undefined) return
          const clinicalEvidence = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
          if (clinicalEvidence === undefined) return
          const reader = createSyntheticExternalVisibleHistoryReader(linkContext.unitOfWork.database)
          clinicalEvidence.attachExternalVisibleHistoryReader(reader)
          linkedClinicalEvidence = clinicalEvidence
        },
        healthCheck: () => ({
          ok: true,
          message: 'Case simulation module ready',
          details: {
            ownedTableCount: CASE_SIMULATION_OWNED_TABLES.length,
            domainEventCount: CASE_SIMULATION_DOMAIN_EVENTS.length,
            outboxHandlerCount: SIMULATION_OUTBOX_HANDLER_KINDS.length,
          },
        }),
        shutdown: () => {
          linkedClinicalEvidence?.attachExternalVisibleHistoryReader(undefined)
          linkedClinicalEvidence = undefined
          options.caseSimulation.detachEventBus()
        },
      }
    },
  }
}

export const caseSimulationModule: ModuleDefinition = {
  ...CASE_SIMULATION_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(CASE_SIMULATION_PORT)) {
      throw new Error(
        'caseSimulationModule requires createCaseSimulationModule({ caseSimulation }) to supply a CaseSimulationPort implementation',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    context.ports.resolve(DATA_GOVERNANCE_PORT)
    const diagnostics = context.ports.resolve(DIAGNOSTICS_PORT)
    context.ports.resolve(PHARMACY_PORT)
    context.ports.resolve(OUTPATIENT_PORT)
    context.ports.resolve(INPATIENT_PORT)
    const caseSimulation = context.ports.resolve(CASE_SIMULATION_PORT)

    registerCaseSimulationDomainEvents(context, caseSimulation)

    context.mountRoutes('/', createCaseSimulationRouter({
      identity,
      caseSimulation,
    }))

    const diagnosticsRepo = context.unitOfWork === undefined
      ? undefined
      : new DiagnosticsRepository(context.unitOfWork.database)
    const workspaceRepo = context.unitOfWork?.workspaces
      ?? (context.unitOfWork === undefined ? undefined : new WorkspaceRepository(context.unitOfWork.database))

    registerSimulationOutboxHandlers(context.outbox, {
      caseSimulation,
      diagnostics,
      diagnosticsRepo,
      identity,
      workspaceRepo,
    })

    let linkedClinicalEvidence: ClinicalEvidencePort | undefined
    return {
      link(linkContext) {
        if (linkContext.unitOfWork === undefined) return
        const clinicalEvidence = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
        if (clinicalEvidence === undefined) return
        const reader = createSyntheticExternalVisibleHistoryReader(linkContext.unitOfWork.database)
        clinicalEvidence.attachExternalVisibleHistoryReader(reader)
        linkedClinicalEvidence = clinicalEvidence
      },
      healthCheck: () => ({
        ok: true,
        message: 'Case simulation module ready',
        details: {
          ownedTableCount: CASE_SIMULATION_OWNED_TABLES.length,
          domainEventCount: CASE_SIMULATION_DOMAIN_EVENTS.length,
          outboxHandlerCount: SIMULATION_OUTBOX_HANDLER_KINDS.length,
        },
      }),
      shutdown: () => {
        linkedClinicalEvidence?.attachExternalVisibleHistoryReader(undefined)
        linkedClinicalEvidence = undefined
        caseSimulation.detachEventBus()
      },
    }
  },
}
