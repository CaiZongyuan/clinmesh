import { planSourceSchema } from '@clinmesh/contracts/care-plan'
import {
CLINICAL_PROPOSAL_ERROR_CODES,
adoptClinicalChangesetDataSchema,
adoptClinicalChangesetInputSchema,
changesetGroupSlotKey,
dismissClinicalChangesetDataSchema,
dismissClinicalChangesetInputSchema,
isEnabledChangesetGroupKind,
restoreClinicalChangesetDataSchema,
restoreClinicalChangesetInputSchema,
validateChangesetGroupPayload,
type AdoptClinicalChangesetInput,
type AdoptClinicalChangesetResponse,
type AdoptedDraftAuditEntry,
type ChangesetAgentDraftEntry,
type ChangesetFieldOriginsMap,
type ChangesetStaticPrecheckResult,
type DismissClinicalChangesetInput,
type DismissClinicalChangesetResponse,
type EnabledChangesetGroupKind,
type RestoreClinicalChangesetInput,
type RestoreClinicalChangesetResponse
} from '@clinmesh/contracts/clinical-proposal'
import { v7 as uuidv7 } from 'uuid'
import {
type ActorContext,
type CommandEffect
} from '../../../kernel/index.ts'
import {
addLockedFieldPaths,
applyAgentDraftEntryToPayload,
assertEnabledGroupKind,
assertEnabledSubjectKind,
extractLockedFieldPathsFromPayload,
isEmptyDraftGroup
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import {
parseGroupPayloadJson,
parseLockedFieldPathsJson,
type ClinicalChangesetGroupRow
} from '../infra/clinical-proposal-repository.ts'
import { parsePlanDraft } from '../infra/plan-changesets.ts'
import { runStaticPrecheck } from './static-precheck.ts'

import type { ChangesetProjectionService } from './changeset-projection.ts'
import {
ClinicalProposalContext,
addressableDrafts,
alternateNote,
conflictsWithNote,
hiddenNote,
signedNoteFields
} from './service-context.ts'

export class ChangesetDraftDisposition {
  readonly #ctx: ClinicalProposalContext
  readonly #projection: ChangesetProjectionService

  constructor(ctx: ClinicalProposalContext, projection: ChangesetProjectionService) {
    this.#ctx = ctx
    this.#projection = projection
  }

  adopt(input: {
    readonly context: ActorContext
    readonly body: AdoptClinicalChangesetInput
    readonly idempotencyKey: string
  }): AdoptClinicalChangesetResponse {
    const parsed = adoptClinicalChangesetInputSchema.parse(input.body)
    const { subjectKind: kind, subjectId } = parsed
    if (this.#ctx.planActions && kind === 'patient') {
      const source = planSourceSchema.parse({ subjectKind: kind, subjectId })
      const plans = this.#ctx.plans(input.context)
      const authorize = () => plans.authorizeSource(source)
      return this.#ctx.commands.execute({ context: input.context, idempotencyKey: input.idempotencyKey, input: parsed,
        operation: 'clinical-changeset.adopt', contextRequirement: 'current', dataSchema: adoptClinicalChangesetDataSchema,
        expectedVersions: {}, authorize, beforeReplay: authorize }, () => {
        const suggestion = this.#ctx.planSuggestion(input.context, kind, subjectId)
        if (!suggestion || !this.#ctx.draftMatchesAdoptScope(parsed, suggestion.groupId, suggestion.entry) || suggestion.entry.stale) throw this.#ctx.stalePreview()
        plans.edit(source, parsed.expectedRev, parsePlanDraft(suggestion.entry.value), suggestion.groupId)
        const adoptedEntries = [this.#ctx.recordPlanAdoption(input.context, suggestion, 'explicit-adopt')]
        return { data: { changeset: this.#projection.loadChangesetViewOrThrow(input.context, kind, subjectId), adoptedEntries, skippedStaleDraftIds: [] }, effects: [] }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    return this.#ctx.commands.execute({
      authorize: () => {
        this.#ctx.assertClinicianActor(input.context)
        this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: adoptClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.adopt',
    }, () => {
      const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#ctx.currentTime(input.context)
      const changeset = this.#ctx.requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const requested = parsed.draftIds ?? (parsed.draftId ? [parsed.draftId] : undefined)
      const targetGroups = this.#ctx.draftTargets(groups, parsed.groupId, requested && new Set(requested))

      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const skippedStaleDraftIds: string[] = []
      const effects: CommandEffect[] = []
      let mutatedAnyGroup = false

      const groupPlans: Array<{
        readonly group: ClinicalChangesetGroupRow
        readonly groupKind: EnabledChangesetGroupKind | 'longitudinal-action'
        readonly evaluated: { readonly drafts: ChangesetAgentDraftEntry[]; readonly changed: boolean }
        readonly matchedIndices: number[]
      }> = []
      let totalMatchedDrafts = 0

      for (const { group, drafts: rawDrafts } of targetGroups) {
        const groupKind = this.#ctx.planActions && subjectKind === 'outpatient' && group.group_kind === 'longitudinal-action'
          ? group.group_kind
          : assertEnabledGroupKind(group.group_kind, subjectKind, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
          })

        // 实时核查所引用资料的最新版本，确保版本漂移的草稿被标为过期
        const evaluated = this.#projection.evaluateDraftsStale(input.context, subject, rawDrafts, now)
        const drafts = evaluated.drafts
        const matchedIndices: number[] = []

        for (let i = 0; i < drafts.length; i += 1) {
          const entry = drafts[i]!
          if (this.#ctx.draftMatchesAdoptScope(parsed, group.group_id, entry)) {
            matchedIndices.push(i)
          }
        }
        totalMatchedDrafts += matchedIndices.length
        groupPlans.push({ group, groupKind, evaluated, matchedIndices })
      }

      if (parsed.draftIds && totalMatchedDrafts !== parsed.draftIds.length) {
        throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '所选草稿已变化，请重新读取', 409)
      }
      const matchedAnyDraft = totalMatchedDrafts > 0
      const isSingleTargetScope = parsed.draftId !== undefined
        || ((parsed.scope === 'field' || parsed.scope === 'row') && totalMatchedDrafts === 1)

      for (const { group, groupKind, evaluated, matchedIndices } of groupPlans) {
        const drafts = evaluated.drafts
        if (matchedIndices.length === 0) {
          if (evaluated.changed) {
            this.#ctx.repository.updateDraftGroupAgentDraftsOnly(input.context, {
              changesetId: changeset.changeset_id,
              groupId: group.group_id,
              agentDraftJson: JSON.stringify(drafts),
              updatedAt: now,
            })
          }
          continue
        }

        if (groupKind === 'longitudinal-action') {
          const entry = drafts[matchedIndices[0]!]!
          if (!this.#ctx.planActions || drafts.length !== 1 || entry.stale || entry.fieldPath !== 'longitudinal.actions') throw this.#ctx.stalePreview()
          const draft = parsePlanDraft(entry.value)
          if (draft.patientId !== changeset.patient_id) throw this.#ctx.stalePreview()
          this.#ctx.plans(input.context).human()
          this.#ctx.planActions.validate(input.context, { subjectKind: 'outpatient', subjectId }, draft)
          if (!this.#ctx.repository.updateDraftGroup(input.context, { changesetId: changeset.changeset_id, groupId: group.group_id,
            payloadJson: JSON.stringify(draft), lockedFieldPathsJson: JSON.stringify([entry.fieldPath]), agentDraftJson: '[]', updatedAt: now })) throw this.#ctx.stalePreview()
          adoptedEntries.push(this.#ctx.toAdoptedAuditEntry(input.context, subject, group.group_id, entry, 'explicit-adopt', false))
          effects.push({ kind: 'updated', reference: `ClinicalChangesetGroup/${group.group_id}`, versionId: String(changeset.rev + 1) })
          mutatedAnyGroup = true
          continue
        }

        let payload = parseGroupPayloadJson(group.payload_json)
        let lockedPaths = parseLockedFieldPathsJson(group.locked_field_paths_json)
        const fieldOrigins: ChangesetFieldOriginsMap = { ...group.field_origins }
        let checkedLegacyImport = false
        const adoptedIndices = new Set<number>()
        const bulkNote = groupKind === 'clinical-note' && !isSingleTargetScope
        const outpatientBaseline = (bulkNote || (groupKind === 'diagnosis-set' && subject.subjectKind === 'outpatient'))
          ? this.#ctx.readOutpatientBaselineIfNeeded(input.context, subject)
          : undefined
        const signed = bulkNote ? signedNoteFields(outpatientBaseline) : {}

        for (const idx of matchedIndices) {
          const entry = drafts[idx]!
          if (entry.stale && !isSingleTargetScope) {
            skippedStaleDraftIds.push(entry.draftId)
            continue
          }
          this.#ctx.assertStaleConfirmation(entry, parsed.confirmStale)

          if (!checkedLegacyImport) {
            checkedLegacyImport = true
            // 首次采纳前如该组尚无医生内容，先导入旧路径未提交草稿，避免接管所有权后丢失已有内容
            const hasClinicianContent = group.payload_json !== '{}' || group.locked_field_paths_json !== '[]'
            if (!hasClinicianContent) {
              const legacyPayload = this.#ctx.readUncommittedLegacyPayload(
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

          if (bulkNote && (conflictsWithNote(group, payload, entry, signed)
            || group.report_summary?.reviewFields?.some(field => entry.fieldPath === 'clinicalNote.' + field)
            || hiddenNote(entry, drafts))) continue
          const applied = applyAgentDraftEntryToPayload(payload, groupKind, entry, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
            ...(groupKind === 'diagnosis-set' && subject.subjectKind === 'outpatient'
              ? { hasConfirmedPrimaryDiagnosis: outpatientBaseline?.hasConfirmedPrimaryDiagnosis === true }
              : {}),
          })
          payload = applied.payload
          lockedPaths = addLockedFieldPaths(lockedPaths, applied.lockPaths)
          if (groupKind === 'clinical-note') {
            fieldOrigins[entry.fieldPath] = {
              draftId: entry.draftId,
              sourceReferences: entry.sourceReferences,
              reportedFactReferences: entry.reportedFactReferences,
              sourceKind: entry.turnId.startsWith('ambient-trigger:') ? 'ambient-trigger' : 'assistant-chat',
              adoptionMode: 'ai-adopted',
              updatedAt: now,
              actorId: entry.proposedByActorId,
              turnId: entry.turnId,
              ...(entry.rationale ? { rationale: entry.rationale.slice(0, 600) } : {}),
            }
          }
          adoptedIndices.add(idx)
          adoptedEntries.push(
            this.#ctx.toAdoptedAuditEntry(input.context, subject, group.group_id, entry, 'explicit-adopt', entry.stale && parsed.confirmStale === true),
          )
        }

        const remainingDrafts = drafts.filter((entry, idx) => !adoptedIndices.has(idx)
          && !(groupKind === 'clinical-note' && [...adoptedIndices].some(i => alternateNote(entry, drafts[i]!))))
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
          this.#ctx.repository.updateDraftGroup(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            ...(groupKind === 'clinical-note' ? { fieldOrigins } : {}),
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
          this.#ctx.repository.updateDraftGroupAgentDraftsOnly(input.context, {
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
        const bumped = this.#ctx.repository.incrementChangesetRevOptimistic(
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
        this.#ctx.verifyAdoptedFacts(input.context, subject, adoptedEntries)
        this.#ctx.recordAdoptionAudit(input.context, changeset.changeset_id, adoptedEntries)
      }

      const changesetView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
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

    return this.#ctx.commands.execute({
      authorize: () => {
        this.#ctx.assertClinicianActor(input.context)
        this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: dismissClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.dismiss',
    }, () => {
      const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#ctx.currentTime(input.context)
      const changeset = this.#ctx.requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const targetIdSet = parsed.mode === 'entries' ? new Set(parsed.draftIds ?? []) : undefined
      const targets = this.#ctx.draftTargets(groups, parsed.groupId, targetIdSet)
      const dismissedDraftIds: string[] = []
      const effects: CommandEffect[] = []

      for (const { group, drafts } of targets) {
        if (drafts.length === 0) continue

        const selectedNotes = targetIdSet && group.group_kind === 'clinical-note'
          ? drafts.filter(entry => targetIdSet.has(entry.draftId)) : []
        const remaining: ChangesetAgentDraftEntry[] = []
        const newlyDismissed: ChangesetAgentDraftEntry[] = []
        let removedInGroup = false
        for (const entry of drafts) {
          const matches = parsed.mode === 'entries'
            ? targetIdSet!.has(entry.draftId) || selectedNotes.some(note => alternateNote(entry, note))
            : entry.turnId === parsed.turnId
          if (matches) {
            dismissedDraftIds.push(entry.draftId)
            newlyDismissed.push(entry)
            removedInGroup = true
          } else {
            remaining.push(entry)
          }
        }
        if (removedInGroup) {
          const mergedDismissedMap = new Map<string, ChangesetAgentDraftEntry>()
          for (const prev of group.dismissed_drafts ?? []) {
            mergedDismissedMap.set(prev.draftId, prev)
          }
          for (const item of newlyDismissed) {
            mergedDismissedMap.set(item.draftId, item)
          }
          const mergedDismissed = [...mergedDismissedMap.values()].slice(-32)
          const groupPayload = parseGroupPayloadJson(group.payload_json)
          const shouldDiscard = !group.report_summary && isEmptyDraftGroup(group.group_kind, groupPayload, remaining.length)
          this.#ctx.repository.updateGroupDraftsAndDismissed(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            expectedStatus: 'draft',
            nextStatus: shouldDiscard ? 'discarded' : 'draft',
            agentDraftJson: JSON.stringify(shouldDiscard ? [] : remaining),
            dismissedDrafts: mergedDismissed,
            ...(shouldDiscard ? { lockedFieldPathsJson: group.locked_field_paths_json } : {}),
            updatedAt: now,
          })
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        }
      }

      if (targetIdSet && [...targetIdSet].some(id => !dismissedDraftIds.includes(id))) {
        throw new ClinicalProposalError('CHANGESET_DRAFT_NOT_FOUND', '未找到待丢弃的草稿，请核对组与草稿编号', 404)
      }
      if (dismissedDraftIds.length > 0) {
        const bumped = this.#ctx.repository.incrementChangesetRevOptimistic(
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

      const changesetView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          dismissedDraftIds,
        },
        effects,
      }
    })
  }

  // ── Operation 5b: clinical-changeset.restore ───────────────────────────────

  restore(input: {
    readonly context: ActorContext
    readonly body: RestoreClinicalChangesetInput
    readonly idempotencyKey: string
  }): RestoreClinicalChangesetResponse {
    const parsed = restoreClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    // 先校验静态身份规则并优先重放既有幂等回执，避免写事务外重复计算预检或受后续状态变更干扰
    this.#ctx.assertClinicianActor(input.context)
    const replayed = this.#ctx.commands.replayIfExists({
      context: input.context,
      dataSchema: restoreClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.restore',
    })
    if (replayed !== null) {
      return replayed
    }

    // 在开启 SQLite 写事务前同步重跑静态/CDS 预检，避免恢复已丢弃建议时沿用过期绿灯快照
    const subjectSnapshot = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
    const nowBeforeTx = this.#ctx.currentTime(input.context)
    const refreshedPrechecks = new Map<string, ChangesetStaticPrecheckResult>()
    const snapshotChangeset = this.#ctx.repository.findOpenChangesetBySubject(
      input.context,
      subjectSnapshot.subjectKind,
      subjectSnapshot.subjectId,
    )
    if (snapshotChangeset !== undefined && snapshotChangeset.rev === parsed.expectedRev) {
      const snapshotGroups = this.#ctx.repository.listGroupsByChangeset(input.context, snapshotChangeset.changeset_id)
      const snapshotOpenBySlot = new Map<string, ClinicalChangesetGroupRow>()
      for (const group of snapshotGroups) {
        if (group.status === 'draft' || group.status === 'queued' || group.status === 'executing'
          || group.status === 'failed' || group.status === 'ambiguous') {
          const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
          if (slotKey !== null) snapshotOpenBySlot.set(slotKey, group)
        }
      }
      const requestedIdSet = new Set(parsed.draftIds)
      for (const group of snapshotGroups) {
        if (group.status !== 'draft' && group.status !== 'discarded') continue
        if (parsed.groupId !== undefined && group.group_id !== parsed.groupId) continue
        if (!isEnabledChangesetGroupKind(group.group_kind)) continue
        const dismissed = group.dismissed_drafts ?? []
        if (dismissed.length === 0) continue

        const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
        const targetForPayload = group.status === 'draft'
          ? group
          : (slotKey === null ? undefined : snapshotOpenBySlot.get(slotKey))
        const basePayload = targetForPayload !== undefined && targetForPayload.status === 'draft'
          ? parseGroupPayloadJson(targetForPayload.payload_json)
          : {}

        for (const entry of dismissed) {
          if (!requestedIdSet.has(entry.draftId)) continue
          let candidatePayload = basePayload
          try {
            candidatePayload = applyAgentDraftEntryToPayload(
              basePayload,
              group.group_kind,
              {
                fieldPath: entry.fieldPath,
                kind: entry.kind,
                ...(entry.rowId === undefined ? {} : { rowId: entry.rowId }),
                ...(entry.value === undefined ? {} : { value: entry.value }),
                ...(entry.committedRow === undefined ? {} : { committedRow: entry.committedRow }),
              },
              { investigationKind: group.investigation_kind, orderAction: group.order_action },
            ).payload
          } catch {
            // 候选合并失败将交由静态预检反馈为 schema/domain 问题，不中断恢复流程
          }
          const precheck = runStaticPrecheck({
            context: input.context,
            cds: this.#ctx.optional.cds,
            subject: {
              subjectKind: subjectSnapshot.subjectKind,
              subjectId: subjectSnapshot.subjectId,
              patientId: subjectSnapshot.patientId,
              asOf: nowBeforeTx,
            },
            groupKind: group.group_kind,
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
            candidatePayload,
          })
          refreshedPrechecks.set(`${group.group_id}:${entry.draftId}`, precheck)
        }
      }
    }

    return this.#ctx.commands.execute({
      authorize: () => {
        this.#ctx.assertClinicianActor(input.context)
        this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: restoreClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.restore',
    }, () => {
      const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#ctx.currentTime(input.context)
      const changeset = this.#ctx.requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const candidateGroups = groups.filter(group =>
        (group.status === 'draft' || group.status === 'discarded')
        && (parsed.groupId === undefined || group.group_id === parsed.groupId)
        && (group.dismissed_drafts?.length ?? 0) > 0,
      )
      const requestedIds = [...new Set(parsed.draftIds)]
      if (parsed.groupId === undefined) {
        for (const draftId of requestedIds) {
          const hits = candidateGroups.filter(group => group.dismissed_drafts?.some(entry => entry.draftId === draftId))
          if (hits.length > 1) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '待恢复草稿编号跨组重号，请重新读取后按 groupId 指定恢复目标',
              409,
            )
          }
        }
      }

      const targetIdSet = new Set(requestedIds)
      const matchedDraftIds = new Set<string>()
      const restoredDraftIds: string[] = []
      const effects: CommandEffect[] = []
      const openBySlot = new Map<string, ClinicalChangesetGroupRow>()
      for (const group of groups) {
        if (group.status === 'draft' || group.status === 'queued' || group.status === 'executing'
          || group.status === 'failed' || group.status === 'ambiguous') {
          const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
          if (slotKey !== null) openBySlot.set(slotKey, group)
        }
      }

      for (const group of candidateGroups) {
        const dismissed = group.dismissed_drafts ?? []
        const toRestore: ChangesetAgentDraftEntry[] = []
        const remainingDismissed: ChangesetAgentDraftEntry[] = []
        for (const entry of dismissed) {
          if (targetIdSet.has(entry.draftId)) {
            const freshPrecheck = refreshedPrechecks.get(`${group.group_id}:${entry.draftId}`)
            toRestore.push(freshPrecheck === undefined ? entry : { ...entry, precheck: freshPrecheck })
            matchedDraftIds.add(entry.draftId)
          } else {
            remainingDismissed.push(entry)
          }
        }
        if (toRestore.length === 0) continue

        if (group.status === 'draft') {
          const active = addressableDrafts(group)
          const existingIds = new Set(active.map(entry => entry.draftId))
          const added = toRestore.filter(entry => !existingIds.has(entry.draftId))
          const nextActive = [...active, ...added]
          const updated = this.#ctx.repository.updateGroupDraftsAndDismissed(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            expectedStatus: 'draft',
            nextStatus: 'draft',
            agentDraftJson: JSON.stringify(nextActive),
            dismissedDrafts: remainingDismissed,
            updatedAt: now,
          })
          if (!updated) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '待签批变更组状态已变化，请重新读取后重试',
              409,
            )
          }
          for (const entry of added) restoredDraftIds.push(entry.draftId)
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
          continue
        }

        const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
        const occupying = slotKey === null ? undefined : openBySlot.get(slotKey)
        if (occupying !== undefined && occupying.status !== 'draft') {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '目标草稿槽位当前正在签批或待处理，请先完成处理后再恢复建议',
            409,
          )
        }
        const archivedUpdated = this.#ctx.repository.updateGroupDraftsAndDismissed(input.context, {
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          expectedStatus: 'discarded',
          nextStatus: 'discarded',
          agentDraftJson: '[]',
          dismissedDrafts: remainingDismissed,
          updatedAt: now,
        })
        if (!archivedUpdated) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '历史已丢弃组不可修改，请重新读取后重试',
            409,
          )
        }

        if (occupying !== undefined && occupying.group_id !== group.group_id) {
          const active = addressableDrafts(occupying)
          const existingIds = new Set(active.map(entry => entry.draftId))
          const added = toRestore.filter(entry => !existingIds.has(entry.draftId))
          const nextActive = [...active, ...added]
          const mergedJson = JSON.stringify(nextActive)
          const merged = this.#ctx.repository.updateDraftGroupAgentDraftsOnly(input.context, {
            changesetId: changeset.changeset_id,
            groupId: occupying.group_id,
            agentDraftJson: mergedJson,
            updatedAt: now,
          })
          if (!merged) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '目标草稿组已变化，请重新读取后重试',
              409,
            )
          }
          for (const entry of added) restoredDraftIds.push(entry.draftId)
          if (slotKey !== null) {
            openBySlot.set(slotKey, { ...occupying, agent_draft_json: mergedJson })
          }
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${occupying.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        } else {
          // discarded 为终态，按不可变状态机新建同槽位 draft 组承接恢复草稿
          const newGroupId = uuidv7()
          const restoredJson = JSON.stringify(toRestore)
          const createdSeq = this.#ctx.repository.nextGroupCreatedSeq(input.context, changeset.changeset_id)
          this.#ctx.repository.insertDraftGroup(input.context, {
            changesetId: changeset.changeset_id,
            groupId: newGroupId,
            groupKind: group.group_kind,
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
            stepNo: group.step_no,
            createdSeq,
            payloadJson: '{}',
            lockedFieldPathsJson: group.locked_field_paths_json,
            agentDraftJson: restoredJson,
            now,
          })
          for (const entry of toRestore) restoredDraftIds.push(entry.draftId)
          if (slotKey !== null) {
            openBySlot.set(slotKey, {
              ...group,
              group_id: newGroupId,
              created_seq: createdSeq,
              status: 'draft',
              payload_json: '{}',
              agent_draft_json: restoredJson,
              dismissed_drafts: undefined,
            })
          }
          effects.push({
            kind: 'created',
            reference: `ClinicalChangesetGroup/${newGroupId}`,
            versionId: String(changeset.rev + 1),
          })
        }
      }

      if (requestedIds.some(id => !matchedDraftIds.has(id))) {
        throw new ClinicalProposalError('CHANGESET_DRAFT_NOT_FOUND', '未找到待恢复的已丢弃草稿，请核对组与草稿编号', 404)
      }
      if (matchedDraftIds.size > 0) {
        const bumped = this.#ctx.repository.incrementChangesetRevOptimistic(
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

      const changesetView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          restoredDraftIds,
        },
        effects,
      }
    })
  }

  // ── Internal Helpers ───────────────────────────────────────────────────────

}
