import { planSourceSchema } from '@clinmesh/contracts/care-plan'
import {
CLINICAL_PROPOSAL_ERROR_CODES,
changesetSignGroupErrorSchema,
clinicalChangesetSignPreviewResultSchema,
clinicalChangesetViewSchema,
personalItemsResponseSchema,
readClinicalChangesetQuerySchema,
readClinicalChangesetResponseSchema,
type ChangesetAgentDraftEntry,
type ChangesetSignGroupOutcome,
type ClinicalChangesetGroupView,
type ClinicalChangesetSubjectKind,
type ClinicalChangesetView,
type PersonalItemsResponse,
type ReadClinicalChangesetQuery,
type ReadClinicalChangesetResponse
} from '@clinmesh/contracts/clinical-proposal'
import { z } from 'zod'
import {
ExpectedVersionConflictError,
resolveActorKind,
type ActorContext,
type RecoveredCommandReceipt,
type RepositoryContext
} from '../../../kernel/index.ts'
import {
assertEnabledSubjectKind,
computeGroupPayloadSha256,
computePreviewPayloadDigest,
hasAdoptedGroupContent
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import {
parseGroupPayloadJson,
parseLockedFieldPathsJson,
type ClinicalChangesetGroupRow,
type ClinicalChangesetRow,
type ClinicalDirectiveReceiptRow
} from '../infra/clinical-proposal-repository.ts'
import { collectPersonalItems } from '../ports.ts'

import {
ClinicalProposalContext,
addressableDrafts,
parseResourceReference,
type ResolvedSubject
} from './service-context.ts'
import { extractCommittedPrescriptionMeta } from './prescription-changeset-split.ts'

export class ChangesetProjectionService {
  readonly #ctx: ClinicalProposalContext

  constructor(ctx: ClinicalProposalContext) {
    this.#ctx = ctx
  }

  readSessionReference(scope: RepositoryContext, query: { changesetId: string } | { subjectKind: ClinicalChangesetSubjectKind; subjectId: string }) {
    return this.#ctx.repository.findSessionReference(scope, query)
  }

  // 诊疗建议内部取值，由临床提示请求统一审计，无需构造签批预览和回执。
  readDraftChiefComplaint(context: ActorContext, caseId: string): string | undefined {
    this.#ctx.resolveAndAuthorizeSubject(context, 'outpatient', caseId, 'read')
    const note = this.#ctx.repository.findOpenDraftGroups(context, 'outpatient', caseId)
      .find(group => group.groupKind === 'clinical-note' && group.status === 'draft')
    if (!note) return undefined
    const complaint = parseGroupPayloadJson(note.payloadJson).chiefComplaint
    return typeof complaint === 'string' ? complaint.trim() : undefined
  }

  listOpenDraftGroups(scope: RepositoryContext, subjectKind: ClinicalChangesetSubjectKind, subjectId: string) {
    return this.#ctx.repository.findOpenDraftGroups(scope, subjectKind, subjectId)
      .filter((group) => {
        if (group.status !== 'draft') return true
        try {
          return hasAdoptedGroupContent(group.groupKind, JSON.parse(group.payloadJson))
        } catch {
          return false
        }
      })
      .map(({ groupKind, investigationKind, status }) => ({ groupKind, investigationKind, status }))
  }

  personalItems(context: ActorContext, key?: string) {
    const lookup = this.#ctx.optional.outpatientScopeLookup
    const items: PersonalItemsResponse['items'] = collectPersonalItems(context, this.#ctx.itemSources).filter(item => !key || key === item.key)
    const role = context.practitionerRoleId
    if (lookup && role && context.roleCode === 'outpatient-doctor' && resolveActorKind(context) === 'human') {
      const cases = lookup.listResponsibleCaseIds(context, role)
      for (const { patientId, ...source } of this.#ctx.repository.pendingOutpatientReturns(context, cases)) {
        if (!lookup.isActiveResponsibleCase(context, source.subjectId)) continue
        const access = this.#ctx.accessJudgment.evaluateSubjectAccess(context, { subjectKind: 'outpatient', subjectId: source.subjectId, patientId })
        if (!access.canWrite || !access.canRead) continue
        const itemKey = computeGroupPayloadSha256({ workspace: context.workspaceId, epoch: context.epoch, role, ...source })
        if (!key || key === itemKey) items.push({ key: itemKey, kind: 'downstream-return', patientName: lookup.patientDisplayName(context, patientId),
          target: { ...source, section: source.investigationKind ? 'laboratory' : 'prescription' } })
      }
    }
    if (key && !items.length) throw new ClinicalProposalError(CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND, '事项已失效', 404)
    this.#ctx.commands.auditRead(context, 'personal-item.list', { key }, 'success')
    return personalItemsResponseSchema.parse({ items })
  }

  readChangeset(
    context: ActorContext,
    rawQuery: ReadClinicalChangesetQuery,
  ): ReadClinicalChangesetResponse {
    try {
      const query = readClinicalChangesetQuerySchema.parse(rawQuery)
      if (this.#ctx.planActions && (query.subjectKind === 'patient' || query.subjectKind === 'care-plan')) {
        const row = this.#ctx.repository.findOpenChangesetBySubject(context, query.subjectKind, query.subjectId)
        if (query.subjectKind === 'patient') this.#ctx.planActions.authorize(context, planSourceSchema.parse(query), query.subjectId)
        else {
          if (!row) throw new ClinicalProposalError('ROLE_NOT_ALLOWED', '无计划访问权限', 403)
          this.#ctx.accessJudgment.assertSubjectRead(context, { ...query, patientId: row.patient_id })
        }
        const changeset = row ? this.loadChangesetViewOrThrow(context, query.subjectKind, query.subjectId) : null
        if (changeset && !this.canRestorePreview(context, {
          subjectKind: query.subjectKind,
          subjectId: query.subjectId,
          patientId: changeset.patientId,
        }, changeset)) {
          changeset.lastPreview = null
        }
        this.#ctx.commands.auditRead(context, 'clinical-changeset.read', query, 'success')
        return { ...query, changeset }
      }
      const subjectKind = assertEnabledSubjectKind(query.subjectKind)
      const subject = this.#ctx.resolveAndAuthorizeSubject(context, subjectKind, query.subjectId, 'read')

      const row = this.#ctx.repository.findLatestChangesetBySubject(context, subject.subjectKind, subject.subjectId)
      if (row === undefined) {
        const emptyResponse = readClinicalChangesetResponseSchema.parse({
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          changeset: null,
        })
        this.#ctx.commands.auditRead(
          context,
          'clinical-changeset.read',
          { subjectKind: subject.subjectKind, subjectId: subject.subjectId },
          'success',
        )
        return emptyResponse
      }
      const groups = this.#ctx.repository.listGroupsByChangeset(context, row.changeset_id)
      const directives = this.#ctx.repository.listDirectiveReceiptsByChangeset(context, row.changeset_id)
      const now = this.#ctx.currentTime(context)
      const view = this.buildChangesetView(context, row, groups, directives, (drafts) => (
        this.evaluateDraftsStale(context, subject, drafts, now).drafts
      ))
      if (!this.canRestorePreview(context, subject, view)) view.lastPreview = null
      const response = readClinicalChangesetResponseSchema.parse({
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        changeset: view,
      })
      this.#ctx.commands.auditRead(
        context,
        'clinical-changeset.read',
        { subjectKind: subject.subjectKind, subjectId: subject.subjectId },
        'success',
      )
      return response
    } catch (error) {
      try {
        this.#ctx.commands.auditRead(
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


  evaluateDraftsStale(
    context: ActorContext,
    subject: ResolvedSubject,
    drafts: readonly ChangesetAgentDraftEntry[],
    now: string,
  ): { readonly drafts: ChangesetAgentDraftEntry[]; readonly changed: boolean } {
    let changed = false
    const evaluated = drafts.map(entry => {
      if (entry.stale) return entry
      // 口述查体句段被改标为非医生时，据此起草的查体同样过期。
      if (entry.ambientSource?.examLane && subject.subjectKind === 'outpatient') {
        const reference = `AmbientScribeSegment/${entry.ambientSource.sessionId}.${entry.ambientSource.seq}`
        const version = this.#ctx.draftSourceVersion?.(context, subject.subjectId, reference)
        if (version !== undefined && version !== '1') {
          changed = true
          return { ...entry, stale: true, staleReason: `referenced-resource-updated:${reference}`, staleDetectedAt: now }
        }
      }
      for (const ref of entry.sourceReferences) {
        const parsedRef = parseResourceReference(ref.reference)
        if (parsedRef === undefined) continue
        if (subject.subjectKind === 'outpatient'
          && (parsedRef.resourceType === 'VisitFact' || parsedRef.resourceType === 'AmbientScribeSegment')) {
          if (this.#ctx.draftSourceVersion?.(context, subject.subjectId, ref.reference) === ref.versionId) continue
          changed = true
          return { ...entry, stale: true, staleReason: `referenced-resource-updated:${ref.reference}`, staleDetectedAt: now }
        }
        const resource = this.#ctx.tryReadFhirResource(context, parsedRef.resourceType, parsedRef.id)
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


  loadChangesetViewOrThrow(
    context: ActorContext,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ): ClinicalChangesetView {
    const row = this.#ctx.repository.findOpenChangesetBySubject(context, subjectKind, subjectId)
    if (row === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        '待签批变更不存在或已关闭',
        404,
      )
    }
    const groups = this.#ctx.repository.listGroupsByChangeset(context, row.changeset_id)
    const directives = this.#ctx.repository.listDirectiveReceiptsByChangeset(context, row.changeset_id)
    return this.buildChangesetView(context, row, groups, directives, drafts => [...drafts])
  }


  canRestorePlanPreview(
    context: ActorContext,
    preview: NonNullable<ClinicalChangesetView['lastPreview']>,
  ): boolean {
    if (!this.#ctx.planActions || (preview.subjectKind !== 'outpatient' && preview.subjectKind !== 'patient')) return false
    try {
      this.#ctx.plans(context).preview({
        subjectKind: preview.subjectKind,
        subjectId: preview.subjectId,
        expectedRev: preview.rev,
        selectedGroupIds: preview.selectedGroupIds,
        expectedVersions: preview.expectedVersions,
      }, false)
      return true
    } catch (error) {
      if (
        error instanceof ClinicalProposalError
        || error instanceof ExpectedVersionConflictError
        || (typeof error === 'object' && error !== null && 'status' in error
          && typeof error.status === 'number' && error.status >= 400 && error.status < 500)
      ) {
        return false
      }
      throw error
    }
  }

  canRestorePreview(
    context: ActorContext,
    subject: { readonly subjectKind: ClinicalChangesetSubjectKind; readonly subjectId: string; readonly patientId: string },
    view: ClinicalChangesetView,
  ): boolean {
    const preview = view.lastPreview
    if (!preview || view.status === 'closed' || view.patientId !== subject.patientId
      || preview.subjectKind !== subject.subjectKind || preview.subjectId !== subject.subjectId
      || preview.changesetId !== view.changesetId || preview.rev !== view.rev
      || view.lastPreviewRev !== view.rev || view.lastPreviewAt !== preview.checkedAt
      || preview.groups.length !== preview.selectedGroupIds.length) return false

    const groups = new Map(view.groups.map(group => [group.groupId, group]))
    for (const [index, result] of preview.groups.entries()) {
      const group = groups.get(result.groupId)
      if (!group || group.status !== 'draft' || group.reportSummary?.status === 'stale' || result.groupId !== preview.selectedGroupIds[index]
        || group.groupKind !== result.groupKind || group.orderAction !== result.orderAction
        || group.investigationKind !== result.investigationKind
        || computeGroupPayloadSha256(group.payload) !== result.payloadSha256) return false
    }
    if (preview.groups.some(group => group.groupKind === 'longitudinal-action')) {
      return this.canRestorePlanPreview(context, preview)
    }
    if (subject.subjectKind !== 'outpatient' && subject.subjectKind !== 'inpatient') return false
    if (computePreviewPayloadDigest(view.rev, preview.groups, preview) !== preview.payloadDigest) return false
    try {
      this.#ctx.assertExpectedVersionsCurrent(context, {
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        patientId: subject.patientId,
      }, preview.expectedVersions)
      return true
    } catch (error) {
      if (error instanceof ExpectedVersionConflictError) return false
      throw error
    }
  }

  buildChangesetView(
    context: ActorContext,
    row: ClinicalChangesetRow,
    groupRows: readonly ClinicalChangesetGroupRow[],
    directiveRows: readonly ClinicalDirectiveReceiptRow[],
    transformDrafts: (drafts: readonly ChangesetAgentDraftEntry[]) => ChangesetAgentDraftEntry[],
  ): ClinicalChangesetView {
    const directiveByGroupId = new Map<string, ClinicalDirectiveReceiptRow>(
      directiveRows.map(directive => [directive.group_id, directive]),
    )
    const groups: ClinicalChangesetGroupView[] = groupRows.map(group => {
      const parsedError = group.error_json === null
        ? null
        : changesetSignGroupErrorSchema.parse(JSON.parse(group.error_json))
      const directiveRow = directiveByGroupId.get(group.group_id)
      const directiveReceipt = directiveRow === undefined
        ? null
        : this.#ctx.toDirectiveReceiptView(directiveRow, group.investigation_kind)
      const prescriptionMeta = extractCommittedPrescriptionMeta(group)
      return {
        groupId: group.group_id,
        groupKind: group.group_kind,
        investigationKind: group.investigation_kind,
        orderAction: group.order_action,
        stepNo: group.step_no,
        createdSeq: group.created_seq,
        status: group.status,
        payload: parseGroupPayloadJson(group.payload_json),
        lockedFieldPaths: parseLockedFieldPathsJson(group.locked_field_paths_json),
        agentDrafts: transformDrafts(addressableDrafts(group)),
        ...(prescriptionMeta ? { prescriptionMeta } : {}),
        ...(group.report_summary && { reportSummary: group.status === 'draft' && this.#ctx.reportSummaryStale(context, row.subject_id, group)
          ? { ...group.report_summary, status: 'stale' as const } : group.report_summary }),
        ...(group.field_origins && Object.keys(group.field_origins).length > 0 ? { fieldOrigins: group.field_origins } : {}),
        ...(group.dismissed_drafts && group.dismissed_drafts.length > 0 ? { dismissedAgentDrafts: group.dismissed_drafts } : {}),
        executionBinding: group.execution_binding,
        executionIdempotencyKey: group.execution_idempotency_key,
        attemptActorId: group.attempt_actor_id,
        attemptPractitionerRoleId: group.attempt_practitioner_role_id,
        leaseVersion: group.lease_version,
        reconciliationState: group.reconciliation_state,
        supersededByGroupId: group.superseded_by_group_id,
        directiveReceipt,
        error: parsedError,
        downstreamStatus: group.downstream_status,
        downstreamSource: group.downstream_source,
        downstreamReason: group.downstream_reason,
        ...(group.return_source ? { returnSource: group.return_source } : {}),
        ...(group.return_history.length ? { returnHistory: group.return_history } : {}),
        downstreamStatusSeq: group.downstream_status_seq,
        downstreamUpdatedAt: group.downstream_updated_at,
        returnResolvedByGroupId: group.return_resolved_by_group_id,
        returnResolvedAt: group.return_resolved_at,
        returnResolution: group.return_resolution,
        createdAt: group.created_at,
        updatedAt: group.updated_at,
      }
    })
    const lastPreview = row.last_preview_json === null
      ? null
      : clinicalChangesetSignPreviewResultSchema.parse(JSON.parse(row.last_preview_json))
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
      lastPreview,
      openedByActorId: row.opened_by_actor_id,
      closedReason: row.closed_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
      groups,
    })
  }

  // ── Operation 6: clinical-changeset.sign.preview ──────────────────────


  toSignGroupOutcome(row: ClinicalChangesetGroupRow): ChangesetSignGroupOutcome {
    const parsedReceipt = row.receipt_json === null
      ? null
      : z.record(z.string(), z.unknown()).parse(JSON.parse(row.receipt_json))
    const parsedError = row.error_json === null
      ? null
      : changesetSignGroupErrorSchema.parse(JSON.parse(row.error_json))
    const directiveRow = row.execution_binding === 'structured-directive'
      ? this.#ctx.repository.findDirectiveReceiptByGroup(
          { workspaceId: row.workspace_id, epoch: row.epoch },
          row.changeset_id,
          row.group_id,
        )
      : undefined
    const directiveReceipt = directiveRow === undefined
      ? null
      : this.#ctx.toDirectiveReceiptView(directiveRow, row.investigation_kind)
    return {
      groupId: row.group_id,
      groupKind: row.group_kind,
      investigationKind: row.investigation_kind,
      orderAction: row.order_action,
      stepNo: row.step_no,
      status: row.status,
      executionBinding: row.execution_binding,
      catalogOperationId: row.catalog_operation_id,
      commandOperation: row.command_operation,
      executionIdempotencyKey: row.execution_idempotency_key,
      frozenPayloadSha256: row.frozen_payload_sha256,
      leaseVersion: row.lease_version,
      reconciliationState: row.reconciliation_state,
      directiveReceipt,
      receipt: parsedReceipt,
      error: parsedError,
    }
  }

  buildRecoveredReceiptPayload(
    group: ClinicalChangesetGroupRow,
    recovered: RecoveredCommandReceipt,
  ): Record<string, unknown> {
    return {
      catalogOperationId: group.catalog_operation_id,
      commandOperation: group.command_operation ?? recovered.operation,
      idempotencyKey: group.execution_idempotency_key ?? recovered.idempotencyKey,
      recoveredFromCommandReceipt: true,
      recoveredAt: recovered.updatedAt,
      response: recovered.response,
    }
  }

}
