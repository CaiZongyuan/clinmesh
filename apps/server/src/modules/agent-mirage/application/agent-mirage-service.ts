import { createClinMeshVirtualCli } from '@clinmesh/agent-mirage/cli'
import {
  CLINMESH_MIRAGE_HIDE_PATTERNS,
  CLINMESH_MIRAGE_MOUNTS,
  createClinMeshMirageWorkspace,
  type ClinMeshCaseProjection,
  type ClinMeshGuidelineTopicProjection,
  type ClinMeshLakehouseVfsProvider,
  type ClinMeshReferenceEntryProjection,
} from '@clinmesh/agent-mirage/vfs'
import type { ActorContext } from '../../../kernel/index.ts'
import type {
  OperationClient,
  VisibleCaseReader,
  VisibleClinicalScope,
} from '../../agent-runtime/ports.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import type { LakehousePort } from '../../lakehouse/ports.ts'
import {
  AgentMirageError,
  agentMirageExecRequestSchema,
} from '../domain/schemas.ts'
import type {
  AgentMirageExecInput,
  AgentMirageExecResponse,
  AgentMiragePort,
  AgentMirageStatusResponse,
} from '../ports.ts'

export interface MirageReferenceSummarySnapshot {
  readonly activeRelease: Record<string, unknown> | null
  readonly hospitalPack?: Record<string, unknown> | undefined
  readonly packages?: readonly unknown[] | undefined
  readonly entries?: readonly ClinMeshReferenceEntryProjection[] | undefined
}

export interface AgentMirageServiceOptions {
  readonly dataGovernance: DataGovernancePort
  readonly visibleCaseReader: VisibleCaseReader
  readonly authBaseUrl: string
  readonly trustedOrigins?: readonly string[] | undefined
  readonly readReferenceSummary?: (() => Promise<MirageReferenceSummarySnapshot> | MirageReferenceSummarySnapshot) | undefined
  readonly readGuidelinesSummary?: (() => Promise<readonly ClinMeshGuidelineTopicProjection[]> | readonly ClinMeshGuidelineTopicProjection[]) | undefined
  readonly readCasesProjection?: ((actor: ActorContext) => Promise<readonly ClinMeshCaseProjection[]> | readonly ClinMeshCaseProjection[]) | undefined
  readonly extraCasesFiles?: Readonly<Record<string, string | Uint8Array>> | undefined
  readonly lakehouse?: LakehousePort | undefined
  readonly commandTimeoutMs?: number | undefined
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000

export class AgentMirageService implements AgentMiragePort {
  readonly #dataGovernance: DataGovernancePort
  readonly #visibleCaseReader: VisibleCaseReader
  readonly #defaultOrigin: string
  readonly #trustedOrigins: ReadonlySet<string>
  readonly #readReferenceSummary: AgentMirageServiceOptions['readReferenceSummary']
  readonly #readGuidelinesSummary: AgentMirageServiceOptions['readGuidelinesSummary']
  readonly #readCasesProjection: AgentMirageServiceOptions['readCasesProjection']
  readonly #extraCasesFiles: Readonly<Record<string, string | Uint8Array>> | undefined
  readonly #commandTimeoutMs: number
  #lakehouseResolver: (() => LakehousePort | undefined) | undefined
  #operationClient: OperationClient | undefined
  #closed = false

  constructor(options: AgentMirageServiceOptions) {
    this.#dataGovernance = options.dataGovernance
    this.#visibleCaseReader = options.visibleCaseReader
    this.#defaultOrigin = new URL(options.authBaseUrl).origin
    this.#trustedOrigins = new Set([
      this.#defaultOrigin,
      ...(options.trustedOrigins ?? []),
    ])
    this.#readReferenceSummary = options.readReferenceSummary
    this.#readGuidelinesSummary = options.readGuidelinesSummary
    this.#readCasesProjection = options.readCasesProjection
    this.#extraCasesFiles = options.extraCasesFiles
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    if (options.lakehouse !== undefined) {
      const boundLakehouse = options.lakehouse
      this.#lakehouseResolver = () => boundLakehouse
    }
  }

  attachLakehouseResolver(resolver: () => LakehousePort | undefined): void {
    this.#lakehouseResolver = resolver
  }

  attachOperationClient(client: OperationClient): void {
    this.#operationClient = client
  }

  #resolveLakehouse(): LakehousePort | undefined {
    return this.#lakehouseResolver?.()
  }

  #resolveTrustedOrigin(headers: Headers): string {
    const rawOrigin = headers.get('origin')
    if (rawOrigin !== null && this.#trustedOrigins.has(rawOrigin)) {
      return new URL(rawOrigin).origin
    }
    return this.#defaultOrigin
  }

  getStatus(): AgentMirageStatusResponse {
    return {
      enabled: true,
      mounts: [...CLINMESH_MIRAGE_MOUNTS],
      hidePatterns: [...CLINMESH_MIRAGE_HIDE_PATTERNS],
      virtualCli: 'clinmesh',
      lakehouseAttached: this.#resolveLakehouse() !== undefined,
      operationClientAttached: this.#operationClient !== undefined,
    }
  }

  async exec(input: AgentMirageExecInput): Promise<AgentMirageExecResponse> {
    if (this.#closed) {
      throw new AgentMirageError(
        'AGENT_MIRAGE_CLOSED',
        'Agent Mirage service has been shut down',
        503,
      )
    }

    const parsedRequest = agentMirageExecRequestSchema.parse(input.request)
    const { actor, headers } = input

    const operationClient: OperationClient = this.#operationClient ?? {
      dispatch: async () => Response.json(
        {
          error: {
            code: 'OPERATION_CLIENT_UNAVAILABLE',
            message: 'Internal HIS OperationClient is not attached yet',
          },
        },
        { status: 503 },
      ),
    }

    const trustedOrigin = this.#resolveTrustedOrigin(headers)
    const cookie = headers.get('cookie') ?? undefined
    const authorization = headers.get('authorization') ?? undefined

    const approvedSet = new Set(parsedRequest.approvedHighRiskOperationIds ?? [])

    const cli = createClinMeshVirtualCli({
      operationClient,
      auth: {
        origin: trustedOrigin,
        actorId: actor.actorId,
        roleCode: actor.roleCode,
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        ...(cookie === undefined ? {} : { cookie }),
        ...(authorization === undefined ? {} : { authorization }),
      },
      approveHighRiskWrite: ({ operation, actor: authActor, approvedFlagPassed }) => {
        if (authActor.actorId.length === 0 || authActor.roleCode.length === 0) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: 'Authenticated actor context is required to authorize high-risk write operations',
          }
        }
        if (approvedSet.has(operation.id)) {
          return {
            approved: true,
            approvalId: `mirage-approval:${authActor.actorId}:${operation.id}`,
          }
        }
        return {
          approved: false,
          code: approvedFlagPassed ? 'APPROVAL_DENIED' : 'APPROVAL_REQUIRED',
          reason: `High-risk write operation "${operation.id}" requires explicit approvedHighRiskOperationIds confirmation for actor "${authActor.actorId}"`,
        }
      },
    })

    const scope: VisibleClinicalScope = {
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      roleCode: actor.roleCode,
      encounterId: parsedRequest.encounterId ?? null,
      caseId: parsedRequest.caseId ?? null,
    }

    const activeLakehouse = this.#resolveLakehouse()
    const lakehouseProvider: ClinMeshLakehouseVfsProvider | undefined = activeLakehouse === undefined
      ? undefined
      : {
          getStatus: () => activeLakehouse.getStatus(),
          listTables: () => activeLakehouse.listTables(),
          listSnapshots: tableName => activeLakehouse.listSnapshots(tableName),
          sampleRows: async (tableName, limit = 100) => {
            const queried = await activeLakehouse.queryTable(tableName, { limit })
            return queried.rows
          },
        }

    const workspace = createClinMeshMirageWorkspace({
      cli,
      catalog: {
        listAssets: () => this.#dataGovernance.listAssets(),
        listPacks: async () => {
          const packs = await this.#dataGovernance.listPacks()
          return {
            installed: packs.installed.map(item => ({
              packId: item.packId,
              version: item.version,
              packKind: item.packKind,
              title: item.manifest.assetManifest.title,
              createdAt: item.manifest.createdAt,
              registered: item.registered,
            })),
            active: packs.active,
            workspaceDeclarative: packs.workspaceDeclarative,
          }
        },
        listPackActivations: () => this.#dataGovernance.catalog.listActivePacks(),
        listRemotes: () => this.#dataGovernance.listRemotes(),
        getLineage: assetId => ({
          upstream: this.#dataGovernance.catalog.getUpstreamLineage(assetId),
          downstream: this.#dataGovernance.catalog.getDownstreamLineage(assetId),
        }),
      },
      reference: {
        getStatus: async () => {
          if (this.#readReferenceSummary === undefined) {
            return { activeRelease: null }
          }
          const summary = await Promise.resolve(this.#readReferenceSummary())
          return {
            activeRelease: summary.activeRelease,
            ...(summary.hospitalPack === undefined ? {} : { hospitalPack: summary.hospitalPack }),
          }
        },
        listPackages: async () => {
          const packs = await this.#dataGovernance.listPacks({ packKind: 'reference-package' })
          const extraPackages = this.#readReferenceSummary === undefined
            ? []
            : (await Promise.resolve(this.#readReferenceSummary())).packages ?? []
          return [
            ...packs.installed.map(item => ({
              packId: item.packId,
              version: item.version,
              title: item.manifest.assetManifest.title,
              createdAt: item.manifest.createdAt,
            })),
            ...extraPackages,
          ]
        },
        listSummaryEntries: async () => {
          if (this.#readReferenceSummary === undefined) return []
          const summary = await Promise.resolve(this.#readReferenceSummary())
          return summary.entries ?? []
        },
      },
      guidelines: {
        listTopics: async () => (
          this.#readGuidelinesSummary === undefined
            ? []
            : await Promise.resolve(this.#readGuidelinesSummary())
        ),
      },
      ...(lakehouseProvider === undefined ? {} : { lakehouse: lakehouseProvider }),
      cases: {
        listCases: async () => (
          this.#readCasesProjection === undefined
            ? []
            : await Promise.resolve(this.#readCasesProjection(actor))
        ),
      },
      ...(this.#extraCasesFiles === undefined ? {} : { extraCasesFiles: this.#extraCasesFiles }),
      clinicalReadView: {
        readSummary: () => this.#visibleCaseReader.readVisibleCaseSummary(scope),
        readLabs: () => this.#visibleCaseReader.readLabResults?.(scope) ?? '暂无检验结果。',
        readImaging: () => this.#visibleCaseReader.readImagingReports?.(scope) ?? '暂无影像与检查报告。',
        readMedications: () => this.#visibleCaseReader.readMedicationOrders?.(scope) ?? '暂无处方与用药记录。',
        readVitals: () => this.#visibleCaseReader.readVitalTrends?.(scope) ?? '暂无生命体征与问诊记录。',
        listMentions: () => this.#visibleCaseReader.listVisibleMentions?.(scope) ?? [],
      },
    })

    try {
      const result = await workspace.shell(parsedRequest.command, {
        signal: AbortSignal.timeout(this.#commandTimeoutMs),
      })
      return {
        stdout: result.stdoutText,
        stderr: result.stderrText,
        exitCode: result.exitCode,
        decision: result.decision === null
          ? null
          : {
              kind: result.decision.kind,
              reason: result.decision.reason,
              policy: result.decision.policy,
              askId: result.decision.askId,
            },
      }
    } catch (error) {
      if (
        error instanceof Error
        && (error.name === 'AbortError' || error.name === 'TimeoutError')
      ) {
        throw new AgentMirageError(
          'AGENT_MIRAGE_EXEC_TIMEOUT',
          `Mirage command timed out after ${this.#commandTimeoutMs}ms`,
          503,
        )
      }
      throw error
    } finally {
      await workspace.close()
    }
  }

  close(): void {
    this.#closed = true
    this.#operationClient = undefined
    this.#lakehouseResolver = undefined
  }
}
