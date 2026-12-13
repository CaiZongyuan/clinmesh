import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  careWorkItemSchema,
  workItemClaimBodySchema,
  workItemEscalateBodySchema,
  workItemListInput,
  workItemListOutput,
  workItemMutationDataSchema,
  workItemOutreachListOutput,
  workItemPatientReplyInputSchema,
  workItemReadOutput,
  workItemRecordContactBodySchema,
  workItemResolveBodySchema,
  workItemTriageResultSchema,
  type CareWorkItem,
  type CareWorkItemStatus,
  type CareWorkItemTier,
  type WorkItemListInput,
  type WorkItemPatientReplyInput,
  type WorkItemTriageResult,
} from '@clinmesh/contracts/care-work-item'
import type { ClinicalFactCategory } from '@clinmesh/contracts/clinical-fact-ledger'
import type { FollowUpCollectionItem } from '@clinmesh/contracts/disease-pack-declarations'
import {
  PATIENT_CHANNEL_PORT as OUTBOUND_NOTIFICATION_PORT,
  resolveActorKind,
  type ActorContext,
  type ModuleRegistrationContext,
} from '../../../kernel/index.ts'
import { CLINICAL_REPORTED_FACTS_PORT } from '../../clinical-evidence/ports.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_SERVICE_PORT,
  IDENTITY_PORT,
  IdentityError,
  PATIENT_CHANNEL_PORT,
} from '../../identity/ports.ts'
import {
  WorkItemError,
  buildDeterministicFollowupCard,
  computeReplyDeadlineIso,
  endOfHospitalDayIso,
  evaluateFollowUpAbnormalityRules,
  isTerminalWorkItemStatus,
  isWithinQuietHoursAllowedWindow,
} from '../domain/work-item-rules.ts'
import { outreachStore } from './outreach-store.ts'
import { workItemStore, type DueFollowupCandidatePayload } from './work-item-store.ts'

const VITAL_CONCEPT_CODES = new Set(['8480-6', '8462-4', '8867-4', '29463-7', '8310-5', '9279-1', '2708-6'])

function mapCollectionItemToFactCategory(item: FollowUpCollectionItem): ClinicalFactCategory {
  if (item.kind === 'symptom-question') return 'bedside-questionnaire'
  if (item.kind === 'medication-adherence') return 'medication'
  if (item.unit === 'mmHg' || VITAL_CONCEPT_CODES.has(item.conceptCode)) return 'vital-sign'
  return 'laboratory'
}

export function createWorkItemService(context: ModuleRegistrationContext) {
  const { database, workspaces, commands, businessClock } = context.unitOfWork!
  const fhir = context.unitOfWork!.fhir.forModule('longitudinal-care')
  const identity = context.ports.resolve(IDENTITY_PORT)
  const access = context.ports.resolve(ACCESS_JUDGMENT_PORT)
  const team = context.ports.resolve(CARE_TEAM_SERVICE_PORT)
  const getChannel = () => context.ports.tryResolve(PATIENT_CHANNEL_PORT)
  const store = workItemStore(database, fhir, access, getChannel)
  const outreach = outreachStore(database)

  function assertReadRole(actor: ActorContext) {
    if (!['outpatient-doctor', 'followup-nurse'].includes(actor.roleCode)) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '仅随访护士与门诊医生可读取随访工作项')
    }
  }

  function assertHumanDispositionActor(actor: ActorContext): { practitionerRoleId: string; organizationId: string } {
    if (resolveActorKind(actor) !== 'human') {
      throw new IdentityError('OPERATION_IDENTITY_NOT_ALLOWED', '随访处置仅限有权人类本人执行')
    }
    if (!['followup-nurse', 'outpatient-doctor'].includes(actor.roleCode) || !actor.practitionerRoleId || !actor.organizationId) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前岗位无权处置随访工作项')
    }
    return { practitionerRoleId: actor.practitionerRoleId, organizationId: actor.organizationId }
  }

  function requireAccessibleItem(actor: ActorContext, workItemId: string, mode: 'read' | 'claim' | 'write'): CareWorkItem {
    workspaces.assertCurrent(actor, actor.scenarioRunId)
    const item = store.get(actor, workItemId)
    if (!item) throw new IdentityError('ROLE_NOT_ALLOWED', '无权访问该随访工作项')
    const subject = store.subjectFor(item)
    if (mode === 'read') {
      access.assertSubjectRead(actor, subject)
    } else if (mode === 'claim') {
      access.assertSubjectClaimOrWrite(actor, subject)
    } else {
      access.assertSubjectWrite(actor, subject)
    }
    return item
  }

  function list(actor: ActorContext, rawInput: WorkItemListInput) {
    const input = workItemListInput.parse(rawInput)
    try {
      workspaces.assertCurrent(actor, actor.scenarioRunId)
      assertReadRole(actor)
      const workItems = store.listForActor(actor, input)
      const output = workItemListOutput.parse({ workItems })
      commands.auditRead(actor, 'longitudinal.work-item.list', input, 'success')
      return output
    } catch (error) {
      commands.auditRead(actor, 'longitudinal.work-item.list', input, 'failed')
      throw error
    }
  }

  function read(actor: ActorContext, workItemId: string) {
    const input = { workItemId }
    try {
      assertReadRole(actor)
      const workItem = requireAccessibleItem(actor, workItemId, 'read')
      const output = workItemReadOutput.parse({ workItem })
      commands.auditRead(actor, 'longitudinal.work-item.read', input, 'success')
      return output
    } catch (error) {
      commands.auditRead(actor, 'longitudinal.work-item.read', input, 'failed')
      throw error
    }
  }

  function listOutreachAttempts(actor: ActorContext, workItemId: string) {
    const input = { workItemId }
    try {
      assertReadRole(actor)
      requireAccessibleItem(actor, workItemId, 'read')
      const attempts = outreach.listByWorkItem(actor, workItemId)
      const output = workItemOutreachListOutput.parse({ workItemId, attempts })
      commands.auditRead(actor, 'longitudinal.work-item.outreach.list', input, 'success')
      return output
    } catch (error) {
      commands.auditRead(actor, 'longitudinal.work-item.outreach.list', input, 'failed')
      throw error
    }
  }

  function generateDueWorkItem(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    payload: DueFollowupCandidatePayload,
    businessTimeIso: string,
  ): CareWorkItem | undefined {
    if (!workspaces.isEpochActive(scope.workspaceId, scope.epoch)) return undefined
    const scenarioRunId = scope.scenarioRunId ?? workspaces.getCurrentScenarioRunId(scope.workspaceId, scope.epoch)
    if (!scenarioRunId) return undefined
    const systemActor = identity.resolveSystemActor({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      scenarioRunId,
      actorId: 'system:followup',
      operation: 'longitudinal.work-item.generate',
      resource: 'care-work-item',
    })
    const receipt = commands.execute({
      context: systemActor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.generate',
      input: payload,
      expectedVersions: {},
      idempotencyKey: payload.stableKey,
      dataSchema: z.strictObject({ workItem: careWorkItemSchema.nullable() }),
    }, () => {
      if (!workspaces.isEpochActive(scope.workspaceId, scope.epoch)) {
        return { data: { workItem: null }, effects: [] }
      }
      const existing = store.findByStableKey(scope, payload.stableKey)
      if (existing) {
        return { data: { workItem: existing }, effects: [] }
      }
      const plan = store.readActivePlanSnapshot(scope, payload.planId, payload.planVersion)
      if (!plan) {
        return { data: { workItem: null }, effects: [] }
      }
      if (store.isPatientDeceasedOrClosed(scope, plan.patientId)) {
        return { data: { workItem: null }, effects: [] }
      }
      const timepoint = plan.protocol.candidateTimepoints.find(tp => tp.id === payload.timepointId)
      if (!timepoint) {
        return { data: { workItem: null }, effects: [] }
      }
      const card = buildDeterministicFollowupCard(plan, timepoint)
      const now = new Date(Date.parse(businessClock.now(systemActor))).toISOString()
      const dueMs = Date.parse(plan.effectiveAt) + timepoint.offsetDays * 86_400_000
      if (dueMs > Date.parse(businessTimeIso)) {
        return { data: { workItem: null }, effects: [] }
      }
      const workItemId = randomUUID()
      const created = store.insert(scope, {
        workItemId,
        patientId: plan.patientId,
        organizationId: plan.organizationId,
        carePlanId: plan.planId,
        carePlanVersion: plan.version,
        timepointId: timepoint.id,
        stableKey: payload.stableKey,
        kind: payload.kind,
        tier: 'routine',
        status: 'pending-contact',
        assignedRoleId: plan.nurseRoleId ?? plan.attendingRoleId,
        dueAt: new Date(dueMs).toISOString(),
        followupCardJson: JSON.stringify(card),
        now,
      })
      return {
        data: { workItem: created },
        effects: [{ kind: 'created' as const, reference: `CareWorkItem/${workItemId}`, versionId: '1' }],
      }
    })
    return receipt.data.workItem ?? undefined
  }

  function assertAutomaticOutreachEligible(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    workItemId: string,
  ): { readonly mode: 'manual-pending-contact' | 'external-port'; readonly canAutoDispatch: boolean; readonly workItem: CareWorkItem } {
    const check = () => {
      if (!workspaces.isEpochActive(scope.workspaceId, scope.epoch)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '当前 Epoch 已失效')
      }
      const workItem = store.get(scope, workItemId)
      if (!workItem) throw new WorkItemError('WORK_ITEM_NOT_FOUND', 404, '未找到随访工作项')
      if (isTerminalWorkItemStatus(workItem.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '随访工作项已终结，无法自动触达')
      }
      if (workItem.carePlanId !== null && workItem.carePlanVersion !== null) {
        const plan = store.readActivePlanSnapshot(scope, workItem.carePlanId, workItem.carePlanVersion)
        if (!plan) {
          throw new WorkItemError('WORKFLOW_CONFLICT', 409, '所属照护计划未生效或版本已变更')
        }
      }
      if (store.isPatientDeceasedOrClosed(scope, workItem.patientId)) {
        throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，禁止自动外发')
      }
      const channel = getChannel()
      if (channel) {
        try {
          channel.assertAutomaticOutbound({ workspaceId: scope.workspaceId, epoch: scope.epoch, patientId: workItem.patientId })
        } catch (error) {
          if (error instanceof IdentityError) {
            if (error.code === 'PATIENT_CHANNEL_OPTED_OUT') {
              throw new WorkItemError('PATIENT_CHANNEL_OPTED_OUT', 409, '患者已全渠道退订，禁止自动外发')
            }
            if (error.code === 'PATIENT_CHANNEL_DEATH_CLOSED') {
              throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，禁止自动外发')
            }
            if (error.code === 'PATIENT_CHANNEL_CONSENT_REQUIRED') {
              throw new WorkItemError('CARE_PLAN_CONSENT_REQUIRED', 409, '患者尚未同意自动随访，禁止自动外发')
            }
          }
          throw error
        }
      }
      const now = businessClock.now(scope)
      if (workItem.tier !== 'urgent-red-flag' && !isWithinQuietHoursAllowedWindow(now)) {
        throw new WorkItemError('WORK_ITEM_QUIET_HOURS', 409, '当前处于安静时段（仅允许 08:00–20:30 Asia/Shanghai 自动触达）')
      }
      const outbound = context.ports.tryResolve(OUTBOUND_NOTIFICATION_PORT)
      if (!outbound || outbound.provider === 'unconnected') {
        return { mode: 'manual-pending-contact' as const, canAutoDispatch: false, workItem }
      }
      return { mode: 'external-port' as const, canAutoDispatch: true, workItem }
    }
    return database.driver.inTransaction ? check() : commands.runInTransaction(check)
  }

  function claim(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemClaimBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemClaimBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'claim')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.claim',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        assertHumanDispositionActor(actor)
      },
    }, () => {
      const { practitionerRoleId } = assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'claim')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可认领')
      }
      if (current.claimedByRoleId !== null && current.claimedByRoleId !== practitionerRoleId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该工作项已由其他人员认领')
      }
      const subject = store.subjectFor(current)
      if (actor.roleCode === 'followup-nurse') {
        team.recordFollowupNurse(actor, {
          ...subject,
          organizationId: current.organizationId,
          practitionerRoleId,
          sourceKind: 'followup-claim',
          sourceReference: `CareWorkItem/${workItemId}`,
        })
      }
      const nextStatus: CareWorkItemStatus = current.status === 'pending-escalation' ? 'in-progress' : current.status
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const updated = store.updateClaim(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        claimedByRoleId: practitionerRoleId,
        status: nextStatus,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      return {
        data: { workItem: updated },
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
      }
    })
  }

  function recordContact(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemRecordContactBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemRecordContactBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'write')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.record-contact',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        assertHumanDispositionActor(actor)
      },
    }, () => {
      const { practitionerRoleId } = assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'write')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可继续登记联系')
      }
      if (store.isPatientDeceasedOrClosed(actor, current.patientId)) {
        throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，禁止继续外发交付')
      }
      const activeSessionId = getChannel()?.activeEntrySessionId({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        patientId: current.patientId,
        scopeKind: 'followup',
        scopeId: workItemId,
      })
      if (body.entryDelivered && getChannel() && !activeSessionId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '尚未签发有效随访入口或入口已过期/锁定，请先签发或换领随访入口后再登记交付')
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const contactRecord = {
        contactId: randomUUID(),
        recordedAt: now,
        recordedByRoleId: practitionerRoleId,
        recordedByActorId: actor.actorId,
        connected: body.connected,
        notified: body.notified,
        entryDelivered: body.entryDelivered,
        ...(body.deliveryChannel ? { deliveryChannel: body.deliveryChannel } : {}),
        ...(body.deliveryBasis ? { deliveryBasis: body.deliveryBasis } : {}),
        ...(body.phoneVerificationSummary ? { phoneVerificationSummary: body.phoneVerificationSummary } : {}),
        outcome: body.outcome,
      }
      const nextRecords = [...current.contactRecords, contactRecord]
      // 仅首次实际交付登记写入交付时间与回复截止，后续联系/重放绝不续期或覆盖。
      let deliveredAt = current.deliveredAt
      let deliveryChannel = current.deliveryChannel
      let deliveryBasis = current.deliveryBasis
      let deliveryRecordedByRoleId = current.deliveryRecordedByRoleId
      let replyDeadlineAt = current.replyDeadlineAt
      let nextStatus = current.status

      if (body.entryDelivered && current.deliveredAt === null) {
        deliveredAt = now
        deliveryChannel = body.deliveryChannel!
        deliveryBasis = body.deliveryBasis!
        deliveryRecordedByRoleId = practitionerRoleId
        replyDeadlineAt = computeReplyDeadlineIso(now, current.followupCard.windowAfterDays)
        if (current.status === 'pending-contact' || current.status === 'scheduled') {
          nextStatus = 'awaiting-patient'
        }
      }

      const updated = store.updateContact(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        status: nextStatus,
        contactRecordsJson: JSON.stringify(nextRecords),
        deliveredAt,
        deliveryChannel,
        deliveryBasis,
        deliveryRecordedByRoleId,
        replyDeadlineAt,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')

      const attemptChannel = body.deliveryChannel ?? 'manual-phone'
      const outreachKind = attemptChannel === 'manual-phone' ? 'phone-call' : 'message'
      const attemptStatus = !body.connected
        ? 'unreachable'
        : body.entryDelivered
          ? 'delivered'
          : body.outcome === 'phone-verified'
            ? 'replied'
            : 'sent'
      outreach.insert(actor, {
        attemptId: contactRecord.contactId,
        patientId: current.patientId,
        workItemId,
        closureId: null,
        outreachKind,
        channel: attemptChannel,
        triggerSource: 'manual-contact',
        status: attemptStatus,
        generatedAt: now,
        sentAt: body.notified || body.entryDelivered ? now : null,
        deliveredAt: body.entryDelivered ? now : null,
        readAt: null,
        repliedAt: !body.entryDelivered && body.outcome === 'phone-verified' ? now : null,
        cancelledAt: null,
        deliveryBasis: body.deliveryBasis ?? null,
        deliveryReceiptRef: body.entryDelivered ? `ContactRecord/${contactRecord.contactId}` : null,
        deliveredByRoleId: body.entryDelivered ? practitionerRoleId : null,
        recordedByRoleId: practitionerRoleId,
        recordedByActorId: actor.actorId,
        patientChannelSessionId: body.entryDelivered ? (activeSessionId ?? null) : null,
        callConnected: body.connected,
        callSummary: body.phoneVerificationSummary ?? null,
        qaPayloadJson: null,
        cancellationReason: null,
        now,
      })

      return {
        data: { workItem: updated },
        effects: [
          { kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) },
          { kind: 'created' as const, reference: `CareOutreachAttempt/${contactRecord.contactId}`, versionId: '1' },
        ],
      }
    })
  }

  function escalate(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemEscalateBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemEscalateBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'write')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.escalate',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        assertHumanDispositionActor(actor)
      },
    }, () => {
      assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'write')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可升级')
      }
      const plan = current.carePlanId !== null && current.carePlanVersion !== null
        ? store.readPlanRevisionSnapshot(actor, current.carePlanId, current.carePlanVersion)
        : undefined
      const targetRoleId = body.targetRoleId ?? plan?.attendingRoleId
      if (!targetRoleId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '无法确定升级目标责任医生岗位')
      }
      team.assertPlanRole(actor, targetRoleId, 'outpatient-doctor', current.organizationId)
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const nextTier: CareWorkItemTier = current.tier === 'routine' || current.tier === 'scheduled'
        ? 'same-day-manual'
        : current.tier
      const deadline = current.escalationDeadlineAt
        ?? (nextTier === 'urgent-red-flag'
          ? new Date(Date.parse(now) + 2 * 3600_000).toISOString()
          : endOfHospitalDayIso(now))
      const updated = store.updateEscalate(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        tier: nextTier,
        status: 'pending-escalation',
        escalatedToRoleId: targetRoleId,
        escalationReason: body.reason,
        escalationDeadlineAt: deadline,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      return {
        data: { workItem: updated },
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
      }
    })
  }

  function resolve(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemResolveBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemResolveBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'write')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.resolve',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        assertHumanDispositionActor(actor)
      },
    }, () => {
      const { practitionerRoleId } = assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'write')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该工作项已处于终态')
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      if (body.mode === 'auto-complete') {
        if (current.kind === 'in-person-followup') {
          throw new WorkItemError('WORK_ITEM_IN_PERSON_REQUIRED', 422, '面对面随访工作项禁止自动完成，须真实复诊核销或人工处置')
        }
        if (current.tier !== 'routine' || current.repliedAt === null) {
          throw new WorkItemError('WORKFLOW_CONFLICT', 409, '仅已回复的常规随访工作项允许自动完成')
        }
        const updated = store.updateResolve(actor, {
          workItemId,
          expectedRevision: body.expectedRevision,
          status: 'auto-completed',
          resolutionKind: null,
          resolutionNote: null,
          resolvedByRoleId: null,
          resolvedAt: null,
          now,
        })
        if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
        return {
          data: { workItem: updated },
          effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
        }
      }
      const updated = store.updateResolve(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        status: 'resolved',
        resolutionKind: body.resolutionKind!,
        resolutionNote: body.resolutionNote!,
        resolvedByRoleId: practitionerRoleId,
        resolvedAt: now,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      return {
        data: { workItem: updated },
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
      }
    })
  }

  function recordPatientReplyInTransaction(
    actor: ActorContext,
    rawInput: WorkItemPatientReplyInput,
  ): {
    readonly workItem: CareWorkItem
    readonly reportedFactIds: readonly string[]
    readonly triageResult: WorkItemTriageResult
  } {
    if (!database.driver.inTransaction) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '患者回复记录必须在命令事务内执行')
    }
    const input = workItemPatientReplyInputSchema.parse(rawInput)
    workspaces.assertCurrent(actor, actor.scenarioRunId)
    const current = store.get(actor, input.workItemId)
    if (!current) throw new WorkItemError('WORK_ITEM_NOT_FOUND', 404, '未找到随访工作项')
    if (isTerminalWorkItemStatus(current.status)) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可记录患者回复')
    }
    if (current.repliedAt !== null) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '本期随访回复已提交')
    }
    if (store.isPatientDeceasedOrClosed(actor, current.patientId)) {
      throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，拒绝写入随访回复')
    }
    const plan = current.carePlanId !== null && current.carePlanVersion !== null
      ? store.readPlanRevisionSnapshot(actor, current.carePlanId, current.carePlanVersion)
      : undefined
    if (!plan) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '无法核验随访工作项对应的照护计划方案')
    }
    const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
    const cardItemById = new Map(current.followupCard.collectionItems.map(item => [item.id, item]))
    const reportedFactsPort = context.ports.tryResolve(CLINICAL_REPORTED_FACTS_PORT)
    const subject = store.subjectFor(current)

    const enrichedItems = input.items.map((replyItem) => {
      const cardItem = cardItemById.get(replyItem.collectionItemId)
      if (!cardItem) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, `回复条目 ${replyItem.collectionItemId} 不属于本期随访卡`)
      }
      if (replyItem.conceptCode !== undefined && replyItem.conceptCode !== cardItem.conceptCode) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, `回复条目 ${replyItem.collectionItemId} 概念编码不匹配`)
      }
      let reportedFactId: string | undefined
      if (reportedFactsPort) {
        const normalizedValue = replyItem.presence === 'unknown' || replyItem.presence === 'not-asked'
          ? null
          : typeof replyItem.numericValue === 'number'
            ? (cardItem.unit ? { value: replyItem.numericValue, unit: cardItem.unit } : replyItem.numericValue)
            : replyItem.adherenceStatus !== undefined
              ? replyItem.adherenceStatus
              : replyItem.booleanValue !== undefined
                ? replyItem.booleanValue
                : replyItem.textValue !== undefined
                  ? replyItem.textValue
                  : replyItem.presence === 'present'
        const registered = reportedFactsPort.registerInCurrentTransaction(actor, {
          patientId: current.patientId,
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          sourceSystemId: 'clinmesh-followup-reply',
          category: mapCollectionItemToFactCategory(cardItem),
          itemCode: {
            code: cardItem.conceptCode,
            system: 'urn:clinmesh:followup-concept',
            display: cardItem.labelZh,
          },
          presence: replyItem.presence,
          value: {
            rawText: replyItem.rawAnswerText,
            normalizedValue,
          },
          institutionScope: 'local',
          sourceReference: input.sourceReference,
          sourceVersion: input.sourceVersion,
          sourceItemKey: cardItem.id,
          supersedesReportedFactId: null,
          effectiveAt: now,
        })
        reportedFactId = registered.reportedFactId
      }
      return {
        ...replyItem,
        conceptCode: cardItem.conceptCode,
        ...(cardItem.unit ? { unit: cardItem.unit } : {}),
        ...(reportedFactId ? { reportedFactId } : {}),
      }
    })

    const triageResult = evaluateFollowUpAbnormalityRules(plan.protocol, enrichedItems, now)
    let nextTier: CareWorkItemTier = current.tier
    let nextStatus: CareWorkItemStatus = current.status
    let escalatedAt = current.escalatedAt
    let escalatedToRoleId = current.escalatedToRoleId
    let escalationReason = current.escalationReason
    let escalationDeadlineAt = current.escalationDeadlineAt

    if (triageResult.severity === 'urgent-red-flag') {
      nextTier = 'urgent-red-flag'
      nextStatus = 'pending-escalation'
      escalatedAt = now
      escalatedToRoleId = plan.attendingRoleId
      escalationReason = triageResult.rationalesZh.join('；') || '命中方案紧急红旗规则'
      escalationDeadlineAt = new Date(Date.parse(now) + 2 * 3600_000).toISOString()
    } else if (triageResult.severity === 'same-day-manual') {
      if (nextTier === 'routine' || nextTier === 'scheduled') {
        nextTier = 'same-day-manual'
      }
      nextStatus = 'pending-escalation'
      escalatedAt = escalatedAt ?? now
      escalatedToRoleId = escalatedToRoleId ?? plan.attendingRoleId
      escalationReason = triageResult.rationalesZh.join('；') || '命中当日人工复核规则'
      escalationDeadlineAt = escalationDeadlineAt ?? endOfHospitalDayIso(now)
    } else if (current.status !== 'pending-escalation') {
      nextStatus = 'in-progress'
    }

    const replyPayload = {
      replyId: input.replyId,
      repliedAt: now,
      sourceReference: input.sourceReference,
      sourceVersion: input.sourceVersion,
      items: enrichedItems,
    }
    const updated = store.updateReplyAndTriage(actor, {
      workItemId: current.workItemId,
      expectedRevision: current.revision,
      tier: nextTier,
      status: nextStatus,
      repliedAt: now,
      replyPayloadJson: JSON.stringify(replyPayload),
      triageResultJson: JSON.stringify(triageResult),
      escalatedAt,
      escalatedToRoleId,
      escalationReason,
      escalationDeadlineAt,
      now,
    })
    if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
    return {
      workItem: updated,
      reportedFactIds: enrichedItems.flatMap(item => item.reportedFactId ? [item.reportedFactId] : []),
      triageResult,
    }
  }

  function recordPatientReply(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    input: WorkItemPatientReplyInput,
    idempotencyKey: string,
  ) {
    const scenarioRunId = scope.scenarioRunId ?? workspaces.getCurrentScenarioRunId(scope.workspaceId, scope.epoch)
    if (!scenarioRunId) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '当前 Epoch 缺少有效运行上下文')
    const systemActor = identity.resolveSystemActor({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      scenarioRunId,
      actorId: 'system:followup',
      operation: 'longitudinal.work-item.record-reply',
      resource: 'care-work-item',
    })
    return commands.execute({
      context: systemActor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.record-reply',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: z.strictObject({
        workItem: careWorkItemSchema,
        reportedFactIds: z.array(z.string()),
        triageResult: workItemTriageResultSchema,
      }),
    }, () => {
      const result = recordPatientReplyInTransaction(systemActor, input)
      return {
        data: result,
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${result.workItem.workItemId}`, versionId: String(result.workItem.revision) }],
      }
    }).data
  }

  return {
    store,
    outreach,
    list,
    read,
    listOutreachAttempts,
    claim,
    recordContact,
    escalate,
    resolve,
    generateDueWorkItem,
    assertAutomaticOutreachEligible,
    recordPatientReplyInTransaction,
    recordPatientReply,
  }
}

export type WorkItemService = ReturnType<typeof createWorkItemService>
