import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { planDraftSchema, planSourceSchema, type PlanDraft, type PlanSource } from '@clinmesh/contracts/care-plan'
import { canonicalJsonStringify, CHANGESET_PREVIEW_DEGRADED_MESSAGE, clinicalChangesetSignPreviewResultSchema, type ChangesetAgentDraftEntry, type ClinicalChangesetSignPreviewResult,
  type PreviewClinicalChangesetSignInput, type SignClinicalChangesetInput } from '@clinmesh/contracts/clinical-proposal'
import { resolveActorKind, type ActorContext, type ClinMeshDatabase } from '../../../kernel/index.ts'
import type { PlanActions } from '../../longitudinal-care/ports.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import { computePreviewPayloadDigest } from '../domain/changeset-rules.ts'
import { parseAgentDraftsJson, type ClinicalProposalRepository } from './clinical-proposal-repository.ts'

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJsonStringify(value)).digest('hex')
}

function stale(): never {
  throw new ClinicalProposalError('CHANGESET_PREVIEW_STALE', '计划或签批岗位已变化，请重新预演', 409)
}

export function parsePlanDraft(value: unknown) {
  const result = planDraftSchema.safeParse(value)
  if (!result.success) throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', '请核对方案、个体目标及重复决定', 422)
  return result.data
}

export function planChangesets(database: ClinMeshDatabase, repository: ClinicalProposalRepository, actions: PlanActions,
  actor: ActorContext, clock: () => string) {
  const db = database.driver
  const scope = [actor.workspaceId, actor.epoch]
  const human = () => {
    if (resolveActorKind(actor) !== 'human' || actor.roleCode !== 'outpatient-doctor' || !actor.practitionerRoleId) {
      throw new ClinicalProposalError('ROLE_NOT_ALLOWED', '须责任医生本人操作', 403)
    }
  }
  function open(source: PlanSource | { subjectKind: 'care-plan'; subjectId: string }, patientId: string, now: string) {
    const id = randomUUID()
    db.prepare(`INSERT INTO clinical_changeset(workspace_id,epoch,changeset_id,patient_id,subject_kind,subject_id,
      status,opened_by_actor_id,created_at,updated_at) VALUES (?,?,?,?,?,?,'open',?,?,?)`)
      .run(...scope, id, patientId, source.subjectKind, source.subjectId, actor.actorId, now, now)
    return id
  }
  function edit(source: PlanSource, expectedRev: number, draft: PlanDraft, groupId?: string, proposal?: Omit<ChangesetAgentDraftEntry, 'kind'>) {
    actions.validate(actor, source, draft)
    const row = repository.findOpenChangesetBySubject(actor, source.subjectKind, source.subjectId)
    if ((row?.rev ?? 0) !== expectedRev || row && (row.status !== 'open' || row.patient_id !== draft.patientId)) {
      throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '变更版本已变化', 409)
    }
    const now = clock()
    const changesetId = row?.changeset_id ?? open(source, draft.patientId, now)
    const existing = repository.listGroupsByChangeset(actor, changesetId).find(group => group.group_kind === 'longitudinal-action' && group.status !== 'discarded')
    if (existing && existing.status !== 'draft') throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '此变更已签批随访动作', 409)
    if (existing && proposal && parseAgentDraftsJson(existing.agent_draft_json).length || groupId && existing?.group_id !== groupId) throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '动作组已变化', 409)
    const id = existing?.group_id ?? randomUUID()
    const locked = !proposal || !!existing || repository.listDiscardedSlotLockPaths(actor, changesetId, 'longitudinal-action', null).includes(proposal.fieldPath)
    const lockedFieldPathsJson = JSON.stringify(locked ? ['longitudinal.actions'] : [])
    const agentDraftJson = JSON.stringify(proposal ? [{ ...proposal, kind: locked ? 'suggestion' : 'fill' }] : [])
    const payloadJson = proposal ? existing?.payload_json ?? '{}' : JSON.stringify(draft)
    if (existing) {
      repository.updateDraftGroup(actor, { changesetId, groupId: id, payloadJson, agentDraftJson, lockedFieldPathsJson, updatedAt: now })
    } else {
      db.prepare(`INSERT INTO clinical_changeset_group(workspace_id,epoch,changeset_id,group_id,group_kind,step_no,created_seq,
        payload_json,agent_draft_json,locked_field_paths_json,created_at,updated_at) VALUES (?,?,?,?,'longitudinal-action',7,?,?,?,?,?,?)`)
        .run(...scope, changesetId, id, expectedRev + 1, payloadJson, agentDraftJson, lockedFieldPathsJson, now, now)
    }
    if (row) advance(changesetId, now)
    return id
  }
  function advance(id: string, now: string) {
    db.prepare(`UPDATE clinical_changeset SET rev=rev+1,last_preview_json=NULL,last_preview_rev=NULL,last_preview_at=NULL,updated_at=?
      WHERE workspace_id=? AND epoch=? AND changeset_id=?`).run(now, ...scope, id)
  }
  function authorizeSource(source: PlanSource) {
    human()
    const row = repository.findLatestChangesetBySubject(actor, source.subjectKind, source.subjectId)
    if (!row) stale()
    actions.authorize(actor, source, row.patient_id)
  }
  function discard(source: PlanSource, expectedRev: number, groupId: string) {
    const row = repository.findOpenChangesetBySubject(actor, source.subjectKind, source.subjectId)
    if (!row || row.status !== 'open' || row.rev !== expectedRev
      || repository.findGroupById(actor, row.changeset_id, groupId)?.group_kind !== 'longitudinal-action') stale()
    const now = clock()
    if (!repository.discardDraftGroup(actor, { changesetId: row.changeset_id, groupId,
      lockedFieldPathsJson: JSON.stringify(['longitudinal.actions']), updatedAt: now })) stale()
    advance(row.changeset_id, now)
  }
  function selected(input: PreviewClinicalChangesetSignInput) {
    if (input.subjectKind !== 'outpatient' && input.subjectKind !== 'patient') return false
    const row = repository.findLatestChangesetBySubject(actor, input.subjectKind, input.subjectId)
    return !!row && input.selectedGroupIds.some(id => repository.findGroupById(actor, row.changeset_id, id)?.group_kind === 'longitudinal-action')
  }
  function bindPreview(result: Omit<ClinicalChangesetSignPreviewResult, 'payloadDigest'>, degraded: boolean) {
    const preview = degraded ? { ...result, degraded, degradedMessage: CHANGESET_PREVIEW_DEGRADED_MESSAGE,
      groups: result.groups.map(group => ({ ...group, status: 'degraded' as const })) } : result
    const payloadDigest = digest([actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId,
      computePreviewPayloadDigest(preview.rev, preview.groups, preview)])
    return clinicalChangesetSignPreviewResultSchema.parse({ ...preview, payloadDigest })
  }
  function preview(input: PreviewClinicalChangesetSignInput, publish = true) {
    human()
    const { subjectKind, subjectId, expectedRev, selectedGroupIds } = input
    const source = planSourceSchema.parse({ subjectKind, subjectId })
    const row = repository.findOpenChangesetBySubject(actor, subjectKind, subjectId)
    if (!row || row.status !== 'open' || row.rev !== expectedRev || selectedGroupIds.length !== 1) stale()
    const changesetId = row.changeset_id
    const groupId = selectedGroupIds[0]!
    const group = repository.findGroupById(actor, changesetId, groupId)
    if (!group || group.group_kind !== 'longitudinal-action' || group.status !== 'draft') stale()
    actions.authorize(actor, source, row.patient_id)
    if (parseAgentDraftsJson(group.agent_draft_json).length) stale()
    const draft = planDraftSchema.parse(JSON.parse(group.payload_json))
    if (row.patient_id !== draft.patientId) stale()
    const expectedVersions = actions.validate(actor, source, draft)
    if (input.expectedVersions && !isDeepStrictEqual(input.expectedVersions, expectedVersions)) stale()
    const payloadSha256 = digest(draft)
    const persisted = !publish && row.last_preview_json ? clinicalChangesetSignPreviewResultSchema.parse(JSON.parse(row.last_preview_json)) : undefined
    const checkedAt = clock()
    const preview = bindPreview({ changesetId, ...source, rev: expectedRev, selectedGroupIds,
      expectedVersions, canSign: true, degraded: false, degradedMessage: null, requiresSummaryConfirmation: true,
      unadoptedAgentDraftCount: repository.listGroupsByChangeset(actor, changesetId).filter(item => item.status === 'draft')
        .reduce((count, item) => count + parseAgentDraftsJson(item.agent_draft_json).length, 0), checkedAt, groups: [{ groupId, groupKind: 'longitudinal-action', investigationKind: null,
        orderAction: null, stepNo: 7, executionBinding: 'internal-command', catalogOperationId: 'longitudinal.action.apply',
        commandOperation: 'longitudinal.action.apply', payloadSha256, status: 'ready', issues: [], unadoptedAgentDraftCount: 0 }] }, persisted?.degraded ?? false)
    if (publish) db.prepare(`UPDATE clinical_changeset SET last_preview_json=?,last_preview_rev=rev,last_preview_at=?
      WHERE workspace_id=? AND epoch=? AND changeset_id=?`).run(JSON.stringify(preview), checkedAt, ...scope, changesetId)
    else if (persisted?.payloadDigest !== preview.payloadDigest) stale()
    return { source, draft, preview, groupId, changesetId, payloadSha256 }
  }
  function sign(input: SignClinicalChangesetInput, key: string) {
    const { source, draft, preview: current, groupId, changesetId, payloadSha256 } = preview(input, false)
    if (current.payloadDigest !== input.previewDigest || input.clinicalOverride || input.groupOverrides?.length) stale()
    const now = current.checkedAt
    const runId = randomUUID()
    const { planIds, effects } = actions.apply(actor, source, draft)
    for (const subjectId of planIds) open({ subjectKind: 'care-plan', subjectId }, draft.patientId, now)
    const result = db.prepare(`UPDATE clinical_changeset_group SET status='committed',run_id=?,saga_definition_version='1',
      execution_binding='internal-command',catalog_operation_id='longitudinal.action.apply',command_operation='longitudinal.action.apply',
      execution_idempotency_key=?,frozen_payload_sha256=?,approved_by_actor_id=?,approved_by_practitioner_role_id=?,approved_at=?,
      attempt_actor_id=?,attempt_practitioner_role_id=?,frozen_acting_context_json=?,frozen_expected_versions_json=?,receipt_json=?,updated_at=?
      WHERE workspace_id=? AND epoch=? AND changeset_id=? AND group_id=? AND status='draft'`)
      .run(runId, key, payloadSha256, actor.actorId, actor.practitionerRoleId, now, actor.actorId, actor.practitionerRoleId,
        JSON.stringify({ actorId: actor.actorId, practitionerRoleId: actor.practitionerRoleId }), JSON.stringify(current.expectedVersions),
        JSON.stringify({ planIds }), now, ...scope, changesetId, groupId)
    if (result.changes !== 1) stale()
    advance(changesetId, now)
    return { runId, effects, group: repository.findGroupById(actor, changesetId, groupId)! }
  }
  return { human, authorizeSource, discard, authorize: (source: PlanSource, patientId: string) => actions.authorize(actor, source, patientId), selected, preview, bindPreview, edit, sign }
}
