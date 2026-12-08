import type { GuidelineCorpus } from '../../infrastructure/sqlite/guideline-corpus.ts'
import {
  createPortToken,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import {
  AGENT_RUNTIME_PORT,
  type VisibleCaseReader,
} from '../agent-runtime/ports.ts'
import {
  CASE_SIMULATION_PORT,
  syntheticNhcMedicalServiceSnapshot,
  syntheticNhsaMedicationProductSnapshot,
  type CaseSimulationPort,
} from '../case-simulation/index.ts'
import { DATA_GOVERNANCE_PORT, REMOTE_DISTRIBUTION_PORT } from '../data-governance/ports.ts'
import {
  HOSPITAL_CATALOG_PORT,
  REFERENCE_DATA_PORT,
  type ReferenceDataService,
} from '../hospital-catalog/index.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { AgentMirageService, type MirageLakehousePort } from './application/agent-mirage-service.ts'
import { createAgentMirageRouter } from './http/routes.ts'
import { AGENT_MIRAGE_PORT, type AgentMiragePort } from './ports.ts'

const OPTIONAL_LAKEHOUSE_PORT = createPortToken<MirageLakehousePort>('lakehouse.service', {
  owner: 'lakehouse',
  description: 'Optional lakehouse port resolved by agent-mirage without static module import',
})

export interface CreateAgentMirageModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly agentMirage?: AgentMirageService | undefined
  readonly authBaseUrl?: string | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly guidelineCorpus?: GuidelineCorpus | undefined
  readonly now?: (() => Date) | undefined
  readonly onAttach?: (port: AgentMiragePort) => void
  readonly onDetach?: () => void
}

const AGENT_MIRAGE_MODULE_METADATA = {
  id: 'agent-mirage',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox'],
  requires: ['data-governance', 'agent-runtime'],
  optionalConsumes: ['lakehouse', 'remote-distribution'],
  ownedTables: [] as readonly string[],
  providesPorts: [AGENT_MIRAGE_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, DATA_GOVERNANCE_PORT, AGENT_RUNTIME_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createAgentMirageModule(options: CreateAgentMirageModuleOptions = {}): ModuleDefinition {
  return {
    ...AGENT_MIRAGE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const agentRuntime = context.ports.resolve(AGENT_RUNTIME_PORT)

      let service: AgentMirageService
      let caseSimulationRef: CaseSimulationPort | undefined

      if (options.agentMirage !== undefined) {
        service = options.agentMirage
      } else {
        const commands = context.commands ?? context.unitOfWork?.commands
        if (commands === undefined) {
          throw new Error('agent-mirage module self-assembly requires kernel commands')
        }
        const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_PORT)
        const referenceData = context.ports.tryResolve(REFERENCE_DATA_PORT) as ReferenceDataService | undefined
        const visibleCaseReader: VisibleCaseReader = agentRuntime.visibleCaseReader ?? {
          readVisibleCaseSummary: () => '当前会话未绑定门诊接诊病例。',
        }

        service = new AgentMirageService({
          authBaseUrl: options.authBaseUrl ?? 'http://localhost',
          dataGovernance,
          trustedOrigins: options.trustedOrigins === undefined ? ['http://localhost'] : [...options.trustedOrigins],
          visibleCaseReader,
          ...(options.now === undefined ? {} : { now: options.now }),
          readReferenceSummary: actor => {
            let current: ReturnType<ReferenceDataService['current']> | undefined
            if (referenceData !== undefined) {
              try {
                current = referenceData.current()
              } catch {
                current = undefined
              }
            }
            const activeHospitalPack = hospitalCatalog.getActivePack(actor.workspaceId)
            return {
              activeRelease: current === undefined ? null : {
                releaseId: current.releaseId,
                contentHash: current.contentHash,
                schemaVersion: current.schemaVersion,
                status: current.status,
                createdAt: current.createdAt,
                conceptCount: current.conceptCount,
                medicationProductCount: current.medicationProductCount,
                serviceCount: current.serviceCount,
                valueSetEntryCount: current.valueSetEntryCount,
                sourceCount: current.sourceCount,
              },
              hospitalPack: {
                packId: activeHospitalPack.packId,
                version: activeHospitalPack.version,
                contentHash: activeHospitalPack.contentHash,
              },
              entries: [
                ...syntheticNhsaMedicationProductSnapshot.slice(0, 100).map(item => ({
                  id: item.id,
                  domain: 'medication',
                  code: item.code,
                  name: item.genericName,
                  summary: `${item.genericName} ${item.strength} (${item.dosageForm})`,
                })),
                ...syntheticNhcMedicalServiceSnapshot.slice(0, 100).map(item => ({
                  id: item.id,
                  domain: 'medical-service',
                  code: item.code,
                  name: item.display,
                  summary: item.categoryCode,
                })),
              ],
            }
          },
          readGuidelinesSummary: () => {
            if (options.guidelineCorpus === undefined) return []
            return options.guidelineCorpus.sources().map(entry => ({
              id: entry.source.id,
              title: entry.source.title,
              publisher: entry.source.publisher,
              version: entry.source.version,
              status: entry.source.status,
              passageCount: entry.passageCount,
              terms: entry.source.topics.flatMap(topic => topic.terms),
              summary: `${entry.source.title} (${entry.source.publisher}, v${entry.source.version}, ${entry.passageCount} passages)`,
            }))
          },
          readCasesProjection: async actor => {
            const caseItems: Array<{
              readonly caseId: string
              readonly title?: string
              readonly packId?: string
              readonly version?: string
              readonly caseType?: string
              readonly metadata?: Readonly<Record<string, unknown>>
              readonly externalHistory?: readonly unknown[]
              readonly patientPersonaSummary?: unknown
            }> = []

            if (actor.roleCode === 'registrar' && caseSimulationRef !== undefined) {
              const ready = caseSimulationRef.listReadyForRegistration({
                context: actor,
                page: 1,
                pageSize: 50,
              })
              for (const item of ready.items) {
                caseItems.push({
                  caseId: item.caseId,
                  title: item.name,
                  caseType: item.caseType,
                  metadata: {
                    caseId: item.caseId,
                    name: item.name,
                    mrn: item.mrn,
                    gender: item.gender,
                    birthDate: item.birthDate,
                    caseType: item.caseType,
                    caseRevision: item.caseRevision,
                  },
                  externalHistory: [],
                  patientPersonaSummary: {
                    activeBriefRevision: item.activeBriefRevision,
                    caseType: item.caseType,
                  },
                })
              }
            }

            if (actor.roleCode === 'administrator') {
              const packs = await dataGovernance.listPacks({ packKind: 'case-pack' })
              for (const pack of packs.installed) {
                caseItems.push({
                  caseId: `pack-${pack.packId}-${pack.version}`,
                  packId: pack.packId,
                  version: pack.version,
                  title: pack.manifest.assetManifest.title,
                  metadata: {
                    packId: pack.packId,
                    version: pack.version,
                    packKind: pack.packKind,
                    title: pack.manifest.assetManifest.title,
                    createdAt: pack.manifest.createdAt,
                    registered: pack.registered,
                  },
                  externalHistory: [],
                  patientPersonaSummary: null,
                })
              }
            }

            return caseItems
          },
          recordAuditEvent: event => {
            const safePayload = {
              action: event.action,
              actorId: event.actor.actorId,
              roleCode: event.actor.roleCode,
              workspaceId: event.actor.workspaceId,
              epoch: event.actor.epoch,
              operationId: event.operationId,
              outcome: event.outcome,
              risk: event.risk,
              ...(event.status === undefined ? {} : { status: event.status }),
              ...(event.approvalId === undefined ? {} : { approvalId: event.approvalId }),
              ...(event.idempotencyKey === undefined ? {} : { idempotencyKey: event.idempotencyKey }),
            }
            const details: Array<{ readonly type: string; readonly value: string }> = [
              { type: 'action', value: event.action },
              { type: 'operationId', value: event.operationId },
              { type: 'outcome', value: event.outcome },
              { type: 'risk', value: event.risk },
              ...(event.status === undefined ? [] : [{ type: 'status', value: String(event.status) }]),
              ...(event.approvalId === undefined ? [] : [{ type: 'approvalId', value: event.approvalId }]),
              ...(event.idempotencyKey === undefined ? [] : [{ type: 'idempotencyKey', value: event.idempotencyKey }]),
            ]
            commands.recordAuditEvent(
              event.actor,
              event.action,
              safePayload,
              event.outcome === 'executed' ? 'success' : 'failed',
              {
                action: event.risk === 'read' ? 'R' : 'E',
                entityReference: `MirageOperation/${event.operationId}`,
                entityRole: 'agent-mirage-operation',
                details,
              },
            )
          },
        })
      }

      service.attachLakehouseResolver(() => (
        context.ports.has(OPTIONAL_LAKEHOUSE_PORT)
          ? context.ports.resolve(OPTIONAL_LAKEHOUSE_PORT)
          : undefined
      ))
      service.attachRemoteDistributionResolver(() => (
        context.ports.has(REMOTE_DISTRIBUTION_PORT)
          ? context.ports.resolve(REMOTE_DISTRIBUTION_PORT)
          : undefined
      ))

      let mirageBridgeAttached = false
      let hostAttached = false
      try {
        context.ports.register(AGENT_MIRAGE_PORT, service, {
          providerModuleId: 'agent-mirage',
        })
        context.mountRoutes('/', createAgentMirageRouter({
          identity,
          agentMirage: service,
        }))
        agentRuntime.attachMirageBridge?.(service)
        mirageBridgeAttached = true
        options.onAttach?.(service)
        hostAttached = true
      } catch (error) {
        if (hostAttached) {
          try {
            options.onDetach?.()
          } catch {
            // Preserve registration error while unwinding partial attachment.
          }
        }
        if (mirageBridgeAttached) {
          try {
            agentRuntime.attachMirageBridge?.(undefined)
          } catch {
            // Preserve registration error while unwinding partial attachment.
          }
        }
        try {
          service.close()
        } catch {
          // Preserve registration error while unwinding partial attachment.
        }
        throw error
      }

      return {
        link(linkContext) {
          caseSimulationRef = linkContext.ports.tryResolve(CASE_SIMULATION_PORT)
          service.attachLakehouseResolver(() => linkContext.ports.tryResolve(OPTIONAL_LAKEHOUSE_PORT))
          service.attachRemoteDistributionResolver(() => linkContext.ports.tryResolve(REMOTE_DISTRIBUTION_PORT))
        },
        healthCheck: () => {
          const status = service.getStatus()
          return {
            ok: true,
            message: `Agent Mirage ready (${status.mounts.length} mounts, lakehouse=${status.lakehouseAttached ? 'attached' : 'inactive'})`,
            details: {
              mounts: [...status.mounts],
              virtualCli: status.virtualCli,
              lakehouseAttached: status.lakehouseAttached,
              operationClientAttached: status.operationClientAttached,
            },
          }
        },
        shutdown: () => {
          caseSimulationRef = undefined
          try {
            agentRuntime.attachMirageBridge?.(undefined)
            service.close()
          } finally {
            options.onDetach?.()
          }
        },
      }
    },
  }
}

export const agentMirageModule: ModuleDefinition = createAgentMirageModule()
