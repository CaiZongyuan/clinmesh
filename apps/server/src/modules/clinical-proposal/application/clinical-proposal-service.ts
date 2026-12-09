import {
  CHANGESET_GROUP_ROOT_PREFIX,
  CHANGESET_GROUP_STEP_NO,
  CLINICAL_PROPOSAL_ERROR_CODES,
  adoptClinicalChangesetDataSchema,
  adoptClinicalChangesetInputSchema,
  clinicalChangesetViewSchema,
  dismissClinicalChangesetDataSchema,
  dismissClinicalChangesetInputSchema,
  editClinicalChangesetDataSchema,
  editClinicalChangesetInputSchema,
  parseChangesetFieldPath,
  proposeClinicalChangesetDataSchema,
  proposeClinicalChangesetInputSchema,
  readClinicalChangesetQuerySchema,
  readClinicalChangesetResponseSchema,
  validateChangesetGroupPayload,
  type AdoptClinicalChangesetInput,
  type AdoptClinicalChangesetResponse,
  type AdoptedDraftAuditEntry,
  type ChangesetAgentDraftEntry,
  type ChangesetSourceReference,
  type ChangesetStaticPrecheckResult,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetView,
  type DismissClinicalChangesetInput,
  type DismissClinicalChangesetResponse,
  type EditClinicalChangesetInput,
  type EditClinicalChangesetResponse,
  type EnabledChangesetGroupKind,
  type EnabledChangesetSubjectKind,
  type ProposeClinicalChangesetInput,
  type ProposeClinicalChangesetResponse,
  type ReadClinicalChangesetQuery,
  type ReadClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import { v7 as uuidv7 } from 'uuid'
import {
  ClinicalRequestContextRepository,
  FhirRepositoryError,
  resolveActorKind,
  type ActorContext,
  type BusinessClock,
  type ClinMeshDatabase,
  type CommandEffect,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { ClinicalEvidenceReportIngestedHookPayload } from '../../clinical-evidence/ports.ts'
import type { DiagnosticsPort, DiagnosticsReportPublishedHookPayload } from '../../diagnostics/ports.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'
import type { InpatientPort, InpatientScopeLookupPort } from '../../inpatient/ports.ts'
import type { OutpatientPort, OutpatientScopeLookupPort } from '../../outpatient/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'
import {
  addLockedFieldPaths,
  applyAgentDraftEntryToPayload,
  applyFieldClear,
  applyFieldSet,
  applyRowDelete,
  applyRowUpsert,
  assertEnabledGroupKind,
  assertEnabledSubjectKind,
  assertPhysicalExamProposalBoundary,
  extractLockedFieldPathsFromPayload,
  isFieldPathLocked,
  legacyClinicalDocumentToNotePayload,
  legacyDiagnosisToGroupPayload,
  legacyInvestigationToGroupPayload,
  legacyPrescriptionToGroupPayload,
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import {
  ClinicalProposalRepository,
  parseAgentDraftsJson,
  parseGroupPayloadJson,
  parseLockedFieldPathsJson,
  type ClinicalChangesetGroupRow,
  type ClinicalChangesetRow,
} from '../infra/clinical-proposal-repository.ts'
import type { ClinicalProposalPort } from '../ports.ts'
import { runStaticPrecheck } from './static-precheck.ts'

export interface ClinicalProposalServiceOptions {
  readonly accessJudgment: AccessJudgmentPort
  readonly businessClock: BusinessClock
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly now?: (() => Date) | undefined
}

interface OptionalDependencies {
  cds?: CdsPort | undefined
  diagnostics?: DiagnosticsPort | undefined
  inpatient?: InpatientPort | undefined
  inpatientScopeLookup?: InpatientScopeLookupPort | undefined
  outpatient?: OutpatientPort | undefined
  outpatientScopeLookup?: OutpatientScopeLookupPort | undefined
  pharmacy?: PharmacyPort | undefined
}

interface ResolvedSubject {
  readonly subjectKind: EnabledChangesetSubjectKind
  readonly subjectId: string
  readonly patientId: string
}

function parseResourceReference(
  reference: string,
): { readonly resourceType: string; readonly id: string } | undefined {
  const slashIndex = reference.indexOf('/')
  if (slashIndex <= 0 || slashIndex >= reference.length - 1) return undefined
  return {
    resourceType: reference.slice(0, slashIndex),
    id: reference.slice(slashIndex + 1),
  }
}

function mergeSourceReferences(
  existing: readonly ChangesetSourceReference[],
  additions: readonly ChangesetSourceReference[],
): ChangesetSourceReference[] {
  const byRef = new Map<string, ChangesetSourceReference>()
  for (const item of existing) byRef.set(item.reference, item)
  for (const item of additions) byRef.set(item.reference, item)
  return [...byRef.values()]
}

export class ClinicalProposalService implements ClinicalProposalPort {
  readonly #accessJudgment: AccessJudgmentPort
  readonly #businessClock: BusinessClock
  readonly #commands: CommandExecutor
  readonly #fhir: FhirRepository
  readonly #now: () => Date
  readonly #repository: ClinicalProposalRepository
  readonly #requestContexts: ClinicalRequestContextRepository
  readonly #optional: OptionalDependencies = {}

  constructor(options: ClinicalProposalServiceOptions) {
    this.#accessJudgment = options.accessJudgment
    this.#businessClock = options.businessClock
    this.#commands = options.commands
    this.#fhir = options.fhir
    this.#now = options.now ?? (() => new Date())
    this.#repository = new ClinicalProposalRepository(options.database)
    this.#requestContexts = new ClinicalRequestContextRepository(options.database)
  }

  attachOptionalDependencies(deps: OptionalDependencies): void {
    this.#optional.cds = deps.cds
    this.#optional.diagnostics = deps.diagnostics
    this.#optional.inpatient = deps.inpatient
    this.#optional.inpatientScopeLookup = deps.inpatientScopeLookup
    this.#optional.outpatient = deps.outpatient
    this.#optional.outpatientScopeLookup = deps.outpatientScopeLookup
    this.#optional.pharmacy = deps.pharmacy
  }

  clearOptionalDependencies(): void {
    this.#optional.cds = undefined
    this.#optional.diagnostics = undefined
    this.#optional.inpatient = undefined
    this.#optional.inpatientScopeLookup = undefined
    this.#optional.outpatient = undefined
    this.#optional.outpatientScopeLookup = undefined
    this.#optional.pharmacy = undefined
  }

  // ── Extension Points (Injected into Lower Modules during link()) ───────────

  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: 'clinical-note' | 'diagnosis-set' | 'prescription-sheet' | 'investigation-batch'
    readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
    readonly operationId: string
  }): void {
    if (
      this.#repository.ownsOutpatientLegacyDraftGroup(
        input.context,
        input.caseId,
        input.groupKind,
        input.investigationKind,
      )
    ) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_OWNS_DRAFT,
        `当前门诊病例的 ${input.groupKind} 草稿已由待签批变更接管，禁止直接调用旧草稿操作 ${input.operationId}`,
        409,
        {
          caseId: input.caseId,
          groupKind: input.groupKind,
          ...(input.investigationKind === undefined ? {} : { investigationKind: input.investigationKind }),
          operationId: input.operationId,
        },
      )
    }
  }

  onExternalReportIngested(payload: ClinicalEvidenceReportIngestedHookPayload): void {
    if (payload.outcome !== 'created' && payload.outcome !== 'superseded') return
    this.#repository.markOpenAgentDraftsStaleForPatient(
      { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch },
      payload.patientId,
      `external-report-ingested:${payload.diagnosticReportId}`,
      payload.recordedAt,
    )
  }

  onDiagnosticsReportPublished(payload: DiagnosticsReportPublishedHookPayload): void {
    const now = this.#currentTime(payload.context)
    const scope = { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch }
    const reason = `diagnostics-report-published:${payload.reportReference}`
    const patientId = this.#requestContexts.findByCaseId(scope, payload.caseId)?.patient_id
      ?? this.#optional.outpatientScopeLookup?.findCaseScopeByCaseId(scope, payload.caseId)?.patientId
      ?? this.#optional.inpatientScopeLookup?.findAdmissionPatientScope(scope, payload.caseId)?.patientId
    if (patientId !== undefined) {
      this.#repository.markOpenAgentDraftsStaleForPatient(scope, patientId, reason, now)
      return
    }
    this.#repository.markOpenAgentDraftsStaleForSubjectId(scope, payload.caseId, reason, now)
  }

  // ── Operation 1: clinical-changeset.read ───────────────────────────────────

  readChangeset(
    context: ActorContext,
    rawQuery: ReadClinicalChangesetQuery,
  ): ReadClinicalChangesetResponse {
    try {
      const query = readClinicalChangesetQuerySchema.parse(rawQuery)
      const subjectKind = assertEnabledSubjectKind(query.subjectKind)
      const subject = this.#resolveAndAuthorizeSubject(context, subjectKind, query.subjectId, 'read')

      const row = this.#repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
      if (row === undefined) {
        const emptyResponse = readClinicalChangesetResponseSchema.parse({
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          changeset: null,
        })
        this.#commands.auditRead(
          context,
          'clinical-changeset.read',
          { subjectKind: subject.subjectKind, subjectId: subject.subjectId },
          'success',
        )
        return emptyResponse
      }
      const groups = this.#repository.listGroupsByChangeset(context, row.changeset_id)
      const now = this.#currentTime(context)
      const view = this.#buildChangesetView(row, groups, (drafts) => (
        this.#evaluateDraftsStale(context, drafts, now).drafts
      ))
      const response = readClinicalChangesetResponseSchema.parse({
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        changeset: view,
      })
      this.#commands.auditRead(
        context,
        'clinical-changeset.read',
        { subjectKind: subject.subjectKind, subjectId: subject.subjectId },
        'success',
      )
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(
          context,
          'clinical-changeset.read',
          { subjectKind: rawQuery.subjectKind, subjectId: rawQuery.subjectId },
          'failed',
        )
      } catch {
        // 保留原始业务错误
      }
      throw error
    }
  }

  // ── Operation 2: clinical-changeset.propose ────────────────────────────────

  propose(input: {
    readonly context: ActorContext
    readonly body: ProposeClinicalChangesetInput
    readonly idempotencyKey: string
  }): ProposeClinicalChangesetResponse {
    const parsed = proposeClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    // 先校验静态身份规则并优先重放既有幂等回执，确保终态 Run 或环境变化后相同 idempotencyKey 仍原样重放
    this.#assertProposeActor(input.context)
    const replayed = this.#commands.replayIfExists({
      context: input.context,
      dataSchema: proposeClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.propose',
    })
    if (replayed !== null) {
      return replayed
    }

    // 再执行可变的 D3 / 草稿库 / FHIR Observation / 静态预检（只读，不占写锁）
    const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
    const nowBeforeTx = this.#currentTime(input.context)

    const existingChangesetSnapshot = this.#repository.findOpenChangesetBySubject(
      input.context,
      subject.subjectKind,
      subject.subjectId,
    )
    const existingGroupsSnapshot = existingChangesetSnapshot === undefined
      ? []
      : this.#repository.listGroupsByChangeset(input.context, existingChangesetSnapshot.changeset_id)

    interface PreparedProposalGroup {
      readonly groupIdHint?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
      readonly precheck: ChangesetStaticPrecheckResult
      readonly entries: ReadonlyArray<{
        readonly draftId: string
        readonly fieldPath: string
        readonly operation: 'set' | 'list-add' | 'list-remove'
        readonly rowId?: string | undefined
        readonly value?: unknown
        readonly rationale?: string | undefined
        readonly sourceReferences: readonly ChangesetSourceReference[]
      }>
    }

    const preparedGroups: PreparedProposalGroup[] = []

    for (const proposal of parsed.proposals) {
      const groupKind = assertEnabledGroupKind(proposal.groupKind, subjectKind, {
        investigationKind: proposal.investigationKind,
        orderAction: proposal.orderAction,
      })
      const investigationKind = proposal.investigationKind ?? null
      const orderAction = proposal.orderAction ?? null

      // 找到只读快照中的对应组以构造预检候选载荷
      const snapshotGroup = this.#matchGroupFromList(existingGroupsSnapshot, {
        groupId: proposal.groupId,
        groupKind,
        investigationKind,
      })
      let candidatePayload = snapshotGroup === undefined
        ? {}
        : parseGroupPayloadJson(snapshotGroup.payload_json)

      const preparedEntries: Array<{
        readonly draftId: string
        readonly fieldPath: string
        readonly operation: 'set' | 'list-add' | 'list-remove'
        readonly rowId?: string | undefined
        readonly value?: unknown
        readonly rationale?: string | undefined
        readonly sourceReferences: readonly ChangesetSourceReference[]
      }> = []

      for (const entry of proposal.entries) {
        // B5 体格检查起草边界：先拦截检查发现字段，再校验客观测量来源原值
        const verifiedVitalRefs = assertPhysicalExamProposalBoundary(
          groupKind,
          entry.fieldPath,
          entry.operation,
          entry.value,
          {
            patientId: subject.patientId,
            readObservation: (observationId) => this.#tryReadFhirResource(input.context, 'Observation', observationId),
          },
        )

        const parsedPath = parseChangesetFieldPath(groupKind, entry.fieldPath, {
          investigationKind,
          orderAction,
        })
        if (parsedPath === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `组类型 "${groupKind}" 不支持字段路径 "${entry.fieldPath}"`,
            400,
          )
        }
        if (entry.operation === 'set' && entry.value === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `提出字段 "${parsedPath.canonicalPath}" 时必须提供 value`,
            400,
          )
        }

        const valueRowId = entry.operation === 'list-add'
          && typeof entry.value === 'object'
          && entry.value !== null
          && !Array.isArray(entry.value)
          && 'rowId' in entry.value
          && typeof entry.value.rowId === 'string'
          && entry.value.rowId.length > 0
          ? entry.value.rowId
          : undefined
        const effectiveRowId = entry.rowId
          ?? (parsedPath.kind === 'list-row' || parsedPath.kind === 'list-row-field' ? parsedPath.rowId : undefined)
          ?? valueRowId
        const draftKindForCandidate = entry.operation === 'list-add'
          ? 'list-add' as const
          : entry.operation === 'list-remove'
            ? 'list-remove' as const
            : 'fill' as const

        try {
          candidatePayload = applyAgentDraftEntryToPayload(
            candidatePayload,
            groupKind,
            {
              fieldPath: parsedPath.canonicalPath,
              kind: draftKindForCandidate,
              ...(effectiveRowId === undefined ? {} : { rowId: effectiveRowId }),
              ...(entry.value === undefined ? {} : { value: entry.value }),
            },
            { investigationKind, orderAction },
          ).payload
        } catch {
          // 候选合并失败将交由静态预检反馈为 schema/domain 问题，或按规范拒绝无效操作
        }

        preparedEntries.push({
          draftId: entry.draftId ?? uuidv7(),
          fieldPath: parsedPath.canonicalPath,
          operation: entry.operation,
          ...(effectiveRowId === undefined ? {} : { rowId: effectiveRowId }),
          ...(entry.value === undefined ? {} : { value: entry.value }),
          ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
          sourceReferences: mergeSourceReferences(entry.sourceReferences, verifiedVitalRefs),
        })
      }

      // 同步静态预检在开启 SQLite 写事务之前执行，严禁占写锁
      const precheck = runStaticPrecheck({
        context: input.context,
        cds: this.#optional.cds,
        subject: {
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          patientId: subject.patientId,
          asOf: nowBeforeTx,
        },
        groupKind,
        investigationKind,
        orderAction,
        candidatePayload,
      })

      preparedGroups.push({
        ...(proposal.groupId === undefined ? {} : { groupIdHint: proposal.groupId }),
        groupKind,
        investigationKind,
        orderAction,
        precheck,
        entries: preparedEntries,
      })
    }

    return this.#commands.execute({
      authorize: () => {
        this.#assertProposeActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: proposeClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.propose',
    }, () => {
      const now = this.#currentTime(input.context)
      const { changesetId, createdNew, expectedRevForBump } = this.#ensureWritableChangesetForMutation(
        input.context,
        subject,
        parsed.expectedRev,
        now,
      )

      const appliedDraftIds: string[] = []
      const precheckByGroup: Record<string, ChangesetStaticPrecheckResult> = {}
      const effects: CommandEffect[] = []

      for (const prepared of preparedGroups) {
        const targetGroup = this.#resolveOrCreateGroupForPropose(input.context, {
          changesetId,
          groupIdHint: prepared.groupIdHint,
          groupKind: prepared.groupKind,
          investigationKind: prepared.investigationKind,
          orderAction: prepared.orderAction,
          now,
        })

        const groupLockedPaths = parseLockedFieldPathsJson(targetGroup.locked_field_paths_json)
        const discardedSlotLocks = this.#repository.listDiscardedSlotLockPaths(
          input.context,
          changesetId,
          prepared.groupKind,
          prepared.investigationKind,
        )
        const effectiveLockedPaths = addLockedFieldPaths(groupLockedPaths, discardedSlotLocks)
        const currentDrafts = parseAgentDraftsJson(targetGroup.agent_draft_json)

        const nextDrafts = [...currentDrafts]
        for (const entry of prepared.entries) {
          const kind = entry.operation === 'list-add'
            ? 'list-add' as const
            : entry.operation === 'list-remove'
              ? 'list-remove' as const
              : isFieldPathLocked(effectiveLockedPaths, entry.fieldPath, prepared.groupKind)
                ? 'suggestion' as const
                : 'fill' as const

          const newDraft: ChangesetAgentDraftEntry = {
            draftId: entry.draftId,
            turnId: parsed.turnId,
            fieldPath: entry.fieldPath,
            ...(entry.rowId === undefined ? {} : { rowId: entry.rowId }),
            kind,
            ...(entry.value === undefined ? {} : { value: entry.value }),
            ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
            proposedByActorId: input.context.actorId,
            proposedByPractitionerRoleId: input.context.practitionerRoleId ?? null,
            proposedAt: now,
            sourceReferences: [...entry.sourceReferences],
            stale: false,
            staleReason: null,
            staleDetectedAt: null,
            precheck: prepared.precheck,
          }

          // 同一智能体在同一字段路径及草稿类别上的未采纳旧草稿做原地更新，不触碰医生内容
          const replaceIdx = nextDrafts.findIndex(existing => (
            existing.proposedByActorId === input.context.actorId
            && existing.fieldPath === newDraft.fieldPath
            && existing.kind === newDraft.kind
            && (existing.rowId ?? null) === (newDraft.rowId ?? null)
          ))
          if (replaceIdx >= 0) {
            nextDrafts[replaceIdx] = newDraft
          } else {
            nextDrafts.push(newDraft)
          }
          appliedDraftIds.push(newDraft.draftId)
        }

        const updated = this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
          changesetId,
          groupId: targetGroup.group_id,
          agentDraftJson: JSON.stringify(nextDrafts),
          updatedAt: now,
        })
        if (!updated) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '目标组当前不可写入智能体草稿，请刷新后重试',
            409,
          )
        }
        precheckByGroup[targetGroup.group_id] = prepared.precheck
        effects.push({
          kind: 'updated',
          reference: `ClinicalChangesetGroup/${targetGroup.group_id}`,
          versionId: String(createdNew ? 1 : expectedRevForBump + 1),
        })
      }

      const finalRev = this.#finalizeChangesetRev(
        input.context,
        changesetId,
        createdNew,
        expectedRevForBump,
        now,
      )
      effects.unshift({
        kind: createdNew ? 'created' : 'updated',
        reference: `ClinicalChangeset/${changesetId}`,
        versionId: String(finalRev),
      })

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          appliedDraftIds,
          precheckByGroup,
        },
        effects,
      }
    })
  }

  // ── Operation 3: clinical-changeset.edit ───────────────────────────────────

  edit(input: {
    readonly context: ActorContext
    readonly body: EditClinicalChangesetInput
    readonly idempotencyKey: string
  }): EditClinicalChangesetResponse {
    const parsed = editClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    for (const editItem of parsed.edits) {
      assertEnabledGroupKind(editItem.groupKind, subjectKind, {
        investigationKind: editItem.investigationKind,
        orderAction: editItem.orderAction,
      })
    }

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: editClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.edit',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const { changesetId, createdNew, expectedRevForBump } = this.#ensureWritableChangesetForMutation(
        input.context,
        subject,
        parsed.expectedRev,
        now,
      )

      const importedLegacyGroupKinds: ClinicalChangesetGroupKind[] = []
      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const effects: CommandEffect[] = []

      for (const editItem of parsed.edits) {
        const groupKind = assertEnabledGroupKind(editItem.groupKind, subjectKind, {
          investigationKind: editItem.investigationKind,
          orderAction: editItem.orderAction,
        })
        const investigationKind = editItem.investigationKind ?? null
        const orderAction = editItem.orderAction ?? null

        if (editItem.action === 'discard-group') {
          const targetGroup = this.#resolveOrCreateGroupForEdit(input.context, {
            changesetId,
            subject,
            groupIdHint: editItem.groupId,
            groupKind,
            investigationKind,
            orderAction,
            now,
            skipLegacyImport: true,
          }).group

          const nextLocks = addLockedFieldPaths(
            parseLockedFieldPathsJson(targetGroup.locked_field_paths_json),
            [CHANGESET_GROUP_ROOT_PREFIX[groupKind]],
          )
          const discarded = this.#repository.discardDraftGroup(input.context, {
            changesetId,
            groupId: targetGroup.group_id,
            lockedFieldPathsJson: JSON.stringify(nextLocks),
            updatedAt: now,
          })
          if (!discarded) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅草稿状态的组可以直接丢弃',
              409,
            )
          }
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${targetGroup.group_id}`,
            versionId: String(createdNew ? 1 : expectedRevForBump + 1),
          })
          continue
        }

        const resolved = this.#resolveOrCreateGroupForEdit(input.context, {
          changesetId,
          subject,
          groupIdHint: editItem.groupId,
          groupKind,
          investigationKind,
          orderAction,
          now,
          skipLegacyImport: false,
        })
        if (resolved.importedLegacy) {
          importedLegacyGroupKinds.push(groupKind)
        }
        const targetGroup = resolved.group
        let payload = parseGroupPayloadJson(targetGroup.payload_json)
        let lockedPaths = parseLockedFieldPathsJson(targetGroup.locked_field_paths_json)
        let agentDrafts = parseAgentDraftsJson(targetGroup.agent_draft_json)

        for (const op of editItem.operations ?? []) {
          const parsedPath = parseChangesetFieldPath(groupKind, op.fieldPath, {
            investigationKind,
            orderAction,
          })
          if (parsedPath === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              `组类型 "${groupKind}" 不支持字段路径 "${op.fieldPath}"`,
              400,
            )
          }

          if (op.kind === 'set') {
            payload = applyFieldSet(payload, parsedPath, op.value)
            lockedPaths = addLockedFieldPaths(lockedPaths, [parsedPath.canonicalPath])

            // 直接修改智能体草稿视为采纳
            const matched = this.#extractDirectlyEditedDrafts(agentDrafts, {
              explicitDraftId: op.adoptedFromDraftId,
              canonicalPath: parsedPath.canonicalPath,
              rowId: parsedPath.kind === 'list-row' || parsedPath.kind === 'list-row-field'
                ? parsedPath.rowId
                : undefined,
            })
            agentDrafts = matched.remaining
            for (const draft of matched.adopted) {
              adoptedEntries.push(this.#toAdoptedAuditEntry(input.context, targetGroup.group_id, draft, 'direct-edit', draft.stale))
            }
          } else if (op.kind === 'clear') {
            payload = applyFieldClear(payload, parsedPath)
            lockedPaths = addLockedFieldPaths(lockedPaths, [parsedPath.canonicalPath])
            // 医生显式清空字段，移除同路径未采纳的 fill 草稿
            agentDrafts = agentDrafts.filter(draft => !(draft.fieldPath === parsedPath.canonicalPath && draft.kind === 'fill'))
          } else if (op.kind === 'upsert-row') {
            payload = applyRowUpsert(payload, parsedPath, op.rowId, op.value)
            const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
              ? parsedPath.listField
              : 'items'
            const rowCanonical = `${parsedPath.root}.${listField}[${op.rowId}]`
            const subFieldLocks = Object.keys(op.value)
              .filter(key => key !== 'rowId')
              .map(key => `${rowCanonical}.${key}`)
            lockedPaths = addLockedFieldPaths(lockedPaths, [rowCanonical, ...subFieldLocks])

            const matched = this.#extractDirectlyEditedDrafts(agentDrafts, {
              explicitDraftId: op.adoptedFromDraftId,
              canonicalPath: rowCanonical,
              rowId: op.rowId,
            })
            agentDrafts = matched.remaining
            for (const draft of matched.adopted) {
              adoptedEntries.push(this.#toAdoptedAuditEntry(input.context, targetGroup.group_id, draft, 'direct-edit', draft.stale))
            }
          } else if (op.kind === 'delete-row') {
            payload = applyRowDelete(payload, parsedPath, op.rowId)
            const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
              ? parsedPath.listField
              : 'items'
            const rowCanonical = `${parsedPath.root}.${listField}[${op.rowId}]`
            lockedPaths = addLockedFieldPaths(lockedPaths, [rowCanonical])
            agentDrafts = agentDrafts.filter(draft => draft.rowId !== op.rowId)
          }
        }

        const validation = validateChangesetGroupPayload(groupKind, payload, {
          investigationKind,
          orderAction,
        })
        if (!validation.success) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `医生编辑后的组载荷不符合 schema：${validation.issues.join('；')}`,
            400,
          )
        }

        const updated = this.#repository.updateDraftGroup(input.context, {
          changesetId,
          groupId: targetGroup.group_id,
          payloadJson: JSON.stringify(validation.data),
          lockedFieldPathsJson: JSON.stringify(lockedPaths),
          agentDraftJson: JSON.stringify(agentDrafts),
          updatedAt: now,
        })
        if (!updated) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '目标组状态已变化，无法保存编辑',
            409,
          )
        }
        effects.push({
          kind: 'updated',
          reference: `ClinicalChangesetGroup/${targetGroup.group_id}`,
          versionId: String(createdNew ? 1 : expectedRevForBump + 1),
        })
      }

      const finalRev = this.#finalizeChangesetRev(
        input.context,
        changesetId,
        createdNew,
        expectedRevForBump,
        now,
      )
      effects.unshift({
        kind: createdNew ? 'created' : 'updated',
        reference: `ClinicalChangeset/${changesetId}`,
        versionId: String(finalRev),
      })

      if (adoptedEntries.length > 0) {
        this.#recordAdoptionAudit(input.context, changesetId, adoptedEntries)
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          importedLegacyGroupKinds,
          adoptedEntries,
        },
        effects,
      }
    })
  }

  // ── Operation 4: clinical-changeset.adopt ──────────────────────────────────

  adopt(input: {
    readonly context: ActorContext
    readonly body: AdoptClinicalChangesetInput
    readonly idempotencyKey: string
  }): AdoptClinicalChangesetResponse {
    const parsed = adoptClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: adoptClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.adopt',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const changeset = this.#requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const targetGroups = parsed.groupId !== undefined
        ? groups.filter(group => group.group_id === parsed.groupId)
        : groups

      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const skippedStaleDraftIds: string[] = []
      const effects: CommandEffect[] = []
      let mutatedAnyGroup = false

      const groupPlans: Array<{
        readonly group: ClinicalChangesetGroupRow
        readonly groupKind: EnabledChangesetGroupKind
        readonly evaluated: { readonly drafts: ChangesetAgentDraftEntry[]; readonly changed: boolean }
        readonly matchedIndices: number[]
      }> = []
      let totalMatchedDrafts = 0

      for (const group of targetGroups) {
        if (group.status !== 'draft') continue
        const groupKind = assertEnabledGroupKind(group.group_kind, subjectKind, {
          investigationKind: group.investigation_kind,
          orderAction: group.order_action,
        })

        // 实时核查所引用资料的最新版本，确保版本漂移的草稿被标为过期
        const rawDrafts = parseAgentDraftsJson(group.agent_draft_json)
        const evaluated = this.#evaluateDraftsStale(input.context, rawDrafts, now)
        const drafts = evaluated.drafts
        const matchedIndices: number[] = []

        for (let i = 0; i < drafts.length; i += 1) {
          const entry = drafts[i]!
          if (this.#draftMatchesAdoptScope(parsed, group.group_id, entry)) {
            matchedIndices.push(i)
          }
        }
        totalMatchedDrafts += matchedIndices.length
        groupPlans.push({ group, groupKind, evaluated, matchedIndices })
      }

      const matchedAnyDraft = totalMatchedDrafts > 0
      const isSingleTargetScope = parsed.scope === 'entry'
        || ((parsed.scope === 'field' || parsed.scope === 'row') && totalMatchedDrafts === 1)

      for (const { group, groupKind, evaluated, matchedIndices } of groupPlans) {
        const drafts = evaluated.drafts
        if (matchedIndices.length === 0) {
          if (evaluated.changed) {
            this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
              changesetId: changeset.changeset_id,
              groupId: group.group_id,
              agentDraftJson: JSON.stringify(drafts),
              updatedAt: now,
            })
          }
          continue
        }

        let payload = parseGroupPayloadJson(group.payload_json)
        let lockedPaths = parseLockedFieldPathsJson(group.locked_field_paths_json)
        let checkedLegacyImport = false
        const adoptedIndices = new Set<number>()

        for (const idx of matchedIndices) {
          const entry = drafts[idx]!
          if (entry.stale) {
            if (isSingleTargetScope) {
              if (parsed.confirmStale !== true) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED,
                  '所引用资料已更新，单条采纳过期草稿须医生显式确认（confirmStale: true）',
                  409,
                  { draftId: entry.draftId, staleReason: entry.staleReason },
                )
              }
            } else {
              skippedStaleDraftIds.push(entry.draftId)
              continue
            }
          }

          if (!checkedLegacyImport) {
            checkedLegacyImport = true
            // 首次采纳前如该组尚无医生内容，先导入旧路径未提交草稿，避免接管所有权后丢失已有内容
            const hasClinicianContent = group.payload_json !== '{}' || group.locked_field_paths_json !== '[]'
            if (!hasClinicianContent) {
              const legacyPayload = this.#readUncommittedLegacyPayload(
                input.context,
                subject,
                groupKind,
                group.investigation_kind,
              )
              if (legacyPayload !== undefined) {
                payload = legacyPayload
                lockedPaths = addLockedFieldPaths(
                  lockedPaths,
                  extractLockedFieldPathsFromPayload(groupKind, legacyPayload),
                )
              }
            }
          }

          const applied = applyAgentDraftEntryToPayload(payload, groupKind, entry, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
          })
          payload = applied.payload
          lockedPaths = addLockedFieldPaths(lockedPaths, applied.lockPaths)
          adoptedIndices.add(idx)
          adoptedEntries.push(
            this.#toAdoptedAuditEntry(input.context, group.group_id, entry, 'explicit-adopt', entry.stale),
          )
        }

        const remainingDrafts = drafts.filter((_, idx) => !adoptedIndices.has(idx))
        if (adoptedIndices.size > 0) {
          const validation = validateChangesetGroupPayload(groupKind, payload, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
          })
          if (!validation.success) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              `采纳后的组载荷不符合 schema：${validation.issues.join('；')}`,
              400,
            )
          }
          this.#repository.updateDraftGroup(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            payloadJson: JSON.stringify(validation.data),
            lockedFieldPathsJson: JSON.stringify(lockedPaths),
            agentDraftJson: JSON.stringify(remainingDrafts),
            updatedAt: now,
          })
          mutatedAnyGroup = true
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        } else if (evaluated.changed) {
          this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            agentDraftJson: JSON.stringify(remainingDrafts),
            updatedAt: now,
          })
        }
      }

      if (!matchedAnyDraft) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_NOT_FOUND,
          '未找到匹配的待采纳智能体草稿条目',
          404,
        )
      }

      if (mutatedAnyGroup) {
        const bumped = this.#repository.incrementChangesetRevOptimistic(
          input.context,
          changeset.changeset_id,
          changeset.rev,
          now,
        )
        if (!bumped) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '待签批变更修订号已变化，请重新读取后重试',
            409,
          )
        }
        effects.unshift({
          kind: 'updated',
          reference: `ClinicalChangeset/${changeset.changeset_id}`,
          versionId: String(changeset.rev + 1),
        })
      }

      if (adoptedEntries.length > 0) {
        this.#recordAdoptionAudit(input.context, changeset.changeset_id, adoptedEntries)
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          adoptedEntries,
          skippedStaleDraftIds,
        },
        effects,
      }
    })
  }

  // ── Operation 5: clinical-changeset.dismiss ────────────────────────────────

  dismiss(input: {
    readonly context: ActorContext
    readonly body: DismissClinicalChangesetInput
    readonly idempotencyKey: string
  }): DismissClinicalChangesetResponse {
    const parsed = dismissClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: dismissClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.dismiss',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const changeset = this.#requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const targetIdSet = parsed.mode === 'entries' ? new Set(parsed.draftIds ?? []) : undefined
      const dismissedDraftIds: string[] = []
      const effects: CommandEffect[] = []

      for (const group of groups) {
        if (group.status !== 'draft') continue
        const drafts = parseAgentDraftsJson(group.agent_draft_json)
        if (drafts.length === 0) continue

        const remaining: ChangesetAgentDraftEntry[] = []
        let removedInGroup = false
        for (const entry of drafts) {
          const matches = parsed.mode === 'entries'
            ? targetIdSet!.has(entry.draftId)
            : entry.turnId === parsed.turnId
          if (matches) {
            dismissedDraftIds.push(entry.draftId)
            removedInGroup = true
          } else {
            remaining.push(entry)
          }
        }
        if (removedInGroup) {
          this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            agentDraftJson: JSON.stringify(remaining),
            updatedAt: now,
          })
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        }
      }

      if (dismissedDraftIds.length > 0) {
        const bumped = this.#repository.incrementChangesetRevOptimistic(
          input.context,
          changeset.changeset_id,
          changeset.rev,
          now,
        )
        if (!bumped) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '待签批变更修订号已变化，请重新读取后重试',
            409,
          )
        }
        effects.unshift({
          kind: 'updated',
          reference: `ClinicalChangeset/${changeset.changeset_id}`,
          versionId: String(changeset.rev + 1),
        })
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          dismissedDraftIds,
        },
        effects,
      }
    })
  }

  // ── Internal Helpers ───────────────────────────────────────────────────────

  #currentTime(context: ActorContext): string {
    return this.#businessClock.tryNow({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      scenarioRunId: context.scenarioRunId,
    }) ?? this.#now().toISOString()
  }

  #assertProposeActor(context: ActorContext): void {
    if (resolveActorKind(context) !== 'agent') {
      throw new ClinicalProposalError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'clinical-changeset.propose 仅允许智能体主体调用',
        403,
      )
    }
  }

  #assertClinicianActor(context: ActorContext): void {
    if (resolveActorKind(context) === 'system') {
      throw new ClinicalProposalError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        '系统主体不可直接编辑、采纳或丢弃待签批变更',
        403,
      )
    }
  }

  #resolveAndAuthorizeSubject(
    context: ActorContext,
    subjectKind: EnabledChangesetSubjectKind,
    subjectId: string,
    mode: 'read' | 'write',
  ): ResolvedSubject {
    if (subjectKind === 'outpatient' && context.roleCode !== 'outpatient-doctor') {
      throw new ClinicalProposalError(
        'ROLE_NOT_ALLOWED',
        `岗位 "${context.roleCode}" 无权访问门诊待签批变更`,
        403,
      )
    }
    if (subjectKind === 'inpatient' && context.roleCode !== 'inpatient-doctor') {
      throw new ClinicalProposalError(
        'ROLE_NOT_ALLOWED',
        `岗位 "${context.roleCode}" 无权访问住院待签批变更`,
        403,
      )
    }

    const patientId = this.#resolveSubjectPatientId(context, subjectKind, subjectId)
    if (patientId === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        `未找到指定${subjectKind === 'outpatient' ? '门诊病例' : '住院记录'} "${subjectId}"`,
        404,
      )
    }

    if (mode === 'read') {
      this.#accessJudgment.assertSubjectRead(context, { subjectKind, subjectId, patientId })
    } else {
      this.#accessJudgment.assertSubjectWrite(context, { subjectKind, subjectId, patientId })
    }

    return { subjectKind, subjectId, patientId }
  }

  #resolveSubjectPatientId(
    context: ActorContext,
    subjectKind: EnabledChangesetSubjectKind,
    subjectId: string,
  ): string | undefined {
    if (subjectKind === 'outpatient') {
      const fromPort = this.#optional.outpatient?.resolveOutpatientSubjectSummary?.(context, subjectId)
      if (fromPort !== undefined) return fromPort.patientId
      const fromScope = this.#optional.outpatientScopeLookup?.findCaseScopeByCaseId(context, subjectId)
      if (fromScope !== undefined) return fromScope.patientId
      return this.#requestContexts.findByCaseId(context, subjectId)?.patient_id
    }
    const fromScope = this.#optional.inpatientScopeLookup?.findAdmissionPatientScope(context, subjectId)
    if (fromScope !== undefined) return fromScope.patientId
    const fromCtx = this.#requestContexts.findByCaseId(context, subjectId)
    if (fromCtx !== undefined) return fromCtx.patient_id
    if (this.#optional.inpatient !== undefined) {
      try {
        return this.#optional.inpatient.readAdmissionBinding(context, subjectId).patientId
      } catch {
        return undefined
      }
    }
    return undefined
  }

  #ensureWritableChangesetForMutation(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
    now: string,
  ): {
    readonly changesetId: string
    readonly createdNew: boolean
    readonly expectedRevForBump: number
  } {
    const existing = this.#repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
    if (existing === undefined) {
      if (expectedRev !== 0) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `待签批变更尚不存在，期望修订号应为 0（当前传入 ${expectedRev}）`,
          409,
        )
      }
      const changesetId = uuidv7()
      this.#repository.insertChangeset(context, {
        changesetId,
        patientId: subject.patientId,
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        openedByActorId: context.actorId,
        now,
      })
      return { changesetId, createdNew: true, expectedRevForBump: 0 }
    }
    if (existing.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '待签批变更正在签批执行中，拒绝并发修改',
        409,
      )
    }
    if (existing.rev !== expectedRev) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        `待签批变更当前修订号为 ${existing.rev}，与期望修订号 ${expectedRev} 不一致`,
        409,
        { currentRev: existing.rev, expectedRev },
      )
    }
    return {
      changesetId: existing.changeset_id,
      createdNew: false,
      expectedRevForBump: existing.rev,
    }
  }

  #requireOpenWritableChangeset(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
  ): ClinicalChangesetRow {
    const existing = this.#repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
    if (existing === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        '当前就诊主体不存在未关闭的待签批变更',
        404,
      )
    }
    if (existing.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '待签批变更正在签批执行中，拒绝并发修改',
        409,
      )
    }
    if (existing.rev !== expectedRev) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        `待签批变更当前修订号为 ${existing.rev}，与期望修订号 ${expectedRev} 不一致`,
        409,
        { currentRev: existing.rev, expectedRev },
      )
    }
    return existing
  }

  #finalizeChangesetRev(
    context: ActorContext,
    changesetId: string,
    createdNew: boolean,
    expectedRevForBump: number,
    now: string,
  ): number {
    if (createdNew) return 1
    const bumped = this.#repository.incrementChangesetRevOptimistic(
      context,
      changesetId,
      expectedRevForBump,
      now,
    )
    if (!bumped) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        '待签批变更修订号发生并发冲突，请重新读取后重试',
        409,
      )
    }
    return expectedRevForBump + 1
  }

  #resolveOrCreateGroupForPropose(
    context: ActorContext,
    input: {
      readonly changesetId: string
      readonly groupIdHint?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
      readonly now: string
    },
  ): ClinicalChangesetGroupRow {
    if (input.groupKind === 'inpatient-order') {
      if (input.groupIdHint !== undefined) {
        const existing = this.#repository.findGroupById(context, input.changesetId, input.groupIdHint)
        if (existing !== undefined) {
          if (existing.group_kind !== input.groupKind || existing.order_action !== input.orderAction) {
            throw new ClinicalProposalError(
              'CHANGESET_GROUP_MISMATCH',
              '指定的组编号与当前组类型或医嘱动作不一致',
              409,
              {
                groupId: existing.group_id,
                storedGroupKind: existing.group_kind,
                requestedGroupKind: input.groupKind,
                storedOrderAction: existing.order_action,
                requestedOrderAction: input.orderAction,
              },
            )
          }
          this.#assertGroupEditableForSlot(existing)
          return existing
        }
      }
      const groupId = input.groupIdHint ?? uuidv7()
      const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
      this.#repository.insertDraftGroup(context, {
        changesetId: input.changesetId,
        groupId,
        groupKind: input.groupKind,
        investigationKind: null,
        orderAction: input.orderAction,
        stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
        createdSeq,
        payloadJson: '{}',
        lockedFieldPathsJson: '[]',
        agentDraftJson: '[]',
        now: input.now,
      })
      return this.#repository.findGroupById(context, input.changesetId, groupId)!
    }

    const openSlot = this.#repository.findOpenSlotGroup(
      context,
      input.changesetId,
      input.groupKind,
      input.investigationKind,
    )
    if (openSlot !== undefined) {
      this.#assertGroupEditableForSlot(openSlot)
      if (openSlot.group_kind !== input.groupKind) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `该用药槽位当前已存在 "${openSlot.group_kind}" 草稿，智能体不可直接切换为 "${input.groupKind}"`,
          409,
        )
      }
      return openSlot
    }

    const groupId = input.groupIdHint ?? uuidv7()
    const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
    this.#repository.insertDraftGroup(context, {
      changesetId: input.changesetId,
      groupId,
      groupKind: input.groupKind,
      investigationKind: input.investigationKind,
      orderAction: null,
      stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
      createdSeq,
      payloadJson: '{}',
      lockedFieldPathsJson: '[]',
      agentDraftJson: '[]',
      now: input.now,
    })
    return this.#repository.findGroupById(context, input.changesetId, groupId)!
  }

  #resolveOrCreateGroupForEdit(
    context: ActorContext,
    input: {
      readonly changesetId: string
      readonly subject: ResolvedSubject
      readonly groupIdHint?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
      readonly now: string
      readonly skipLegacyImport: boolean
    },
  ): { readonly group: ClinicalChangesetGroupRow; readonly importedLegacy: boolean } {
    if (input.groupKind === 'inpatient-order') {
      if (input.groupIdHint !== undefined) {
        const existing = this.#repository.findGroupById(context, input.changesetId, input.groupIdHint)
        if (existing !== undefined) {
          if (existing.group_kind !== input.groupKind || existing.order_action !== input.orderAction) {
            throw new ClinicalProposalError(
              'CHANGESET_GROUP_MISMATCH',
              '指定的组编号与当前组类型或医嘱动作不一致',
              409,
              {
                groupId: existing.group_id,
                storedGroupKind: existing.group_kind,
                requestedGroupKind: input.groupKind,
                storedOrderAction: existing.order_action,
                requestedOrderAction: input.orderAction,
              },
            )
          }
          this.#assertGroupEditableForSlot(existing)
          return { group: existing, importedLegacy: false }
        }
      }
      const groupId = input.groupIdHint ?? uuidv7()
      const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
      this.#repository.insertDraftGroup(context, {
        changesetId: input.changesetId,
        groupId,
        groupKind: input.groupKind,
        investigationKind: null,
        orderAction: input.orderAction,
        stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
        createdSeq,
        payloadJson: '{}',
        lockedFieldPathsJson: '[]',
        agentDraftJson: '[]',
        now: input.now,
      })
      return {
        group: this.#repository.findGroupById(context, input.changesetId, groupId)!,
        importedLegacy: false,
      }
    }

    const openSlot = this.#repository.findOpenSlotGroup(
      context,
      input.changesetId,
      input.groupKind,
      input.investigationKind,
    )
    if (openSlot !== undefined) {
      this.#assertGroupEditableForSlot(openSlot)
      if (openSlot.group_kind === input.groupKind) {
        // 若该组此前只有未采纳的智能体草稿且无医生内容，首次编辑仍导入旧路径未提交草稿
        const hasClinicianContent = openSlot.payload_json !== '{}' || openSlot.locked_field_paths_json !== '[]'
        if (!hasClinicianContent && !input.skipLegacyImport) {
          const legacyPayload = this.#readUncommittedLegacyPayload(
            context,
            input.subject,
            input.groupKind,
            input.investigationKind,
          )
          if (legacyPayload !== undefined) {
            const importedLocks = addLockedFieldPaths(
              parseLockedFieldPathsJson(openSlot.locked_field_paths_json),
              extractLockedFieldPathsFromPayload(input.groupKind, legacyPayload),
            )
            this.#repository.updateDraftGroup(context, {
              changesetId: input.changesetId,
              groupId: openSlot.group_id,
              payloadJson: JSON.stringify(legacyPayload),
              lockedFieldPathsJson: JSON.stringify(importedLocks),
              agentDraftJson: openSlot.agent_draft_json,
              updatedAt: input.now,
            })
            return {
              group: this.#repository.findGroupById(context, input.changesetId, openSlot.group_id)!,
              importedLegacy: true,
            }
          }
        }
        return { group: openSlot, importedLegacy: false }
      }

      // 医生在共用用药槽位切换处方与无需用药：先丢弃旧草稿组，再建新组
      const discardedLocks = addLockedFieldPaths(
        parseLockedFieldPathsJson(openSlot.locked_field_paths_json),
        [CHANGESET_GROUP_ROOT_PREFIX[openSlot.group_kind as EnabledChangesetGroupKind]],
      )
      this.#repository.discardDraftGroup(context, {
        changesetId: input.changesetId,
        groupId: openSlot.group_id,
        lockedFieldPathsJson: JSON.stringify(discardedLocks),
        updatedAt: input.now,
      })
    }

    const legacyPayload = input.skipLegacyImport
      ? undefined
      : this.#readUncommittedLegacyPayload(context, input.subject, input.groupKind, input.investigationKind)
    const initialLockedPaths = legacyPayload === undefined
      ? []
      : extractLockedFieldPathsFromPayload(input.groupKind, legacyPayload)
    const groupId = input.groupIdHint ?? uuidv7()
    const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
    this.#repository.insertDraftGroup(context, {
      changesetId: input.changesetId,
      groupId,
      groupKind: input.groupKind,
      investigationKind: input.investigationKind,
      orderAction: null,
      stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
      createdSeq,
      payloadJson: JSON.stringify(legacyPayload ?? {}),
      lockedFieldPathsJson: JSON.stringify(initialLockedPaths),
      agentDraftJson: '[]',
      now: input.now,
    })
    return {
      group: this.#repository.findGroupById(context, input.changesetId, groupId)!,
      importedLegacy: legacyPayload !== undefined,
    }
  }

  #assertGroupEditableForSlot(group: ClinicalChangesetGroupRow): void {
    if (group.status === 'failed' || group.status === 'ambiguous') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_ATTENTION_REQUIRED,
        `目标槽位存在待处理组（status=${group.status}），须先完成恢复处理后才能编辑或提出`,
        409,
        { groupId: group.group_id, status: group.status },
      )
    }
    if (group.status === 'queued' || group.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        `目标组正在签批执行队列中（status=${group.status}），不可修改`,
        409,
        { groupId: group.group_id, status: group.status },
      )
    }
    if (group.status !== 'draft') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        `目标组处于终态 "${group.status}"，不可再修改`,
        409,
        { groupId: group.group_id, status: group.status },
      )
    }
  }

  #readUncommittedLegacyPayload(
    context: ActorContext,
    subject: ResolvedSubject,
    groupKind: EnabledChangesetGroupKind,
    investigationKind: ClinicalChangesetInvestigationKind | null,
  ): Record<string, unknown> | undefined {
    if (subject.subjectKind !== 'outpatient') return undefined
    if (groupKind === 'clinical-note') {
      const legacy = this.#optional.outpatient?.readUncommittedLegacyDrafts?.(context, subject.subjectId)
      if (legacy?.clinicalDocument === undefined) return undefined
      const payload = legacyClinicalDocumentToNotePayload(legacy.clinicalDocument)
      return Object.keys(payload).length === 0 ? undefined : payload
    }
    if (groupKind === 'diagnosis-set') {
      const legacy = this.#optional.outpatient?.readUncommittedLegacyDrafts?.(context, subject.subjectId)
      if (legacy?.diagnosis === undefined || legacy.diagnosis.length === 0) return undefined
      return legacyDiagnosisToGroupPayload(legacy.diagnosis)
    }
    if (groupKind === 'prescription-sheet') {
      const items = this.#optional.pharmacy?.readUncommittedPrescriptionDraft?.(context, subject.subjectId)
      if (items === undefined || items.length === 0) return undefined
      return legacyPrescriptionToGroupPayload(items)
    }
    if (groupKind === 'investigation-batch' && investigationKind !== null) {
      const draft = this.#optional.diagnostics?.readUncommittedInvestigationDraft?.(
        context,
        subject.subjectId,
        investigationKind,
      )
      if (draft === undefined) return undefined
      return legacyInvestigationToGroupPayload(draft)
    }
    return undefined
  }

  #matchGroupFromList(
    groups: readonly ClinicalChangesetGroupRow[],
    target: {
      readonly groupId?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
    },
  ): ClinicalChangesetGroupRow | undefined {
    if (target.groupId !== undefined) {
      return groups.find(g => g.group_id === target.groupId)
    }
    if (target.groupKind === 'inpatient-order') return undefined
    return groups.find(g => (
      g.status === 'draft'
      && g.group_kind === target.groupKind
      && (g.investigation_kind ?? null) === target.investigationKind
    ))
  }

  #tryReadFhirResource(
    context: ActorContext,
    resourceType: string,
    id: string,
  ): Record<string, unknown> | undefined {
    try {
      return this.#fhir.read(context, resourceType, id)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
        return undefined
      }
      throw error
    }
  }

  #evaluateDraftsStale(
    context: ActorContext,
    drafts: readonly ChangesetAgentDraftEntry[],
    now: string,
  ): { readonly drafts: ChangesetAgentDraftEntry[]; readonly changed: boolean } {
    let changed = false
    const evaluated = drafts.map(entry => {
      if (entry.stale || entry.sourceReferences.length === 0) return entry
      for (const ref of entry.sourceReferences) {
        const parsedRef = parseResourceReference(ref.reference)
        if (parsedRef === undefined) continue
        const resource = this.#tryReadFhirResource(context, parsedRef.resourceType, parsedRef.id)
        const currentVersion = typeof resource?.meta === 'object' && resource.meta !== null
          ? (resource.meta as { readonly versionId?: unknown }).versionId
          : undefined
        if (resource === undefined || currentVersion !== ref.versionId) {
          changed = true
          return {
            ...entry,
            stale: true,
            staleReason: `referenced-resource-updated:${ref.reference}`,
            staleDetectedAt: now,
          }
        }
      }
      return entry
    })
    return { drafts: evaluated, changed }
  }

  #draftMatchesAdoptScope(
    input: AdoptClinicalChangesetInput,
    groupId: string,
    entry: ChangesetAgentDraftEntry,
  ): boolean {
    if (input.groupId !== undefined && input.groupId !== groupId) return false
    switch (input.scope) {
      case 'entry':
        return entry.draftId === input.draftId
      case 'field':
        return entry.fieldPath === input.fieldPath
      case 'row':
        return entry.rowId === input.rowId || entry.fieldPath.includes(`[${input.rowId}]`)
      case 'section':
        return groupId === input.groupId
      case 'all':
        return true
    }
  }

  #extractDirectlyEditedDrafts(
    drafts: readonly ChangesetAgentDraftEntry[],
    match: {
      readonly explicitDraftId?: string | undefined
      readonly canonicalPath: string
      readonly rowId?: string | undefined
    },
  ): {
    readonly adopted: ChangesetAgentDraftEntry[]
    readonly remaining: ChangesetAgentDraftEntry[]
  } {
    const adopted: ChangesetAgentDraftEntry[] = []
    const remaining: ChangesetAgentDraftEntry[] = []
    for (const draft of drafts) {
      const byExplicitId = match.explicitDraftId !== undefined && draft.draftId === match.explicitDraftId
      const byPath = draft.fieldPath === match.canonicalPath
      const byRow = match.rowId !== undefined
        && draft.kind === 'list-add'
        && (draft.rowId === match.rowId || draft.fieldPath === match.canonicalPath)
      if (byExplicitId || byPath || byRow) {
        adopted.push(draft)
      } else {
        remaining.push(draft)
      }
    }
    return { adopted, remaining }
  }

  #toAdoptedAuditEntry(
    context: ActorContext,
    groupId: string,
    draft: ChangesetAgentDraftEntry,
    mode: 'explicit-adopt' | 'direct-edit',
    staleConfirmed: boolean,
  ): AdoptedDraftAuditEntry {
    return {
      draftId: draft.draftId,
      groupId,
      fieldPath: draft.fieldPath,
      kind: draft.kind,
      proposedByActorId: draft.proposedByActorId,
      proposedByPractitionerRoleId: draft.proposedByPractitionerRoleId,
      adoptedByActorId: context.actorId,
      adoptedByPractitionerRoleId: context.practitionerRoleId ?? null,
      mode,
      staleConfirmed,
    }
  }

  #recordAdoptionAudit(
    context: ActorContext,
    changesetId: string,
    adoptedEntries: readonly AdoptedDraftAuditEntry[],
  ): void {
    this.#commands.recordAuditEventInCurrentTransaction(
      context,
      'clinical-changeset.draft-adopted',
      {
        changesetId,
        adoptedEntries,
      },
      'success',
      {
        action: 'E',
        entityReference: `ClinicalChangeset/${changesetId}`,
        entityRole: 'clinical-changeset-adoption',
        details: [
          { type: 'adoptedDraftIds', value: adoptedEntries.map(item => item.draftId).join(',') },
          { type: 'proposerActorIds', value: [...new Set(adoptedEntries.map(item => item.proposedByActorId))].join(',') },
          { type: 'adopterActorId', value: context.actorId },
          { type: 'adoptionModes', value: [...new Set(adoptedEntries.map(item => item.mode))].join(',') },
        ],
      },
    )
  }

  #loadChangesetViewOrThrow(
    context: ActorContext,
    subjectKind: EnabledChangesetSubjectKind,
    subjectId: string,
  ): ClinicalChangesetView {
    const row = this.#repository.findOpenChangesetBySubject(context, subjectKind, subjectId)
    if (row === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        '待签批变更不存在或已关闭',
        404,
      )
    }
    const groups = this.#repository.listGroupsByChangeset(context, row.changeset_id)
    return this.#buildChangesetView(row, groups, drafts => [...drafts])
  }

  #buildChangesetView(
    row: ClinicalChangesetRow,
    groupRows: readonly ClinicalChangesetGroupRow[],
    transformDrafts: (drafts: readonly ChangesetAgentDraftEntry[]) => ChangesetAgentDraftEntry[],
  ): ClinicalChangesetView {
    const groups: ClinicalChangesetGroupView[] = groupRows.map(group => ({
      groupId: group.group_id,
      groupKind: group.group_kind,
      investigationKind: group.investigation_kind,
      orderAction: group.order_action,
      stepNo: group.step_no,
      createdSeq: group.created_seq,
      status: group.status,
      payload: parseGroupPayloadJson(group.payload_json),
      lockedFieldPaths: parseLockedFieldPathsJson(group.locked_field_paths_json),
      agentDrafts: transformDrafts(parseAgentDraftsJson(group.agent_draft_json)),
      executionBinding: group.execution_binding,
      downstreamStatus: group.downstream_status,
      downstreamSource: group.downstream_source,
      downstreamReason: group.downstream_reason,
      returnResolution: group.return_resolution,
      createdAt: group.created_at,
      updatedAt: group.updated_at,
    }))
    return clinicalChangesetViewSchema.parse({
      changesetId: row.changeset_id,
      patientId: row.patient_id,
      subjectKind: row.subject_kind,
      subjectId: row.subject_id,
      rev: row.rev,
      status: row.status,
      attentionReason: row.attention_reason,
      lastPreviewRev: row.last_preview_rev,
      lastPreviewAt: row.last_preview_at,
      openedByActorId: row.opened_by_actor_id,
      closedReason: row.closed_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
      groups,
    })
  }
}
