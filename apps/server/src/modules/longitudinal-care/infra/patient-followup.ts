import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type {
  ChannelConsent,
  PatientFollowup,
  PatientFollowupHandoffRequest,
  PatientFollowupHandoffResponse,
  PatientFollowupReplyRequest,
  PatientFollowupReplyResponse,
  PatientFollowupWithdrawPlanRequest,
  PatientFollowupWithdrawPlanResponse,
} from '@clinmesh/contracts/patient-channel'
import type { CareWorkItem, CareWorkItemTier } from '@clinmesh/contracts/care-work-item'
import type { ActorContext, ModuleRegistrationContext } from '../../../kernel/index.ts'
import { CARE_TEAM_SERVICE_PORT, IdentityError, type PatientChannelPort, type PatientChannelSession } from '../../identity/ports.ts'
import { WorkItemError, endOfHospitalDayIso, isTerminalWorkItemStatus } from '../domain/work-item-rules.ts'
import type { ClosureChangesets } from '../ports.ts'
import type { WorkItemService } from './work-item-service.ts'

const FOLLOWUP_DISCLOSURE = {
  assistantName: 'ClinMesh 院后随访登记',
  summary: '本次院后随访按医院随访规则收集您的恢复情况与自测信息，由医护团队人工复核跟进，不替代医生面诊或诊断。您可随时点击“转人工”或通过右上角菜单退出本专病随访／关闭全部自动随访通知。',
} as const

const readCommandDataSchema = z.strictObject({
  workItemId: z.string(),
  attemptIds: z.array(z.string()),
})

const replyCommandDataSchema = z.strictObject({
  attemptId: z.string(),
  workItemId: z.string(),
  repliedAt: z.iso.datetime(),
  triageSeverity: z.enum(['routine', 'same-day-manual', 'urgent-red-flag']),
  medicalGuidance: z.string().nullable(),
  escalated: z.boolean(),
})

const handoffCommandDataSchema = z.strictObject({
  attemptId: z.string(),
  workItemId: z.string(),
  status: z.enum([
    'scheduled',
    'pending-contact',
    'dispatched',
    'awaiting-patient',
    'auto-completed',
    'pending-escalation',
    'in-progress',
    'resolved',
    'cancelled-opt-out',
    'superseded-by-revision',
    'cancelled',
  ]),
  tier: z.enum([
    'urgent-red-flag',
    'conflict-and-recall',
    'unreachable-overdue',
    'same-day-manual',
    'routine',
    'scheduled',
  ]),
  handedOff: z.literal(true),
})

const withdrawCommandDataSchema = z.strictObject({
  planId: z.string(),
  planStatus: z.literal('revoked'),
  cancelledWorkItemIds: z.array(z.string()),
  cancelledOutreachAttemptIds: z.array(z.string()),
})

export function createPatientFollowupService(
  context: ModuleRegistrationContext,
  workItems: WorkItemService,
  channel: PatientChannelPort,
  getChangesets: () => ClosureChangesets | undefined,
) {
  const { commands, businessClock } = context.unitOfWork!
  const fhir = context.unitOfWork!.fhir.forModule('longitudinal-care')
  const team = context.ports.resolve(CARE_TEAM_SERVICE_PORT)

  function loadWorkItemForSession(actor: ActorContext, session: PatientChannelSession) {
    const item = workItems.store.get(actor, session.scopeId)
    if (!item || item.patientId !== session.patientId) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '随访工作项不属于当前患者会话')
    }
    return item
  }

  function evaluateReplyEligibility(
    actor: ActorContext,
    item: CareWorkItem,
  ): {
    readonly canReply: boolean
    readonly pendingCollectionItemIds: readonly string[]
  } {
    if (isTerminalWorkItemStatus(item.status)) {
      return { canReply: false, pendingCollectionItemIds: [] }
    }
    if (item.repliedAt === null) {
      return {
        canReply: true,
        pendingCollectionItemIds: item.followupCard.collectionItems
          .filter(cardItem => cardItem.required)
          .map(cardItem => cardItem.id),
      }
    }
    if (item.status !== 'awaiting-patient') {
      return { canReply: false, pendingCollectionItemIds: [] }
    }
    const completeness = workItems.evaluateReplyCompleteness(actor, item)
    if (completeness.complete) {
      return { canReply: false, pendingCollectionItemIds: [] }
    }
    return {
      canReply: true,
      pendingCollectionItemIds: completeness.pendingCollectionItemIds,
    }
  }

  function readFollowup(actor: ActorContext, session: PatientChannelSession): PatientFollowup {
    const item = loadWorkItemForSession(actor, session)
    const consent = channel.consentState({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      patientId: session.patientId,
    })
    const planState = item.carePlanId ? workItems.store.readPlanState(actor, item.carePlanId) : undefined
    const planStatus: PatientFollowup['planStatus'] = planState?.status === 'draft'
      ? 'active'
      : (planState?.status ?? 'active')
    if (consent.status === 'consented') {
      const unreadAttemptIds = workItems.outreach.listUnreadDeliveredIds(actor, item.workItemId)
      if (unreadAttemptIds.length > 0) {
        commands.execute({
          context: actor,
          contextRequirement: 'current',
          operation: 'longitudinal.followup.read',
          input: { workItemId: item.workItemId, attemptIds: unreadAttemptIds },
          expectedVersions: {},
          idempotencyKey: `followup-read:${item.workItemId}:${unreadAttemptIds.join(',')}`,
          dataSchema: readCommandDataSchema,
        }, () => {
          const readAt = new Date(Date.parse(businessClock.now(actor))).toISOString()
          const markedIds = workItems.outreach.markDeliveredRead(actor, item.workItemId, readAt)
          return {
            data: { workItemId: item.workItemId, attemptIds: markedIds },
            effects: markedIds.map(attemptId => ({
              kind: 'updated' as const,
              reference: `CareOutreachAttempt/${attemptId}`,
              versionId: '2',
            })),
          }
        })
      }
    }

    const attempts = workItems.outreach.listByWorkItem(actor, item.workItemId)
    const labelByItemId = new Map(item.followupCard.collectionItems.map(c => [c.id, c.labelZh]))
    const isTerminal = isTerminalWorkItemStatus(item.status)
    const isPlanActive = planStatus === 'active'
    const isConsented = consent.status === 'consented'

    const replySummary: PatientFollowup['replySummary'] = item.replyPayload && item.triageResult
      ? {
          repliedAt: item.replyPayload.repliedAt,
          triageSeverity: item.triageResult.severity,
          medicalGuidance: item.triageResult.medicalGuidanceZh ?? null,
          items: item.replyPayload.items.map(entry => ({
            collectionItemId: entry.collectionItemId,
            label: labelByItemId.get(entry.collectionItemId) ?? entry.collectionItemId,
            answerText: entry.rawAnswerText,
          })),
        }
      : null

    const history: PatientFollowup['history'] = attempts
      .filter(a => a.triggerSource === 'patient-channel-reply' || a.triggerSource === 'patient-handoff' || (a.triggerSource === 'manual-contact' && a.callSummary))
      .map(a => {
        if (a.triggerSource === 'patient-channel-reply' && a.qaPayload) {
          return {
            attemptId: a.attemptId,
            recordedAt: a.repliedAt ?? a.createdAt,
            kind: 'reply' as const,
            summary: `${a.qaPayload.timepointLabelZh} 随访回复（${a.qaPayload.items.length} 项）`,
            items: a.qaPayload.items.map(qa => ({ label: qa.labelZh, answerText: qa.rawAnswerText })),
          }
        }
        if (a.triggerSource === 'patient-handoff') {
          return {
            attemptId: a.attemptId,
            recordedAt: a.repliedAt ?? a.createdAt,
            kind: 'handoff' as const,
            summary: a.callSummary ?? '患者请求转人工随访',
          }
        }
        return {
          attemptId: a.attemptId,
          recordedAt: a.deliveredAt ?? a.createdAt,
          kind: 'manual-contact' as const,
          summary: a.callSummary ?? '随访护士人工联系登记',
        }
      })

    const handoffRequested = attempts.some(a => a.triggerSource === 'patient-handoff')
    const showCard = isConsented && isPlanActive && !isTerminal
    const replyEligibility = showCard
      ? evaluateReplyEligibility(actor, item)
      : { canReply: false, pendingCollectionItemIds: [] as readonly string[] }
    const discontinuationItemIds = new Set(
      (planState?.snapshot.protocol.abnormalityRules ?? []).flatMap(rule =>
        rule.operator === 'discontinuation-inquiry' && rule.inputSource.kind === 'collection-items'
          ? rule.inputSource.collectionItemIds
          : [],
      ),
    )

    return {
      workItemId: item.workItemId,
      planId: item.carePlanId,
      planTitle: item.followupCard.protocolTitleZh,
      planStatus,
      workItemStatus: item.status,
      workItemTier: item.tier,
      consentStatus: consent.status,
      aiDisclosure: { ...FOLLOWUP_DISCLOSURE },
      goals: showCard ? [...(planState?.goals ?? item.followupCard.goals)] : [],
      card: showCard
        ? {
            protocolTitle: item.followupCard.protocolTitleZh,
            timepointLabel: item.followupCard.timepointLabelZh,
            mandatoryInPerson: item.followupCard.mandatoryInPerson,
            collectionItems: item.followupCard.collectionItems.map(c => ({
              id: c.id,
              kind: c.kind,
              ...(c.kind === 'medication-adherence'
                ? {
                    choiceMode: (discontinuationItemIds.has(c.id) || c.conceptCode.includes('discontinuation-intent'))
                      ? 'discontinuation-intent' as const
                      : 'medication-adherence' as const,
                  }
                : {}),
              label: c.labelZh,
              required: c.required,
              ...(c.unit ? { unit: c.unit } : {}),
            })),
            educationNodes: item.followupCard.educationNodes.map(node => ({
              title: node.titleZh,
              summary: node.summaryZh,
            })),
          }
        : null,
      canSubmitReply: showCard && replyEligibility.canReply,
      pendingCollectionItemIds: showCard && replyEligibility.canReply ? [...replyEligibility.pendingCollectionItemIds] : [],
      canRequestHandoff: isPlanActive && !isTerminal,
      canWithdrawPlan: item.carePlanId !== null && isPlanActive,
      canOptOutAll: consent.status !== 'opted-out' && consent.status !== 'death-closed',
      replySummary,
      handoffRequested,
      history,
    }
  }

  function consentFollowup(actor: ActorContext, session: PatientChannelSession): ChannelConsent {
    loadWorkItemForSession(actor, session)
    const patient = {
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      patientId: session.patientId,
    }
    const current = channel.consentState(patient)
    if (current.status === 'death-closed') {
      throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者通道已关闭，无法记录同意')
    }
    if (current.status === 'consented') {
      return { status: 'consented' }
    }
    channel.changeConsent(patient, {
      status: 'consented',
      basis: `patient-h5-followup:${session.sessionId}`,
      expectedVersion: current.version,
    })
    return { status: 'consented' }
  }

  function replyFollowup(
    actor: ActorContext,
    session: PatientChannelSession,
    input: PatientFollowupReplyRequest,
  ): PatientFollowupReplyResponse {
    const workItemId = session.scopeId
    const commandIdempotencyKey = `followup-reply:${workItemId}:${input.idempotencyKey}`
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.followup.reply',
      input: { workItemId, ...input },
      expectedVersions: {},
      idempotencyKey: commandIdempotencyKey,
      dataSchema: replyCommandDataSchema,
    }, () => {
      const current = loadWorkItemForSession(actor, session)
      const consent = channel.consentState({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        patientId: session.patientId,
      })
      if (consent.status === 'death-closed') {
        throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭')
      }
      if (consent.status === 'opted-out') {
        throw new WorkItemError('PATIENT_CHANNEL_OPTED_OUT', 409, '您已关闭全部自动随访通知，如需恢复请先重新同意')
      }
      if (consent.status !== 'consented') {
        throw new WorkItemError('CARE_PLAN_CONSENT_REQUIRED', 409, '请先确认并同意院后随访说明后再提交问答')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该随访任务已结束，无法继续提交')
      }
      const replyEligibility = evaluateReplyEligibility(actor, current)
      if (!replyEligibility.canReply) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '本期随访回复已提交')
      }
      if (current.carePlanId !== null) {
        const planState = workItems.store.readPlanState(actor, current.carePlanId)
        if (!planState || planState.status !== 'active') {
          throw new WorkItemError('WORKFLOW_CONFLICT', 409, '所属照护计划未生效或已退出')
        }
      }

      const answeredIds = new Set([
        ...(current.replyPayload?.items.map(item => item.collectionItemId) ?? []),
        ...input.items.map(item => item.collectionItemId),
      ])
      for (const cardItem of current.followupCard.collectionItems) {
        if (cardItem.required && !answeredIds.has(cardItem.id)) {
          throw new WorkItemError('WORKFLOW_CONFLICT', 422, `请先完成必填随访项：${cardItem.labelZh}`)
        }
      }

      const attemptId = randomUUID()
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const cardItemById = new Map(current.followupCard.collectionItems.map(item => [item.id, item]))

      const replyResult = workItems.recordPatientReplyInTransaction(actor, {
        workItemId: current.workItemId,
        replyId: attemptId,
        sourceReference: `CareOutreachAttempt/${attemptId}`,
        sourceVersion: '1',
        items: input.items.map(item => ({
          collectionItemId: item.collectionItemId,
          presence: item.presence,
          ...(item.numericValue !== undefined ? { numericValue: item.numericValue } : {}),
          ...(item.unit !== undefined ? { unit: item.unit } : {}),
          ...(item.textValue !== undefined ? { textValue: item.textValue } : {}),
          ...(item.booleanValue !== undefined ? { booleanValue: item.booleanValue } : {}),
          ...(item.adherenceStatus !== undefined ? { adherenceStatus: item.adherenceStatus } : {}),
          rawAnswerText: item.rawAnswerText,
        })),
      })

      const qaPayload = {
        protocolTitleZh: current.followupCard.protocolTitleZh,
        timepointLabelZh: current.followupCard.timepointLabelZh,
        items: replyResult.workItem.replyPayload!.items.map(entry => ({
          collectionItemId: entry.collectionItemId,
          labelZh: cardItemById.get(entry.collectionItemId)?.labelZh ?? entry.collectionItemId,
          ...(entry.conceptCode ? { conceptCode: entry.conceptCode } : {}),
          presence: entry.presence,
          ...(entry.numericValue !== undefined ? { numericValue: entry.numericValue } : {}),
          ...(entry.textValue !== undefined ? { textValue: entry.textValue } : {}),
          ...(entry.booleanValue !== undefined ? { booleanValue: entry.booleanValue } : {}),
          ...(entry.adherenceStatus !== undefined ? { adherenceStatus: entry.adherenceStatus } : {}),
          ...(entry.unit ? { unit: entry.unit } : {}),
          ...(entry.originalNumericValue !== undefined ? { originalNumericValue: entry.originalNumericValue } : {}),
          ...(entry.originalUnit ? { originalUnit: entry.originalUnit } : {}),
          rawAnswerText: entry.rawAnswerText,
          ...(entry.reportedFactId ? { reportedFactId: entry.reportedFactId } : {}),
        })),
        triageResult: replyResult.triageResult,
      }

      workItems.outreach.insert(actor, {
        attemptId,
        patientId: current.patientId,
        workItemId: current.workItemId,
        closureId: null,
        outreachKind: 'message',
        channel: 'patient-inbox',
        triggerSource: 'patient-channel-reply',
        status: 'replied',
        generatedAt: now,
        sentAt: now,
        deliveredAt: null,
        readAt: now,
        repliedAt: now,
        cancelledAt: null,
        deliveryBasis: null,
        deliveryReceiptRef: null,
        deliveredByRoleId: null,
        recordedByRoleId: null,
        recordedByActorId: actor.actorId,
        patientChannelSessionId: session.sessionId,
        callConnected: null,
        callSummary: null,
        qaPayloadJson: JSON.stringify(qaPayload),
        cancellationReason: null,
        now,
      })

      return {
        data: {
          attemptId,
          workItemId: current.workItemId,
          repliedAt: replyResult.workItem.repliedAt ?? now,
          triageSeverity: replyResult.triageResult.severity,
          medicalGuidance: replyResult.triageResult.medicalGuidanceZh ?? null,
          escalated: replyResult.workItem.status === 'pending-escalation',
        },
        effects: [
          { kind: 'updated' as const, reference: `CareWorkItem/${current.workItemId}`, versionId: String(replyResult.workItem.revision) },
          { kind: 'created' as const, reference: `CareOutreachAttempt/${attemptId}`, versionId: '1' },
        ],
      }
    }).data
  }

  function handoffFollowup(
    actor: ActorContext,
    session: PatientChannelSession,
    input: PatientFollowupHandoffRequest,
  ): PatientFollowupHandoffResponse {
    const workItemId = session.scopeId
    const commandIdempotencyKey = `followup-handoff:${workItemId}:${input.idempotencyKey}`
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.followup.handoff',
      input: { workItemId, ...input },
      expectedVersions: {},
      idempotencyKey: commandIdempotencyKey,
      dataSchema: handoffCommandDataSchema,
    }, () => {
      const current = loadWorkItemForSession(actor, session)
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该随访任务已结束，无法转人工')
      }
      const plan = current.carePlanId !== null && current.carePlanVersion !== null
        ? workItems.store.readPlanState(actor, current.carePlanId)
        : undefined
      if (current.carePlanId !== null && (!plan || plan.status !== 'active')) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '所属照护计划未生效或已退出')
      }
      const targetRoleId = current.escalatedToRoleId ?? plan?.snapshot.attendingRoleId ?? current.assignedRoleId
      if (!targetRoleId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '无法确定人工处理责任岗位')
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const nextTier: CareWorkItemTier = current.tier === 'routine' || current.tier === 'scheduled'
        ? 'same-day-manual'
        : current.tier
      const deadline = current.escalationDeadlineAt
        ?? (nextTier === 'urgent-red-flag'
          ? new Date(Date.parse(now) + 2 * 3600_000).toISOString()
          : endOfHospitalDayIso(now))
      const reason = input.reason?.trim() || '患者在随访页面主动请求转人工'

      const keepClaim = current.claimedByRoleId === targetRoleId
      const nextClaimedByRoleId = keepClaim ? current.claimedByRoleId : null
      const nextClaimedAt = keepClaim ? current.claimedAt : null

      const updated = workItems.store.updateEscalate(actor, {
        workItemId: current.workItemId,
        expectedRevision: current.revision,
        tier: nextTier,
        status: 'pending-escalation',
        assignedRoleId: targetRoleId,
        claimedByRoleId: nextClaimedByRoleId,
        claimedAt: nextClaimedAt,
        escalatedToRoleId: targetRoleId,
        escalationReason: reason,
        escalationDeadlineAt: deadline,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      commands.recordAuditEventInCurrentTransaction(actor, 'longitudinal.work-item.claim-handoff', {
        workItemId: current.workItemId,
        trigger: 'patient-handoff',
        fromStatus: current.status,
        toStatus: 'pending-escalation',
        previousClaimedByRoleId: current.claimedByRoleId,
        nextClaimedByRoleId,
        previousAssignedRoleId: current.assignedRoleId,
        nextAssignedRoleId: targetRoleId,
        escalatedToRoleId: targetRoleId,
        reason,
      }, 'success', {
        entityReference: `CareWorkItem/${current.workItemId}`,
        entityRole: 'work-item',
        details: [
          { type: 'trigger', value: 'patient-handoff' },
          { type: 'fromStatus', value: current.status },
          { type: 'toStatus', value: 'pending-escalation' },
          ...(current.claimedByRoleId ? [{ type: 'previousClaimedByRoleId', value: current.claimedByRoleId }] : []),
          { type: 'escalatedToRoleId', value: targetRoleId },
        ],
      })

      const attemptId = randomUUID()
      workItems.outreach.insert(actor, {
        attemptId,
        patientId: current.patientId,
        workItemId: current.workItemId,
        closureId: null,
        outreachKind: 'message',
        channel: 'patient-inbox',
        triggerSource: 'patient-handoff',
        status: 'replied',
        generatedAt: now,
        sentAt: now,
        deliveredAt: null,
        readAt: now,
        repliedAt: now,
        cancelledAt: null,
        deliveryBasis: null,
        deliveryReceiptRef: null,
        deliveredByRoleId: null,
        recordedByRoleId: null,
        recordedByActorId: actor.actorId,
        patientChannelSessionId: session.sessionId,
        callConnected: null,
        callSummary: reason,
        qaPayloadJson: null,
        cancellationReason: null,
        now,
      })

      return {
        data: {
          attemptId,
          workItemId: current.workItemId,
          status: updated.status,
          tier: updated.tier,
          handedOff: true as const,
        },
        effects: [
          { kind: 'updated' as const, reference: `CareWorkItem/${current.workItemId}`, versionId: String(updated.revision) },
          { kind: 'created' as const, reference: `CareOutreachAttempt/${attemptId}`, versionId: '1' },
        ],
      }
    }).data
  }

  function withdrawPlanFollowup(
    actor: ActorContext,
    session: PatientChannelSession,
    input: PatientFollowupWithdrawPlanRequest,
  ): PatientFollowupWithdrawPlanResponse {
    const workItemId = session.scopeId
    const commandIdempotencyKey = `followup-withdraw:${workItemId}:${input.idempotencyKey}`
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.followup.withdraw-plan',
      input: { workItemId, ...input },
      expectedVersions: {},
      idempotencyKey: commandIdempotencyKey,
      dataSchema: withdrawCommandDataSchema,
    }, () => {
      const current = loadWorkItemForSession(actor, session)
      if (!current.carePlanId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '当前随访任务未关联专病照护计划')
      }
      const planId = current.carePlanId
      const planState = workItems.store.readPlanState(actor, planId)
      if (!planState || planState.patientId !== session.patientId || planState.status !== 'active') {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该专病随访计划已退出或未生效')
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const reason = input.reason?.trim() || '患者确认仅退出本专病随访计划'

      // 1. 撤销当前 care_plan 并记录退出原因
      if (!workItems.store.revokePlan(actor, planId, reason)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '计划状态已变化，请刷新后重试')
      }

      // 2. 同步 FHIR CarePlan 为 revoked
      const fhirPlan = fhir.read(actor, 'CarePlan', planId)
      const existingNotes = z.array(z.record(z.string(), z.unknown())).default([]).parse(fhirPlan.note)
      const updatedFhirPlan = fhir.updateProjection(actor, {
        ...fhirPlan,
        status: 'revoked',
        note: [
          ...existingNotes,
          { time: now, authorReference: { reference: `Patient/${session.patientId}` }, text: reason },
        ],
      }, fhirPlan.meta!.versionId!)

      // 3. 关闭该计划的待签批变更与照护团队责任（不影响其他计划）
      getChangesets()?.closeCarePlan(actor, planId, true)
      team.closeLongitudinalSubject(actor, { subjectKind: 'care-plan', subjectId: planId })

      // 4. 取消该计划未完成工作项与所有待投递外发
      const cancelledWorkItems = workItems.store.cancelOpenWorkItemsForPlan(actor, planId, now)
      const allPlanWorkItemIds = workItems.store.listWorkItemIdsForPlan(actor, planId)
      const cancelledOutreachAttemptIds = workItems.outreach.cancelPendingForWorkItems(actor, allPlanWorkItemIds, reason, now)

      return {
        data: {
          planId,
          planStatus: 'revoked' as const,
          cancelledWorkItemIds: cancelledWorkItems.map(item => item.workItemId),
          cancelledOutreachAttemptIds,
        },
        effects: [
          { kind: 'updated' as const, reference: `CarePlan/${planId}`, versionId: updatedFhirPlan.meta!.versionId! },
          ...cancelledWorkItems.map(item => ({
            kind: 'updated' as const,
            reference: `CareWorkItem/${item.workItemId}`,
            versionId: String(item.revision),
          })),
          ...cancelledOutreachAttemptIds.map(attemptId => ({
            kind: 'updated' as const,
            reference: `CareOutreachAttempt/${attemptId}`,
            versionId: '2',
          })),
        ],
      }
    }).data
  }

  return {
    readFollowup,
    consentFollowup,
    replyFollowup,
    handoffFollowup,
    withdrawPlanFollowup,
  }
}

export type PatientFollowupService = ReturnType<typeof createPatientFollowupService>
