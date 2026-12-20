import { DEFAULT_CLINICAL_FACT_HOSPITAL_ID } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  approveHospitalConceptMappingsDataSchema,
  approveHospitalConceptMappingsInputSchema,
  approveHospitalConceptMappingsResponseSchema,
  deprecateHospitalConceptMappingsDataSchema,
  deprecateHospitalConceptMappingsInputSchema,
  deprecateHospitalConceptMappingsResponseSchema,
  hospitalConceptMappingListQuerySchema,
  hospitalConceptMappingListResponseSchema,
  proposeHospitalConceptMappingsDataSchema,
  proposeHospitalConceptMappingsInputSchema,
  proposeHospitalConceptMappingsResponseSchema,
  rejectHospitalConceptMappingsDataSchema,
  rejectHospitalConceptMappingsInputSchema,
  rejectHospitalConceptMappingsResponseSchema,
  type ApproveHospitalConceptMappingsResponse,
  type ConceptDomain,
  type ConceptMapping,
  type DeprecateHospitalConceptMappingsResponse,
  type HospitalConceptMappingListResponse,
  type HospitalConceptMappingRecord,
  type HospitalConceptMappingSourceKind,
  type ProposeHospitalConceptMappingsResponse,
  type RejectHospitalConceptMappingsResponse,
} from '@clinmesh/contracts/concept-vocabulary'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import { parseIsoTimestampMs, toShanghaiCalendarDate } from '@clinmesh/core/as-of-cutoff'
import {
  PUBLIC_CONCEPT_VOCABULARY,
  evaluateConceptMappingEligibility,
} from '@clinmesh/core/concept-vocabulary'
import { v7 as uuidv7 } from 'uuid'
import {
  resolveActorKind,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type RepositoryContext,
  type WorkspaceRepository,
} from '../../../kernel/index.ts'
import {
  ConceptMappingRepository,
  mapRowToConceptMappingRecord,
  type HospitalConceptMappingRow,
  type MappingKey,
} from '../infra/concept-mapping-repository.ts'
import {
  ConceptMappingError,
  type ConceptMappingPort,
  type DiagnosisMappingSubject,
  type StandardDiagnosisConceptChecker,
  type HospitalCatalogPort,
} from '../ports.ts'
import type { ReferenceDataService } from './reference-data-service.ts'

const LIST_ROLES = [
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
] as const

const PROPOSE_ROLES = [
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
] as const

const PUBLIC_NODE_BY_CODE = new Map(
  PUBLIC_CONCEPT_VOCABULARY.nodes.map(node => [node.code, node] as const),
)

const PUBLIC_DIAGNOSIS_CONCEPT_CODES = new Set(
  PUBLIC_CONCEPT_VOCABULARY.nodes
    .filter(node => node.domain === 'diagnosis')
    .map(node => node.code),
)

function mappingKeyToken(key: MappingKey): string {
  return `${key.hospitalId}\u0000${key.sourceSystem}\u0000${key.sourceCode}\u0000${key.targetConceptCode}`
}

function exactSourceKeyToken(input: {
  readonly domain: ConceptDomain
  readonly hospitalId: string
  readonly sourceCode: string
  readonly sourceSystem: string
}): string {
  return `${input.hospitalId}\u0000${input.domain}\u0000${input.sourceSystem}\u0000${input.sourceCode}`
}

function isTimestampLaterThan(candidateIso: string, cutoffIso: string): boolean {
  const candidateMs = parseIsoTimestampMs(candidateIso)
  const cutoffMs = parseIsoTimestampMs(cutoffIso)
  if (candidateMs !== null && cutoffMs !== null) {
    return candidateMs > cutoffMs
  }
  return toShanghaiCalendarDate(candidateIso) > toShanghaiCalendarDate(cutoffIso)
}

const AMBIGUOUS_EXACT_MATCH = Symbol('AMBIGUOUS_EXACT_MATCH')

function rowToConceptMapping(row: HospitalConceptMappingRow): ConceptMapping {
  return {
    ...(row.approved_at === null ? {} : { approvedAt: row.approved_at }),
    ...(row.deprecated_at === null ? {} : { deprecatedAt: row.deprecated_at }),
    effectiveDate: row.effective_date,
    hospitalId: row.hospital_id,
    id: row.mapping_id,
    ...(row.notes_zh === null ? {} : { notesZh: row.notes_zh }),
    relation: row.relation,
    reviewStatus: row.review_status,
    reviewerId: row.reviewer_id,
    sourceCode: row.source_code,
    sourceDisplay: row.source_display,
    sourceSystem: row.source_system,
    targetConceptCode: row.target_concept_code,
    version: row.mapping_version,
  }
}

function combineNotes(...parts: ReadonlyArray<string | null | undefined>): string | null {
  const cleaned = parts
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(part => part.length > 0)
  if (cleaned.length === 0) return null
  return cleaned.join('；').slice(0, 1000)
}

function normalizeUtcIso(rawIso: string): string {
  const ms = Date.parse(rawIso)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString()
}

export interface ConceptMappingServiceOptions {
  readonly commands: CommandExecutor
  readonly hospitalCatalog: HospitalCatalogPort
  readonly referenceData?: ReferenceDataService
  readonly repository: ConceptMappingRepository
  readonly resolveVirtualTime: (context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>) => string
  readonly workspaces: WorkspaceRepository
}

/**
 * Governance & runtime resolution service for `hospital_concept_mapping` (owned by `hospital-catalog`).
 * Enforces strict human-administrator review, anti-self-review, atomic revision deprecation,
 * external-sync staging, and `approved + exact + effectiveDate <= asOfDate` runtime qualification.
 */
export class ConceptMappingService implements ConceptMappingPort {
  readonly #commands: CommandExecutor
  readonly #hospitalCatalog: HospitalCatalogPort
  readonly #referenceData: ReferenceDataService | undefined
  readonly #repository: ConceptMappingRepository
  readonly #resolveVirtualTime: ConceptMappingServiceOptions['resolveVirtualTime']
  readonly #workspaces: WorkspaceRepository
  #extraDiagnosisConceptChecker: StandardDiagnosisConceptChecker | undefined

  constructor(options: ConceptMappingServiceOptions) {
    this.#commands = options.commands
    this.#hospitalCatalog = options.hospitalCatalog
    this.#referenceData = options.referenceData
    this.#repository = options.repository
    this.#resolveVirtualTime = options.resolveVirtualTime
    this.#workspaces = options.workspaces
  }

  registerStandardDiagnosisConceptChecker(checker: StandardDiagnosisConceptChecker | undefined): void {
    this.#extraDiagnosisConceptChecker = checker
  }

  list(context: ActorContext, rawQuery: unknown): HospitalConceptMappingListResponse {
    const auditInput: Record<string, unknown> = {}
    try {
      if (!(LIST_ROLES as readonly string[]).includes(context.roleCode)) {
        throw new ConceptMappingError('ROLE_NOT_ALLOWED', '当前岗位无权查看院内术语映射与待审队列', 403)
      }
      this.#workspaces.assertCurrent(context, context.scenarioRunId)
      const query = hospitalConceptMappingListQuerySchema.parse(rawQuery ?? {})
      const rawAsOf = query.asOf ?? this.#resolveVirtualTime(context)
      const asOfDate = query.asOf !== undefined
        ? toShanghaiCalendarDate(query.asOf)
        : shanghaiBusinessDate(rawAsOf)
      if (asOfDate.length === 0) {
        throw new ConceptMappingError('INVALID_INPUT', '无效的判断日期 asOf', 400)
      }

      if (query.hospitalId !== undefined) auditInput.hospitalId = query.hospitalId
      if (query.domain !== undefined) auditInput.domain = query.domain
      if (query.reviewStatus !== undefined) auditInput.reviewStatus = query.reviewStatus
      if (query.reviewQueueOnly !== undefined) auditInput.reviewQueueOnly = query.reviewQueueOnly
      auditInput.asOfDate = asOfDate

      const page = query.page ?? 1
      const pageSize = query.pageSize ?? 50

      const result = this.#repository.list(context, {
        ...(query.domain === undefined ? {} : { domain: query.domain }),
        ...(query.hospitalId === undefined ? {} : { hospitalId: query.hospitalId }),
        page,
        pageSize,
        ...(query.reviewQueueOnly === undefined ? {} : { reviewQueueOnly: query.reviewQueueOnly }),
        ...(query.reviewStatus === undefined ? {} : { reviewStatus: query.reviewStatus }),
        ...(query.sourceCode === undefined ? {} : { sourceCode: query.sourceCode }),
        ...(query.sourceKind === undefined ? {} : { sourceKind: query.sourceKind }),
        ...(query.sourceSystem === undefined ? {} : { sourceSystem: query.sourceSystem }),
        ...(query.targetConceptCode === undefined ? {} : { targetConceptCode: query.targetConceptCode }),
      })

      const response = hospitalConceptMappingListResponseSchema.parse({
        asOfDate,
        items: result.items.map(row => ({
          ...mapRowToConceptMappingRecord(row),
          eligibility: evaluateConceptMappingEligibility(rowToConceptMapping(row), { asOfDate: rawAsOf }),
        })),
        page,
        pageSize,
        total: result.total,
      })
      this.#commands.auditRead(context, 'catalog.concept-mappings.list', auditInput, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'catalog.concept-mappings.list', auditInput, 'failed')
      } catch {
        // preserve original error
      }
      throw error
    }
  }

  propose(
    context: ActorContext,
    rawInput: unknown,
    idempotencyKey: string,
  ): ProposeHospitalConceptMappingsResponse {
    const input = proposeHospitalConceptMappingsInputSchema.parse(rawInput)
    return proposeHospitalConceptMappingsResponseSchema.parse(
      this.#commands.execute({
        authorize: () => {
          if (!(PROPOSE_ROLES as readonly string[]).includes(context.roleCode)) {
            throw new ConceptMappingError('ROLE_NOT_ALLOWED', '当前岗位无权提出院内术语映射建议', 403)
          }
          const actorKind = resolveActorKind(context)
          if (actorKind !== 'human' && actorKind !== 'agent') {
            throw new ConceptMappingError('CONCEPT_MAPPING_SOURCE_KIND_FORBIDDEN', '系统主体不可调用术语映射提议操作', 403)
          }
          this.#workspaces.assertActive(context, context.scenarioRunId)
        },
        context,
        dataSchema: proposeHospitalConceptMappingsDataSchema,
        expectedVersions: {},
        idempotencyKey,
        input,
        operation: 'catalog.concept-mappings.propose',
      }, () => {
        const nowIso = normalizeUtcIso(this.#resolveVirtualTime(context))
        const actorKind = resolveActorKind(context)
        if (actorKind !== 'human' && actorKind !== 'agent') {
          throw new ConceptMappingError('CONCEPT_MAPPING_SOURCE_KIND_FORBIDDEN', '系统主体不可调用术语映射提议操作', 403)
        }
        const defaultHospitalId = this.#defaultHospitalId(context.workspaceId)
        const seenBatchKeys = new Set<string>()
        const seenSupersedesIds = new Set<string>()
        const created: HospitalConceptMappingRecord[] = []
        const effects: CommandEffect[] = []

        for (const item of input.items) {
          const hospitalId = item.hospitalId ?? defaultHospitalId
          const sourceKind = this.#resolveProposalSourceKind(actorKind, item.sourceKind)

          const publicNode = PUBLIC_NODE_BY_CODE.get(item.targetConceptCode)
          if (publicNode !== undefined && publicNode.domain !== item.domain) {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_DOMAIN_MISMATCH',
              `目标标准概念 ${item.targetConceptCode} 属于 ${publicNode.domain} 域，与映射声明的 ${item.domain} 域不一致`,
              400,
            )
          }

          const key: MappingKey = {
            hospitalId,
            sourceCode: item.sourceCode,
            sourceSystem: item.sourceSystem,
            targetConceptCode: item.targetConceptCode,
          }
          const keyStr = mappingKeyToken(key)
          if (seenBatchKeys.has(keyStr)) {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_PENDING_CONFLICT',
              `同一批次中存在重复映射键：${item.sourceSystem}|${item.sourceCode} -> ${item.targetConceptCode}`,
              409,
            )
          }
          seenBatchKeys.add(keyStr)

          const existingPending = this.#repository.findPendingByMappingKey(context, key)
          if (existingPending !== undefined) {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_PENDING_CONFLICT',
              `映射 ${item.sourceSystem}|${item.sourceCode} -> ${item.targetConceptCode} 已存在待审项 ${existingPending.mapping_id}，同一时刻最多保留一条待审记录`,
              409,
            )
          }

          const existingApproved = this.#repository.findApprovedByMappingKey(context, key)
          let supersedesMappingId: string | null = null
          if (item.supersedesMappingId !== undefined) {
            const target = this.#repository.findById(context, item.supersedesMappingId)
            if (target === undefined) {
              throw new ConceptMappingError(
                'CONCEPT_MAPPING_NOT_FOUND',
                `指定的被取代映射 ${item.supersedesMappingId} 不存在`,
                404,
              )
            }
            const sameTargetRevision = target.target_concept_code === item.targetConceptCode
            const crossTargetExactReplacement = !sameTargetRevision
              && item.relation === 'exact'
              && target.relation === 'exact'
            if (
              target.review_status !== 'approved'
              || target.hospital_id !== hospitalId
              || target.domain !== item.domain
              || target.source_system !== item.sourceSystem
              || target.source_code !== item.sourceCode
              || (!sameTargetRevision && !crossTargetExactReplacement)
            ) {
              throw new ConceptMappingError(
                'CONCEPT_MAPPING_REVISION_CONFLICT',
                `指定的被取代映射 ${item.supersedesMappingId} 不是同源编码下可原子取代的当前已批准记录`,
                409,
              )
            }
            if (
              seenSupersedesIds.has(target.mapping_id)
              || this.#repository.findBySupersedesMappingId(context, target.mapping_id) !== undefined
            ) {
              throw new ConceptMappingError(
                'CONCEPT_MAPPING_REVISION_CONFLICT',
                `映射 ${target.mapping_id} 已被其他改版行引用`,
                409,
              )
            }
            supersedesMappingId = target.mapping_id
            seenSupersedesIds.add(target.mapping_id)
          } else if (existingApproved !== undefined) {
            if (
              !seenSupersedesIds.has(existingApproved.mapping_id)
              && this.#repository.findBySupersedesMappingId(context, existingApproved.mapping_id) === undefined
            ) {
              supersedesMappingId = existingApproved.mapping_id
              seenSupersedesIds.add(existingApproved.mapping_id)
            }
          }

          const mappingId = `hcm-${uuidv7()}`
          // 所有经 propose 接口提交的提案（含 external-sync）均记录提交者 actorId，
          // 确保防自审同时在业务层与 SQLite CHECK 约束生效；Agent/系统提案者与人类管理员 actorId 不同，不影响管理员审核。
          const proposedByActorId = context.actorId
          const reviewerId = sourceKind === 'external-sync' ? (item.externalReviewerId ?? null) : null

          this.#repository.insert({
            approvedAt: null,
            createdAt: nowIso,
            deprecatedAt: null,
            domain: item.domain,
            effectiveDate: item.effectiveDate,
            epoch: context.epoch,
            hospitalId,
            mappingId,
            mappingVersion: item.mappingVersion ?? '1.0.0',
            notesZh: item.notesZh ?? null,
            proposedByActorId,
            rejectedAt: null,
            relation: item.relation,
            reviewStatus: 'proposed',
            reviewerActorId: null,
            reviewerId,
            sourceCode: item.sourceCode,
            sourceDisplay: item.sourceDisplay,
            sourceKind,
            sourceSystem: item.sourceSystem,
            supersedesMappingId,
            targetConceptCode: item.targetConceptCode,
            updatedAt: nowIso,
            workspaceId: context.workspaceId,
          })

          const saved = this.#repository.findById(context, mappingId)
          if (saved === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `新建术语映射 ${mappingId} 读取失败`, 404)
          }
          created.push(mapRowToConceptMappingRecord(saved))
          effects.push({
            kind: 'created',
            reference: `HospitalConceptMapping/${mappingId}`,
            versionId: '1',
          })
        }

        return {
          data: { items: created },
          effects,
        }
      }),
    )
  }

  approve(
    context: ActorContext,
    rawInput: unknown,
    idempotencyKey: string,
  ): ApproveHospitalConceptMappingsResponse {
    const input = approveHospitalConceptMappingsInputSchema.parse(rawInput)
    return approveHospitalConceptMappingsResponseSchema.parse(
      this.#commands.execute({
        authorize: () => this.#assertHumanAdministratorReviewer(context),
        context,
        dataSchema: approveHospitalConceptMappingsDataSchema,
        expectedVersions: {},
        idempotencyKey,
        input,
        operation: 'catalog.concept-mappings.approve',
      }, () => {
        this.#assertUniqueMappingIds(input.mappingIds)
        const nowIso = normalizeUtcIso(this.#resolveVirtualTime(context))
        const reviewerId = context.practitionerId ?? context.actorId
        const approvedItems: HospitalConceptMappingRecord[] = []
        const deprecatedMappingIds: string[] = []
        const effects: CommandEffect[] = []
        const seenApprovedKeys = new Set<string>()
        const seenApprovedExactSources = new Set<string>()

        for (const mappingId of input.mappingIds) {
          const row = this.#repository.findById(context, mappingId)
          if (row === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `未找到术语映射 ${mappingId}`, 404)
          }
          if (row.review_status !== 'proposed' && row.review_status !== 'reviewed') {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_STATE_CONFLICT',
              `术语映射 ${mappingId} 当前状态为 ${row.review_status}，仅待审记录可批准`,
              409,
            )
          }
          this.#assertNotSelfReview(context, row)

          const key: MappingKey = {
            hospitalId: row.hospital_id,
            sourceCode: row.source_code,
            sourceSystem: row.source_system,
            targetConceptCode: row.target_concept_code,
          }
          const keyToken = mappingKeyToken(key)
          if (seenApprovedKeys.has(keyToken)) {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_STATE_CONFLICT',
              `同一批审核中包含重复映射键 ${row.source_system}|${row.source_code} -> ${row.target_concept_code}`,
              409,
            )
          }
          seenApprovedKeys.add(keyToken)

          if (row.relation === 'exact') {
            const exactSourceToken = exactSourceKeyToken({
              domain: row.domain,
              hospitalId: row.hospital_id,
              sourceCode: row.source_code,
              sourceSystem: row.source_system,
            })
            if (seenApprovedExactSources.has(exactSourceToken)) {
              throw new ConceptMappingError(
                'CONCEPT_MAPPING_STATE_CONFLICT',
                `同一批审核中包含同源编码 ${row.source_system}|${row.source_code}（域 ${row.domain}）的多个精确目标映射，禁止并发批准`,
                409,
              )
            }
            seenApprovedExactSources.add(exactSourceToken)
          }

          const existingApproved = this.#repository.findApprovedByMappingKey(context, key)
          const conflictingExactRows = row.relation === 'exact'
            ? this.#repository
                .listApprovedExactBySource(context, {
                  domain: row.domain,
                  hospitalId: row.hospital_id,
                  sourceCode: row.source_code,
                  sourceSystem: row.source_system,
                })
                .filter(other => other.mapping_id !== existingApproved?.mapping_id)
            : []

          let supersededRow: HospitalConceptMappingRow | undefined = existingApproved
          if (conflictingExactRows.length > 0) {
            const canAtomicallyReplaceTarget = existingApproved === undefined
              && conflictingExactRows.length === 1
              && row.supersedes_mapping_id !== null
              && conflictingExactRows[0]!.mapping_id === row.supersedes_mapping_id
            if (!canAtomicallyReplaceTarget) {
              const conflict = conflictingExactRows[0]!
              throw new ConceptMappingError(
                'CONCEPT_MAPPING_REVISION_CONFLICT',
                `同医院、域、源系统与源编码（${row.source_system}|${row.source_code}）已存在已批准精确目标 ${conflict.mapping_id}（-> ${conflict.target_concept_code}），禁止并存多个精确目标；如需原子更正请通过 supersedesMappingId 显式取代旧映射或先作废旧映射`,
                409,
              )
            }
            supersededRow = conflictingExactRows[0]
          }

          if (
            row.supersedes_mapping_id !== null
            && supersededRow !== undefined
            && supersededRow.mapping_id !== row.supersedes_mapping_id
          ) {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_REVISION_CONFLICT',
              `改版映射 ${mappingId} 指向的旧行 ${row.supersedes_mapping_id} 已不是当前生效版本（当前为 ${supersededRow.mapping_id}），请刷新后重新提出改版`,
              409,
            )
          }

          const todayShanghai = toShanghaiCalendarDate(nowIso)
          const supersededDeprecatedAt = row.effective_date > todayShanghai
            ? `${row.effective_date}T00:00:00+08:00`
            : nowIso

          let effectiveSupersedesId = row.supersedes_mapping_id
          if (supersededRow !== undefined) {
            // 同事务先作废旧批准行再批准新行；若新改版生效日期晚于当天，将旧行作废时间对齐至新改版生效零点，
            // 保证新改版生效前旧映射持续可用，生效日起无缝切换且无空窗期。
            this.#repository.markDeprecated({
              deprecatedAt: supersededDeprecatedAt,
              epoch: context.epoch,
              mappingId: supersededRow.mapping_id,
              notesZh: combineNotes(supersededRow.notes_zh, `已被改版映射 ${mappingId} 取代`),
              updatedAt: nowIso,
              workspaceId: context.workspaceId,
            })
            deprecatedMappingIds.push(supersededRow.mapping_id)
            effects.push({
              kind: 'updated',
              reference: `HospitalConceptMapping/${supersededRow.mapping_id}`,
              versionId: '2',
            })
            if (
              effectiveSupersedesId === null
              && this.#repository.findBySupersedesMappingId(context, supersededRow.mapping_id) === undefined
            ) {
              effectiveSupersedesId = supersededRow.mapping_id
            }
          }

          // 若同键（或同源精确编码）存在尚未到达原定切换日的计划作废旧行，且新改版生效更早，则收紧其作废截点以防重叠生效。
          const priorDeprecatedCandidates = new Map<string, HospitalConceptMappingRow>()
          for (const priorDeprecated of this.#repository.listDeprecatedByMappingKey(context, key)) {
            priorDeprecatedCandidates.set(priorDeprecated.mapping_id, priorDeprecated)
          }
          if (row.relation === 'exact') {
            for (const priorExactDeprecated of this.#repository.listDeprecatedExactBySource(context, {
              domain: row.domain,
              hospitalId: row.hospital_id,
              sourceCode: row.source_code,
              sourceSystem: row.source_system,
            })) {
              priorDeprecatedCandidates.set(priorExactDeprecated.mapping_id, priorExactDeprecated)
            }
          }
          for (const priorDeprecated of priorDeprecatedCandidates.values()) {
            if (priorDeprecated.mapping_id === supersededRow?.mapping_id) continue
            if (
              priorDeprecated.deprecated_at !== null
              && isTimestampLaterThan(priorDeprecated.deprecated_at, supersededDeprecatedAt)
            ) {
              this.#repository.markDeprecated({
                deprecatedAt: supersededDeprecatedAt,
                epoch: context.epoch,
                mappingId: priorDeprecated.mapping_id,
                notesZh: combineNotes(priorDeprecated.notes_zh, `原定切换窗口已随改版映射 ${mappingId} 收紧`),
                updatedAt: nowIso,
                workspaceId: context.workspaceId,
              })
              effects.push({
                kind: 'updated',
                reference: `HospitalConceptMapping/${priorDeprecated.mapping_id}`,
                versionId: '2',
              })
            }
          }

          const externalRefNote = row.source_kind === 'external-sync' && row.reviewer_id !== null
            ? `医院侧原审核人参考: ${row.reviewer_id}`
            : undefined
          const mergedNotes = combineNotes(row.notes_zh, externalRefNote, input.notesZh)

          this.#repository.markApproved({
            approvedAt: nowIso,
            epoch: context.epoch,
            mappingId,
            notesZh: mergedNotes,
            reviewerActorId: context.actorId,
            reviewerId,
            supersedesMappingId: effectiveSupersedesId,
            updatedAt: nowIso,
            workspaceId: context.workspaceId,
          })

          const updated = this.#repository.findById(context, mappingId)
          if (updated === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `审核通过后读取术语映射 ${mappingId} 失败`, 404)
          }
          approvedItems.push(mapRowToConceptMappingRecord(updated))
          effects.push({
            kind: 'updated',
            reference: `HospitalConceptMapping/${mappingId}`,
            versionId: '2',
          })
        }

        return {
          data: {
            deprecatedMappingIds,
            items: approvedItems,
          },
          effects,
        }
      }),
    )
  }

  reject(
    context: ActorContext,
    rawInput: unknown,
    idempotencyKey: string,
  ): RejectHospitalConceptMappingsResponse {
    const input = rejectHospitalConceptMappingsInputSchema.parse(rawInput)
    return rejectHospitalConceptMappingsResponseSchema.parse(
      this.#commands.execute({
        authorize: () => this.#assertHumanAdministratorReviewer(context),
        context,
        dataSchema: rejectHospitalConceptMappingsDataSchema,
        expectedVersions: {},
        idempotencyKey,
        input,
        operation: 'catalog.concept-mappings.reject',
      }, () => {
        this.#assertUniqueMappingIds(input.mappingIds)
        const nowIso = normalizeUtcIso(this.#resolveVirtualTime(context))
        const reviewerId = context.practitionerId ?? context.actorId
        const rejectedItems: HospitalConceptMappingRecord[] = []
        const effects: CommandEffect[] = []

        for (const mappingId of input.mappingIds) {
          const row = this.#repository.findById(context, mappingId)
          if (row === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `未找到术语映射 ${mappingId}`, 404)
          }
          if (row.review_status !== 'proposed' && row.review_status !== 'reviewed') {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_STATE_CONFLICT',
              `术语映射 ${mappingId} 当前状态为 ${row.review_status}，仅待审记录可驳回`,
              409,
            )
          }
          this.#assertNotSelfReview(context, row)

          const externalRefNote = row.source_kind === 'external-sync' && row.reviewer_id !== null
            ? `医院侧原审核人参考: ${row.reviewer_id}`
            : undefined
          const mergedNotes = combineNotes(row.notes_zh, externalRefNote, `驳回理由: ${input.reason}`)

          this.#repository.markRejected({
            epoch: context.epoch,
            mappingId,
            notesZh: mergedNotes,
            rejectedAt: nowIso,
            reviewerActorId: context.actorId,
            reviewerId,
            updatedAt: nowIso,
            workspaceId: context.workspaceId,
          })

          const updated = this.#repository.findById(context, mappingId)
          if (updated === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `驳回后读取术语映射 ${mappingId} 失败`, 404)
          }
          rejectedItems.push(mapRowToConceptMappingRecord(updated))
          effects.push({
            kind: 'updated',
            reference: `HospitalConceptMapping/${mappingId}`,
            versionId: '2',
          })
        }

        return {
          data: { items: rejectedItems },
          effects,
        }
      }),
    )
  }

  deprecate(
    context: ActorContext,
    rawInput: unknown,
    idempotencyKey: string,
  ): DeprecateHospitalConceptMappingsResponse {
    const input = deprecateHospitalConceptMappingsInputSchema.parse(rawInput)
    return deprecateHospitalConceptMappingsResponseSchema.parse(
      this.#commands.execute({
        authorize: () => this.#assertHumanAdministratorReviewer(context),
        context,
        dataSchema: deprecateHospitalConceptMappingsDataSchema,
        expectedVersions: {},
        idempotencyKey,
        input,
        operation: 'catalog.concept-mappings.deprecate',
      }, () => {
        this.#assertUniqueMappingIds(input.mappingIds)
        const nowIso = normalizeUtcIso(this.#resolveVirtualTime(context))
        const deprecatedItems: HospitalConceptMappingRecord[] = []
        const effects: CommandEffect[] = []

        for (const mappingId of input.mappingIds) {
          const row = this.#repository.findById(context, mappingId)
          if (row === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `未找到术语映射 ${mappingId}`, 404)
          }
          const isScheduledDeprecatedStillActive = row.review_status === 'deprecated'
            && row.deprecated_at !== null
            && isTimestampLaterThan(row.deprecated_at, nowIso)
          if (row.review_status !== 'approved' && !isScheduledDeprecatedStillActive) {
            throw new ConceptMappingError(
              'CONCEPT_MAPPING_STATE_CONFLICT',
              `术语映射 ${mappingId} 当前状态为 ${row.review_status}，仅已批准或尚未到达计划切换日的记录可作废`,
              409,
            )
          }
          this.#assertNotSelfReview(context, row)

          this.#repository.markDeprecated({
            deprecatedAt: nowIso,
            epoch: context.epoch,
            mappingId,
            notesZh: combineNotes(row.notes_zh, `作废理由: ${input.reason}`),
            updatedAt: nowIso,
            workspaceId: context.workspaceId,
          })

          const updated = this.#repository.findById(context, mappingId)
          if (updated === undefined) {
            throw new ConceptMappingError('CONCEPT_MAPPING_NOT_FOUND', `作废后读取术语映射 ${mappingId} 失败`, 404)
          }
          deprecatedItems.push(mapRowToConceptMappingRecord(updated))
          effects.push({
            kind: 'updated',
            reference: `HospitalConceptMapping/${mappingId}`,
            versionId: '2',
          })
        }

        return {
          data: { items: deprecatedItems },
          effects,
        }
      }),
    )
  }

  listConceptMappingsForVocabulary(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    options?: { readonly hospitalId?: string },
  ): ConceptMapping[] {
    const effectiveHospitalId = options?.hospitalId ?? this.#defaultHospitalId(scope.workspaceId)
    return this.#repository
      .listAllForScope(scope, { hospitalId: effectiveHospitalId })
      .map(rowToConceptMapping)
  }

  resolveApprovedExactTarget(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly asOfDate: string
      readonly domain?: ConceptDomain
      readonly hospitalId?: string
      readonly sourceCode: string
      readonly sourceSystem?: string
    },
  ): HospitalConceptMappingRecord | undefined {
    const effectiveHospitalId = input.hospitalId ?? this.#defaultHospitalId(scope.workspaceId)
    const candidates = this.#repository.listExactEligibleCandidatesBySource(scope, {
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      hospitalId: effectiveHospitalId,
      sourceCode: input.sourceCode,
      ...(input.sourceSystem === undefined ? {} : { sourceSystem: input.sourceSystem }),
    })
    if (candidates.length === 0) return undefined

    const eligibleRows: HospitalConceptMappingRow[] = []
    for (const row of candidates) {
      const eligibility = evaluateConceptMappingEligibility(rowToConceptMapping(row), {
        asOfDate: input.asOfDate,
      })
      if (eligibility.eligibleForScoreAndRedLine) {
        eligibleRows.push(row)
      }
    }
    // Fail-closed：若同源编码在评估截点同时命中多条已批准精确映射，拒绝静默取首项。
    if (eligibleRows.length !== 1) return undefined
    return mapRowToConceptMappingRecord(eligibleRows[0]!)
  }

  resolveApprovedExactTargets(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly asOfDate: string
      readonly domain?: ConceptDomain
      readonly hospitalId?: string
      readonly queries: ReadonlyArray<{
        readonly sourceCode: string
        readonly sourceSystem?: string
      }>
    },
  ): ReadonlyArray<HospitalConceptMappingRecord | undefined> {
    if (input.queries.length === 0) return []
    const effectiveHospitalId = input.hospitalId ?? this.#defaultHospitalId(scope.workspaceId)
    const candidates = this.#repository.listExactEligibleCandidatesForScope(scope, {
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      hospitalId: effectiveHospitalId,
    })
    if (candidates.length === 0) {
      return input.queries.map(() => undefined)
    }

    // 按 sourceCode 与 (sourceSystem, sourceCode) 预索引，避免热路径对每条临床事实发起 N+1 查询；
    // 同一键命中多条同时生效的精确映射时标记为歧义并安全闭合返回 undefined，绝不静默取首项。
    const byCode = new Map<string, HospitalConceptMappingRecord | typeof AMBIGUOUS_EXACT_MATCH>()
    const bySystemAndCode = new Map<string, HospitalConceptMappingRecord | typeof AMBIGUOUS_EXACT_MATCH>()
    for (const row of candidates) {
      const eligibility = evaluateConceptMappingEligibility(rowToConceptMapping(row), {
        asOfDate: input.asOfDate,
      })
      if (!eligibility.eligibleForScoreAndRedLine) continue
      const record = mapRowToConceptMappingRecord(row)
      if (!byCode.has(row.source_code)) {
        byCode.set(row.source_code, record)
      } else {
        byCode.set(row.source_code, AMBIGUOUS_EXACT_MATCH)
      }
      const sysKey = `${row.source_system}\u0000${row.source_code}`
      if (!bySystemAndCode.has(sysKey)) {
        bySystemAndCode.set(sysKey, record)
      } else {
        bySystemAndCode.set(sysKey, AMBIGUOUS_EXACT_MATCH)
      }
    }

    return input.queries.map(query => {
      const matched = query.sourceSystem === undefined
        ? byCode.get(query.sourceCode)
        : bySystemAndCode.get(`${query.sourceSystem}\u0000${query.sourceCode}`)
      return matched === AMBIGUOUS_EXACT_MATCH ? undefined : matched
    })
  }

  hasApprovedExactDiagnosisMapping(
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly asOfDate: string
      readonly hospitalId?: string
      readonly sourceCode: string
      readonly sourceSystem: string
      readonly subject?: DiagnosisMappingSubject
    },
  ): boolean {
    const effectiveHospitalId = input.hospitalId ?? this.#defaultHospitalId(scope.workspaceId)
    const candidates = this.#repository.listExactEligibleCandidatesBySource(scope, {
      domain: 'diagnosis',
      hospitalId: effectiveHospitalId,
      sourceCode: input.sourceCode,
      sourceSystem: input.sourceSystem,
    })
    const eligibleRows: HospitalConceptMappingRow[] = []
    for (const row of candidates) {
      const eligibility = evaluateConceptMappingEligibility(rowToConceptMapping(row), {
        asOfDate: input.asOfDate,
      })
      if (eligibility.eligibleForScoreAndRedLine) {
        eligibleRows.push(row)
      }
    }
    if (eligibleRows.length !== 1) return false
    return this.#isDiagnosisStandardConcept(scope, eligibleRows[0]!.target_concept_code, input.subject)
  }

  #isDiagnosisStandardConcept(scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, targetConceptCode: string, subject?: DiagnosisMappingSubject): boolean {
    if (PUBLIC_DIAGNOSIS_CONCEPT_CODES.has(targetConceptCode)) return true
    if (this.#extraDiagnosisConceptChecker?.(targetConceptCode, scope, subject) === true) return true
    if (this.#referenceData?.hasActiveDiagnosisCode(targetConceptCode) === true) return true
    return false
  }

  #defaultHospitalId(workspaceId: string): string {
    try {
      return this.#hospitalCatalog.getActivePack(workspaceId).raw.hospital.id
    } catch {
      return DEFAULT_CLINICAL_FACT_HOSPITAL_ID
    }
  }

  #resolveProposalSourceKind(
    actorKind: 'agent' | 'human',
    requested?: 'manual' | 'agent-proposal' | 'external-sync',
  ): HospitalConceptMappingSourceKind {
    if (requested === 'external-sync') return 'external-sync'
    if (actorKind === 'agent') {
      if (requested !== undefined && requested !== 'agent-proposal') {
        throw new ConceptMappingError(
          'CONCEPT_MAPPING_SOURCE_KIND_FORBIDDEN',
          '智能体提出映射仅允许 agent-proposal 或 external-sync 来源类型',
          403,
        )
      }
      return 'agent-proposal'
    }
    if (requested === 'agent-proposal') {
      throw new ConceptMappingError(
        'CONCEPT_MAPPING_SOURCE_KIND_FORBIDDEN',
        '人类主体提出映射不能使用 agent-proposal 来源类型',
        400,
      )
    }
    return 'manual'
  }

  #assertHumanAdministratorReviewer(context: ActorContext): void {
    if (resolveActorKind(context) !== 'human') {
      throw new ConceptMappingError(
        'CONCEPT_MAPPING_REVIEW_HUMAN_ONLY',
        '术语映射审核、驳回与作废仅限人类管理员执行，智能体不能审核',
        403,
      )
    }
    if (context.roleCode !== 'administrator') {
      throw new ConceptMappingError('ROLE_NOT_ALLOWED', '仅管理员岗位可执行术语映射审核、驳回或作废', 403)
    }
    this.#workspaces.assertActive(context, context.scenarioRunId)
  }

  #assertNotSelfReview(context: ActorContext, row: HospitalConceptMappingRow): void {
    if (row.proposed_by_actor_id !== null && row.proposed_by_actor_id === context.actorId) {
      throw new ConceptMappingError(
        'CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN',
        `禁止自审：术语映射 ${row.mapping_id} 由当前操作者本人提出，须由另一位管理员审核`,
        403,
      )
    }
  }

  #assertUniqueMappingIds(mappingIds: readonly string[]): void {
    if (new Set(mappingIds).size !== mappingIds.length) {
      throw new ConceptMappingError('INVALID_INPUT', '单次审核请求中不能包含重复的 mappingId', 400)
    }
  }
}
