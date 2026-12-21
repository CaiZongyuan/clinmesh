import { createHash } from 'node:crypto'
import { scenarioStateSchema } from '@clinmesh/contracts/his'
import type {
  ReferenceMedicalService,
  ReferenceMedicationProduct,
  ReferenceValueSetEntry,
} from '@clinmesh/contracts/reference-data'
import { z } from 'zod'
import {
  CommandExecutor,
  OutboxRepository,
  VirtualBusinessClock,
  WorkspaceRepository,
  createEpochClockStateStore,
  type ActorContext,
  type BusinessClock,
  type BusinessClockStateStore,
  type ClinMeshDatabase,
  type CommandResponse,
  type CommandTransaction,
  type EpochClockState,
  type FhirRepository,
} from '../../../kernel/index.ts'
import {
  buildHospitalBaselineFromPack,
  getDefaultCompiledHospitalPack,
  getStandardMedicationDoseBasis,
  HospitalCatalogRepository,
  type HospitalBaseline,
  type HospitalCatalogPort,
} from '../../hospital-catalog/index.ts'
import { syntheticAccounts } from '../../identity/ports.ts'
import { inpatientEducationServiceId, seedInpatientEnvironmentFromPorts } from '../../inpatient/index.ts'
import type { PharmacySeedInventoryLotInput } from '../../pharmacy/ports.ts'
import { ScenarioError } from '../domain/errors.ts'
import {
  investigationLoincCoding,
  resolveUcumUnit,
} from '../domain/reference-coding-package.ts'
import {
  ScenarioRepository,
  type ScenarioDefinitionRecord,
} from '../infra/scenario-repository.ts'
import type { ScenarioState } from '../ports.ts'

export { ScenarioError, type ScenarioState }

const clinicalReviewSchema = z.record(z.string(), z.unknown())

function defaultMedicationDoseBasis(id: string): { amount: number; unit: string } | undefined {
  return getStandardMedicationDoseBasis(getDefaultCompiledHospitalPack(), id)
}

function installedMedicationConfigJson(
  medication: HospitalBaseline['catalog']['medications'][number],
  diagnosisIdByCode: ReadonlyMap<string, string>,
  allowedCombinationIds = medication.workflow.allowedCombinationIds,
  resolveDoseBasis: (id: string) => { amount: number; unit: string } | undefined = defaultMedicationDoseBasis,
) {
  return JSON.stringify({
    allowedCombinationIds,
    safety: medication.workflow.safety,
    unit: medication.unit,
    inpatientDoseBasis: resolveDoseBasis(medication.id),
    inpatientMaxDoseQuantity: 100,
    inpatientDoses: [{ doseText: medication.defaultDose, quantity: 1 }],
    inpatientBillingTrigger: 'dispense',
    allowedCourseDays: medication.workflow.allowedCourseDays,
    allowedDiagnosisCatalogItemIds: medication.workflow.allowedDiagnosisCodes.flatMap((code) => {
      const diagnosisId = diagnosisIdByCode.get(code)
      return diagnosisId === undefined ? [] : [diagnosisId]
    }),
    allowedDoseTexts: medication.workflow.allowedDoseTexts,
    allowedFrequencyCodes: medication.workflow.allowedFrequencyCodes,
    allowedQuantities: medication.workflow.allowedQuantities,
    ...(medication.workflow.allowedRouteCodes === undefined ? {} : { allowedRouteCodes: medication.workflow.allowedRouteCodes }),
    defaultCourseDays: medication.workflow.defaultCourseDays,
    defaultQuantity: medication.workflow.defaultQuantity,
    ...(medication.workflow.defaultRouteCode === undefined ? {} : { defaultRouteCode: medication.workflow.defaultRouteCode }),
    dose: medication.defaultDose,
    frequency: medication.defaultFrequency,
    ...(medication.insuranceCoverage === undefined ? {} : { insuranceCoverage: medication.insuranceCoverage }),
    ...(medication.packageInsert === undefined ? {} : { packageInsert: medication.packageInsert }),
    ...('product' in medication
      ? {
          availableScopes: medication.availableScopes,
          drugConcept: medication.drugConcept,
          product: medication.product,
          regulatoryVerification: medication.regulatoryVerification,
        }
      : {}),
  })
}

function installedDiagnosisCatalogRow(
  diagnosis: HospitalBaseline['catalog']['diagnoses'][number],
) {
  return [
    diagnosis.id,
    diagnosis.codeSystem,
    diagnosis.code,
    diagnosis.name,
    diagnosis.name,
  ] as const
}

function installedServiceConfigJson(
  service: HospitalBaseline['catalog']['services'][number],
) {
  return JSON.stringify({
    ...(service.id === inpatientEducationServiceId
      ? { availableScopes: ['outpatient', 'inpatient'], inpatientBillingTrigger: 'execution' }
      : { availableScopes: service.availableScopes }),
    billingUnit: service.billingUnit,
    category: service.category,
    chargeDefinition: service.chargeDefinition,
    componentServiceIds: service.componentServiceIds,
    executingDepartmentId: service.executingDepartmentId,
    ...(service.insuranceCoverage === undefined ? {} : { insuranceCoverage: service.insuranceCoverage }),
    nationalService: service.nationalService,
    reportTemplate: service.reportTemplate,
    requestCatalogItemIds: service.requestCatalogItemIds,
    tatMinutes: service.tatMinutes,
  })
}

const laboratoryResultsHiddenFact = {
  code: 'laboratory-results',
  value: {
    'lab-cbc': {
      conclusion: '白细胞计数升高，其余血常规指标在参考范围内。',
      results: [{
        code: '6690-2',
        display: '白细胞计数',
        interpretation: 'high',
        referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5 x10^9/L' },
        unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
        value: 11.2,
      }, {
        code: '718-7',
        display: '血红蛋白',
        interpretation: 'normal',
        referenceRange: { high: 150, low: 115, text: '115-150 g/L' },
        unit: { code: 'g/L', display: 'g/L', system: 'http://unitsofmeasure.org' },
        value: 135,
      }, {
        code: '777-3',
        display: '血小板计数',
        interpretation: 'normal',
        referenceRange: { high: 350, low: 125, text: '125-350 x10^9/L' },
        unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
        value: 210,
      }],
    },
    'lab-crp': {
      conclusion: 'C 反应蛋白升高。',
      results: [{
        code: '1988-5',
        display: 'C 反应蛋白',
        interpretation: 'high',
        referenceRange: { high: 8, low: 0, text: '0-8 mg/L' },
        unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' },
        value: 18.6,
      }],
    },
  },
} as const

const legacyScenarioBlueprints = {
  candidate: {
    clinicalReview: null,
    hiddenFacts: [{
      code: 'respiratory-pathogen',
      value: { code: 'influenza-a', detected: true },
    }],
    kind: 'candidate',
    revealPolicies: [{
      code: 'paid-lis-report',
      factCode: 'respiratory-pathogen',
      triggerCode: 'lis-report-final',
    }],
    schemaVersion: '1',
    seed: 20260824,
    simulatorRules: [
      { code: 'success', outcome: 'success', simulator: 'payment' },
      { code: 'decline', outcome: 'declined', simulator: 'payment' },
      { code: 'ambiguous', outcome: 'ambiguous', simulator: 'payment' },
      { code: 'deterministic-report', outcome: 'success', simulator: 'lis' },
    ],
    scenarioId: 'candidate-fever-outpatient-v1',
    version: '1.0.0',
  },
  density: {
    clinicalReview: null,
    hiddenFacts: [{
      code: 'respiratory-pathogen',
      value: { code: 'influenza-a', detected: true },
    }],
    kind: 'density',
    revealPolicies: [{
      code: 'paid-lis-report',
      factCode: 'respiratory-pathogen',
      triggerCode: 'lis-report-final',
    }],
    schemaVersion: '1',
    seed: 20260825,
    simulatorRules: [
      { code: 'success', outcome: 'success', simulator: 'payment' },
      { code: 'deterministic-report', outcome: 'success', simulator: 'lis' },
    ],
    scenarioId: 'density-fever-outpatient-v1',
    version: '1.0.0',
  },
} as const

const versionTwoScenarioBlueprints = {
  candidate: {
    ...legacyScenarioBlueprints.candidate,
    hiddenFacts: [
      ...legacyScenarioBlueprints.candidate.hiddenFacts,
      laboratoryResultsHiddenFact,
    ],
    scenarioId: 'candidate-fever-outpatient-v2',
    schemaVersion: '2',
    version: '2.0.0',
  },
  density: {
    ...legacyScenarioBlueprints.density,
    hiddenFacts: [
      ...legacyScenarioBlueprints.density.hiddenFacts,
      laboratoryResultsHiddenFact,
    ],
    scenarioId: 'density-fever-outpatient-v2',
    schemaVersion: '2',
    version: '2.0.0',
  },
} as const

const installableScenarioBlueprints = {
  candidate: {
    ...versionTwoScenarioBlueprints.candidate,
    medicationRulesVersion: 'prescription-conclusion-v1',
    scenarioId: 'candidate-fever-outpatient-v3',
    schemaVersion: '3',
    version: '3.0.0',
  },
  density: {
    ...versionTwoScenarioBlueprints.density,
    medicationRulesVersion: 'prescription-conclusion-v1',
    scenarioId: 'density-fever-outpatient-v3',
    schemaVersion: '3',
    version: '3.0.0',
  },
} as const

const knownScenarioBlueprints = [
  ...Object.values(legacyScenarioBlueprints),
  ...Object.values(versionTwoScenarioBlueprints),
  ...Object.values(installableScenarioBlueprints),
] as const

interface ScenarioBlueprint {
  clinicalReview: null | Record<string, unknown>
  hiddenFacts: ReadonlyArray<{ code: string; patientId?: string; value: unknown }>
  kind: 'candidate' | 'density' | 'golden'
  medicationRulesVersion?: string
  revealPolicies: ReadonlyArray<{
    code: string
    factCode: string
    patientId?: string
    triggerCode: string
    triggerId?: string
  }>
  scenarioId: string
  schemaVersion: string
  seed: number
  simulatorRules: ReadonlyArray<{ code: string; outcome: string; simulator: string }>
  version: string
}

function blueprintHash(blueprint: ScenarioBlueprint): string {
  return createHash('sha256').update(JSON.stringify(blueprint)).digest('hex')
}

export interface ReplaySyntheticCasesInput {
  fromContext: ActorContext
  toContext: ActorContext
  transaction: CommandTransaction
}

export interface ScenarioServiceOptions {
  businessClock?: BusinessClock
  clockState?: BusinessClockStateStore
  hospitalCatalog?: HospitalCatalogPort
  hospitalCatalogRepository?: HospitalCatalogRepository
  outboxRepository?: OutboxRepository
  referenceReleaseId?: string
  hasPendingHandoffTasks?: (actor: ActorContext) => boolean
  replaySyntheticCases?: (input: ReplaySyntheticCasesInput) => void
  scenarioRepository?: ScenarioRepository
  seedEpochInventoryLots?: (
    workspaceId: string,
    epoch: string,
    lots: readonly PharmacySeedInventoryLotInput[],
  ) => void
  workspaceRepository?: WorkspaceRepository
}

interface SeededInventoryLotView {
  readonly code: string
  readonly expiresOn: string
  readonly locationId: string
  readonly lotId: string
  readonly lotNumber: string
  readonly medicationId: string
  readonly nameZh: string
  readonly quantityOnHand: number
}

type HospitalBaselineSource =
  | { readonly mode: 'catalog'; readonly catalog: HospitalCatalogPort }
  | { readonly mode: 'static'; readonly baseline: HospitalBaseline }

export class ScenarioService {
  readonly #baselineSource: HospitalBaselineSource
  readonly #businessClock: BusinessClock
  readonly #clockState: BusinessClockStateStore
  readonly #commands: CommandExecutor
  readonly #database: ClinMeshDatabase
  readonly #fhir: FhirRepository
  readonly #hospitalCatalog: HospitalCatalogPort | undefined
  readonly #hospitalCatalogRepo: HospitalCatalogRepository
  readonly #medicationProducts: readonly ReferenceMedicationProduct[]
  readonly #medicalServices: readonly ReferenceMedicalService[]
  readonly #outboxRepo: OutboxRepository
  readonly #seedEpochInventoryLots:
    | ((workspaceId: string, epoch: string, lots: readonly PharmacySeedInventoryLotInput[]) => void)
    | undefined
  readonly #scenarioRepo: ScenarioRepository
  readonly #valueSetEntries: readonly ReferenceValueSetEntry[]
  readonly #workspaceRepo: WorkspaceRepository
  readonly #referenceReleaseId: string | undefined
  readonly #hasPendingHandoffTasks: ScenarioServiceOptions['hasPendingHandoffTasks']
  readonly #replaySyntheticCases: ((input: ReplaySyntheticCasesInput) => void) | undefined

  constructor(
    database: ClinMeshDatabase,
    fhir: FhirRepository,
    commands: CommandExecutor,
    medicationProducts: readonly ReferenceMedicationProduct[],
    medicalServices: readonly ReferenceMedicalService[],
    valueSetEntries: readonly ReferenceValueSetEntry[],
    options: ScenarioServiceOptions = {},
  ) {
    this.#commands = commands
    this.#database = database
    this.#fhir = fhir
    const defaultClock = options.businessClock ?? commands.businessClock
    this.#businessClock = defaultClock
    this.#clockState = options.clockState
      ?? (defaultClock instanceof VirtualBusinessClock
        ? defaultClock.state
        : createEpochClockStateStore(database))
    this.#medicationProducts = medicationProducts
    this.#medicalServices = medicalServices
    this.#valueSetEntries = valueSetEntries
    this.#hospitalCatalog = options.hospitalCatalog
    this.#referenceReleaseId = options.referenceReleaseId
    this.#scenarioRepo = options.scenarioRepository ?? new ScenarioRepository(database)
    this.#workspaceRepo = options.workspaceRepository ?? new WorkspaceRepository(database)
    this.#outboxRepo = options.outboxRepository ?? new OutboxRepository(database)
    this.#hospitalCatalogRepo = options.hospitalCatalogRepository ?? new HospitalCatalogRepository(database)
    this.#seedEpochInventoryLots = options.seedEpochInventoryLots
    this.#baselineSource = options.hospitalCatalog !== undefined
      ? { mode: 'catalog', catalog: options.hospitalCatalog }
      : {
          mode: 'static',
          baseline: buildHospitalBaselineFromPack(
            getDefaultCompiledHospitalPack(),
            medicationProducts,
            medicalServices,
            valueSetEntries,
            { investigationLoincCoding, resolveUcumUnit },
          ),
        }
    this.#hasPendingHandoffTasks = options.hasPendingHandoffTasks
    this.#replaySyntheticCases = options.replaySyntheticCases
  }

  #resolveBaselineForNewEpoch(workspaceId: string): HospitalBaseline {
    if (this.#baselineSource.mode === 'static') return this.#baselineSource.baseline
    return this.#baselineSource.catalog.createBaselineForWorkspace(
      workspaceId,
      this.#medicationProducts,
      this.#medicalServices,
      this.#valueSetEntries,
    )
  }

  #resolveBaselineForExistingEpoch(workspaceId: string, epoch: string): HospitalBaseline {
    if (this.#baselineSource.mode === 'static') return this.#baselineSource.baseline
    return this.#baselineSource.catalog.createBaselineForEpoch(
      workspaceId,
      epoch,
      this.#medicationProducts,
      this.#medicalServices,
      this.#valueSetEntries,
    )
  }

  ensureInitialEpoch(input: {
    epoch: string
    scenarioRunId: string
    workspaceId: string
  }): void {
    this.#installDefinitions()
    const activeEpoch = this.#workspaceRepo.getWorkspaceState(input.workspaceId)?.activeEpoch ?? null
    const existingEpoch = activeEpoch !== null && this.#clockState.hasEpochState(input.workspaceId, activeEpoch)
      ? activeEpoch
      : undefined
    if (existingEpoch !== undefined) {
      // Load the existing Epoch's FROZEN pack binding so workspace pack switches NEVER leak on restart!
      const epochBaseline = this.#resolveBaselineForExistingEpoch(input.workspaceId, existingEpoch)
      this.#database.driver.exec('BEGIN IMMEDIATE')
      try {
        const epochContext = { workspaceId: input.workspaceId, epoch: existingEpoch }
        this.#syncDefaultDisplayNames(epochContext)
        seedInpatientEnvironmentFromPorts(
          this.#hospitalCatalogRepo,
          this.#fhir,
          epochContext,
          epochBaseline.catalog.medications,
          {
            currencyCode: epochBaseline.currency.code,
            defaultManufacturer: epochBaseline.defaultManufacturer,
            resolveMedicationDoseBasis: epochBaseline.resolveMedicationDoseBasis,
            resolveMedicationRoutes: epochBaseline.resolveMedicationRoutes,
            resolveMedicationSafety: epochBaseline.resolveMedicationSafety,
            resolvePackageInsert: epochBaseline.resolvePackageInsert,
            surgeryCatalog: epochBaseline.inpatientSurgeryCatalog,
            wards: epochBaseline.organization.wards,
          },
        )
        this.#database.driver.exec('COMMIT')
      } catch (error) {
        this.#database.driver.exec('ROLLBACK')
        throw error
      }
      this.#hospitalCatalog?.bindEpochPack({
        workspaceId: input.workspaceId,
        epoch: existingEpoch,
        ...(this.#referenceReleaseId === undefined ? {} : { referenceReleaseId: this.#referenceReleaseId }),
      })
      return
    }
    this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
      this.#seedEpoch({
        blueprint: installableScenarioBlueprints.candidate,
        epoch: input.epoch,
        scenarioRunId: input.scenarioRunId,
        workspaceId: input.workspaceId,
      })
      this.#database.driver.exec('COMMIT')
    } catch (error) {
      this.#database.driver.exec('ROLLBACK')
      throw error
    }
    this.#hospitalCatalog?.bindEpochPack({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      ...(this.#referenceReleaseId === undefined ? {} : { referenceReleaseId: this.#referenceReleaseId }),
    })
  }

  virtualTime(context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>): string {
    const value = this.#businessClock.tryNow({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      scenarioRunId: context.scenarioRunId,
    })
    if (value === undefined) {
      throw new ScenarioError('SCENARIO_STATE_MISSING', 'The active Scenario state was not found')
    }
    return value
  }

  current(context: ActorContext): ScenarioState {
    const runStatus = this.#workspaceRepo.getActiveEpochRunStatus(
      context.workspaceId,
      context.epoch,
      context.scenarioRunId,
    )
    if (runStatus === undefined) {
      throw new ScenarioError('SCENARIO_STATE_MISSING', 'The active Scenario state was not found')
    }
    const epochState = this.#clockState.readEpochState({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      scenarioRunId: context.scenarioRunId,
    })
    if (epochState === undefined) {
      throw new ScenarioError('SCENARIO_STATE_MISSING', 'The active Scenario state was not found')
    }
    const definition = this.#scenarioRepo.findDefinition(epochState.scenarioId)
    if (definition === undefined) {
      throw new ScenarioError('SCENARIO_STATE_MISSING', 'The active Scenario state was not found')
    }
    const state = this.#mapState(epochState, definition, runStatus, context)
    if (context.roleCode !== 'administrator') return state
    const handoffs = this.#scenarioRepo.handoffs(context.workspaceId, context.epoch, context.scenarioRunId)
    return handoffs.length ? { ...state, handoffs } : state
  }

  reset(input: {
    clearPatientLibrary?: boolean | undefined
    context: ActorContext
    idempotencyKey: string
    scenarioRunId: string
  }): CommandResponse<ScenarioState> {
    const response = this.#commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: scenarioStateSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: {
        scenarioRunId: input.scenarioRunId,
        ...(input.clearPatientLibrary === true ? { clearPatientLibrary: true } : {}),
      },
      operation: 'scenario.reset',
    }, (transaction) => {
      if (input.context.roleCode !== 'administrator') {
        throw new ScenarioError('ROLE_NOT_ALLOWED', 'Only an administrator can reset a Scenario Run')
      }
      if (input.scenarioRunId !== input.context.scenarioRunId) {
        throw new ScenarioError('SCENARIO_RUN_CONFLICT', 'The Scenario Run is no longer active')
      }
      if (input.clearPatientLibrary === true && this.#scenarioRepo.hasRunningPatientLibraryJob(input.context.workspaceId)) {
        throw new ScenarioError('SCENARIO_GENERATION_RUNNING', '患者或梗概正在生成，请等待完成后再清空患者库。')
      }
      const currentState = this.current(input.context)
      if (currentState.handoffs?.some(item => item.stage !== 'finished' && item.stage !== 'ended')
        || this.#hasPendingHandoffTasks?.(input.context)) {
        throw new ScenarioError('SCENARIO_RUN_CONFLICT', '本工作区仍有门诊演练或未办结的交接，请先处理原任务。')
      }
      const blueprint = knownScenarioBlueprints.find(
        candidate => candidate.scenarioId === currentState.scenarioId,
      ) ?? installableScenarioBlueprints.candidate
      const transition = this.#transitionEpoch(input.context, blueprint)
      // The reset audit belongs to the closing Epoch; replayed FHIR facts belong to the new Epoch.
      if (input.clearPatientLibrary === true) {
        this.#scenarioRepo.clearPatientLibrary(input.context.workspaceId, new Date().toISOString())
      } else {
        this.#replaySyntheticCases?.({
          fromContext: input.context,
          toContext: {
            ...input.context,
            epoch: transition.data.epoch,
            scenarioRunId: transition.data.scenarioRunId,
          },
          transaction,
        })
      }
      return transition
    })
    this.#hospitalCatalog?.bindEpochPack({
      workspaceId: input.context.workspaceId,
      epoch: response.data.epoch,
      activatedBy: input.context.actorId,
      ...(this.#referenceReleaseId === undefined ? {} : { referenceReleaseId: this.#referenceReleaseId }),
    })
    return response
  }

  install(input: {
    context: ActorContext
    idempotencyKey: string
    kind: keyof typeof installableScenarioBlueprints
  }): CommandResponse<ScenarioState> {
    const response = this.#commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: scenarioStateSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: { kind: input.kind },
      operation: 'scenario.install',
    }, () => {
      if (input.context.roleCode !== 'administrator') {
        throw new ScenarioError('ROLE_NOT_ALLOWED', 'Only an administrator can install a Scenario')
      }
      return this.#transitionEpoch(input.context, installableScenarioBlueprints[input.kind])
    })
    this.#hospitalCatalog?.bindEpochPack({
      workspaceId: input.context.workspaceId,
      epoch: response.data.epoch,
      activatedBy: input.context.actorId,
      ...(this.#referenceReleaseId === undefined ? {} : { referenceReleaseId: this.#referenceReleaseId }),
    })
    return response
  }

  #transitionEpoch(context: ActorContext, blueprint: ScenarioBlueprint) {
    const sequence = this.#workspaceRepo.countEpochs(context.workspaceId) + 1
    const epoch = `epoch-${sequence}`
    const scenarioRunId = `scenario-run-${sequence}`
    const now = new Date().toISOString()
    this.#workspaceRepo.beginEpochTransition({
      workspaceId: context.workspaceId,
      epoch,
      scenarioRunId,
      scenarioId: blueprint.scenarioId,
      now,
    })
    this.#seedEpoch({
      blueprint,
      epoch,
      scenarioRunId,
      workspaceId: context.workspaceId,
    })
    this.#hospitalCatalogRepo.copyPublishedInvestigationServicesToEpoch(
      context.workspaceId,
      context.epoch,
      epoch,
    )
    this.#outboxRepo.abandonPendingForEpoch(context.workspaceId, context.epoch, now)
    this.#workspaceRepo.completeEpochTransition({
      workspaceId: context.workspaceId,
      fromEpoch: context.epoch,
      fromScenarioRunId: context.scenarioRunId,
      toEpoch: epoch,
      now,
    })
    const state: ScenarioState = {
      clinicalReview: blueprint.clinicalReview,
      epoch,
      initialStateHash: blueprintHash(blueprint),
      kind: blueprint.kind,
      scenarioId: blueprint.scenarioId,
      scenarioRunId,
      seed: blueprint.seed,
      status: 'active',
      virtualTime: this.#businessClock.now({ workspaceId: context.workspaceId, epoch, scenarioRunId }),
      workspaceId: context.workspaceId,
    }
    return {
      data: state,
      effects: [{
        kind: 'created' as const,
        reference: `ScenarioRun/${scenarioRunId}`,
        versionId: '1',
      }],
    }
  }

  #installDefinitions(): void {
    this.#scenarioRepo.installDefinitions(knownScenarioBlueprints.map(blueprint => ({
      clinicalReviewJson: blueprint.clinicalReview === null ? null : JSON.stringify(blueprint.clinicalReview),
      kind: blueprint.kind,
      scenarioId: blueprint.scenarioId,
      schemaVersion: blueprint.schemaVersion,
      version: blueprint.version,
    })))
  }

  #mapState(
    epochState: EpochClockState,
    definition: ScenarioDefinitionRecord,
    status: ScenarioState['status'],
    context: ActorContext,
  ): ScenarioState {
    return {
      clinicalReview: definition.clinicalReviewJson === null
        ? null
        : clinicalReviewSchema.parse(JSON.parse(definition.clinicalReviewJson)),
      epoch: epochState.epoch,
      initialStateHash: epochState.initialStateHash,
      kind: definition.kind,
      scenarioId: epochState.scenarioId,
      scenarioRunId: epochState.scenarioRunId,
      seed: epochState.deterministicSeed,
      status,
      virtualTime: this.#businessClock.now(context),
      workspaceId: epochState.workspaceId,
    }
  }

  #seedEpoch(input: {
    blueprint: ScenarioBlueprint
    epoch: string
    scenarioRunId: string
    workspaceId: string
  }): void {
    const { blueprint } = input
    this.#clockState.seedEpochState({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      scenarioRunId: input.scenarioRunId,
      scenarioId: blueprint.scenarioId,
      deterministicSeed: blueprint.seed,
      initialStateHash: blueprintHash(blueprint),
    })
    this.#scenarioRepo.seedEpochScenarioRows({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      hiddenFacts: blueprint.hiddenFacts,
      revealPolicies: blueprint.revealPolicies,
      simulatorRules: blueprint.simulatorRules,
    })
    const supportsPrescriptionConclusion = blueprint.medicationRulesVersion === 'prescription-conclusion-v1'
    const hospitalBaseline = this.#resolveBaselineForNewEpoch(input.workspaceId)
    const activeMedicationIds = new Set(hospitalBaseline.catalog.medications.map(medication => medication.id))
    const hospitalDiagnosisIdByCode = new Map(
      hospitalBaseline.catalog.diagnoses.map(diagnosis => [diagnosis.code, diagnosis.id]),
    )
    const legacyDepartmentCatalog = [
      'department-general-medicine', 'department', 'GM', '全科医学科', 'General Medicine', 0, '{}',
    ] as const
    const legacyVisitCatalog = [
      'visit-general', 'visit-type', 'GENERAL', '普通门诊挂号费',
      'General outpatient registration', 2000, '{}',
    ] as const
    const legacyCatalog = [
      legacyDepartmentCatalog,
      ...(supportsPrescriptionConclusion
        ? hospitalBaseline.catalog.departments
            .filter(department => department.id !== 'department-general-medicine')
            .map(department => [
              department.id,
              'department',
              department.code,
              department.name,
              department.name,
              department.priceFen,
              JSON.stringify({ registrationAvailable: department.registrationAvailable ?? true }),
            ] as const)
        : []),
      legacyVisitCatalog,
      ['lab-fever-panel', 'laboratory', 'FEVER-PANEL', '发热检验组合', 'Fever laboratory panel', 6800, '{"allowedIndicationCodes":["fever"],"contraindicatedAllergyCodes":[],"insuranceCoverage":{"included":true,"priorSelfPayBps":1000}}'] as const,
      ['lab-cbc', 'laboratory', 'CBC', '血常规', 'Complete blood count', 2500, '{"allowedIndicationCodes":["fever"],"contraindicatedAllergyCodes":[],"insuranceCoverage":{"included":true,"priorSelfPayBps":1000}}'] as const,
      ['lab-crp', 'laboratory', 'CRP', 'C 反应蛋白', 'C-reactive protein', 4300, '{"allowedIndicationCodes":["fever"],"contraindicatedAllergyCodes":[],"insuranceCoverage":{"included":true,"priorSelfPayBps":1000}}'] as const,
      ...(supportsPrescriptionConclusion
        ? hospitalBaseline.catalog.medications.map(medication => [
            medication.id,
            'medication',
            medication.code,
            medication.name,
            medication.id === 'medication-oseltamivir'
              ? 'Oseltamivir phosphate capsules'
              : medication.id === 'medication-acetaminophen'
                ? 'Acetaminophen tablets'
                : medication.name,
            medication.priceFen,
            installedMedicationConfigJson(
              medication,
              hospitalDiagnosisIdByCode,
              medication.id === 'medication-acetaminophen'
                ? (activeMedicationIds.has('medication-oseltamivir') ? ['medication-oseltamivir'] : [])
                : medication.workflow.allowedCombinationIds.filter(id => activeMedicationIds.has(id)),
              hospitalBaseline.resolveMedicationDoseBasis,
            ),
          ] as const)
        : [
            ['medication-oseltamivir', 'medication', 'OSELTAMIVIR', '磷酸奥司他韦胶囊', 'Oseltamivir phosphate capsules', 760, '{"dose":"75 mg","frequency":"BID","defaultRouteCode":"PO","allowedRouteCodes":["PO"],"allowedDoseTexts":["75 mg"],"allowedFrequencyCodes":["BID"],"allowedCombinationIds":["medication-acetaminophen"],"insuranceCoverage":{"included":true,"priorSelfPayBps":2000}}'] as const,
            ['medication-acetaminophen', 'medication', 'ACETAMINOPHEN', '对乙酰氨基酚片', 'Acetaminophen tablets', 120, '{"dose":"0.5 g","frequency":"PRN","defaultRouteCode":"PO","allowedRouteCodes":["PO"],"allowedDoseTexts":["0.5 g"],"allowedFrequencyCodes":["PRN"],"allowedCombinationIds":["medication-oseltamivir"],"insuranceCoverage":{"included":true,"priorSelfPayBps":0}}'] as const,
          ]),
    ] as const
    const installedCatalogById = new Map(legacyCatalog.map(item => [item[0], item]))
    this.#hospitalCatalogRepo.seedEpochOutpatientCatalog(
      input.workspaceId,
      input.epoch,
      installedCatalogById.values(),
    )
    const installedServices = supportsPrescriptionConclusion ? hospitalBaseline.catalog.services : []
    this.#hospitalCatalogRepo.seedEpochHospitalServices(
      input.workspaceId,
      input.epoch,
      installedServices.map(service => ({
        serviceId: service.id,
        code: service.code,
        nameZh: service.name,
        nameEn: service.name,
        configJson: installedServiceConfigJson(service),
      })),
    )
    const legacyDiagnosisCatalog = [
      [
        'diagnosis-influenza',
        'http://hl7.org/fhir/sid/icd-10',
        'J10.1',
        '流感伴其他呼吸道表现，季节性流感病毒已标明',
        'Influenza with other respiratory manifestations, seasonal influenza virus identified',
      ] as const,
      [
        'diagnosis-acute-upper-respiratory-infection',
        'http://hl7.org/fhir/sid/icd-10',
        'J06.9',
        '急性上呼吸道感染，未特指',
        'Acute upper respiratory infection, unspecified',
      ] as const,
      ['diagnosis-fever', 'http://hl7.org/fhir/sid/icd-10', 'R50.9', '发热，未特指', 'Fever, unspecified'] as const,
      ...(supportsPrescriptionConclusion
        ? hospitalBaseline.catalog.diagnoses
            .filter(diagnosis => ![
              'diagnosis-acute-upper-respiratory-infection',
              'diagnosis-fever',
              'diagnosis-influenza',
            ].includes(diagnosis.id))
            .map(installedDiagnosisCatalogRow)
        : []),
    ] as const
    this.#hospitalCatalogRepo.seedEpochDiagnosisCatalog(
      input.workspaceId,
      input.epoch,
      legacyDiagnosisCatalog,
    )
    const inventory = [
      ...(!supportsPrescriptionConclusion || activeMedicationIds.has('medication-oseltamivir')
        ? [{
            expiresOn: '2027-12-31',
            itemId: 'medication-oseltamivir',
            lotId: 'lot-oseltamivir-202608',
            lotNumber: 'SYN-OSE-202608',
            quantity: 1_000,
          }]
        : []),
      ...(!supportsPrescriptionConclusion || activeMedicationIds.has('medication-acetaminophen')
        ? [{
            expiresOn: '2027-12-31',
            itemId: 'medication-acetaminophen',
            lotId: 'lot-acetaminophen-202608',
            lotNumber: 'SYN-ACE-202608',
            quantity: 1_000,
          }]
        : []),
      ...(supportsPrescriptionConclusion
        ? hospitalBaseline.inventory
            .filter(lot => !['medication-acetaminophen', 'medication-oseltamivir'].includes(lot.itemId) && activeMedicationIds.has(lot.itemId))
            .map(lot => ({ ...lot, lotNumber: lot.lotId }))
        : []),
    ]
    this.#seedEpochInventoryLots?.(input.workspaceId, input.epoch, inventory)

    // Derive inventory lot projections directly in memory (avoids cross-owner SQL join and preserves perf:ci budget).
    const inventoryLots: SeededInventoryLotView[] = inventory
      .flatMap((lot) => {
        const catalogItem = installedCatalogById.get(lot.itemId)
        if (catalogItem === undefined) return []
        return [{
          code: catalogItem[2],
          expiresOn: lot.expiresOn,
          locationId: 'location-pharmacist',
          lotId: lot.lotId,
          lotNumber: lot.lotNumber,
          medicationId: lot.itemId,
          nameZh: catalogItem[3],
          quantityOnHand: lot.quantity,
        }]
      })
      .toSorted((left, right) => (left.lotId < right.lotId ? -1 : left.lotId > right.lotId ? 1 : 0))

    this.#seedFhirResources(input, hospitalBaseline, inventoryLots)
    seedInpatientEnvironmentFromPorts(
      this.#hospitalCatalogRepo,
      this.#fhir,
      input,
      hospitalBaseline.catalog.medications,
      {
        currencyCode: hospitalBaseline.currency.code,
        defaultManufacturer: hospitalBaseline.defaultManufacturer,
        resolveMedicationDoseBasis: hospitalBaseline.resolveMedicationDoseBasis,
        resolveMedicationRoutes: hospitalBaseline.resolveMedicationRoutes,
        resolveMedicationSafety: hospitalBaseline.resolveMedicationSafety,
        resolvePackageInsert: hospitalBaseline.resolvePackageInsert,
        skipPackageInsertBackfill: true,
        surgeryCatalog: hospitalBaseline.inpatientSurgeryCatalog,
        wards: hospitalBaseline.organization.wards,
      },
    )
  }

  #syncDefaultDisplayNames(context: { workspaceId: string; epoch: string }): void {
    const labLocation = this.#fhir.tryRead(context, 'Location', 'location-laboratory')
    if (labLocation !== undefined && labLocation.name === '合成检验科') {
      this.#fhir.update(
        context,
        { ...labLocation, name: '检验科', alias: ['Laboratory'] },
        labLocation.meta?.versionId ?? '1',
      )
    }
    for (const account of syntheticAccounts) {
      const practitioner = this.#fhir.tryRead(context, 'Practitioner', account.practitionerId)
      const currentName = Array.isArray(practitioner?.name)
        ? (practitioner.name[0] as { text?: unknown } | undefined)?.text
        : undefined
      if (practitioner !== undefined && currentName === `合成${account.name}`) {
        this.#fhir.update(
          context,
          { ...practitioner, name: [{ text: account.name }] },
          practitioner.meta?.versionId ?? '1',
        )
      }
      const roleLocation = this.#fhir.tryRead(context, 'Location', `location-${account.roleCode}`)
      if (roleLocation !== undefined && roleLocation.name === `合成${account.name}工作区`) {
        this.#fhir.update(
          context,
          { ...roleLocation, name: `${account.name}工作区` },
          roleLocation.meta?.versionId ?? '1',
        )
      }
    }
  }

  #seedFhirResources(
    input: {
      blueprint: ScenarioBlueprint
      epoch: string
      workspaceId: string
    },
    hospitalBaseline: HospitalBaseline,
    inventoryLots: readonly SeededInventoryLotView[],
  ): void {
    const context = { epoch: input.epoch, workspaceId: input.workspaceId }
    const locations: Array<readonly [string, string, string]> = [
      ['location-outpatient', '门诊诊疗区', 'Outpatient clinic'] as const,
      ['location-outpatient-cardiology-302', '门诊楼 3 层 02 诊室', 'Outpatient Building 3F Room 02'] as const,
      ['location-laboratory', '检验科', 'Laboratory'] as const,
      ...syntheticAccounts
        .filter(account => !['inpatient-doctor', 'ward-nurse'].includes(account.roleCode))
        .map(account => [
          `location-${account.roleCode}`,
          `${account.name}工作区`,
          `${account.roleCode} workspace`,
        ] as const),
    ]
    this.#fhir.createBatch(context, [
      {
        resourceType: 'Organization',
        id: 'organization-clinmesh',
        active: true,
        identifier: [{
          system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/synthetic-organization',
          value: 'CM-SYN-HOSPITAL-001',
        }],
        name: '安康市临床仿真医院',
        alias: ['Ankang Clinical Simulation Hospital'],
      },
      ...locations.map(([id, nameZh, nameEn]) => ({
        resourceType: 'Location',
        id,
        status: 'active',
        name: nameZh,
        alias: [nameEn],
        managingOrganization: { reference: 'Organization/organization-clinmesh' },
        ...(id === 'location-outpatient' || id === 'location-outpatient-cardiology-302'
          ? {
              type: [{
                coding: [{
                  code: 'outpatient-registration',
                  system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/location-purpose',
                }],
              }],
            }
          : {}),
      })),
      ...syntheticAccounts.flatMap(account => [
        {
          resourceType: 'Practitioner',
          id: account.practitionerId,
          active: true,
          identifier: [{
            system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/synthetic-practitioner',
            value: `CM-SYN-${account.roleCode.toUpperCase()}`,
          }],
          name: [{ text: account.name }],
        },
        ...(['inpatient-doctor', 'ward-nurse'].includes(account.roleCode)
          ? []
          : [{
              resourceType: 'PractitionerRole',
              id: `practitioner-role-${account.roleCode}`,
              active: true,
              practitioner: { reference: `Practitioner/${account.practitionerId}` },
              organization: { reference: 'Organization/organization-clinmesh' },
              code: [{ text: account.roleCode }],
              location: [{ reference: `Location/location-${account.roleCode}` }],
            }]),
      ]),
    ])
    const medications = input.blueprint.medicationRulesVersion === 'prescription-conclusion-v1'
      ? hospitalBaseline.catalog.medications.map(medication => ({
          code: medication.code,
          id: medication.id,
          name: medication.name,
          product: medication.product,
        }))
      : [
          {
            code: 'ACETAMINOPHEN',
            id: 'medication-acetaminophen',
            name: '对乙酰氨基酚片',
            product: undefined,
          },
          {
            id: 'medication-oseltamivir',
            code: 'OSELTAMIVIR',
            name: '磷酸奥司他韦胶囊',
            product: undefined,
          },
        ]
    for (const medication of medications.filter((item, index, all) => all.findIndex(candidate => candidate.id === item.id) === index)) {
      this.#fhir.create(context, {
        resourceType: 'Medication',
        id: medication.id,
        status: 'active',
        code: {
          coding: [{
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/synthetic-medication',
            code: medication.code,
            display: medication.name,
          }, ...(medication.product === undefined ? [] : [{
            code: medication.product.code,
            display: medication.product.genericName,
            system: medication.product.system,
            version: medication.product.version,
          }])],
          text: medication.name,
        },
      })
    }
    for (const lot of inventoryLots) {
      this.#fhir.createProjection(context, {
        resourceType: 'InventoryItem',
        id: lot.lotId,
        identifier: [{
          system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/synthetic-inventory-lot',
          value: lot.lotNumber,
        }],
        status: 'active',
        category: [{ text: 'Synthetic medication lot' }],
        code: [{
          coding: [{
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/synthetic-medication',
            code: lot.code,
            display: lot.nameZh,
          }],
          text: lot.nameZh,
        }],
        baseUnit: {
          coding: [{ system: 'http://unitsofmeasure.org', code: '1', display: 'unit' }],
          text: 'unit',
        },
        netContent: {
          value: lot.quantityOnHand,
          unit: 'unit',
          system: 'http://unitsofmeasure.org',
          code: '1',
        },
        instance: {
          lotNumber: lot.lotNumber,
          expiry: lot.expiresOn,
          location: { reference: `Location/${lot.locationId}` },
        },
        productReference: { reference: `Medication/${lot.medicationId}` },
      }, { sourceModule: 'pharmacy' })
    }
    if (input.blueprint.kind !== 'density') return
    for (let index = 1; index <= 120; index += 1) {
      const sequence = String(index).padStart(3, '0')
      this.#fhir.create(context, {
        resourceType: 'Patient',
        id: `density-patient-${sequence}`,
        active: true,
        identifier: [{
          system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/synthetic-patient',
          value: `CM-DENSITY-${sequence}`,
        }],
        name: [{ text: `患者${sequence}` }],
        gender: index % 2 === 0 ? 'female' : 'male',
        birthDate: `${1970 + index % 35}-06-15`,
        extension: [{
          url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-data',
          valueBoolean: true,
        }],
      })
    }
  }
}
