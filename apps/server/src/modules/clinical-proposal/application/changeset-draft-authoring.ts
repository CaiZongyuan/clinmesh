import { planSourceSchema } from '@clinmesh/contracts/care-plan'
import {
CHANGESET_GROUP_ROOT_PREFIX,CLINICAL_PROPOSAL_ERROR_CODES,editClinicalChangesetDataSchema,
editClinicalChangesetInputSchema,inspectDownstreamReturnOccupancy,parseChangesetFieldPath,proposeClinicalChangesetDataSchema,
proposeClinicalChangesetInputSchema,suggestChangesetFieldPath,validateChangesetGroupPayload,type AdoptedDraftAuditEntry,type AmbientDraftSource,type ChangesetAgentDraftEntry,type ChangesetFieldOriginsMap,type ChangesetSourceReference,
type ChangesetStaticPrecheckResult,
type ClinicalChangesetGroupKind,type ClinicalChangesetInvestigationKind,type EditClinicalChangesetInput,
type EditClinicalChangesetResponse,
type EnabledChangesetGroupKind,type ProposeClinicalChangesetInput,
type ProposeClinicalChangesetResponse
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalReportedFactReference } from '@clinmesh/contracts/clinical-reported-fact'
import { closureDraftSchema } from '@clinmesh/contracts/longitudinal-care'
import { randomUUID } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import {
type ActorContext,
type CommandEffect
} from '../../../kernel/index.ts'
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
isFieldPathLocked,
resolveDraftRowId
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import { applyReportChoices } from '../domain/reviewed-reports.ts'
import {
parseAgentDraftsJson,
parseGroupPayloadJson,
parseLockedFieldPathsJson
} from '../infra/clinical-proposal-repository.ts'
import { parsePlanDraft } from '../infra/plan-changesets.ts'
import { assertInvestigationProposal } from './investigation-proposal.ts'
import { runStaticPrecheck } from './static-precheck.ts'

import type { ChangesetProjectionService } from './changeset-projection.ts'
import {
ClinicalProposalContext,
addressableDrafts,
alternateNote,
mergeSourceReferences
} from './service-context.ts'

export class ChangesetDraftAuthoring {
  readonly #ctx: ClinicalProposalContext
  readonly #projection: ChangesetProjectionService

  constructor(ctx: ClinicalProposalContext, projection: ChangesetProjectionService) {
    this.#ctx = ctx
    this.#projection = projection
  }

  propose(input: {
    readonly context: ActorContext
    readonly body: ProposeClinicalChangesetInput
    readonly idempotencyKey: string
  }): ProposeClinicalChangesetResponse {
    const parsed = proposeClinicalChangesetInputSchema.parse(input.body)
    if (this.#ctx.planActions && parsed.subjectKind !== 'diagnostic-closure' && parsed.proposals.some(item => item.groupKind === 'longitudinal-action')) {
      const { context, idempotencyKey } = input
      const { subjectKind, subjectId, turnId, proposals, expectedRev } = parsed
      const source = planSourceSchema.parse({ subjectKind, subjectId })
      const proposal = proposals[0]!
      const entry = proposal.entries[0]!
      if (proposals.length !== 1 || proposal.entries.length !== 1 || proposal.groupId || proposal.investigationKind || proposal.orderAction
        || entry.operation !== 'set' || entry.fieldPath !== 'longitudinal.actions' || entry.rowId || entry.ambientSource
        || entry.sourceReferences.length || entry.reportedFactReferences?.length) throw new ClinicalProposalError('CHANGESET_GROUP_KIND_NOT_ENABLED', '仅允许单个计划草案', 422)
      const draft = parsePlanDraft(entry.value)
      const plans = this.#ctx.plans(context)
      const authorize = () => { this.#ctx.assertProposeActor(context); plans.authorize(source, draft.patientId) }
      return this.#ctx.commands.execute({ context, idempotencyKey, input: parsed, operation: 'clinical-changeset.propose', contextRequirement: 'current',
        expectedVersions: {}, dataSchema: proposeClinicalChangesetDataSchema, authorize, beforeReplay: authorize }, () => {
        const now = this.#ctx.currentTime(context)
        const draftId = entry.draftId ?? randomUUID()
        const precheck = { checkedAt: now, status: 'passed' as const, cdsEvaluated: false, issues: [] }
        const groupId = plans.edit(source, expectedRev, draft, undefined, { draftId, turnId, fieldPath: entry.fieldPath, value: draft,
          rationale: entry.rationale, proposedAt: now, proposedByActorId: context.actorId, proposedByPractitionerRoleId: context.practitionerRoleId ?? null,
          precheck, sourceReferences: [], stale: false, staleDetectedAt: null, staleReason: null })
        return { data: { changeset: this.#projection.loadChangesetViewOrThrow(context, subjectKind, subjectId), appliedDraftIds: [draftId],
          precheckByGroup: { [groupId]: precheck } }, effects: [] }
      })
    }
    if (parsed.subjectKind === 'diagnostic-closure' && this.#ctx.closureProposals) {
      const { actions, groups } = this.#ctx.closureProposals
      const { context, idempotencyKey } = input
      const { subjectId, proposals, expectedRev, turnId } = parsed
      const proposal = proposals[0]!
      const entry = proposal.entries[0]!
      const draft = closureDraftSchema.parse(entry.value)
      if (proposals.length !== 1 || proposal.groupKind !== 'longitudinal-action' || proposal.entries.length !== 1
        || proposal.groupId || proposal.investigationKind || proposal.orderAction || entry.fieldPath !== 'longitudinal.actions'
        || entry.operation !== 'set' || entry.ambientSource || entry.rowId || entry.reportedFactReferences?.length || entry.sourceReferences.length) {
        throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', '闭环只接受一组逐版放行建议', 422)
      }
      const authorize = () => {
        this.#ctx.assertProposeActor(context)
        if (!actions.canPropose(context, subjectId, draft)) throw new ClinicalProposalError('ROLE_NOT_ALLOWED', '无法为此版本起草放行说明', 403)
      }
      return this.#ctx.commands.execute({ context, operation: 'clinical-changeset.propose', contextRequirement: 'current',
        input: parsed, dataSchema: proposeClinicalChangesetDataSchema, expectedVersions: {}, idempotencyKey, authorize, beforeReplay: authorize,
      }, () => {
        const row = this.#ctx.repository.findOpenChangesetBySubject(context, 'diagnostic-closure', subjectId)
        if (!row || row.rev !== expectedRev || groups.read(context, subjectId)?.draft) {
          throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '当前已有动作组或版本已变化', 409)
        }
        const now = this.#ctx.currentTime(context)
        const precheck = { checkedAt: now, status: 'passed' as const, cdsEvaluated: false, issues: [] }
        groups.stage(context, subjectId, { ...draft, patientId: row.patient_id, changesetId: row.changeset_id, stage: 'edit', rev: expectedRev }, idempotencyKey)
        const draftId = entry.draftId ?? randomUUID()
        const groupId = groups.attachProposal(context, row.changeset_id, { draftId, turnId, fieldPath: entry.fieldPath,
          kind: 'fill', value: draft, rationale: entry.rationale, proposedAt: now, proposedByActorId: context.actorId,
          proposedByPractitionerRoleId: context.practitionerRoleId ?? null, precheck, sourceReferences: [], stale: false, staleDetectedAt: null, staleReason: null })
        return { data: { changeset: this.#projection.loadChangesetViewOrThrow(context, 'diagnostic-closure', subjectId),
          appliedDraftIds: [draftId], precheckByGroup: { [groupId]: precheck } }, effects: [] }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    // 先校验静态身份规则并优先重放既有幂等回执，确保终态 Run 或环境变化后相同 idempotencyKey 仍原样重放
    this.#ctx.assertProposeActor(input.context)
    const replayed = this.#ctx.commands.replayIfExists({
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
    const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
    const nowBeforeTx = this.#ctx.currentTime(input.context)

    const existingChangesetSnapshot = this.#ctx.repository.findOpenChangesetBySubject(
      input.context,
      subject.subjectKind,
      subject.subjectId,
    )
    const existingGroupsSnapshot = existingChangesetSnapshot === undefined
      ? []
      : this.#ctx.repository.listGroupsByChangeset(input.context, existingChangesetSnapshot.changeset_id)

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
        readonly reportedFactReferences: readonly ClinicalReportedFactReference[]
        readonly ambientSource?: AmbientDraftSource | undefined
      }>
    }

    const preparedGroups: PreparedProposalGroup[] = []

    for (const [proposalIndex, proposal] of parsed.proposals.entries()) {
      const groupKind = assertEnabledGroupKind(proposal.groupKind, subjectKind, {
        investigationKind: proposal.investigationKind,
        orderAction: proposal.orderAction,
      })
      const investigationKind = proposal.investigationKind ?? null
      const orderAction = proposal.orderAction ?? null

      // 找到只读快照中的对应组以构造预检候选载荷
      const snapshotGroup = groupKind === 'investigation-batch' && existingChangesetSnapshot
        ? this.#ctx.repository.findOpenSlotGroup(input.context, existingChangesetSnapshot.changeset_id, groupKind, investigationKind)
        : this.#ctx.matchGroupFromList(existingGroupsSnapshot, { groupId: proposal.groupId, groupKind, investigationKind })
      if (groupKind === 'investigation-batch' && snapshotGroup) this.#ctx.assertGroupEditableForSlot(snapshotGroup)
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
        readonly reportedFactReferences: readonly ClinicalReportedFactReference[]
        readonly ambientSource?: AmbientDraftSource | undefined
      }> = []

      for (const [entryIndex, entry] of proposal.entries.entries()) {
        if (entry.reportedFactReferences?.some(ref => ref.sourceReference.startsWith('AmbientScribeSegment/'))
          || (entry.ambientSource && (groupKind !== 'clinical-note' || entry.operation !== 'set'
            || entry.sourceReferences.length || entry.reportedFactReferences?.length))) {
          throw new ClinicalProposalError('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED', '听写草稿仅允许单一原句来源', 422)
        }
        const ambientSource = entry.ambientSource && this.#ctx.resolveAmbient(input.context, subject, entry.ambientSource, entry.fieldPath, entry.value)
        // B5 体格检查起草边界：先拦截检查发现字段，再校验客观测量来源原值
        const verifiedVitalRefs = assertPhysicalExamProposalBoundary(
          groupKind,
          entry.fieldPath,
          entry.operation,
          entry.value,
          {
            patientId: subject.patientId,
            readObservation: (observationId) => this.#ctx.tryReadFhirResource(input.context, 'Observation', observationId),
            examTranscript: ambientSource?.examLane ? ambientSource.text : undefined,
          },
        )

        const parsedPath = parseChangesetFieldPath(groupKind, entry.fieldPath, {
          investigationKind,
          orderAction,
        })
        if (parsedPath === undefined) {
          const suggestion = suggestChangesetFieldPath(groupKind, entry.fieldPath, {
            investigationKind,
            orderAction,
          })
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `组类型 "${groupKind}" 不支持字段路径 "${entry.fieldPath}"。${suggestion.hint}`,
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

        if (groupKind === 'diagnosis-set' && entry.operation !== 'list-remove') {
          const values = Array.isArray(entry.value) ? entry.value : [entry.value]
          const setsConfirmed = values.some(value => value !== null && typeof value === 'object'
            && 'verificationStatus' in value && value.verificationStatus === 'confirmed')
          if (setsConfirmed || (parsedPath.kind === 'list-row-field'
            && parsedPath.subField === 'verificationStatus' && entry.value === 'confirmed')) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              '助手不能将建议标记为已确认，请由医生核实后编辑诊断。',
              400,
            )
          }
        }

        const effectiveRowId = resolveDraftRowId(parsedPath, entry)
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
        } catch (error) {
          if (groupKind === 'investigation-batch') throw error
          // 候选合并失败将交由静态预检反馈为 schema/domain 问题，或按规范拒绝无效操作
        }

        if (groupKind === 'investigation-batch') {
          assertInvestigationProposal(candidatePayload, investigationKind,
            `proposals[${proposalIndex}].entries[${entryIndex}].value`, this.#ctx.optional.catalog, input.context, effectiveRowId)
        }

        preparedEntries.push({
          draftId: entry.draftId ?? uuidv7(),
          fieldPath: parsedPath.canonicalPath,
          operation: entry.operation,
          ...(effectiveRowId === undefined ? {} : { rowId: effectiveRowId }),
          ...(entry.value === undefined ? {} : { value: entry.value }),
          ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
          sourceReferences: mergeSourceReferences(entry.sourceReferences, verifiedVitalRefs),
          reportedFactReferences: entry.reportedFactReferences ?? [],
          ambientSource,
        })
      }

      // 同步静态预检在开启 SQLite 写事务之前执行，严禁占写锁
      const activeOutpatientMedications = subject.subjectKind === 'outpatient' && groupKind === 'prescription-sheet'
        ? this.#ctx.optional.pharmacy?.listActiveOutpatientPrescriptionMedications?.(input.context, subject.subjectId)
        : undefined
      const precheck = runStaticPrecheck({
        context: input.context,
        cds: this.#ctx.optional.cds,
        activeOutpatientMedications,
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

    return this.#ctx.commands.execute({
      authorize: () => {
        this.#ctx.assertProposeActor(input.context)
        this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: proposeClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.propose',
    }, () => {
      const now = this.#ctx.currentTime(input.context)
      const { changesetId, createdNew, expectedRevForBump } = this.#ctx.ensureWritableChangesetForMutation(
        input.context,
        subject,
        parsed.expectedRev,
        now,
      )

      const appliedDraftIds: string[] = []
      const precheckByGroup: Record<string, ChangesetStaticPrecheckResult> = {}
      const effects: CommandEffect[] = []

      for (const prepared of preparedGroups) {
        const targetGroup = this.#ctx.resolveOrCreateGroupForPropose(input.context, {
          changesetId,
          groupIdHint: prepared.groupIdHint,
          groupKind: prepared.groupKind,
          investigationKind: prepared.investigationKind,
          orderAction: prepared.orderAction,
          now,
        })

        const groupLockedPaths = parseLockedFieldPathsJson(targetGroup.locked_field_paths_json)
        const discardedSlotLocks = this.#ctx.repository.listDiscardedSlotLockPaths(
          input.context,
          changesetId,
          prepared.groupKind,
          prepared.investigationKind,
        )
        const effectiveLockedPaths = addLockedFieldPaths(groupLockedPaths, discardedSlotLocks)
        const currentDrafts = addressableDrafts(targetGroup, new Set(prepared.entries.map(entry => entry.draftId)))

        const nextDrafts = [...currentDrafts]
        for (const entry of prepared.entries) {
          const kind = entry.operation === 'list-add'
            ? 'list-add' as const
            : entry.operation === 'list-remove'
              ? 'list-remove' as const
              : entry.ambientSource?.examLane || isFieldPathLocked(effectiveLockedPaths, entry.fieldPath, prepared.groupKind)
                ? 'suggestion' as const
                : 'fill' as const

          const source = entry.ambientSource && this.#ctx.resolveAmbient(input.context, subject, entry.ambientSource, entry.fieldPath, entry.value)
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
            ...(source && { ambientSource: source }),
            reportedFactReferences: source ? [this.#ctx.ambientSource!.register(input.context, subject, source)] : [...entry.reportedFactReferences],
            stale: false,
            staleReason: null,
            staleDetectedAt: null,
            precheck: prepared.precheck,
          }

          // 同一智能体在同一字段路径及草稿类别上的未采纳旧草稿做原地更新，不触碰医生内容
          const replaceIdx = nextDrafts.findIndex(existing => (
            existing.proposedByActorId === input.context.actorId
            && existing.fieldPath === newDraft.fieldPath
            && (prepared.groupKind === 'clinical-note' && !source
              ? !alternateNote(existing, newDraft) : existing.kind === newDraft.kind)
            && (existing.rowId ?? null) === (newDraft.rowId ?? null)
            && existing.ambientSource?.sessionId === source?.sessionId
            && existing.ambientSource?.seq === source?.seq
            && existing.ambientSource?.streamId === source?.streamId
          ))
          if (nextDrafts.some((existing, index) => existing.draftId === newDraft.draftId && index !== replaceIdx)) {
            throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '组内草稿编号已绑定其他建议，请更换编号后重试', 409)
          }
          if (replaceIdx >= 0) {
            nextDrafts[replaceIdx] = newDraft
          } else {
            const chat = prepared.groupKind === 'clinical-note' && newDraft.turnId.startsWith('ambient-trigger:')
              ? nextDrafts.findIndex(other => alternateNote(other, newDraft)) : -1
            if (chat >= 0) nextDrafts.splice(chat, 0, newDraft)
            else nextDrafts.push(newDraft)
          }
          appliedDraftIds.push(newDraft.draftId)
        }

        const updated = this.#ctx.repository.updateDraftGroupAgentDraftsOnly(input.context, {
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

      const finalRev = this.#ctx.finalizeChangesetRev(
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

      const changesetView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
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
    if (this.#ctx.planActions && parsed.edits.some(item => item.groupKind === 'longitudinal-action')) {
      const { context, idempotencyKey } = input
      const { subjectKind, subjectId, expectedRev, edits } = parsed
      const source = planSourceSchema.parse({ subjectKind, subjectId })
      const edit = edits[0]!
      const operation = edit.operations?.[0]
      const discard = edit.action === 'discard-group'
      if (edits.length !== 1 || edit.orderAction || edit.investigationKind || edit.returnSource
        || (discard ? !edit.groupId || operation : edit.operations?.length !== 1 || operation?.kind !== 'set' || operation.fieldPath !== 'longitudinal.actions')) {
        throw new ClinicalProposalError('CHANGESET_GROUP_KIND_NOT_ENABLED', '计划须单组编辑', 422)
      }
      const draft = operation?.kind === 'set' ? parsePlanDraft(operation.value) : undefined
      const plans = this.#ctx.plans(context)
      const authorize = () => {
        if (!draft) return plans.authorizeSource(source)
        plans.human()
        plans.authorize(source, draft.patientId)
      }
      return this.#ctx.commands.execute({ context, idempotencyKey, input: parsed, operation: 'clinical-changeset.edit', contextRequirement: 'current',
        expectedVersions: {}, dataSchema: editClinicalChangesetDataSchema, authorize, beforeReplay: authorize }, () => {
        const previous = this.#ctx.planSuggestion(context, subjectKind, subjectId)
        const adoptedEntries: AdoptedDraftAuditEntry[] = []
        if (draft) {
          plans.edit(source, expectedRev, draft, edit.groupId)
          const requested = operation?.kind === 'set' && operation.adoptedFromDraftId
          if (requested && requested !== previous?.entry.draftId) throw this.#ctx.stalePreview()
          if (previous) adoptedEntries.push(this.#ctx.recordPlanAdoption(context, previous, 'direct-edit'))
        }
        else plans.discard(source, expectedRev, edit.groupId!)
        return { data: { changeset: this.#projection.loadChangesetViewOrThrow(context, subjectKind, subjectId), importedLegacyGroupKinds: [], adoptedEntries }, effects: [] }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    for (const editItem of parsed.edits) {
      assertEnabledGroupKind(editItem.groupKind, subjectKind, {
        investigationKind: editItem.investigationKind,
        orderAction: editItem.orderAction,
      })
    }

    return this.#ctx.commands.execute({
      authorize: () => {
        this.#ctx.assertClinicianActor(input.context)
        this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: editClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.edit',
    }, () => {
      const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#ctx.currentTime(input.context)
      const { changesetId, createdNew, expectedRevForBump } = this.#ctx.ensureWritableChangesetForMutation(
        input.context,
        subject,
        parsed.expectedRev,
        now,
      )

      const importedLegacyGroupKinds: ClinicalChangesetGroupKind[] = []
      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const effects: CommandEffect[] = []
      const unscopedIds = new Set(parsed.edits.flatMap(edit => edit.groupId ? [] : (edit.operations ?? []).flatMap(op =>
        'adoptedFromDraftId' in op && op.adoptedFromDraftId ? [op.adoptedFromDraftId] : [])))
      if (unscopedIds.size > 0) {
        this.#ctx.draftTargets(this.#ctx.repository.listGroupsByChangeset(input.context, changesetId), undefined, unscopedIds)
      }

      for (const editItem of parsed.edits) {
        const groupKind = assertEnabledGroupKind(editItem.groupKind, subjectKind, {
          investigationKind: editItem.investigationKind,
          orderAction: editItem.orderAction,
        })
        const investigationKind = editItem.investigationKind ?? null
        const orderAction = editItem.orderAction ?? null

        const source = editItem.returnSource
        if (source) {
          const original = this.#ctx.repository.requireReturnSource(input.context, changesetId, source)
          if (editItem.action !== 'patch' || original.group_kind !== groupKind || original.investigation_kind !== investigationKind || original.order_action !== orderAction) {
            throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '重签稿必须与退回组的类型和动作一致', 409)
          }
          const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changesetId)
          const occupancy = inspectDownstreamReturnOccupancy(
            {
              groupId: source.groupId,
              groupKind,
              investigationKind,
              downstreamStatusSeq: source.downstreamStatusSeq,
            },
            allGroups.map(group => ({
              row: group,
              groupId: group.group_id,
              groupKind: group.group_kind,
              investigationKind: group.investigation_kind,
              status: group.status,
              payload: parseGroupPayloadJson(group.payload_json),
              agentDraftCount: parseAgentDraftsJson(group.agent_draft_json).length,
              returnSource: group.return_source ?? undefined,
            })),
          )
          const duplicateGroupId = editItem.groupId !== undefined
            && allGroups.some(group => group.group_id === editItem.groupId)
          if (occupancy.blockingGroups.length > 0 || duplicateGroupId) {
            throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '已有草稿或重签记录，请先处理现有组', 409)
          }
          for (const { row } of occupancy.autoDiscardableEmptyDrafts) {
            this.#ctx.repository.discardDraftGroup(input.context, {
              changesetId,
              groupId: row.group_id,
              lockedFieldPathsJson: row.locked_field_paths_json,
              updatedAt: now,
            })
            effects.push({
              kind: 'updated',
              reference: `ClinicalChangesetGroup/${row.group_id}`,
              versionId: String(createdNew ? 1 : expectedRevForBump + 1),
            })
          }
        }

        if (editItem.action === 'discard-group') {
          const targetGroup = this.#ctx.resolveOrCreateGroupForEdit(input.context, {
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
          const discarded = this.#ctx.repository.discardDraftGroup(input.context, {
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

        const resolved = this.#ctx.resolveOrCreateGroupForEdit(input.context, {
          changesetId,
          subject,
          groupIdHint: editItem.groupId,
          groupKind,
          investigationKind,
          orderAction,
          now,
          returnSource: source,
          skipLegacyImport: source !== undefined,
        })
        if (resolved.importedLegacy) {
          importedLegacyGroupKinds.push(groupKind)
        }
        const targetGroup = resolved.group
        if (editItem.groupId !== undefined && editItem.groupId !== targetGroup.group_id) {
          throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '目标组已变化，请重新读取并核对 groupId', 409)
        }
        let payload = parseGroupPayloadJson(targetGroup.payload_json)
        let lockedPaths = parseLockedFieldPathsJson(targetGroup.locked_field_paths_json)
        let agentDrafts = addressableDrafts(targetGroup, new Set((editItem.operations ?? []).flatMap(op =>
          'adoptedFromDraftId' in op && op.adoptedFromDraftId ? [op.adoptedFromDraftId] : [])))
        const fieldOrigins: ChangesetFieldOriginsMap = { ...targetGroup.field_origins }

        for (const op of editItem.operations ?? []) {
          const parsedPath = parseChangesetFieldPath(groupKind, op.fieldPath, {
            investigationKind,
            orderAction,
          })
          if (parsedPath === undefined) {
            const suggestion = suggestChangesetFieldPath(groupKind, op.fieldPath, {
              investigationKind,
              orderAction,
            })
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              `组类型 "${groupKind}" 不支持字段路径 "${op.fieldPath}"。${suggestion.hint}`,
              400,
            )
          }

          if (op.kind === 'set') {
            const retained = parsedPath.kind === 'scalar' && payload[parsedPath.field] === op.value
              && targetGroup.report_summary?.reviewFields?.some(field => field === parsedPath.field)
            payload = applyFieldSet(payload, parsedPath, op.value)
            lockedPaths = addLockedFieldPaths(lockedPaths, [parsedPath.canonicalPath])
            if (groupKind === 'clinical-note' && !retained && op.adoptedFromDraftId === undefined) {
              const priorOrigin = fieldOrigins[parsedPath.canonicalPath]
              if (priorOrigin && (priorOrigin.adoptionMode === 'ai-adopted' || priorOrigin.adoptionMode === 'ai-edited')) {
                fieldOrigins[parsedPath.canonicalPath] = {
                  ...priorOrigin,
                  adoptionMode: 'ai-edited',
                  updatedAt: now,
                  actorId: input.context.actorId,
                }
              } else {
                fieldOrigins[parsedPath.canonicalPath] = {
                  sourceKind: 'doctor-edit',
                  adoptionMode: 'manual',
                  updatedAt: now,
                  actorId: input.context.actorId,
                }
              }
            }
          } else if (op.kind === 'clear') {
            payload = applyFieldClear(payload, parsedPath)
            lockedPaths = addLockedFieldPaths(lockedPaths, [parsedPath.canonicalPath])
            delete fieldOrigins[parsedPath.canonicalPath]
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
          } else if (op.kind === 'delete-row') {
            payload = applyRowDelete(payload, parsedPath, op.rowId)
            const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
              ? parsedPath.listField
              : 'items'
            const rowCanonical = `${parsedPath.root}.${listField}[${op.rowId}]`
            lockedPaths = addLockedFieldPaths(lockedPaths, [rowCanonical])
            agentDrafts = agentDrafts.filter(draft => draft.rowId !== op.rowId)
          }

          if ((op.kind === 'set' || op.kind === 'upsert-row') && op.adoptedFromDraftId !== undefined) {
            const matches = agentDrafts.filter(draft => draft.draftId === op.adoptedFromDraftId)
            const selected = matches[0]
            const targetMatches = selected && (op.kind === 'set'
              ? (selected.kind === 'fill' || selected.kind === 'suggestion') && selected.fieldPath === parsedPath.canonicalPath
                && resolveDraftRowId(parsedPath, selected) === (parsedPath.kind === 'list-row-field' || parsedPath.kind === 'list-row' ? parsedPath.rowId : undefined)
              : selected.kind === 'list-add' && resolveDraftRowId(parsedPath, selected) === op.rowId
                && (parsedPath.kind === 'list' || parsedPath.kind === 'list-row')
                && (selected.fieldPath === `${parsedPath.root}.${parsedPath.listField}`
                  || selected.fieldPath === `${parsedPath.root}.${parsedPath.listField}[${op.rowId}]`))
            if (!targetMatches || matches.length !== 1) {
              throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '所选草稿已变化，请重新核对', 409)
            }
            const draft = this.#projection.evaluateDraftsStale(input.context, subject, matches, now).drafts[0]!
            const confirmed = op.confirmStale === true
            this.#ctx.assertStaleConfirmation(draft, confirmed)
            adoptedEntries.push(this.#ctx.toAdoptedAuditEntry(input.context, subject, targetGroup.group_id, draft, 'direct-edit', draft.stale && confirmed))
            if (groupKind === 'clinical-note' && op.kind === 'set') {
              const exactVerbatim = typeof op.value === 'string' && typeof draft.value === 'string' && op.value.trim() === draft.value.trim()
              fieldOrigins[parsedPath.canonicalPath] = {
                draftId: draft.draftId,
                sourceReferences: draft.sourceReferences,
                reportedFactReferences: draft.reportedFactReferences,
                sourceKind: draft.turnId.startsWith('ambient-trigger:') ? 'ambient-trigger' : 'assistant-chat',
                adoptionMode: exactVerbatim ? 'ai-adopted' : 'ai-edited',
                updatedAt: now,
                actorId: draft.proposedByActorId,
                turnId: draft.turnId,
                ...(draft.rationale ? { rationale: draft.rationale.slice(0, 600) } : {}),
              }
            }
            agentDrafts = agentDrafts.filter(entry => entry.draftId !== draft.draftId
              && !(groupKind === 'clinical-note' && alternateNote(entry, draft)))
          }
        }

        const summary = targetGroup.report_summary
        const currentSummary = summary && !this.#ctx.reportSummaryStale(input.context, subject.subjectId, targetGroup)
        if (editItem.reportChoices) {
          if (!summary || !currentSummary) throw this.#ctx.stalePreview()
          const path = 'clinicalNote.auxiliaryExamination'
          const result = applyReportChoices(summary, editItem.reportChoices, payload.auxiliaryExamination, fieldOrigins[path], now, input.context.actorId)
          if (!result) throw this.#ctx.stalePreview()
          if (result.origin) {
            payload.auxiliaryExamination = result.value
            fieldOrigins[path] = result.origin
            lockedPaths = addLockedFieldPaths(lockedPaths, [path])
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

        // 已阅后，对同一字段再次明确提交原值也算核对。单改其他字段不解除拦截。
        if (currentSummary) {
          summary.reviewFields = summary.reviewFields?.filter(field =>
            !editItem.operations?.some(op => op.kind === 'set' && op.fieldPath === `clinicalNote.${field}`))
          const auxiliary = payload.auxiliaryExamination ?? summary.previous
          summary.obsoleteLines = summary.obsoleteLines?.filter(line => typeof auxiliary === 'string' && auxiliary.includes(line))
          if (!summary.reviewFields?.length) delete summary.reviewFields
          if (!summary.obsoleteLines?.length) delete summary.obsoleteLines
        }
        const updated = this.#ctx.repository.updateDraftGroup(input.context, {
          changesetId,
          groupId: targetGroup.group_id,
          ...(summary && { reportSummary: summary }),
          ...(groupKind === 'clinical-note' ? { fieldOrigins } : {}),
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

      const finalRev = this.#ctx.finalizeChangesetRev(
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
        this.#ctx.verifyAdoptedFacts(input.context, subject, adoptedEntries)
        this.#ctx.recordAdoptionAudit(input.context, changesetId, adoptedEntries)
      }

      const changesetView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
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

}
