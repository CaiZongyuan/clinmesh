import { createHash, randomBytes } from 'node:crypto'
import {
  computeMirageOperationPayloadDigest,
  createClinMeshVirtualCli,
  type MirageOperationAttemptEvent,
} from '@clinmesh/agent-mirage/cli'
import {
  CLINMESH_MIRAGE_HIDE_PATTERNS,
  CLINMESH_MIRAGE_MOUNTS,
  createClinMeshMirageWorkspace,
  type ClinMeshCaseProjection,
  type ClinMeshCatalogVfsProvider,
  type ClinMeshGuidelineTopicProjection,
  type ClinMeshLakehouseVfsProvider,
  type ClinMeshReferenceEntryProjection,
} from '@clinmesh/agent-mirage/vfs'
import {
  isHardBlacklistedHisOperation,
  requiresClinicianConfirmation,
} from '@clinmesh/contracts/agent-capabilities'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import type {
  LakehouseQueryResult,
  LakehouseSnapshotRecord,
  LakehouseStatus,
  LakehouseTableSummary,
} from '@clinmesh/data-foundation/lakehouse'
import type { ActorContext } from '../../../kernel/index.ts'
import type {
  OperationClient,
  VisibleCaseReader,
  VisibleClinicalScope,
} from '../../agent-runtime/ports.ts'
import type {
  DataGovernancePort,
  RemoteDistributionPort,
} from '../../data-governance/ports.ts'

/**
 * Consumer-owned structural subset of LakehousePort so agent-mirage never
 * statically imports the optional lakehouse plugin directory.
 */
export interface MirageLakehousePort {
  getStatus(): Promise<LakehouseStatus>
  listTables(): LakehouseTableSummary[]
  listSnapshots(tableName: string): LakehouseSnapshotRecord[]
  queryTable(tableName: string, query?: { readonly limit?: number }): Promise<LakehouseQueryResult>
}
import {
  AgentMirageError,
  agentMirageApprovalRequestSchema,
  agentMirageExecRequestSchema,
} from '../domain/schemas.ts'
import type {
  AgentMirageApprovalInput,
  AgentMirageApprovalResponse,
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

export interface AgentMirageAuditEvent {
  readonly actor: ActorContext
  readonly action: 'agent.mirage.operation'
  readonly operationId: string
  readonly outcome: MirageOperationAttemptEvent['outcome']
  readonly risk: MirageOperationAttemptEvent['risk']
  readonly status?: number | undefined
  readonly approvalId?: string | undefined
  readonly idempotencyKey?: string | undefined
}

export interface AgentMirageServiceOptions {
  readonly dataGovernance: DataGovernancePort
  readonly visibleCaseReader: VisibleCaseReader
  readonly authBaseUrl: string
  readonly trustedOrigins?: readonly string[] | undefined
  readonly readReferenceSummary?: ((actor: ActorContext) => Promise<MirageReferenceSummarySnapshot> | MirageReferenceSummarySnapshot) | undefined
  readonly readGuidelinesSummary?: (() => Promise<readonly ClinMeshGuidelineTopicProjection[]> | readonly ClinMeshGuidelineTopicProjection[]) | undefined
  readonly readCasesProjection?: ((actor: ActorContext) => Promise<readonly ClinMeshCaseProjection[]> | readonly ClinMeshCaseProjection[]) | undefined
  readonly recordAuditEvent?: ((event: AgentMirageAuditEvent) => void) | undefined
  readonly extraCasesFiles?: Readonly<Record<string, string | Uint8Array>> | undefined
  readonly lakehouse?: MirageLakehousePort | undefined
  readonly remoteDistribution?: RemoteDistributionPort | undefined
  readonly commandTimeoutMs?: number | undefined
  readonly now?: (() => Date) | undefined
}

interface MirageApprovalRecord {
  readonly approvalId: string
  readonly actorId: string
  readonly roleCode: string
  readonly workspaceId: string
  readonly epoch: string
  readonly operationId: string
  readonly payloadDigest: string
  readonly expiresAtMs: number
  consumed: boolean
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000
const APPROVAL_TTL_MS = 5 * 60 * 1000
const HIS_OPERATION_BY_ID = new Map(hisOperationCatalog.map(op => [op.id, op]))

function hashApprovalToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function createErrorOperationClient(
  code: string,
  message: string,
  status: number,
): OperationClient {
  return {
    dispatch: async () => Response.json({ error: { code, message } }, { status }),
  }
}

export class AgentMirageService implements AgentMiragePort {
  readonly #dataGovernance: DataGovernancePort
  readonly #visibleCaseReader: VisibleCaseReader
  readonly #defaultOrigin: string
  readonly #trustedOrigins: ReadonlySet<string>
  readonly #readReferenceSummary: AgentMirageServiceOptions['readReferenceSummary']
  readonly #readGuidelinesSummary: AgentMirageServiceOptions['readGuidelinesSummary']
  readonly #readCasesProjection: AgentMirageServiceOptions['readCasesProjection']
  readonly #recordAuditEvent: AgentMirageServiceOptions['recordAuditEvent']
  readonly #extraCasesFiles: Readonly<Record<string, string | Uint8Array>> | undefined
  readonly #commandTimeoutMs: number
  readonly #now: () => Date
  readonly #approvals = new Map<string, MirageApprovalRecord>()
  readonly #activeControllers = new Set<AbortController>()
  #lakehouseResolver: (() => MirageLakehousePort | undefined) | undefined
  #remoteDistributionResolver: (() => RemoteDistributionPort | undefined) | undefined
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
    this.#recordAuditEvent = options.recordAuditEvent
    this.#extraCasesFiles = options.extraCasesFiles
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    this.#now = options.now ?? (() => new Date())
    if (options.lakehouse !== undefined) {
      const boundLakehouse = options.lakehouse
      this.#lakehouseResolver = () => boundLakehouse
    }
    if (options.remoteDistribution !== undefined) {
      const boundRemoteDistribution = options.remoteDistribution
      this.#remoteDistributionResolver = () => boundRemoteDistribution
    }
  }

  attachLakehouseResolver(resolver: () => MirageLakehousePort | undefined): void {
    this.#lakehouseResolver = resolver
  }

  attachRemoteDistributionResolver(resolver: () => RemoteDistributionPort | undefined): void {
    this.#remoteDistributionResolver = resolver
  }

  attachOperationClient(client: OperationClient): void {
    this.#operationClient = client
  }

  #resolveLakehouse(): MirageLakehousePort | undefined {
    return this.#lakehouseResolver?.()
  }

  #resolveRemoteDistribution(): RemoteDistributionPort | undefined {
    return this.#remoteDistributionResolver?.()
  }

  #resolveTrustedOrigin(headers: Headers): string {
    const rawOrigin = headers.get('origin')
    if (rawOrigin !== null && this.#trustedOrigins.has(rawOrigin)) {
      return new URL(rawOrigin).origin
    }
    return this.#defaultOrigin
  }

  #pruneExpiredApprovals(nowMs: number): void {
    for (const [tokenHash, record] of this.#approvals) {
      if (record.expiresAtMs <= nowMs) {
        this.#approvals.delete(tokenHash)
      }
    }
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

  issueApproval(input: AgentMirageApprovalInput): AgentMirageApprovalResponse {
    if (this.#closed) {
      throw new AgentMirageError(
        'AGENT_MIRAGE_CLOSED',
        'Agent Mirage service has been shut down',
        503,
      )
    }

    const parsed = agentMirageApprovalRequestSchema.parse(input.request)
    const { actor } = input

    if (isHardBlacklistedHisOperation({ id: parsed.operationId })) {
      throw new AgentMirageError(
        'OPERATION_BLACKLISTED',
        `Operation "${parsed.operationId}" is hard-blacklisted and cannot be approved`,
        400,
      )
    }

    const op = HIS_OPERATION_BY_ID.get(parsed.operationId)
    if (op === undefined) {
      throw new AgentMirageError(
        'UNKNOWN_OPERATION',
        `Unknown HIS operation "${parsed.operationId}"`,
        400,
      )
    }

    if (!requiresClinicianConfirmation(op)) {
      throw new AgentMirageError(
        'CONFIRMATION_NOT_REQUIRED',
        `Operation "${op.id}" does not require high-risk clinician confirmation`,
        400,
      )
    }

    const payloadDigest = computeMirageOperationPayloadDigest({
      operationId: op.id,
      params: parsed.params ?? {},
      query: parsed.query ?? {},
      body: parsed.body ?? {},
    })

    const nowMs = this.#now().getTime()
    this.#pruneExpiredApprovals(nowMs)

    const approvalId = `mirage-appr-${randomBytes(12).toString('hex')}`
    const approvalToken = randomBytes(24).toString('hex')
    const expiresAtMs = nowMs + APPROVAL_TTL_MS
    const expiresAt = new Date(expiresAtMs).toISOString()

    this.#approvals.set(hashApprovalToken(approvalToken), {
      approvalId,
      actorId: actor.actorId,
      roleCode: actor.roleCode,
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      operationId: op.id,
      payloadDigest,
      expiresAtMs,
      consumed: false,
    })

    return {
      approvalId,
      approvalToken,
      operationId: op.id,
      payloadDigest,
      expiresAt,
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
    const inspectOnly = input.cliMode === 'inspect-only'

    const operationClient: OperationClient = inspectOnly
      ? createErrorOperationClient(
          'READ_ONLY_EXPLORATION_MODE',
          'HIS operation dispatch is disabled in read-only exploration mode',
          403,
        )
      : (this.#operationClient ?? createErrorOperationClient(
          'OPERATION_CLIENT_UNAVAILABLE',
          'Internal HIS OperationClient is not attached yet',
          503,
        ))

    const trustedOrigin = this.#resolveTrustedOrigin(headers)
    // Forward ONLY the cookie authenticated by `identity.resolveSessionContext` in full CLI mode.
    // Never forward credentials in read-only `inspect-only` mode, and never forward raw `Authorization` headers.
    const cookie = inspectOnly ? undefined : (headers.get('cookie') ?? undefined)
    const requestApprovalToken = inspectOnly ? undefined : parsedRequest.approvalToken

    const cli = createClinMeshVirtualCli({
      operationClient,
      allowOpsRun: !inspectOnly,
      auth: {
        origin: trustedOrigin,
        actorId: actor.actorId,
        ...(actor.practitionerRoleId === undefined ? {} : { practitionerRoleId: actor.practitionerRoleId }),
        roleCode: actor.roleCode,
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        ...(cookie === undefined ? {} : { cookie }),
      },
      approveHighRiskWrite: ({ operation, actor: authActor, params, query, body, approvedFlagPassed }) => {
        if (authActor.actorId.length === 0 || authActor.roleCode.length === 0) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: 'Authenticated actor context is required to authorize high-risk write operations',
          }
        }
        if (!approvedFlagPassed) {
          return {
            approved: false,
            code: 'APPROVAL_REQUIRED',
            reason: `High-risk write operation "${operation.id}" requires both --approved and a server-issued approvalToken`,
          }
        }
        if (requestApprovalToken === undefined) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: `High-risk write operation "${operation.id}" requires a valid server-issued approvalToken`,
          }
        }

        const nowMs = this.#now().getTime()
        this.#pruneExpiredApprovals(nowMs)

        const record = this.#approvals.get(hashApprovalToken(requestApprovalToken))
        if (record === undefined || record.expiresAtMs <= nowMs) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: 'High-risk write approval token is invalid or expired',
          }
        }

        if (
          record.actorId !== actor.actorId
          || record.roleCode !== actor.roleCode
          || record.workspaceId !== actor.workspaceId
          || record.epoch !== actor.epoch
        ) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: 'High-risk write approval token does not match the authenticated actor context',
          }
        }

        if (record.consumed) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: 'High-risk write approval token has already been consumed',
          }
        }

        const invocationDigest = computeMirageOperationPayloadDigest({
          operationId: operation.id,
          params,
          query,
          body,
        })
        if (record.operationId !== operation.id || record.payloadDigest !== invocationDigest) {
          return {
            approved: false,
            code: 'APPROVAL_DENIED',
            reason: 'High-risk write approval token does not match the requested operation or payload digest',
          }
        }

        // Single-use atomic consumption before allowing dispatch.
        record.consumed = true
        return {
          approved: true,
          approvalId: record.approvalId,
        }
      },
      onOperationAttempt: (event) => {
        this.#recordAuditEvent?.({
          actor,
          action: 'agent.mirage.operation',
          operationId: event.operationId,
          outcome: event.outcome,
          risk: event.risk,
          ...(event.status === undefined ? {} : { status: event.status }),
          ...(event.approvalId === undefined ? {} : { approvalId: event.approvalId }),
          ...(event.idempotencyKey === undefined ? {} : { idempotencyKey: event.idempotencyKey }),
        })
      },
    })

    const scope: VisibleClinicalScope = {
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      roleCode: actor.roleCode,
      encounterId: parsedRequest.encounterId ?? null,
      caseId: parsedRequest.caseId ?? null,
      actorId: actor.actorId,
      practitionerId: actor.practitionerId ?? null,
      practitionerRoleId: actor.practitionerRoleId ?? null,
      organizationId: actor.organizationId ?? null,
      locationId: actor.locationId ?? null,
      scenarioRunId: actor.scenarioRunId,
    }

    const isAdmin = actor.roleCode === 'administrator'

    const activeLakehouse = isAdmin ? this.#resolveLakehouse() : undefined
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

    const catalogProvider: ClinMeshCatalogVfsProvider | undefined = !isAdmin
      ? undefined
      : {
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
          listRemotes: () => this.#resolveRemoteDistribution()?.listRemotes() ?? Promise.resolve([]),
          getLineage: assetId => ({
            upstream: this.#dataGovernance.catalog.getUpstreamLineage(assetId),
            downstream: this.#dataGovernance.catalog.getDownstreamLineage(assetId),
          }),
        }

    const workspace = createClinMeshMirageWorkspace({
      cli,
      ...(catalogProvider !== undefined
        ? { catalog: catalogProvider }
        : {
            catalogRestricted: {
              roleCode: actor.roleCode,
              reason: 'Administrator role required for data catalog governance access',
            },
          }),
      reference: {
        getStatus: async () => {
          if (this.#readReferenceSummary === undefined) {
            return { activeRelease: null }
          }
          const summary = await Promise.resolve(this.#readReferenceSummary(actor))
          return {
            activeRelease: summary.activeRelease,
            ...(summary.hospitalPack === undefined ? {} : { hospitalPack: summary.hospitalPack }),
          }
        },
        listPackages: async () => {
          const packs = await this.#dataGovernance.listPacks({ packKind: 'reference-package' })
          const extraPackages = this.#readReferenceSummary === undefined
            ? []
            : (await Promise.resolve(this.#readReferenceSummary(actor))).packages ?? []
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
          const summary = await Promise.resolve(this.#readReferenceSummary(actor))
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
      ...(isAdmin
        ? (lakehouseProvider === undefined ? {} : { lakehouse: lakehouseProvider })
        : {
            lakehouseRestricted: {
              reason: 'Administrator role required for lakehouse access',
            },
          }),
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

    const controller = new AbortController()
    this.#activeControllers.add(controller)
    const timeoutSignal = AbortSignal.timeout(this.#commandTimeoutMs)
    const combinedSignal = AbortSignal.any([controller.signal, timeoutSignal])

    try {
      const result = await workspace.shell(parsedRequest.command, {
        signal: combinedSignal,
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
      if (this.#closed || controller.signal.aborted) {
        throw new AgentMirageError(
          'AGENT_MIRAGE_CLOSED',
          'Agent Mirage service was closed while executing command',
          503,
        )
      }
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
      this.#activeControllers.delete(controller)
      await workspace.close()
    }
  }

  close(): void {
    this.#closed = true
    for (const controller of this.#activeControllers) {
      controller.abort()
    }
    this.#activeControllers.clear()
    this.#approvals.clear()
    this.#operationClient = undefined
    this.#lakehouseResolver = undefined
  }
}
