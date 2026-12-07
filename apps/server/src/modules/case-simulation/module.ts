import {
  getTablesByOwner,
  WorkspaceRepository,
  type ClinMeshDatabase,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { DIAGNOSTICS_PORT, DiagnosticsRepository } from '../diagnostics/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { INPATIENT_PORT } from '../inpatient/ports.ts'
import { OUTPATIENT_PORT } from '../outpatient/ports.ts'
import { PHARMACY_PORT } from '../pharmacy/ports.ts'
import {
  ClinicalBenchmarkService,
  type ClinicalBenchmarkAgentOutputScorer,
  type ClinicalBenchmarkTrajectoryReader,
} from './application/clinical-benchmark-service.ts'
import {
  registerSimulationOutboxHandlers,
  SIMULATION_OUTBOX_HANDLER_KINDS,
} from './application/simulation-outbox-handlers.ts'
import { VirtualPatientService } from './application/virtual-patient-service.ts'
import { createClinicalBenchmarkRouter } from './http/clinical-benchmark-routes.ts'
import {
  createCaseSimulationDsapRouter,
  type CaseSimulationDsapRouterPort,
} from './http/dsap-routes.ts'
import { createCaseSimulationRouter } from './http/routes.ts'
import { createVirtualPatientRouter } from './http/virtual-patient-routes.ts'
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
  readonly clinicalBenchmarks?: ClinicalBenchmarkService | undefined
  readonly database?: ClinMeshDatabase | undefined
  readonly diagnosticsRepo?: DiagnosticsRepository | undefined
  readonly dsap?: CaseSimulationDsapRouterPort | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly processLisOrder?: Parameters<typeof registerSimulationOutboxHandlers>[1]['processLisOrder']
  readonly scoreAgentOutput?: ClinicalBenchmarkAgentOutputScorer | undefined
  readonly trajectoryReader?: ClinicalBenchmarkTrajectoryReader | undefined
  readonly virtualPatients?: VirtualPatientService | undefined
  readonly workspaceRepo?: WorkspaceRepository | undefined
}

const CASE_SIMULATION_OWNED_TABLES = getTablesByOwner('case-simulation')

const CASE_SIMULATION_MODULE_METADATA = {
  id: 'case-simulation',
  layer: 3,
  tier: 'domain',
  dependsOn: [
    'identity',
    'hospital-catalog',
    'data-governance',
    'diagnostics',
    'pharmacy',
    'outpatient',
    'inpatient',
  ],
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
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const diagnostics = context.ports.resolve(DIAGNOSTICS_PORT)
      context.ports.resolve(PHARMACY_PORT)
      context.ports.resolve(OUTPATIENT_PORT)
      context.ports.resolve(INPATIENT_PORT)

      registerCaseSimulationDomainEvents(context, options.caseSimulation)

      context.mountRoutes('/', createCaseSimulationRouter({
        identity,
        caseSimulation: options.caseSimulation,
      }))
      const resolvedDatabase = options.database ?? context.unitOfWork?.database
      const virtualPatients = options.virtualPatients
        ?? (resolvedDatabase === undefined
          ? undefined
          : new VirtualPatientService({
              database: resolvedDatabase,
              commands: context.unitOfWork?.commands,
              blobStore: dataGovernance.blobStore,
              catalogStore: dataGovernance.catalog,
            }))
      if (virtualPatients !== undefined) {
        try {
          virtualPatients.seedStarterCases('workspace-demo')
        } catch {
          // Non-fatal in minimal test harness without demo workspace seeded yet
        }
        context.mountRoutes('/', createVirtualPatientRouter({
          identity,
          virtualPatients,
        }))
      }
      const clinicalBenchmarks = options.clinicalBenchmarks
        ?? (resolvedDatabase === undefined
          ? undefined
          : new ClinicalBenchmarkService({
              database: resolvedDatabase,
              catalogStore: dataGovernance.catalog,
              trajectoryReader: options.trajectoryReader,
              scoreAgentOutput: options.scoreAgentOutput,
            }))
      if (clinicalBenchmarks !== undefined) {
        context.mountRoutes('/', createClinicalBenchmarkRouter({
          identity,
          benchmarks: clinicalBenchmarks,
        }))
      }
      if (options.dsap !== undefined) {
        context.mountRoutes('/', createCaseSimulationDsapRouter({
          identity,
          dsap: options.dsap,
        }))
      }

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
        processLisOrder: options.processLisOrder,
        workspaceRepo,
      })

      return {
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
    const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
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
    if (context.unitOfWork !== undefined) {
      const virtualPatients = new VirtualPatientService({
        database: context.unitOfWork.database,
        commands: context.unitOfWork.commands,
        blobStore: dataGovernance.blobStore,
        catalogStore: dataGovernance.catalog,
      })
      try {
        virtualPatients.seedStarterCases('workspace-demo')
      } catch {
        // Non-fatal in minimal test harness without demo workspace seeded yet
      }
      context.mountRoutes('/', createVirtualPatientRouter({
        identity,
        virtualPatients,
      }))
      const clinicalBenchmarks = new ClinicalBenchmarkService({
        database: context.unitOfWork.database,
        catalogStore: dataGovernance.catalog,
      })
      context.mountRoutes('/', createClinicalBenchmarkRouter({
        identity,
        benchmarks: clinicalBenchmarks,
      }))
    }

    const diagnosticsRepo = context.unitOfWork === undefined
      ? undefined
      : new DiagnosticsRepository(context.unitOfWork.database)
    const workspaceRepo = context.unitOfWork?.workspaces
      ?? (context.unitOfWork === undefined ? undefined : new WorkspaceRepository(context.unitOfWork.database))

    registerSimulationOutboxHandlers(context.outbox, {
      caseSimulation,
      diagnostics,
      diagnosticsRepo,
      workspaceRepo,
    })

    return {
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
        caseSimulation.detachEventBus()
      },
    }
  },
}
