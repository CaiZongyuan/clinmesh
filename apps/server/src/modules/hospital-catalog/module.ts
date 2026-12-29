import { LaboratoryServicePublicationRepository } from '../../infrastructure/sqlite/laboratory-service-publication-repository.ts'
import {
  KERNEL_MODEL_EXECUTION_PORT,
  ModuleDisabledError,
  SqliteEpochClockStateStore,
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { ConceptMappingService } from './application/concept-mapping-service.ts'
import { HospitalPackService } from './application/hospital-pack-service.ts'
import { InpatientCatalogSearch } from './application/inpatient-catalog-search.ts'
import {
  LaboratoryServicePublisher,
  type LaboratoryPublisherModelBindingPort,
} from './application/laboratory-service-publisher.ts'
import { ReferenceDataService } from './application/reference-data-service.ts'
import {
  syntheticNhcMedicalServiceSnapshot,
  syntheticWstValueSetSnapshot,
} from './domain/medical-service-snapshot.ts'
import { syncDefaultDisplayNames } from './domain/display-name-sync.ts'
import { syntheticNhsaMedicationProductSnapshot } from './domain/medication-product-snapshot.ts'
import { createHospitalCatalogRouter } from './http/routes.ts'
import { ConceptMappingRepository } from './infra/concept-mapping-repository.ts'
import {
  HospitalCatalogRepository,
  toDiagnosisCatalogSeedEntry,
} from './infra/hospital-catalog-repository.ts'
import { SqliteReferenceProvider } from './infra/sqlite-reference-provider.ts'
import {
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  INPATIENT_CATALOG_SEARCH_PORT,
  LABORATORY_SERVICE_PUBLISHER_PORT,
  REFERENCE_DATA_PORT,
} from './port-tokens.ts'
import {
  CONCEPT_MAPPING_PORT,
  HOSPITAL_CATALOG_PORT,
  REFERENCE_PROVIDER_PORT,
  type CompiledHospitalPack,
  type ConceptMappingPort,
  type ReferenceDataReader,
} from './ports.ts'

export interface HospitalCatalogInjectedModuleOptions {
  readonly hospitalPackService: HospitalPackService
  readonly referenceData?: ReferenceDataService
  readonly laboratoryServicePublisher?: LaboratoryServicePublisher
  readonly conceptMappings?: ConceptMappingPort
}

export interface HospitalCatalogSelfAssembleModuleOptions {
  readonly referenceDataReader?: ReferenceDataReader
  readonly historicalReferenceDataReader?: Pick<ReferenceDataReader, 'conceptById'>
  readonly offlineReferenceInventoryReader?: Pick<ReferenceDataReader, 'offlineInventories'>
  readonly activeReferenceReleaseId?: string
  readonly initialHospitalPack?: CompiledHospitalPack
  readonly initialHospitalPackDir?: string
  readonly catalogEnrichmentModel?: string
  readonly bootstrapSliceBaseline?: boolean
  readonly now?: () => Date
}

export type HospitalCatalogModuleOptions =
  | HospitalCatalogInjectedModuleOptions
  | HospitalCatalogSelfAssembleModuleOptions

function isInjectedHospitalCatalogOptions(
  options: HospitalCatalogModuleOptions,
): options is HospitalCatalogInjectedModuleOptions {
  return 'hospitalPackService' in options && options.hospitalPackService !== undefined
}

const HOSPITAL_CATALOG_MODULE_METADATA = {
  id: 'hospital-catalog',
  layer: 1,
  tier: 'core',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  ownedTables: getTablesByOwner('hospital-catalog'),
  providesPorts: [HOSPITAL_CATALOG_PORT, REFERENCE_PROVIDER_PORT],
  consumesPorts: [IDENTITY_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createHospitalCatalogModule(options: HospitalCatalogModuleOptions): ModuleDefinition {
  return {
    ...HOSPITAL_CATALOG_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      let hospitalPackService: HospitalPackService
      let referenceData: ReferenceDataService | undefined
      let laboratoryServicePublisher: LaboratoryServicePublisher | undefined
      let conceptMappings: ConceptMappingPort | undefined
      let catalogRepository: HospitalCatalogRepository | undefined
      let inpatientCatalogSearch: InpatientCatalogSearch | undefined

      if (isInjectedHospitalCatalogOptions(options)) {
        hospitalPackService = options.hospitalPackService
        referenceData = options.referenceData
        laboratoryServicePublisher = options.laboratoryServicePublisher
        conceptMappings = options.conceptMappings
        if (context.unitOfWork !== undefined) {
          catalogRepository = new HospitalCatalogRepository(context.unitOfWork.database)
          if (conceptMappings === undefined) {
            const { database, commands, businessClock, workspaces } = context.unitOfWork
            conceptMappings = new ConceptMappingService({
              commands,
              hospitalCatalog: hospitalPackService,
              ...(referenceData === undefined ? {} : { referenceData }),
              repository: new ConceptMappingRepository(database),
              resolveVirtualTime: actorContext => businessClock.tryNow({
                workspaceId: actorContext.workspaceId,
                epoch: actorContext.epoch,
                scenarioRunId: actorContext.scenarioRunId,
              }) ?? new Date().toISOString(),
              workspaces,
            })
          }
        }
      } else {
        if (context.unitOfWork === undefined) {
          throw new Error('hospital-catalog self-assembly requires ModuleHost kernel.unitOfWork')
        }
        const { database, commands, businessClock } = context.unitOfWork
        catalogRepository = new HospitalCatalogRepository(database)
        referenceData = new ReferenceDataService(
          options.referenceDataReader,
          options.activeReferenceReleaseId,
          (actorContext, outcome, inventoryIds) => (
            commands.auditRead(actorContext, 'reference.offline-inventories.read', { inventoryIds }, outcome)
          ),
          options.offlineReferenceInventoryReader,
          options.historicalReferenceDataReader,
        )
        if (context.worldMode === 'live'
          && options.referenceDataReader !== undefined
          && options.activeReferenceReleaseId !== undefined) {
          referenceData.current()
        }
        const referenceProvider = new SqliteReferenceProvider({
          ...(options.referenceDataReader === undefined ? {} : { reader: options.referenceDataReader }),
          ...(options.activeReferenceReleaseId === undefined ? {} : { defaultReleaseId: options.activeReferenceReleaseId }),
        })
        hospitalPackService = new HospitalPackService({
          referenceProvider,
          ...(options.referenceDataReader === undefined ? {} : { referenceDataReader: options.referenceDataReader }),
          ...(options.activeReferenceReleaseId === undefined ? {} : { activeReferenceReleaseId: options.activeReferenceReleaseId }),
          ...(options.initialHospitalPack === undefined ? {} : { initialPack: options.initialHospitalPack }),
          ...(options.initialHospitalPackDir === undefined ? {} : { initialPackDir: options.initialHospitalPackDir }),
          ...(options.now === undefined ? {} : { now: options.now }),
        })
        const publications = new LaboratoryServicePublicationRepository(database)
        publications.requeueInterrupted((options.now ?? (() => new Date()))().toISOString())
        conceptMappings = new ConceptMappingService({
          commands,
          hospitalCatalog: hospitalPackService,
          referenceData,
          repository: new ConceptMappingRepository(database),
          resolveVirtualTime: actorContext => businessClock.tryNow({
            workspaceId: actorContext.workspaceId,
            epoch: actorContext.epoch,
            scenarioRunId: actorContext.scenarioRunId,
          }) ?? (options.now ?? (() => new Date()))().toISOString(),
          workspaces: context.unitOfWork.workspaces,
        })
        laboratoryServicePublisher = new LaboratoryServicePublisher({
          catalogRepository,
          commands,
          contextStatus: actorContext => identity.modelTaskContextStatus(actorContext, ['admin.laboratory-services.publish']),
          database,
          ...(options.catalogEnrichmentModel === undefined ? {} : { model: options.catalogEnrichmentModel }),
          publications,
          referenceData,
          resolveVirtualTime: actorContext => businessClock.tryNow({
            workspaceId: actorContext.workspaceId,
            epoch: actorContext.epoch,
          }) ?? (options.now ?? (() => new Date()))().toISOString(),
          workspaces: context.unitOfWork.workspaces,
        })
        inpatientCatalogSearch = new InpatientCatalogSearch({
          repository: catalogRepository,
          inTransaction: () => database.driver.inTransaction,
          commands,
          referenceData,
          assertReadRole: () => {
            throw new ModuleDisabledError('hospital-catalog.inpatientCatalogSearch.readRole', 'inpatient')
          },
          orders: {
            medications: () => {
              throw new ModuleDisabledError('hospital-catalog.inpatientCatalogSearch.orders', 'pharmacy')
            },
          },
        })
      }

      context.ports.register(HOSPITAL_CATALOG_PORT, hospitalPackService, {
        providerModuleId: 'hospital-catalog',
      })
      context.ports.register(REFERENCE_PROVIDER_PORT, hospitalPackService.referenceProvider, {
        providerModuleId: 'hospital-catalog',
      })
      if (catalogRepository !== undefined) {
        context.ports.register(HOSPITAL_CATALOG_REPOSITORY_PORT, catalogRepository, {
          providerModuleId: 'hospital-catalog',
        })
      }
      if (referenceData !== undefined) {
        context.ports.register(REFERENCE_DATA_PORT, referenceData, {
          providerModuleId: 'hospital-catalog',
        })
      }
      if (laboratoryServicePublisher !== undefined) {
        context.ports.register(LABORATORY_SERVICE_PUBLISHER_PORT, laboratoryServicePublisher, {
          providerModuleId: 'hospital-catalog',
        })
      }
      if (inpatientCatalogSearch !== undefined) {
        context.ports.register(INPATIENT_CATALOG_SEARCH_PORT, inpatientCatalogSearch, {
          providerModuleId: 'hospital-catalog',
        })
      }
      if (conceptMappings !== undefined) {
        context.ports.register(CONCEPT_MAPPING_PORT, conceptMappings, {
          providerModuleId: 'hospital-catalog',
        })
      }

      const router = createHospitalCatalogRouter({
        identity,
        ...(referenceData === undefined ? {} : { referenceData }),
        ...(laboratoryServicePublisher === undefined ? {} : { laboratoryServicePublisher }),
        ...(conceptMappings === undefined ? {} : { conceptMappings }),
      })
      context.mountRoutes('/', router)

      let unregisterPublicationWaitingReader: (() => void) | undefined

      return {
        link(linkContext) {
          if (laboratoryServicePublisher !== undefined) {
            const modelExec = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
            if (modelExec !== undefined) {
              const modelsBinding: LaboratoryPublisherModelBindingPort = {
                bind: (workspaceId, taskId, model, signal) => modelExec.bindModel(
                  workspaceId,
                  taskId,
                  model,
                  signal ?? modelExec.createGenerationSignal?.() ?? AbortSignal.timeout(60_000),
                ),
              }
              laboratoryServicePublisher.attachModelExecution({
                ...(modelExec.canResumeTask === undefined ? {} : { canResume: modelExec.canResumeTask }),
                isModelTaskOutcomeUnknown: error => modelExec.isOutcomeUnknown(error),
                modelUsageControlFailure: error => modelExec.usageControlFailure(error),
                models: modelsBinding,
                ...(modelExec.provider === undefined ? {} : { provider: modelExec.provider }),
              })
              unregisterPublicationWaitingReader = modelExec.registerPublicationWaitingReader?.((workspaceId, epoch) => (
                laboratoryServicePublisher.listActivePublicationJobIds(workspaceId, epoch)
              ))
            }
          }
        },
        start(startContext) {
          // 真实世界（live）严禁执行任何合成医院机构、地点、执业资源或合成基线目录引导。
          if (startContext.worldMode !== 'sandbox') return
          if (startContext.bootedModules.includes('case-simulation')) return
          if (isInjectedHospitalCatalogOptions(options) || options.bootstrapSliceBaseline !== true) return
          if (context.unitOfWork === undefined || catalogRepository === undefined) return
          const { database, fhir: rootFhir, workspaces } = context.unitOfWork
          const fhir = rootFhir.forModule('hospital-catalog')
          const clockState = new SqliteEpochClockStateStore(database)
          const sandboxWorkspaces = workspaces
            .listActiveWorkspaces()
            .filter(ws => workspaces.getWorkspaceState(ws.workspaceId)?.worldMode === 'sandbox')
          if (sandboxWorkspaces.length === 0) return

          for (const current of sandboxWorkspaces) {
            const { workspaceId, epoch } = current
            if (clockState.hasEpochState(workspaceId, epoch)) {
              const bootstrapAccounts = identity.listBootstrapAccounts?.() ?? []
              const existingBaseline = hospitalPackService.createBaselineForEpoch(
                workspaceId,
                epoch,
                syntheticNhsaMedicationProductSnapshot,
                syntheticNhcMedicalServiceSnapshot,
                syntheticWstValueSetSnapshot,
              )
              database.driver.transaction(() => {
                syncDefaultDisplayNames(fhir, { workspaceId, epoch }, bootstrapAccounts)
                catalogRepository.insertDiagnosisCatalogIfAbsent(
                  workspaceId,
                  epoch,
                  existingBaseline.catalog.diagnoses.map(toDiagnosisCatalogSeedEntry),
                )
              }).immediate()
              continue
            }
            const virtualTime = (options.now ?? (() => new Date()))().toISOString()
            const scenarioRunId = workspaces.getActiveScenarioRunId(workspaceId, epoch)
            if (scenarioRunId === undefined) continue
            const baseline = hospitalPackService.createBaselineForWorkspace(
              workspaceId,
              syntheticNhsaMedicationProductSnapshot,
              syntheticNhcMedicalServiceSnapshot,
              syntheticWstValueSetSnapshot,
            )
            const repoCtx = { workspaceId, epoch }
            database.driver.transaction(() => {
              clockState.seedEpochState({
                workspaceId,
                epoch,
                scenarioRunId,
                scenarioId: 'slice-bootstrap',
                deterministicSeed: 1,
                virtualTime,
                initialStateHash: 'slice-bootstrap',
              })
              if (!fhir.exists(repoCtx, 'Organization', 'organization-clinmesh')) {
                fhir.create(repoCtx, {
                  resourceType: 'Organization',
                  id: 'organization-clinmesh',
                  active: true,
                  identifier: [{
                    system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/synthetic-organization',
                    value: 'CM-SYN-HOSPITAL-001',
                  }],
                  name: '安康市临床仿真医院',
                  alias: ['Ankang Clinical Simulation Hospital'],
                })
              }
              const bootstrapAccounts = identity.listBootstrapAccounts?.() ?? []
              const locations: Array<readonly [string, string, string]> = [
                ['location-outpatient', '门诊诊疗区', 'Outpatient clinic'],
                ['location-outpatient-cardiology-302', '门诊楼 3 层 02 诊室', 'Outpatient Building 3F Room 02'],
                ['location-laboratory', '检验科', 'Laboratory'],
                ...bootstrapAccounts
                  .filter(account => !['inpatient-doctor', 'ward-nurse'].includes(account.roleCode))
                  .map(account => [
                    `location-${account.roleCode}`,
                    `${account.name}工作区`,
                    `${account.roleCode} workspace`,
                  ] as const),
              ]
              for (const [id, nameZh, nameEn] of locations) {
                if (fhir.exists(repoCtx, 'Location', id)) continue
                fhir.create(repoCtx, {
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
                })
              }
              for (const account of bootstrapAccounts) {
                if (!fhir.exists(repoCtx, 'Practitioner', account.practitionerId)) {
                  fhir.create(repoCtx, {
                    resourceType: 'Practitioner',
                    id: account.practitionerId,
                    active: true,
                    identifier: [{
                      system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/synthetic-practitioner',
                      value: `CM-SYN-${account.roleCode.toUpperCase()}`,
                    }],
                    name: [{ text: account.name }],
                  })
                }
                if (['inpatient-doctor', 'ward-nurse'].includes(account.roleCode)) continue
                const roleId = `practitioner-role-${account.roleCode}`
                if (!fhir.exists(repoCtx, 'PractitionerRole', roleId)) {
                  fhir.create(repoCtx, {
                    resourceType: 'PractitionerRole',
                    id: roleId,
                    active: true,
                    practitioner: { reference: `Practitioner/${account.practitionerId}` },
                    organization: { reference: 'Organization/organization-clinmesh' },
                    code: [{ text: account.roleCode }],
                    location: [{ reference: `Location/location-${account.roleCode}` }],
                  })
                }
              }
              const deptEntries = [
                ['department-general-medicine', 'department', 'GM', '全科医学科', 'General Medicine', 0, '{}'] as const,
                ...baseline.catalog.departments
                  .filter(department => department.id !== 'department-general-medicine')
                  .map(department => [
                    department.id,
                    'department',
                    department.code,
                    department.name,
                    department.name,
                    department.priceFen,
                    JSON.stringify({ registrationAvailable: department.registrationAvailable ?? true }),
                  ] as const),
                ['visit-general', 'visit-type', 'GENERAL', '普通门诊挂号费', 'General outpatient registration', 2000, '{}'] as const,
              ]
              catalogRepository.seedEpochOutpatientCatalog(workspaceId, epoch, deptEntries)
              catalogRepository.seedEpochDiagnosisCatalog(
                workspaceId,
                epoch,
                baseline.catalog.diagnoses.map(diagnosis => [
                  diagnosis.id,
                  diagnosis.codeSystem,
                  diagnosis.code,
                  diagnosis.name,
                  diagnosis.name,
                ] as const),
              )
            }).immediate()
            const refReleaseId = isInjectedHospitalCatalogOptions(options)
              ? undefined
              : options.activeReferenceReleaseId
            hospitalPackService.bindEpochPack({
              workspaceId,
              epoch,
              ...(refReleaseId === undefined ? {} : { referenceReleaseId: refReleaseId }),
            })
          }
          laboratoryServicePublisher?.ensureDefaultServices()
          laboratoryServicePublisher?.ensureInpatientPrices()
        },
        healthCheck: () => ({
          ok: true,
          message: 'Hospital catalog service ready',
          details: {
            activePack: `${hospitalPackService.getActivePack().packId}@${hospitalPackService.getActivePack().version}`,
          },
        }),
        shutdown() {
          unregisterPublicationWaitingReader?.()
          unregisterPublicationWaitingReader = undefined
          laboratoryServicePublisher?.attachModelExecution(undefined)
        },
      }
    },
  }
}

export const hospitalCatalogModule: ModuleDefinition = {
  ...HOSPITAL_CATALOG_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(HOSPITAL_CATALOG_PORT)) {
      throw new Error(
        'hospitalCatalogModule requires createHospitalCatalogModule(...) to supply services',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.mountRoutes('/', createHospitalCatalogRouter({ identity }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Hospital catalog service ready',
      }),
    }
  },
}
